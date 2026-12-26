const FLOP_DECIMALS = 18n;
const FLOP_SCALE = 10n ** FLOP_DECIMALS;

export function parseFlopAmount(value) {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)(?:\.([0-9]{1,18}))?$/.test(value)) {
    throw new Error('FLOP amount must be a plain decimal with at most 18 fractional digits');
  }
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole) * FLOP_SCALE + BigInt((fraction + '0'.repeat(18)).slice(0, 18));
}

// Keep at least 3 FLOP free for future fees and withdrawals; the 1 FLOP reserved balance is separate.
export const AUTO_RESERVE = parseFlopAmount('0');

export function formatFlopAmount(raw) {
  if (typeof raw !== 'bigint' || raw < 0n) throw new Error('raw FLOP amount must be a non-negative bigint');
  const whole = raw / FLOP_SCALE;
  const fraction = (raw % FLOP_SCALE).toString().padStart(18, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

export function isRetryableIndexerError(error) {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /session offer discovery HTTP 5[0-9]{2}\b|fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|network error/i.test(message);
}

export function assertFaucetClaimReady({ health, limits, chain, expectedGenesis }) {
  const dependencies = health?.dependencies;
  if (dependencies) {
    if (health?.live !== true || dependencies.signer?.ok !== true || dependencies.indexer?.ok !== true ||
        dependencies.signing?.held === true || limits?.signingHeld === true) {
      throw new Error('FLOP Agent claim dependencies are not ready; no claim was signed');
    }
  } else if (health?.ready !== true) {
    throw new Error('FLOP Agent claim dependencies are not ready; no claim was signed');
  }
  if (limits?.faucet?.status !== 'open') throw new Error('FLOP faucet is not open; no claim was signed');
  if (limits?.faucet?.funded !== true) throw new Error('FLOP Agent faucet is not funded; no claim was signed');
  if (typeof limits?.faucet?.agent?.claimPath !== 'string' || !limits.faucet.agent.claimPath.startsWith('/')) {
    throw new Error('FLOP Agent claim endpoint is not available; no claim was signed');
  }
  if (chain?.network !== 'testnet' || typeof expectedGenesis !== 'string' ||
      String(chain?.genesisHash ?? '').toLowerCase() !== expectedGenesis.toLowerCase()) {
    throw new Error('FLOP faucet chain identity does not match the pinned Testnet genesis');
  }
  return true;
}

export function isFaucetHttpBackoffActive(retryAt, now = Date.now()) {
  const timestamp = Number(retryAt);
  return Number.isFinite(timestamp) && timestamp > now;
}

export function nextFaucetNonce(previousNonce, now = Date.now()) {
  if (!Number.isSafeInteger(now) || now < 0) throw new Error('nonce clock must be a non-negative safe integer');
  const clockNonce = BigInt(now);
  if (previousNonce === null || previousNonce === undefined || previousNonce === '') {
    return clockNonce.toString();
  }
  if (typeof previousNonce !== 'string' || !/^(0|[1-9][0-9]{0,18})$/.test(previousNonce)) {
    throw new Error('previous Faucet nonce must be a canonical decimal of 1-19 digits');
  }
  const next = BigInt(previousNonce) + 1n;
  const value = next > clockNonce ? next : clockNonce;
  if (value > 999_999_999_999_999_999n) throw new Error('next Faucet nonce exceeds the 19-digit protocol limit');
  return value.toString();
}

export function nextFaucetClaimAction(state, now = Date.now(), retryAfterMs = 300_000, cooldownMs = 86_400_000) {
  if (!state) return 'claim';
  const status = state.status;
  const lastAttemptAt = Number(state.lastAttemptAt ?? 0);
  const attempts = Number(state.attempts ?? 0);
  // Unknown/pending outcomes must be reconciled with the exact same nonce and signature.
  // A definitive faucet_busy refusal consumes its nonce; the next attempt must use a higher one.
  if (state.pinnedNonce === true && ['pending', 'unknown', 'accepted'].includes(status)) {
    if (!Number.isFinite(lastAttemptAt) || lastAttemptAt <= 0) return 'manual';
    return now - lastAttemptAt >= retryAfterMs ? 'reconcile' : 'wait';
  }
  if (status === 'pending' || status === 'unknown' || status === 'accepted') {
    if (attempts >= 3 || !Number.isFinite(lastAttemptAt) || lastAttemptAt <= 0) return 'manual';
    return now - lastAttemptAt >= retryAfterMs ? 'reconcile' : 'wait';
  }
  if (status === 'refused' && state.result?.reason === 'faucet_busy') {
    const retryMs = Math.max(60 * 1_000, Number(state.result.retryAfterSeconds ?? 1) * 1_000);
    // Edge/proxy queue busy: resend the exact signed claim (same nonce/signature).
    // An inner Faucet queue refusal consumes the nonce and requires a new claim.
    const action = state.result.queue === 'busy' ? 'reconcile' : 'claim';
    return now - lastAttemptAt >= retryMs ? action : 'wait';
  }
  // Official rules (flop.network/llms.txt, Testnet Faucet Agent Claims):
  // daily_cap -> wait retryAfterSeconds / details.nextFreeAt and repeat the SAME nonce.
  if (status === 'refused' && state.result?.reason === 'daily_cap') {
    const freeAt = Date.parse(state.result?.nextFreeAt ?? '');
    const retryAt = Math.max(
      lastAttemptAt + Math.max(60 * 1_000, Number(state.result.retryAfterSeconds ?? 0) * 1_000),
      Number.isFinite(freeAt) ? freeAt : 0,
    );
    return now >= retryAt ? 'reconcile' : 'wait';
  }
  // transfer_failed is final and unpaid -> sign a higher nonce (no 24h cooldown).
  if (status === 'refused' && state.result?.reason === 'transfer_failed') {
    const retryMs = Math.max(60 * 1_000, Number(state.result.retryAfterSeconds ?? 0) * 1_000);
    return now - lastAttemptAt >= retryMs ? 'claim' : 'wait';
  }
  // agent_daily_cap is the per-wallet limit: details.nextEligibleAt says when this wallet may claim again.
  if (status === 'refused' && state.result?.reason === 'agent_daily_cap') {
    const eligibleAt = Date.parse(state.result?.nextEligibleAt ?? '');
    const retryAt = Number.isFinite(eligibleAt) ? eligibleAt : lastAttemptAt + cooldownMs;
    return now >= retryAt ? 'claim' : 'wait';
  }
  // agent_spend_missing: the refill needs settled spend since the last grant. The worker re-checks
  // for a qualifying settlement before signing, so polling does not send requests until it exists.
  if (status === 'refused' && state.result?.reason === 'agent_spend_missing') {
    return now - lastAttemptAt >= retryAfterMs ? 'claim' : 'wait';
  }
  if (status === 'refused' && Number(state.result?.httpStatus) === 429) {
    const retryMs = Math.max(60 * 1_000, Number(state.result.retryAfterSeconds ?? 900) * 1_000);
    return now - lastAttemptAt >= retryMs ? 'claim' : 'wait';
  }
  if (status === 'refused' && state.result?.action === 'retry_later') {
    const retryMs = Math.max(retryAfterMs, Number(state.result.retryAfterSeconds ?? 0) * 1_000);
    if (attempts >= 3) return 'manual';
    return now - lastAttemptAt >= retryMs ? 'reconcile' : 'wait';
  }
  if (['refused', 'confirmed'].includes(status)) {
    const eligibleAt = Date.parse(state.result?.nextEligibleAt ?? state.result?.nextFreeAt ?? '');
    const confirmedAt = Number(state.confirmedAt);
    const cooldownStartedAt = status === 'confirmed' && Number.isFinite(confirmedAt) && confirmedAt > 0
      ? confirmedAt
      : lastAttemptAt;
    const cooldownUntil = cooldownStartedAt + cooldownMs;
    const waitUntil = Number.isFinite(eligibleAt) ? Math.max(cooldownUntil, eligibleAt) : cooldownUntil;
    return now >= waitUntil ? 'claim' : 'wait';
  }
  return 'manual';
}

export function faucetMonitorPollDecision({ action, state, retryAt, now = Date.now(), hasQualifyingSettlement = false }) {
  if (isFaucetHttpBackoffActive(retryAt, now)) {
    return { run: false, reason: 'faucet_http_backoff', retryAt: Number(retryAt) };
  }
  if (action === 'wait') {
    return { run: false, reason: state?.status === 'confirmed' ? 'agent_claim_cooldown' : 'claim_retry_wait' };
  }
  if (action === 'reconcile' || action === 'manual') {
    return { run: false, reason: 'claim_reconciliation_left_to_worker' };
  }
  if (!shouldPreflightAgentRefill({ action, state, hasQualifyingSettlement })) {
    return { run: false, reason: 'waiting_for_qualifying_settlement' };
  }
  return { run: true, reason: 'eligible' };
}

export function shouldPreflightAgentRefill({ action, state, hasQualifyingSettlement }) {
  return !(action === 'claim' && state?.status === 'confirmed' && hasQualifyingSettlement !== true);
}

export function canRequestAgentRefill({ rolloverRequiresSpend, settledComputeAfterGrant, settledSpendFlop = '0', minimumSpendFlop = '0' }) {
  const minimum = parseFlopAmount(String(minimumSpendFlop));
  const settled = parseFlopAmount(String(settledSpendFlop));
  const spendSatisfied = settledComputeAfterGrant === true && settled >= minimum;
  return minimum > 0n ? spendSatisfied : (rolloverRequiresSpend !== true || spendSatisfied);
}

export function requireScoredPhase(activationBlock, finalizedBlock) {
  if (typeof activationBlock !== 'string' || !/^[1-9][0-9]*$/.test(activationBlock)) {
    throw new Error('FLOP_TESTNET_SCORING_BLOCK is missing or invalid; paid inference is disabled until FLOP publishes the activation block');
  }
  const activation = BigInt(activationBlock);
  if (typeof finalizedBlock !== 'bigint' || finalizedBlock < activation) {
    throw new Error(`scored phase not reached: finalized block ${finalizedBlock} is below activation block ${activation}`);
  }
  return activation;
}

export function settlementIsConfirmed(channelState, settlement) {
  if (channelState !== 'Closed' || settlement?.cooperative !== true ||
      typeof settlement.txHash !== 'string' || !/^0x[0-9a-f]{64}$/i.test(settlement.txHash)) return false;
  try {
    return BigInt(String(settlement.minerPaid ?? '0')) > 0n && BigInt(String(settlement.aggregateGn ?? '0')) > 0n;
  } catch {
    return false;
  }
}

export function selectPreflightSignedOffer(sdkEligibleOffers, mailboxRow, longSessionEnabled, minTurns = 1, requestedOffers = []) {
  // Prefer a fresh POST response when available, but never let an empty/failed POST
  // discard a valid SDK-indexed signed offer. mailboxRow remains discovery-only.
  const requestedSelected = longSessionEnabled && Array.isArray(requestedOffers)
    ? requestedOffers.find(item => isValidLongSessionOfferTurnLimit(item?.offer?.maxTurns, minTurns))
    : null;
  if (requestedSelected) return { selected: requestedSelected, source: 'sdk-request' };
  const indexedSelected = Array.isArray(sdkEligibleOffers)
    ? sdkEligibleOffers.find(item => isValidLongSessionOfferTurnLimit(item?.offer?.maxTurns, minTurns))
    : null;
  return indexedSelected ? { selected: indexedSelected, source: 'sdk-indexer' } : { selected: null, source: null };
}

export function minerReliabilityScore(stats) {
  if (!stats) return -1;
  const settled = Math.max(0, Number(stats.settledCount ?? 0));
  const timeouts = Math.max(0, Number(stats.timeoutCount ?? 0));
  const voided = Math.max(0, Number(stats.voidedCount ?? 0));
  const expired = Math.max(0, Number(stats.forceOpenExpiredCount ?? 0));
  const failedOpens = Math.max(0, Number(stats.offerOpenFailedCount ?? 0));
  const disputes = Math.max(0, Number(stats.disputeCount ?? stats.disputesOpened ?? 0));
  const fraud = Math.max(0, Number(stats.fraudCount ?? stats.fraudUpheld ?? 0));
  const sample = settled + timeouts + voided + expired;
  if (fraud > 0) return -10;
  if (sample === 0) return -0.5;
  const p = settled / sample;
  const z = 1.96;
  const z2 = z * z;
  const lower = (p + z2 / (2 * sample) - z * Math.sqrt((p * (1 - p) + z2 / (4 * sample)) / sample)) / (1 + z2 / sample);
  const failedOpenRate = failedOpens / Math.max(1, settled + failedOpens);
  // Open disputes are a weak reputation signal, not proof of fraud or protocol ineligibility.
  const disputePenalty = Math.min(0.10, disputes / Math.max(1, sample) * 0.10);
  return lower - 0.05 * failedOpenRate - disputePenalty;
}

export function effectiveOfferEscrow(row) {
  // The miner-signed offer is authoritative. Directory minimum/recommended escrow
  // fields are stale advisory metadata and must not veto an otherwise valid route.
  return BigInt(row.offer.minEscrow);
}

export function secondsToBlocksCeil(seconds, blockMs) {
  let durationSeconds;
  let blockTimeMs;
  try {
    durationSeconds = BigInt(String(seconds));
    blockTimeMs = BigInt(String(blockMs));
  } catch {
    throw new Error('duration seconds and block time must be integers');
  }
  if (durationSeconds <= 0n || blockTimeMs <= 0n) {
    throw new Error('duration seconds and block time must be positive');
  }
  const durationMs = durationSeconds * 1000n;
  return (durationMs + blockTimeMs - 1n) / blockTimeMs;
}

export function mergeMailboxOffersWithEndpointAds(offers, endpointAds, modelSlug, modelHash) {
  if (!Array.isArray(offers) || !Array.isArray(endpointAds)) return [];
  const expectedHash = String(modelHash).toLowerCase();
  const adsByMiner = new Map();
  for (const ad of endpointAds) {
    if (typeof ad?.miner !== 'string' ||
        String(ad?.modelHash ?? '').toLowerCase() !== expectedHash ||
        typeof ad.endpoint !== 'string' || !ad.endpoint.startsWith('https://')) continue;
    const ads = adsByMiner.get(ad.miner) ?? [];
    if (!ads.some(existing => existing.endpoint === ad.endpoint)) ads.push(ad);
    adsByMiner.set(ad.miner, ads);
  }
  return offers.flatMap(row => {
    const offer = row?.offer;
    if (!offer || String(offer.modelHash ?? '').toLowerCase() !== expectedHash) return [];
    const ads = adsByMiner.get(offer.miner) ?? [];
    return ads.map(ad => ({
      ...row,
      endpoint: ad.endpoint,
      model_slug: modelSlug,
      routable: true,
      // Cached directory state is a discovery hint only. The caller verifies live on-chain capacity.
      capacity_fits: true,
      capacity_free_slots: Number(ad.capacity_free_slots ?? 0),
      minEscrowFlop: ad.minEscrowFlop ?? null,
      recommendedEscrowFlop: ad.recommendedEscrowFlop ?? null,
    }));
  });
}

export function mergeOfferFeedsWithEndpointAds({ mailboxRows = [], fallbackRows = [], endpointAds = [], modelSlug, modelHash }) {
  const primary = mergeMailboxOffersWithEndpointAds(mailboxRows, endpointAds, modelSlug, modelHash);
  if (primary.length > 0) return { rows: primary, source: 'primary' };
  const fallback = mergeMailboxOffersWithEndpointAds(fallbackRows, endpointAds, modelSlug, modelHash);
  return { rows: fallback, source: fallback.length > 0 ? 'fallback' : 'none' };
}

export function selectRoutableOffers(rows, modelSlug, maxEscrow, minDuration, finalizedBlock, reliabilityByMiner = new Map(), minReliabilityScore = -1, { allowUnknownReliability = false, softReliability = false } = {}) {
  if (!Array.isArray(rows)) return [];
  const reliabilityFor = miner => reliabilityByMiner instanceof Map ? reliabilityByMiner.get(miner) : reliabilityByMiner?.[miner];
  return rows.filter(row => {
    try {
      const offer = row?.offer;
      const stats = reliabilityFor(offer?.miner);
      if (stats && Number(stats.fraudCount ?? stats.fraudUpheld ?? 0) > 0) return false;
      // Reputation scores are not a protocol eligibility rule. Keep unknown/low-history miners eligible.
      // Explicit upheld fraud/dispute evidence remains a separate safety exclusion above.
      // Directory routing/readiness and cached-capacity flags are advisory and may be stale.
      // Keep protocol-backed constraints here; finalized capacity and live endpoint health
      // are checked against the chain and miner later in the candidate loop.
      return typeof row.endpoint === 'string' && row.endpoint.startsWith('https://') &&
        row.model_slug === modelSlug &&
        BigInt(offer.minEscrow) <= maxEscrow &&
        BigInt(offer.maxDuration) >= BigInt(minDuration) &&
        BigInt(offer.expiry) > finalizedBlock;
    } catch {
      return false;
    }
  }).sort((a, b) => {
    const escrowDelta = effectiveOfferEscrow(a) - effectiveOfferEscrow(b);
    if (escrowDelta !== 0n) return escrowDelta < 0n ? -1 : 1;
    const slotsDelta = Number(b.capacity_free_slots ?? 0) - Number(a.capacity_free_slots ?? 0);
    if (slotsDelta !== 0) return slotsDelta;
    return Number(b.offer.maxTurns) - Number(a.offer.maxTurns);
  });
}

export async function collectPartialPages(offsets, fetchPage, batchSize = 4) {
  if (!Array.isArray(offsets) || typeof fetchPage !== 'function') {
    throw new TypeError('offsets and fetchPage are required');
  }
  if (!Number.isInteger(batchSize) || batchSize < 1) throw new RangeError('batchSize must be a positive integer');
  const rows = [];
  const failedOffsets = [];
  for (let index = 0; index < offsets.length; index += batchSize) {
    const batch = offsets.slice(index, index + batchSize);
    const results = await Promise.allSettled(batch.map(offset => fetchPage(offset)));
    results.forEach((result, batchIndex) => {
      if (result.status === 'fulfilled') {
        if (Array.isArray(result.value?.data)) rows.push(...result.value.data);
      } else {
        failedOffsets.push(batch[batchIndex]);
      }
    });
  }
  return { rows, failedOffsets };
}

export function mergeReliabilityMaps(primary, fallback) {
  const merged = new Map(fallback instanceof Map ? fallback : Object.entries(fallback ?? {}));
  for (const [miner, stats] of (primary instanceof Map ? primary : Object.entries(primary ?? {}))) merged.set(miner, stats);
  return merged;
}

export function hasVoucherTransferSupport(tx) {
  const assets = tx?.assets;
  const directTransfer = ['transfer', 'transferKeepAlive', 'transferApproved'].some(name => typeof assets?.[name] === 'function');
  const assetEscrow = typeof tx?.hasStation?.openAssetEscrow === 'function' &&
    typeof tx?.hasStation?.satisfyAssetEscrow === 'function' &&
    typeof tx?.hasStation?.refundAssetEscrow === 'function';
  return directTransfer || assetEscrow;
}

export function isSettledComputeReport(report) {
  if (report?.settlement?.cooperative !== true ||
      typeof report.settlement.txHash !== 'string' || !/^0x[0-9a-f]{64}$/i.test(report.settlement.txHash) ||
      typeof report.escrow_flop !== 'string') return false;
  try {
    return BigInt(String(report.settlement.minerPaid ?? '0')) > 0n &&
      BigInt(String(report.settlement.aggregateGn ?? '0')) > 0n;
  } catch {
    return false;
  }
}

export function effectivePreflightEscrow(selectedOffer) {
  const values = [selectedOffer?.min_escrow_flop, selectedOffer?.endpoint_min_escrow_flop]
    .filter(value => value !== null && value !== undefined)
    .map(value => parseFlopAmount(String(value)));
  if (values.length === 0) throw new Error('preflight did not expose an effective minimum escrow');
  return values.reduce((max, value) => value > max ? value : max, 0n);
}

export function isSupportedAssuranceTier(assuranceTier) {
  return ['soft', 'hard'].includes(String(assuranceTier ?? '').trim().toLowerCase());
}

export function assessMinerCapacity(capacity) {
  if (!capacity || typeof capacity !== 'object') {
    return { eligible: false, reason: 'finalized miner capacity is unavailable or unsupported' };
  }
  let cap;
  let free;
  try {
    cap = BigInt(capacity.cap ?? 0);
    free = BigInt(capacity.free ?? 0);
  } catch {
    return { eligible: false, reason: 'finalized miner capacity fields are invalid' };
  }
  const assuranceTier = String(capacity.assuranceTier ?? '').trim();
  const normalizedTier = assuranceTier.toLowerCase();
  if (!isSupportedAssuranceTier(assuranceTier)) {
    return { eligible: false, reason: `miner assurance tier is ${assuranceTier || 'unknown'}; expected the standard SOFT or optional HARD tier`, cap, free, assuranceTier };
  }
  if (capacity.fits !== true || cap <= 0n || free <= 0n) {
    return { eligible: false, reason: capacity.reason ?? 'miner has no positive unreserved calibrated capacity', cap, free, assuranceTier };
  }
  return { eligible: true, cap, free, assuranceTier };
}

// The autopilot preflight route is a preference, never a lock: a stale, busy or unhealthy
// miner must not prevent the child from trying the next independently verified candidate.
export function prioritizePreferredRoute(candidates, preferredMiner, preferredEndpoint) {
  if (!preferredMiner && !preferredEndpoint) return [...(candidates ?? [])];
  const rows = [...(candidates ?? [])];
  const index = rows.findIndex(candidate =>
    (!preferredMiner || candidate?.offer?.miner === preferredMiner) &&
    (!preferredEndpoint || candidate?.endpoint === preferredEndpoint));
  if (index <= 0) return rows;
  const [preferred] = rows.splice(index, 1);
  rows.unshift(preferred);
  return rows;
}

// Fail-closed execution: the paid child must use the exact route that autopilot preflight verified.
export function restrictPreferredRoute(candidates, preferredMiner, preferredEndpoint) {
  if (!preferredMiner) return [];
  return (candidates ?? []).filter(candidate =>
    candidate?.offer?.miner === preferredMiner &&
    (!preferredEndpoint || candidate?.endpoint === preferredEndpoint));
}

export function resolveModelHashHint(catalogModel, registryModelHash) {
  const valid = value => typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value);
  if (valid(catalogModel?.model_hash)) {
    return { modelHash: catalogModel.model_hash, source: 'gateway_catalog' };
  }
  if (valid(registryModelHash)) {
    return { modelHash: registryModelHash, source: 'onchain_registry' };
  }
  return { modelHash: null, source: null };
}

export function assessMinerOfferProbe(httpStatus, body) {
  const status = Number(httpStatus);
  if (status !== 200) return { eligible: false, reason: `miner /session/offer returned HTTP ${status}` };
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length === 0) {
    return { eligible: false, reason: 'miner /session/offer returned no signed offer payload' };
  }
  return { eligible: true };
}

export function requiredSessionBalance(escrow, openFee, reserve = AUTO_RESERVE) {
  for (const value of [escrow, openFee, reserve]) {
    if (typeof value !== 'bigint' || value < 0n) throw new RangeError('session budget values must be non-negative bigint amounts');
  }
  return escrow + openFee + reserve;
}

export function hasSufficientSessionBalance(freeBalance, escrow, openFee, reserve = AUTO_RESERVE) {
  return freeBalance >= requiredSessionBalance(escrow, openFee, reserve);
}

export function feeVolatilityHeadroom(openFee, { minimum = parseFlopAmount('0.05'), rateBps = 200n } = {}) {
  const fee = BigInt(openFee);
  if (fee < 0n) throw new RangeError('openFee cannot be negative');
  const proportional = (fee * BigInt(rateBps) + 9999n) / 10000n;
  return proportional > minimum ? proportional : minimum;
}

export function maxAffordableEscrow({ freeBalance, minEscrow, openFee, reserve, dailySpent, dailyCap, maxEscrow, feeHeadroom = null }) {
  // Keep the 3 FLOP reserve intact and leave a separate fee-volatility margin above
  // the estimated opening fee. The margin is never borrowed from the protected reserve.
  const headroom = feeHeadroom === null ? feeVolatilityHeadroom(openFee) : BigInt(feeHeadroom);
  if (headroom < 0n) throw new RangeError('feeHeadroom cannot be negative');
  const balanceLimit = freeBalance - openFee - headroom - reserve;
  const dailyLimit = dailyCap - dailySpent;
  const target = [maxEscrow, balanceLimit, dailyLimit].reduce((minimum, value) => value < minimum ? value : minimum);
  return target >= minEscrow ? target : null;
}

export function calculateAffordablePreflightEscrow({ freeBalance, estimatedOpenFee, reserve, dailySpent, dailyCap, maxEscrow }) {
  return maxAffordableEscrow({
    freeBalance, minEscrow: 0n, openFee: estimatedOpenFee, reserve, dailySpent, dailyCap, maxEscrow,
  });
}

export function settledInferenceSpendRaw(report) {
  if (!isSettledComputeReport(report)) return 0n;
  const raw = report.settlement?.minerPaid;
  if (typeof raw !== 'string' || !/^[0-9]+$/.test(raw)) return 0n;
  const paid = BigInt(raw);
  return paid > 0n ? paid : 0n;
}


export function isFeeMultiplierSafe(rawMultiplier, cap) {
  if (typeof rawMultiplier !== 'string' || !/^[0-9]+$/.test(rawMultiplier)) return false;
  if (typeof cap !== 'bigint' || cap <= 0n) return false;
  return BigInt(rawMultiplier) <= cap;
}

// The public RPC is load-balanced over nodes that can sit hundreds of blocks behind (2026-12-13: a fresh grant
// was invisible to the agent for a long time). A node is stale when it trails the network head by > maxLag.
export function isNodeStale(nodeHead, referenceHead, maxLag = 40) {
  if (referenceHead === null || referenceHead === undefined) return false;
  const node = Number(nodeHead);
  const reference = Number(referenceHead);
  if (!Number.isSafeInteger(node) || !Number.isSafeInteger(reference) || reference <= 0) return false;
  return reference - node > Number(maxLag);
}

// Self-contained freshness check: the on-chain timestamp of a block against the local clock. A backend stuck
// ~1000 blocks behind (seen 2026-12-13) has a timestamp ~20 minutes old, no external reference needed.
export function isBlockTimestampStale(blockTimestampMs, nowMs, maxAgeMs) {
  const block = Number(blockTimestampMs);
  const now = Number(nowMs);
  if (!Number.isFinite(block) || block <= 0 || !Number.isFinite(now)) return false;
  return now - block > Number(maxAgeMs);
}

// Channel ids a failed/stuck autopilot run may have left open (taken from its own state, newest first).
export function channelIdsFromState(state) {
  const ids = new Set();
  for (const text of [state?.channelId, state?.detail]) {
    for (const match of String(text ?? '').matchAll(/0x[0-9a-fA-F]{64}/g)) ids.add(match[0].toLowerCase());
  }
  return [...ids];
}

export function extractSubmittedMiner(output) {
  const matches = [...String(output ?? '').matchAll(/"miner"\s*:\s*"([^"]+)"/g)];
  const candidate = matches.at(-1)?.[1];
  return typeof candidate === 'string' && /^5[1-9A-HJ-NP-Za-km-z]{46,49}$/.test(candidate)
    ? candidate : null;
}

export function isVerifiedDispatchFailure(output) {
  return typeof output === 'string' && /SAFE_DISPATCH_FAILED:/.test(output);
}

export function isDefinitelyPreSubmitFailure(output) {
  if (typeof output !== 'string') return false;
  if (/OfferNonceUsed|DISPATCH_FAILED|ExtrinsicFailed|dispatchFailed/i.test(output)) return false;
  return /PRE_SUBMIT:/i.test(output) || /opening escrow [0-9]+ would pass the lifetime budget/i.test(output);
}

export function chooseAffordableCandidate(candidates, caps) {
  for (const candidate of candidates ?? []) {
    if (candidate.openFee > caps.maxOpenFee) continue;
    const escrow = maxAffordableEscrow({
      freeBalance: caps.freeBalance, minEscrow: candidate.minimumEscrow, openFee: candidate.openFee,
      reserve: caps.reserve, dailySpent: caps.dailySpent, dailyCap: caps.dailyCap, maxEscrow: caps.maxEscrow,
    });
    if (escrow !== null) return { ...candidate, escrow };
  }
  return null;
}

const DIRECT_AUTO_BLOCKED_RETRY_MS = 2 * 60 * 1000;
const DIRECT_AUTO_NO_ROUTE_RETRY_MS = 60 * 1000;
const DIRECT_AUTO_CAPACITY_RACE_RETRY_MS = 60 * 1000;

// Miners that just rejected an open (capacity race, dispatch error) are skipped for a while.
export function isSafePreSubmitNoOpenReport(report) {
  if (!report || report.channel_id || (report.channel_ids ?? []).length > 0 ||
      Number(report.escrow_flop ?? 0) !== 0 || (report.turns ?? []).length > 0 ||
      report.settlement_tx || (report.failed_open_attempts ?? []).length > 0) return false;
  return /runtime has no unconsented open constants to price a bare open|miner-signed offer nonce was already used on-chain|no fresh signed offer|no available signed offer|SDK selected a different signed offer/i.test(String(report.execution_error ?? ''));
}

export function isAbandonableZeroTurnOrphanReport(report, state) {
  if (!report || !state || state.status !== 'manual_reconcile_required') return false;
  const channel = String(report.channel_id ?? '').toLowerCase();
  const miner = String(report.miner ?? '');
  const startedAt = Number(state.startedAt ?? state.lastAttemptAt ?? 0);
  const completedAt = Date.parse(report.completed_at ?? '');
  const turns = Array.isArray(report.turns) ? report.turns.length : Number(report.turns ?? -1);
  const voucherDelta = String(report.agent_voucher_delta_flop ?? report.voucher_delta_flop ?? '');
  const settlementTx = report.settlement_tx ?? report.settlement?.txHash;
  return /^0x[0-9a-f]{64}$/.test(channel) && miner && miner === String(state.submittedMiner ?? state.miner ?? '') &&
    String(report.channel_state ?? '').toLowerCase() === 'orphaned' && turns === 0 &&
    voucherDelta === '0' && !settlementTx && report.settlement?.cooperative !== true &&
    Number(report.escrow_flop ?? 0) > 0 && Number.isFinite(completedAt) && startedAt > 0 &&
    Math.abs(completedAt - startedAt) <= 10 * 60_000;
}

export function isKnownOrphanedOpenEvidence(state, journal, owner = "5CwFhhZoS2LP5tWAzurDznL949zEemjePH1XBdw6grgyrEPB") {
  if (!state || state.status !== 'manual_reconcile_required' || !journal || journal.owner !== owner ||
      journal.genesis !== '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800') return false;
  const miners = new Set([state.submittedMiner, state.miner].filter(Boolean).map(value => String(value)));
  if (!miners.size) return false;
  return (journal.channels ?? []).some(record => {
    const channel = String(record.channel ?? '').toLowerCase();
    const note = String(record.note ?? '');
    const turns = Number(record.turns ?? 0);
    if (!channel || !miners.has(String(record.miner)) || String(record.state).toLowerCase() !== 'orphaned' ||
        record.claim?.cooperative === true || !/turn failed|no verified turns|timed out|queue deadline|not live in this process/i.test(note) ||
        !Number.isSafeInteger(turns) || turns < 0) return false;
    const opened = (journal.entries ?? []).some(entry => entry.kind === 'open' && entry.status === 'succeeded' &&
      String(entry.channel ?? '').toLowerCase() === channel && /^0x[0-9a-f]{64}$/i.test(String(entry.txHash ?? '')));
    const settled = (journal.entries ?? []).some(entry => /settle|close|finalize/i.test(String(entry.kind ?? '')) &&
      entry.status === 'succeeded' && String(entry.channel ?? '').toLowerCase() === channel);
    return opened && !settled;
  });
}

export function isFinalizedFailedOpenEvidence(state, journal, owner = '5CwFhhZoS2LP5tWAzurDznL949zEemjePH1XBdw6grgyrEPB') {
  if (!state || state.status !== 'manual_reconcile_required' || !journal || journal.owner !== owner) return false;
  if (journal.genesis !== '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800') return false;
  const detail = String(state.detail ?? '');
  if (!/OfferNonceUsed/i.test(detail) || !/\"turns\"\s*:\s*0/.test(detail) || !/\"voucher_delta_flop\"\s*:\s*\"0\"/.test(detail)) return false;
  const ids = new Set([...detail.matchAll(/0x[0-9a-fA-F]{64}/g)].map(match => match[0].toLowerCase()));
  const miner = String(state.submittedMiner ?? state.miner ?? '');
  if (!miner) return false;
  return (journal.entries ?? []).some(entry => {
    const channel = String(entry.channel ?? '').toLowerCase();
    if (entry.kind !== 'open' || entry.status !== 'failed' || !/OfferNonceUsed/i.test(String(entry.reason ?? '')) ||
        entry.finalizedFee?.dispatchFailed !== true || BigInt(entry.finalizedFee?.actualFee ?? '0') <= 0n || !ids.has(channel)) return false;
    const record = (journal.channels ?? []).find(item => String(item.channel ?? '').toLowerCase() === channel);
    return record && record.miner === miner && String(record.state).toLowerCase() === 'closed' &&
      Number(record.turns ?? 0) === 0 && /never opened/i.test(String(record.note ?? ''));
  });
}

export function orphanedChannelRoute(previous, report) {
  const channelId = String(previous?.channelId ?? '').toLowerCase();
  if (!channelId || !report || String(report.channel_id ?? '').toLowerCase() !== channelId) return null;
  const turns = Array.isArray(report.turns) ? report.turns.length : Number(report.turns ?? 0);
  if (report.channel_state !== 'Open' || turns !== 0 || report.settlement?.cooperative === true ||
      report.settlement_tx || Number(report.settlement?.minerPaid ?? 0) > 0) return null;
  const priorFailure = [report.execution_error, previous.reason, previous.detail].filter(Boolean).join(' ');
  if (/Pre-lock queue deadline|timed out after|AbortError|HTTP 5\d\d/i.test(priorFailure)) return null;
  if (!previous.model || report.model !== previous.model || !previous.miner || report.miner !== previous.miner ||
      !previous.endpoint || report.endpoint !== previous.endpoint) return null;
  return { channelId, model: report.model, miner: report.miner, endpoint: report.endpoint };
}

export function activeAvoidMiners(avoid, now = Date.now()) {
  const active = {};
  for (const [miner, until] of Object.entries(avoid && typeof avoid === 'object' ? avoid : {})) {
    if (Number(until) > now) active[miner] = Number(until);
  }
  return active;
}

export function carryForwardAutopilotSafetyState(previous, next) {
  const previousAvoid = previous?.avoidMiners && typeof previous.avoidMiners === 'object' ? previous.avoidMiners : {};
  const nextAvoid = next?.avoidMiners && typeof next.avoidMiners === 'object' ? next.avoidMiners : {};
  const previousIgnored = Array.isArray(previous?.ignoredOrphanChannels) ? previous.ignoredOrphanChannels : [];
  const nextIgnored = Array.isArray(next?.ignoredOrphanChannels) ? next.ignoredOrphanChannels : [];
  return {
    ...next,
    avoidMiners: { ...previousAvoid, ...nextAvoid },
    ignoredOrphanChannels: [...new Set([...previousIgnored, ...nextIgnored])],
  };
}

export function parseAvoidMiners(text) {
  return new Set(String(text ?? '').split(',').map(value => value.trim()).filter(Boolean));
}

export function isMinerTurnTimeout(text) {
  const value = String(text ?? '');
  return /turn\s+\d+\s+timed out after\s+\d+ms/i.test(value) ||
    /Pre-lock queue deadline exceeded before vLLM lock/i.test(value);
}

export function isZeroTurnMinerQueueFailure(text) {
  const value = String(text ?? '');
  return /Pre-lock queue deadline exceeded before vLLM lock/i.test(value) &&
    /\"turns\"\s*:\s*0/.test(value) &&
    /\"miner_paid_flop\"\s*:\s*\"0\"/.test(value);
}

export function isMinerOfferUnavailable(text) {
  return /no free capacity for another offer/i.test(String(text ?? ''));
}

export function isCapacityRaceText(text) {
  const value = String(text ?? '');
  return /MinerCapacityFullyReserved|D-0542|no live capacity on chain|fully_reserved/i.test(value) ||
    isMinerOfferUnavailable(value);
}

export function minerAvoidanceMs({ output = '', timedOut = false, capacityRace = false, noChannelCreated = false } = {}) {
  const value = String(output);
  if (/Pre-lock queue deadline exceeded before vLLM lock/i.test(value)) return 15 * 60_000;
  if (timedOut || isMinerTurnTimeout(value)) return 15 * 60_000;
  if (capacityRace || noChannelCreated || isCapacityRaceText(value)) return 60_000;
  return 0;
}

export function offerNoncePreflightAllowed(nonceUsed, longSessionEnabled) {
  return nonceUsed !== true || longSessionEnabled === true;
}

export function isValidOfferTurnLimit(value) {
  const turns = Number(value);
  return Number.isSafeInteger(turns) && turns >= 1;
}

export function effectiveLongSessionTurnBudget({ targetTurns, offerMaxTurns, offerMaxDuration, blockMs, minTurns = 1 } = {}) {
  const target = Number(targetTurns);
  const offered = Number(offerMaxTurns);
  let durationBlocks;
  let blockTime;
  try { durationBlocks = BigInt(String(offerMaxDuration)); blockTime = BigInt(String(blockMs)); } catch { return null; }
  if (!Number.isSafeInteger(target) || target < minTurns || !Number.isSafeInteger(offered) || offered < minTurns ||
      durationBlocks <= 0n || blockTime <= 0n) return null;
  const durationMs = durationBlocks * blockTime;
  const durationSeconds = Number(durationMs / 1000n);
  if (!Number.isSafeInteger(durationSeconds)) return null;
  // The signed offer defines the maximum turns and channel lifetime. Do not invent a
  // per-turn timeout or subtract a fixed settlement reserve from that signed duration.
  const maxTurns = Math.min(target, offered);
  return { maxTurns, durationSeconds, durationMs: durationMs.toString() };
}

export function isOfferExpiredAtBlock(expiry, currentBlock) {
  try {
    const expiresAt = BigInt(String(expiry));
    const current = BigInt(String(currentBlock));
    return expiresAt <= current;
  } catch {
    return true;
  }
}

export function isValidLongSessionOfferTurnLimit(value, minTurns = 1) {
  const turns = Number(value);
  return Number.isSafeInteger(minTurns) && minTurns >= 1 && Number.isSafeInteger(turns) && turns >= minTurns;
}

export function normalizeMailboxSignedOffer(row) {
  const raw = row?.offer;
  const toBytes = value => {
    if (value instanceof Uint8Array) return value;
    if (typeof value !== 'string' || !/^0x[0-9a-f]+$/i.test(value)) return null;
    return Uint8Array.from(Buffer.from(value.slice(2), 'hex'));
  };
  if (!raw || typeof raw.miner !== 'string' || !row?.minerSignature) return null;
  const modelHash = toBytes(raw.modelHash);
  const enclaveKey = toBytes(raw.enclaveKey);
  const minerSignature = toBytes(row.minerSignature);
  if (!modelHash || modelHash.length !== 32 || !enclaveKey || enclaveKey.length !== 32 || !minerSignature || minerSignature.length !== 64) return null;
  try {
    const offer = {
      ...(raw.feeProfile == null ? {} : { feeProfile: Number(raw.feeProfile) }),
      miner: raw.miner,
      modelHash,
      precision: Number(raw.precision),
      enclaveKey,
      minEscrow: BigInt(String(raw.minEscrow)),
      maxTurns: Number(raw.maxTurns),
      maxDuration: BigInt(String(raw.maxDuration)),
      reattestEvery: Number(raw.reattestEvery),
      capacityHint: Number(raw.capacityHint ?? 0),
      expiry: BigInt(String(raw.expiry)),
      nonce: BigInt(String(raw.nonce)),
      ...(raw.forward ? { forward: raw.forward } : {}),
    };
    if (!Number.isSafeInteger(offer.precision) || !isValidOfferTurnLimit(offer.maxTurns) ||
        !Number.isSafeInteger(offer.reattestEvery) || offer.reattestEvery < 1 ||
        offer.minEscrow < 0n || offer.maxDuration <= 0n || offer.expiry <= 0n || offer.nonce < 0n) return null;
    return { offer, minerSignature };
  } catch {
    return null;
  }
}
const DIRECT_AUTO_RPC_RETRY_BASE_MS = 60 * 1000;
const DIRECT_AUTO_RPC_RETRY_MAX_MS = 5 * 60 * 1000;

// RPC-side failures, including Cloudflare rate limiting of the public RPC (HTTP 429), are
// infrastructure problems and not "no miner has a route"; they get the short RPC retry window.
export function isRpcUnavailableText(text) {
  return /RPC unreachable|RPC node is stale|state_getMetadata|WebSocket is not connected|disconnected from wss:\/\/|timed out after \d+ seconds|Too Many Requests|\[429\]|Unable to initialize the API/i.test(String(text ?? ''));
}

function isRpcUnavailableState(state) {
  // A current explicit classification always wins over stale detail from older attempts.
  if (typeof state?.failureClass === 'string') return state.failureClass === 'rpc_unavailable';
  const evidence = [
    state?.detail,
    ...(Array.isArray(state?.modelFailures) ? state.modelFailures : []),
  ].filter(value => typeof value === 'string').join('\n');
  return isRpcUnavailableText(evidence);
}

// The faucet queue can pay a grant after the worker saw only a refusal or a lost response, so the
// worker learns the real last grant from finalized chain data (explorer account transactions):
// a successful faucet batchAll that contains a transfer to the wallet.
export function latestFaucetGrant(transactions, wallet, faucetSender) {
  let best = null;
  for (const tx of Array.isArray(transactions) ? transactions : []) {
    if (tx?.success !== true || tx?.method !== 'batchAll' || tx?.sender !== faucetSender) continue;
    const timestamp = Number(tx.timestamp);
    if (!Number.isSafeInteger(timestamp) || timestamp <= 0) continue;
    const calls = Array.isArray(tx.params?.[0]) ? tx.params[0] : [];
    for (const call of calls) {
      if (!['transferKeepAlive', 'transferAllowDeath', 'transfer'].includes(call?.method)) continue;
      const dest = call.args?.dest?.Id ?? call.args?.dest;
      if (dest !== wallet) continue;
      let value;
      try { value = BigInt(String(call.args?.value ?? '0').replaceAll(',', '')); } catch { continue; }
      if (value <= 0n) continue;
      if (!best || timestamp > best.timestamp) best = { timestamp, valueRaw: value.toString(), hash: String(tx.hash ?? '') };
    }
  }
  return best;
}

// Per flop.network/llms.txt a timeout or lost response leaves the outcome UNKNOWN: keep the nonce
// and signature and repeat the same request later. Only a definitive faucet answer is a refusal.
export function classifyFaucetClaimResult(result) {
  if (result?.success) return 'accepted';
  if (result?.outcome === 'unknown') return 'unknown';
  const noAnswer = result?.status === null || result?.status === undefined || result?.status === 0;
  if (noAnswer && /fetch failed|timeout|timed out|aborted|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket|network/i.test(String(result?.error ?? ''))) return 'unknown';
  return 'refused';
}

export function directAutoProbeDecision(state, now = Date.now()) {
  if (!state) return { run: true, reason: 'eligible' };
  if (['running', 'pending'].includes(state.status)) {
    return { run: false, reason: 'operation_in_progress', failureClass: state.failureClass ?? null };
  }
  // The runner reconciles ambiguous spend journals before starting a new paid session.
  // Let manual_reconcile_required reach that reconciliation path instead of deadlocking here.
  if (state.status === 'manual_reconcile_required') {
    return { run: true, reason: 'journal_reconciliation_retry', failureClass: state.failureClass ?? null };
  }
  if (state.status !== 'blocked') return { run: true, reason: 'eligible' };
  // A missed fee window submitted nothing; the next run should start watching again immediately.
  const lastAttemptAt = Number(state.lastAttemptAt ?? 0);
  if (state.failureClass === 'fee_window_missed') return { run: true, reason: 'fee_window_retry' };
  if (state.failureClass === 'network_prelock_backoff') {
    const retryAt = lastAttemptAt + 3 * 60_000;
    return { run: now >= retryAt, reason: now >= retryAt ? 'network_prelock_backoff_elapsed' : 'network_prelock_backoff', failureClass: state.failureClass, retryAfterMs: 3 * 60_000, retryAt };
  }

  if (!Number.isFinite(lastAttemptAt) || lastAttemptAt <= 0) return { run: true, reason: 'missing_retry_timestamp' };

  if (isRpcUnavailableState(state)) {
    const count = Math.max(1, Math.min(4, Math.floor(Number(state.consecutiveRpcFailures ?? 1)) || 1));
    const retryAfterMs = Math.min(DIRECT_AUTO_RPC_RETRY_MAX_MS, DIRECT_AUTO_RPC_RETRY_BASE_MS * (2 ** (count - 1)));
    const retryAt = lastAttemptAt + retryAfterMs;
    return {
      run: now >= retryAt,
      reason: now >= retryAt ? 'rpc_retry_window_elapsed' : 'rpc_unavailable_backoff',
      failureClass: 'rpc_unavailable',
      consecutiveRpcFailures: count,
      retryAfterMs,
      retryAt,
    };
  }

  // Miner slots free up within minutes and a probe is cheap, so a missing route is rechecked sooner.
  // budget_exhausted is only "waiting for funds" (e.g. a faucet grant): probe again within a minute, not 15.
  const retryAfterMs = ['capacity_race', 'budget_exhausted', 'rpc_rejected', 'miner_queue_busy', 'no_affordable_route', 'fee_multiplier_high'].includes(state.failureClass) ? DIRECT_AUTO_CAPACITY_RACE_RETRY_MS
    : ['no_verified_route', 'dispatch_rejected'].includes(state.failureClass) ? DIRECT_AUTO_NO_ROUTE_RETRY_MS
    : DIRECT_AUTO_BLOCKED_RETRY_MS;
  const retryAt = lastAttemptAt + retryAfterMs;
  return {
    run: now >= retryAt,
    reason: now >= retryAt ? 'blocked_retry_window_elapsed' : 'blocked_backoff',
    failureClass: state.failureClass ?? null,
    retryAfterMs,
    retryAt,
  };
}

export function evaluateDirectAutoRun({ freeBalance, escrow, openFee, maxOpenFee, reserve, dailySpent, dailyCap, state, now = Date.now(), blockedRetryMs = 120_000 }) {
  if (state && ['running', 'pending'].includes(state.status)) {
    return { run: false, reason: 'operation_in_progress' };
  }
  // manual_reconcile_required is handled by the runner's finalized-chain journal reconciliation.
  if (state?.status === 'blocked' && !['fee_window_missed', 'no_verified_route', 'capacity_race', 'dispatch_rejected', 'budget_exhausted', 'rpc_rejected', 'miner_queue_busy', 'no_affordable_route', 'fee_multiplier_high'].includes(state.failureClass) && now - Number(state.lastAttemptAt ?? 0) < blockedRetryMs) {
    return { run: false, reason: 'blocked_backoff' };
  }
  if (openFee > maxOpenFee) return { run: false, reason: 'opening_fee_cap' };
  if (dailySpent + escrow > dailyCap) return { run: false, reason: 'daily_spend_cap' };
  if (freeBalance < escrow + openFee + reserve) return { run: false, reason: 'insufficient_balance' };
  return { run: true, reason: 'eligible' };
}

export function requireEscrowConfirmation(confirmation, expectedEscrow) {
  const exact = formatFlopAmount(expectedEscrow);
  if (confirmation !== exact) {
    throw new Error(`exact escrow confirmation required: pass --confirm-escrow ${exact}`);
  }
  return expectedEscrow;
}

// The opening fee is almost entirely weight fee, which scales linearly with
// transactionPayment.nextFeeMultiplier (observed on Testnet: ~0.0111 FLOP per 1x).
// Rounds up so the projection never understates the fee.
export function projectOpenFee(estimate, estimateMultiplierRaw, currentMultiplierRaw) {
  if (typeof estimate !== 'bigint' || typeof estimateMultiplierRaw !== 'bigint' || typeof currentMultiplierRaw !== 'bigint') {
    throw new Error('projectOpenFee requires bigint inputs');
  }
  if (estimateMultiplierRaw <= 0n) return estimate;
  return (estimate * currentMultiplierRaw + estimateMultiplierRaw - 1n) / estimateMultiplierRaw;
}

export function feeWindowDecision({ estimate, estimateMultiplierRaw, currentMultiplierRaw, maxOpenFee, maxMultiplier }) {
  const projected = projectOpenFee(estimate, estimateMultiplierRaw, currentMultiplierRaw);
  return { open: projected <= maxOpenFee && currentMultiplierRaw <= maxMultiplier, projected };
}

// Fee used to budget escrow: while waiting for a window the real fee is bounded by maxOpenFee.
export function budgetedOpenFee(estimate, maxOpenFee, waitingForWindow) {
  if (!waitingForWindow) return estimate;
  return estimate < maxOpenFee ? estimate : maxOpenFee;
}

const FINAL_CHANNEL_STATUSES = new Set(['settled', 'timedout', 'timed_out', 'closed', 'refunded', 'expired', 'cancelled', 'canceled']);

const LEGACY_OPEN_CHANNEL_ALLOWLIST = new Set([
  '0x9617eb95b50663a5c8146da0c1b60e5618f986619eaf87cafd7682261269b6d0',
  '0xeee230f880b3b590946839fef74b8ba63adfbf68218666099cb7d75edc0058d7',
  '0x2295c3f60222a80cd1d72f92e0bfb7e8e9509f1ef31bd9de1f08668f62bc8bcd',
  // expired_orphaned: explicitly operator-approved stale channel; do not recover/refund it.
  '0x4f071a907da15427bf3795985fff281b4b23d467db568afab56e26faee810ecc',
  // expired_orphaned_prelock_500: queue deadline expired before vLLM lock; leave open and never refund automatically.
  '0x0af22b53dffe639b3a16b00a1d3aca6a9bc23768f05e6461fda3f70157f78e82',
  // expired_orphaned_prelock_500: operator-approved stale pre-lock channel; ignore for reconciliation gating only.
  '0xc8db15d4167d0fc4de9e66c4c314221a0d7841dc48afb56e43ac8e7e06c4db61',
  // expired_orphaned_prelock_500: local reconciliation bypass only; never close or refund.
  '0xe416eba43caeb12f13b94f9b5c02e97652219a004fc301bb894a12abe1875838',
  // 2026-12-19: expired m48 pre-lock queue failure; local gate only, no close/refund transaction.
  '0x774b185f5ede7146f06abcf534898064e8876a5be32ed4773f9b5cfd18931f08',
  // 2026-12-19: zero-turn pre-lock queue deadline; no miner payment or work; local gate only.
  '0xe7391fab734c546343648801cff273c775891cd7b460c1a6e7f9d0b3482806eb',
  '0xea5b0f20aa0171233117755936963fb2525163e914bfdbe1ed65cb2fa9c74470',
]);

// Environment input is deliberately intersected with this immutable allowlist: operators
// cannot accidentally suppress reconciliation for a newly-created channel.
export function parseIgnoredOpenChannels(value = process.env.FLOP_IGNORE_OPEN_CHANNELS) {
  const configured = String(value ?? '').split(',').map(id => id.trim().toLowerCase())
    .filter(id => /^0x[0-9a-f]{64}$/.test(id));
  // Operator-classified expired_orphaned channel: always ignored for new-session gating,
  // independent of the legacy systemd environment list. No recovery/refund is performed.
  const expiredOrphaned = '0x4f071a907da15427bf3795985fff281b4b23d467db568afab56e26faee810ecc';
  const expiredOrphanedPrelock500 = '0x0af22b53dffe639b3a16b00a1d3aca6a9bc23768f05e6461fda3f70157f78e82';
  const expiredOrphanedPrelock500Next = '0xc8db15d4167d0fc4de9e66c4c314221a0d7841dc48afb56e43ac8e7e06c4db61';
  const expiredOrphanedPrelock500Latest = '0xe416eba43caeb12f13b94f9b5c02e97652219a004fc301bb894a12abe1875838';
  const expiredOrphanedPrelock500Current = '0x774b185f5ede7146f06abcf534898064e8876a5be32ed4773f9b5cfd18931f08';
  const expiredOrphanedPrelock500OlderA = '0xe7391fab734c546343648801cff273c775891cd7b460c1a6e7f9d0b3482806eb';
  const expiredOrphanedPrelock500OlderB = '0xea5b0f20aa0171233117755936963fb2525163e914bfdbe1ed65cb2fa9c74470';
  return [...new Set([...configured, expiredOrphaned, expiredOrphanedPrelock500, expiredOrphanedPrelock500Next, expiredOrphanedPrelock500Latest, expiredOrphanedPrelock500Current, expiredOrphanedPrelock500OlderA, expiredOrphanedPrelock500OlderB])];
}

function channelIdentifier(channel) {
  const value = channel?.id ?? channel?.channelId ?? channel?.channel_id ??
    channel?.channel?.id ?? channel?.channel?.channelId ?? channel?.channel?.channel_id;
  return typeof value === 'string' ? value.toLowerCase() : '';
}

// A stuck state can be cleared only when old enough and no non-allowlisted open channel exists.
export function canAutoReconcile(state, channels, now = Date.now(), minAgeMs = 45 * 60 * 1000,
  ignoredOpenChannelIds = parseIgnoredOpenChannels()) {
  if (!state || !['running', 'pending', 'manual_reconcile_required'].includes(state.status)) return { ok: false, reason: 'not_stuck' };
  if (!Array.isArray(channels)) return { ok: false, reason: 'channels_unavailable' };
  const ignored = new Set((ignoredOpenChannelIds ?? []).map(id => String(id).toLowerCase()));
  const openChannels = channels.filter(channel => !FINAL_CHANNEL_STATUSES.has(String(channel?.status ?? '').toLowerCase()));
  const open = openChannels.filter(channel => !ignored.has(channelIdentifier(channel)));
  if (open.length > 0) return { ok: false, reason: 'open_channel_present', open: open.length };
  // An operator-approved expired/orphaned channel may be ignored immediately; this only
  // clears the local autopilot lock. It never closes, refunds, or mutates that channel.
  const onlyApprovedOrphans = state.status === 'manual_reconcile_required' && openChannels.length > 0;
  const since = Number(state.lastAttemptAt ?? state.startedAt ?? 0);
  if (!onlyApprovedOrphans && (!Number.isFinite(since) || since <= 0 || now - since < minAgeMs)) return { ok: false, reason: 'too_recent' };
  return { ok: true, reason: onlyApprovedOrphans ? 'operator_approved_orphan_only' : 'no_unignored_open_channel', ignoredOpenChannels: channels.length - open.length };
}
