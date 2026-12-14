const FLOP_DECIMALS = 18n;
const FLOP_SCALE = 10n ** FLOP_DECIMALS;

export function parseFlopAmount(value) {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)(?:\.([0-9]{1,18}))?$/.test(value)) {
    throw new Error('FLOP amount must be a plain decimal with at most 18 fractional digits');
  }
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole) * FLOP_SCALE + BigInt((fraction + '0'.repeat(18)).slice(0, 18));
}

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
    return now - lastAttemptAt >= retryMs ? 'claim' : 'wait';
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
  return channelState === 'Closed' && settlement?.cooperative === true &&
    typeof settlement.txHash === 'string' && /^0x[0-9a-f]{64}$/i.test(settlement.txHash);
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
  if (fraud > 0 || disputes > 0) return -10;
  if (sample === 0) return -0.5;
  const p = settled / sample;
  const z = 1.96;
  const z2 = z * z;
  const lower = (p + z2 / (2 * sample) - z * Math.sqrt((p * (1 - p) + z2 / (4 * sample)) / sample)) / (1 + z2 / sample);
  const failedOpenRate = failedOpens / Math.max(1, settled + failedOpens);
  return lower - 0.05 * failedOpenRate;
}

export function effectiveOfferEscrow(row) {
  const offerMin = BigInt(row.offer.minEscrow);
  const directoryMin = row.minEscrowFlop == null ? 0n : parseFlopAmount(String(row.minEscrowFlop));
  const recommended = row.recommendedEscrowFlop == null ? 0n : parseFlopAmount(String(row.recommendedEscrowFlop));
  return [offerMin, directoryMin, recommended].reduce((max, value) => value > max ? value : max, 0n);
}

// Primary mailbox rows take precedence for a given signed offer. FLOPMesh may
// discover additional candidates, but its listing is never authoritative for signatures.
export function mergeOfferDiscoverySources(primaryRows, fallbackRows) {
  const merged = [];
  const seen = new Set();
  for (const [source, rows] of [['primary', primaryRows], ['fallback', fallbackRows]]) {
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      const miner = String(row?.offer?.miner ?? '').toLowerCase();
      const nonce = String(row?.offer?.nonce ?? '');
      const key = miner && nonce ? miner + ':' + nonce : null;
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      merged.push({ ...row, discoverySource: row.discoverySource ?? source });
    }
  }
  return merged;
}

// Reuse a mirror's live endpoint advertisement, but replace its offer and
// signature with the matching official mailbox row before any SDK verification.
export function attachFallbackEndpointsToPrimaryOffers(primaryOfferRows, fallbackRows, modelSlug, modelHash) {
  if (!Array.isArray(primaryOfferRows) || !Array.isArray(fallbackRows)) return [];
  const expectedHash = String(modelHash).toLowerCase();
  const routes = new Map();
  for (const route of fallbackRows) {
    const offer = route?.offer;
    const miner = String(offer?.miner ?? '');
    if (!miner || String(offer.modelHash ?? '').toLowerCase() !== expectedHash ||
        route.routable !== true || route.capacity_fits !== true ||
        Number(route.capacity_free_slots ?? 0) <= 0 ||
        typeof route.endpoint !== 'string' || !route.endpoint.startsWith('https://')) continue;
    const current = routes.get(miner);
    if (!current || Number(route.capacity_free_slots) > Number(current.capacity_free_slots)) routes.set(miner, route);
  }
  return primaryOfferRows.flatMap(row => {
    const offer = row?.offer;
    if (!offer || String(offer.modelHash ?? '').toLowerCase() !== expectedHash) return [];
    const route = routes.get(String(offer.miner ?? ''));
    if (!route) return [];
    return [{
      ...row,
      endpoint: route.endpoint,
      model_slug: modelSlug,
      routable: true,
      capacity_fits: true,
      capacity_free_slots: Number(route.capacity_free_slots),
      minEscrowFlop: route.minEscrowFlop ?? null,
      recommendedEscrowFlop: route.recommendedEscrowFlop ?? null,
      discoverySource: 'fallback_endpoint',
    }];
  });
}

// Signed offer verification must use the official mailbox. Some mirrors do
// not implement the SDK's miner-filtered /api/session-offers query correctly.
export function offerVerificationIndexer(_candidateIndexerUrl, authoritativeIndexerUrl) {
  if (typeof authoritativeIndexerUrl !== 'string' || !authoritativeIndexerUrl.trim()) {
    throw new Error('authoritative signed-offer verification indexer is required');
  }
  return authoritativeIndexerUrl;
}

export function mergeMailboxOffersWithEndpointAds(offers, endpointAds, modelSlug, modelHash) {
  if (!Array.isArray(offers) || !Array.isArray(endpointAds)) return [];
  const expectedHash = String(modelHash).toLowerCase();
  const adsByMiner = new Map(endpointAds
    .filter(ad => String(ad?.modelHash ?? '').toLowerCase() === expectedHash)
    .map(ad => [ad.miner, ad]));
  return offers.flatMap(row => {
    const offer = row?.offer;
    const ad = adsByMiner.get(offer?.miner);
    if (!offer || String(offer.modelHash ?? '').toLowerCase() !== expectedHash || !ad ||
        ad.ready !== true || ad.gasPaused === true || ad.capacity_fits === false ||
        Number(ad.capacity_free_slots ?? 0) <= 0 ||
        typeof ad.endpoint !== 'string' || !ad.endpoint.startsWith('https://')) return [];
    return [{
      ...row,
      endpoint: ad.endpoint,
      model_slug: modelSlug,
      routable: true,
      capacity_fits: true,
      capacity_free_slots: Number(ad.capacity_free_slots ?? 0),
      minEscrowFlop: ad.minEscrowFlop ?? null,
      recommendedEscrowFlop: ad.recommendedEscrowFlop ?? null,
    }];
  });
}

export function selectRoutableOffers(rows, modelSlug, maxEscrow, minDuration, finalizedBlock, reliabilityByMiner = new Map(), minReliabilityScore = -1) {
  if (!Array.isArray(rows)) return [];
  const reliabilityFor = miner => reliabilityByMiner instanceof Map ? reliabilityByMiner.get(miner) : reliabilityByMiner?.[miner];
  return rows.filter(row => {
    try {
      const offer = row?.offer;
      const stats = reliabilityFor(offer?.miner);
      if (stats && (Number(stats.fraudCount ?? stats.fraudUpheld ?? 0) > 0 || Number(stats.disputeCount ?? stats.disputesOpened ?? 0) > 0)) return false;
      if (minerReliabilityScore(stats) < minReliabilityScore) return false;
      return row.routable === true && row.capacity_fits === true &&
        typeof row.endpoint === 'string' && row.endpoint.startsWith('https://') &&
        row.model_slug === modelSlug &&
        effectiveOfferEscrow(row) <= maxEscrow &&
        BigInt(offer.maxDuration) >= BigInt(minDuration) &&
        BigInt(offer.expiry) > finalizedBlock;
    } catch {
      return false;
    }
  }).sort((a, b) => {
    const reliabilityDelta = minerReliabilityScore(reliabilityFor(b.offer.miner)) - minerReliabilityScore(reliabilityFor(a.offer.miner));
    if (Math.abs(reliabilityDelta) > 1e-9) return reliabilityDelta;
    const escrowDelta = effectiveOfferEscrow(a) - effectiveOfferEscrow(b);
    if (escrowDelta !== 0n) return escrowDelta < 0n ? -1 : 1;
    const slotsDelta = Number(b.capacity_free_slots ?? 0) - Number(a.capacity_free_slots ?? 0);
    if (slotsDelta !== 0) return slotsDelta;
    return Number(b.offer.maxTurns) - Number(a.offer.maxTurns);
  });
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
  return report?.settlement?.cooperative === true &&
    typeof report.settlement.txHash === 'string' && /^0x[0-9a-f]{64}$/i.test(report.settlement.txHash) &&
    typeof report.escrow_flop === 'string';
}

export function effectivePreflightEscrow(selectedOffer) {
  const values = [selectedOffer?.min_escrow_flop, selectedOffer?.endpoint_min_escrow_flop, selectedOffer?.endpoint_recommended_escrow_flop]
    .filter(value => value !== null && value !== undefined)
    .map(value => parseFlopAmount(String(value)));
  if (values.length === 0) throw new Error('preflight did not expose an effective minimum escrow');
  return values.reduce((max, value) => value > max ? value : max, 0n);
}

export function hasSufficientSessionBalance(freeBalance, escrow, openFee) {
  return freeBalance >= escrow + openFee;
}

export function maxAffordableEscrow({ freeBalance, minEscrow, openFee, reserve, dailySpent, dailyCap, maxEscrow }) {
  const balanceLimit = freeBalance - openFee - reserve;
  const dailyLimit = dailyCap - dailySpent;
  const target = [maxEscrow, balanceLimit, dailyLimit].reduce((minimum, value) => value < minimum ? value : minimum);
  return target >= minEscrow ? target : null;
}

export function clampAutopilotEscrowCap(autopilotCap, directSessionCap) {
  if (typeof autopilotCap !== 'bigint' || typeof directSessionCap !== 'bigint' ||
      autopilotCap <= 0n || directSessionCap <= 0n) {
    throw new Error('autopilot and direct-session escrow caps must be positive bigint values');
  }
  return autopilotCap < directSessionCap ? autopilotCap : directSessionCap;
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

// Round a mailbox minExpiry DOWN to a bucket so identical requests share the CDN cache. Rounding down
// only widens the result set; callers must still drop offers with expiry <= finalizedBlock.
export function bucketMinExpiry(minExpiry, bucket = 25n) {
  const value = BigInt(minExpiry);
  const size = BigInt(bucket);
  if (value < 0n || size <= 0n) throw new Error('minExpiry must be >= 0 and bucket > 0');
  return (value / size) * size;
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

export function isDefinitelyPreSubmitFailure(output) {
  // The CLI prints failures as `STOP: PRE_SUBMIT: ...`, so allow that prefix; otherwise a harmless
  // preflight failure was treated as an ambiguous paid operation and froze the autopilot for 45 min.
  return typeof output === 'string' && /(?:^|\n)(?:STOP: )?PRE_SUBMIT:/m.test(output);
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

const DIRECT_AUTO_BLOCKED_RETRY_MS = 15 * 60 * 1000;
const DIRECT_AUTO_NO_ROUTE_RETRY_MS = 5 * 60 * 1000;
const DIRECT_AUTO_CAPACITY_RACE_RETRY_MS = 60 * 1000;

// Miners that just rejected an open (capacity race, dispatch error) are skipped for a while.
export function activeAvoidMiners(avoid, now = Date.now()) {
  const active = {};
  for (const [miner, until] of Object.entries(avoid && typeof avoid === 'object' ? avoid : {})) {
    if (Number(until) > now) active[miner] = Number(until);
  }
  return active;
}

export function parseAvoidMiners(text) {
  return new Set(String(text ?? '').split(',').map(value => value.trim()).filter(Boolean));
}
const DIRECT_AUTO_RPC_RETRY_BASE_MS = 5 * 60 * 1000;
const DIRECT_AUTO_RPC_RETRY_MAX_MS = 15 * 60 * 1000;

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
  if (['running', 'pending', 'manual_reconcile_required'].includes(state.status)) {
    return { run: false, reason: 'manual_reconciliation_required', failureClass: state.failureClass ?? null };
  }
  if (state.status !== 'blocked') return { run: true, reason: 'eligible' };
  // A missed fee window submitted nothing; the next run should start watching again immediately.
  if (state.failureClass === 'fee_window_missed') return { run: true, reason: 'fee_window_retry' };

  const lastAttemptAt = Number(state.lastAttemptAt ?? 0);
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
  const retryAfterMs = ['capacity_race', 'budget_exhausted', 'rpc_rejected'].includes(state.failureClass) ? DIRECT_AUTO_CAPACITY_RACE_RETRY_MS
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

export function evaluateDirectAutoRun({ freeBalance, escrow, openFee, maxOpenFee, reserve, dailySpent, dailyCap, state, now = Date.now(), blockedRetryMs = 900_000 }) {
  if (state && ['running', 'pending', 'manual_reconcile_required'].includes(state.status)) {
    return { run: false, reason: 'manual_reconciliation_required' };
  }
  if (state?.status === 'blocked' && !['fee_window_missed', 'capacity_race', 'dispatch_rejected', 'budget_exhausted', 'rpc_rejected'].includes(state.failureClass) && now - Number(state.lastAttemptAt ?? 0) < blockedRetryMs) {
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

// A stuck running/manual-reconcile state may be cleared automatically only when it is old enough
// and the explorer shows no channel for this wallet that is still open.
export function canAutoReconcile(state, channels, now = Date.now(), minAgeMs = 45 * 60 * 1000) {
  if (!state || !['running', 'pending', 'manual_reconcile_required'].includes(state.status)) return { ok: false, reason: 'not_stuck' };
  const since = Number(state.lastAttemptAt ?? state.startedAt ?? 0);
  if (!Number.isFinite(since) || since <= 0 || now - since < minAgeMs) return { ok: false, reason: 'too_recent' };
  if (!Array.isArray(channels)) return { ok: false, reason: 'channels_unavailable' };
  const open = channels.filter(channel => !FINAL_CHANNEL_STATUSES.has(String(channel?.status ?? '').toLowerCase()));
  if (open.length > 0) return { ok: false, reason: 'open_channel_present', open: open.length };
  return { ok: true, reason: 'no_open_channel' };
}
