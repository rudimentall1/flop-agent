import fs from 'node:fs';
import { rpcEndpointCandidates, connectWithRpcFailover } from './rpc-failover.mjs';
import { recordPrelockTurnFailure, recordSuccessfulTurn, readMinerQuarantine, writeMinerQuarantine } from './miner-pool.mjs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  assessMinerCapacity,
  formatFlopAmount,
  isFeeMultiplierSafe,
  isRetryableIndexerError,
  parseFlopAmount,
  settlementIsConfirmed,
  isSupportedAssuranceTier,
  settledInferenceSpendRaw,
  normalizeMailboxSignedOffer,
  parseIgnoredOpenChannels,
} from './direct-testnet-guard.mjs';
import { estimateWorstCaseTurnGn, loadVerifiedModelMeter, remainingSessionBudget, budgetLimitForJournaledSdk } from './long-session-metering.mjs';
import { assertDecodePolicyUnchanged, getCachedTemperature, parseDecodePolicy400, parseTemperatureHints, setCachedTemperature } from './adaptive-temperature.mjs';
import { assertPaidPreflight, estimateSettlementFee, paidGuardConfig, reconcileMinimumEscrow } from './paid-preflight-guard.mjs';

const GENESIS = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
const VOUCHER_ASSET = '0x9eeb574d95c5fec6786b691f65a4b78ca519c5241883113a15418f44f7f076ee';
const FLOPMESH_INDEXER = process.env.FLOP_FALLBACK_INDEXER_URL ?? 'https://flopmesh.com';

export const LONG_SESSION_MAX_LOCK_BLOCKS = 3600n;
export const LONG_SESSION_MIN_OFFER_WINDOW_SECONDS = 270; // minimum three-turn workflow at the configured 90-second turn timeout
export const LONG_SESSION_TARGET_TURNS = 1024;
export const LONG_SESSION_TURN_TIMEOUT_SECONDS = 90;

const LONG_SESSION_PHASES = [
  'Extract the deliverable, success criteria, constraints, assumptions and unresolved questions. Produce a concrete work plan.',
  'Turn the plan into explicit requirements and acceptance criteria. Separate facts, assumptions and items requiring verification.',
  'Design the end-to-end architecture and explain the responsibilities and boundaries of each component.',
  'Specify the data model, message formats, state transitions and interfaces needed to implement the design.',
  'Detail the request-routing algorithm, candidate filtering, ranking and deterministic route selection.',
  'Specify signed-offer validation, miner identity, model identity, enclave proof and replay/nonce protections.',
  'Analyze calibration, capacity reservations, concurrency and how to reject stale or exhausted capacity before spending.',
  'Design the multi-turn execution lifecycle: growing conversation history, idempotency, turn limits and context management.',
  'Build the escrow and fee policy. Distinguish minimum required escrow, per-channel ceiling, top-ups, daily spend and protected reserve.',
  'Analyze miner failures, slow responses, queue contention, endpoint changes and safe failover without double-paying.',
  'Specify cooperative close, finalized settlement verification, miner payment, aggregate G_n and voucher accounting.',
  'Develop security and abuse controls, including prompt injection boundaries, signed evidence, privacy and spending authority.',
  'Create a failure-mode and recovery matrix covering ambiguous transactions, RPC loss, open channels and timeout refunds.',
  'Define measurable tests, load scenarios, acceptance thresholds and evidence required before enabling production spend.',
  'Produce the operational rollout, monitoring, alerts, checkpoints and rollback procedure.',
  'Audit the accumulated design for contradictions, missing cases, unjustified costs and assumptions unsupported by evidence.',
  'Deliver the final integrated solution. Reconcile all prior work, resolve contradictions and state remaining uncertainties explicitly.',
];

export function isDecodeTempError(err) {
  const parsed = parseDecodePolicy400(err);
  if (parsed.isDecodePolicyError) return true;
  const msg = String(err?.message ?? err ?? '').toLowerCase();
  return (
    /temperature.{0,100}(?:conflict|mismatch|invalid|unsupported|not supported)/i.test(msg) ||
    /(?:conflict|mismatch).{0,100}temperature/i.test(msg) ||
    /(?:invalid|unsupported|not supported).{0,80}temperature/i.test(msg) ||
    /decode policy.{0,120}temperature/i.test(msg) ||
    /temperature.{0,120}decode policy/i.test(msg)
  );
}


export function assertLongSessionSupport(sdkModule) {
  const computeChannel = sdkModule?.computeChannel;
  if (typeof computeChannel?.LongSession?.open !== 'function') {
    throw new Error('PRE_SUBMIT: installed SDK does not expose computeChannel.LongSession');
  }
  return computeChannel;
}

export async function captureLockedJournalSnapshot(journal) {
  await journal.acquire();
  try {
    const state = journal.state();
    return { channels: state.channels, entries: state.entries ?? [], requests: state.requests ?? {}, grossDebit: BigInt(state.debited ?? '0'), debit: journal.budgetDebit() };
  } catch (error) {
    await journal.release();
    throw new Error(`PRE_SUBMIT: spend journal lock/read failed before any channel purchase: ${error.message}`);
  }
}

export function mergeOrphanJournalSnapshots(current, previousSnapshots = []) {
  const channelMap = new Map();
  for (const snapshot of [...previousSnapshots, current]) {
    for (const record of snapshot?.channels ?? []) {
      const id = String(record?.channel ?? '').toLowerCase();
      if (id) channelMap.set(id, record);
    }
  }
  const entries = [...previousSnapshots.flatMap(snapshot => snapshot?.entries ?? []), ...(current?.entries ?? [])];
  const requests = Object.assign({}, ...previousSnapshots.map(snapshot => snapshot?.requests ?? {}), current?.requests ?? {});
  return { channels: [...channelMap.values()], entries, requests, debit: current?.debit ?? 0n };
}

export function loadRecentPriorJournalSnapshots(journalRoot, now, owner) {
  if (!fs.existsSync(journalRoot)) return [];
  const currentDate = new Date(now).toISOString().slice(0, 10);
  const cutoff = Date.parse(`${currentDate}T00:00:00.000Z`) - 2 * 86_400_000;
  const snapshots = [];
  for (const dir of fs.readdirSync(journalRoot, { withFileTypes: true })) {
    if (!dir.isDirectory() || !/^\d{4}-\d{2}-\d{2}$/.test(dir.name) || dir.name >= currentDate || Date.parse(`${dir.name}T00:00:00.000Z`) < cutoff) continue;
    const dayDir = path.join(journalRoot, dir.name);
    for (const entry of fs.readdirSync(dayDir, { withFileTypes: true })) {
      if (!entry.isFile() || !/^spend-[a-f0-9]+\.json$/i.test(entry.name)) continue;
      const filename = path.join(dayDir, entry.name);
      try {
        const stat = fs.lstatSync(filename);
        if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o600) continue;
        const saved = JSON.parse(fs.readFileSync(filename, 'utf8'));
        if (saved.version !== 1 || saved.genesis !== GENESIS || saved.owner !== owner || !Array.isArray(saved.channels)) continue;
        snapshots.push({ channels: saved.channels, entries: saved.entries ?? [], requests: saved.requests ?? {}, debit: 0n });
      } catch { /* An unreadable prior-day journal is never trusted for recovery. */ }
    }
  }
  return snapshots;
}

function asHex(value) {
  if (typeof value === 'string') return value.toLowerCase();
  if (value?.toHex) return value.toHex().toLowerCase();
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) return `0x${Buffer.from(value).toString('hex')}`;
  return '';
}

export async function filterUnusedSignedOffers(offers, { runtime, miner, matchesOffer = () => true }) {
  const candidates = Array.isArray(offers) ? offers.filter(item => item?.offer && matchesOffer(item.offer)) : [];
  const unused = [];
  for (const item of candidates) {
    if (item.offer.nonce === undefined || item.offer.nonce === null) continue;
    const used = await runtime.offerNonceUsed(miner, BigInt(String(item.offer.nonce)));
    if (!used) unused.push(item);
  }
  return unused;
}

export function summarizeJournalAccounting(snapshot) {
  const finalizedFees = (snapshot?.entries ?? []).reduce((total, entry) => {
    const proof = entry?.finalizedFee;
    if (!proof) return total;
    return total + BigInt(proof.actualFee ?? '0') + BigInt(proof.retainedDust ?? '0');
  }, 0n);
  return {
    grossDebitFlop: formatFlopAmount(BigInt(snapshot?.grossDebit ?? 0n)),
    netBudgetDebitFlop: formatFlopAmount(BigInt(snapshot?.debit ?? 0n)),
    finalizedNetworkFeesFlop: formatFlopAmount(finalizedFees),
  };
}

export async function openWithOfferNonceRetry({ open, refreshOffers, journal, api, initialEntryHashes = [], maxRetries = 3 }) {
  const knownHashes = new Set(initialEntryHashes.map(value => String(value).toLowerCase()));
  let retries = 0;
  while (true) {
    try {
      return { session: await open(), attempts: retries + 1 };
    } catch (error) {
      const message = String(error?.message ?? error);
      const preSubmitUsedNonce = /miner-signed offer nonce was already used on-chain/i.test(message);
      const noSignedOffer = /runtime has no unconsented open constants to price a bare open|no fresh signed offer|no available signed offer/i.test(message);
      if (!preSubmitUsedNonce && !noSignedOffer && !/OfferNonceUsed/i.test(message)) throw error;
      const snapshot = await captureLockedJournalSnapshot(journal);
      const newEntries = snapshot.entries.filter(entry => {
        const hash = String(entry?.txHash ?? '').toLowerCase();
        return hash && !knownHashes.has(hash);
      });
      const failed = [...newEntries].reverse().find(entry => entry.kind === 'open' && entry.status === 'failed' && /OfferNonceUsed/i.test(String(entry.reason ?? '')));
      if (failed) {
        if (!failed.channel || failed.finalizedFee?.dispatchFailed !== true) {
          throw new Error(`DISPATCH_FAILED: OfferNonceUsed lacks finalized failed-open fee evidence: ${message}`, { cause: error });
        }
        const channel = await api.query.computeChannel.channels(failed.channel);
        if (channel.isSome) throw new Error(`DISPATCH_FAILED: OfferNonceUsed but channel ${failed.channel} exists; refusing duplicate open`, { cause: error });
        knownHashes.add(String(failed.txHash).toLowerCase());
      } else {
        const uncertainOpen = newEntries.some(entry => entry.kind === 'open' && entry.status !== 'failed');
        if ((!preSubmitUsedNonce && !noSignedOffer) || uncertainOpen) {
          throw new Error(`DISPATCH_FAILED: OfferNonceUsed without conclusive pre-submit or finalized failed-open evidence: ${message}`, { cause: error });
        }
      }
      if (retries >= maxRetries) throw new Error(`DISPATCH_FAILED: fresh signed-offer retry limit ${maxRetries} reached after ${retries + 1} open attempts`, { cause: error });
      const freshOffers = await refreshOffers();
      if (!Array.isArray(freshOffers)) throw new Error('PRE_SUBMIT: signed-offer refresh returned an invalid response', { cause: error });
      retries += 1;
    }
  }
}

export async function turnWithOfferNonceRetry({ turn, journal, api, reconcile = null, initialEntryHashes = [], maxRetries = 1, failedOpenAttempts = [] }) {
  const knownHashes = new Set(initialEntryHashes.map(value => String(value).toLowerCase()));
  for (const attempt of failedOpenAttempts) {
    if (attempt.tx_hash) knownHashes.add(String(attempt.tx_hash).toLowerCase());
  }
  let retries = 0;
  while (true) {
    try {
      const result = await turn();
      const snapshot = await captureLockedJournalSnapshot(journal);
      return { result, attempts: retries + 1 };
    } catch (error) {
      const message = String(error?.message ?? error);
      if (!/OfferNonceUsed/i.test(message)) throw error;
      // The SDK marks a finalized dispatch failure first; fee proof and channel absence are
      // persisted by its read-only reconciler. Do that before deciding whether another open is safe.
      if (typeof reconcile === 'function') {
        try { await reconcile(); }
        catch (reconcileError) {
          throw new Error(`DISPATCH_FAILED: OfferNonceUsed could not be reconciled safely: ${reconcileError.message}`, { cause: error });
        }
      }
      const snapshot = await captureLockedJournalSnapshot(journal);
      const newEntries = snapshot.entries.filter(entry => {
        const hash = String(entry?.txHash ?? '').toLowerCase();
        return hash && !knownHashes.has(hash);
      });
      const failed = [...newEntries].reverse().find(entry => entry.kind === 'open'
        && entry.status === 'failed' && /OfferNonceUsed/i.test(String(entry.reason ?? '')));
      if (!failed?.channel || failed.finalizedFee?.dispatchFailed !== true) {
        throw new Error(`DISPATCH_FAILED: OfferNonceUsed without finalized failed-open journal evidence: ${message}`, { cause: error });
      }
      const channel = await api.query.computeChannel.channels(failed.channel);
      if (channel.isSome) {
        throw new Error(`DISPATCH_FAILED: OfferNonceUsed but channel ${failed.channel} exists; manual reconciliation required`, { cause: error });
      }
      const failedHash = String(failed.txHash ?? '').toLowerCase();
      if (failedHash) knownHashes.add(failedHash);
      failedOpenAttempts.push({
        channel_id: failed.channel,
        tx_hash: failed.txHash ?? null,
        fee_flop: formatFlopAmount(BigInt(failed.finalizedFee.actualFee ?? '0')),
        reason: String(failed.reason),
      });
      if (retries >= maxRetries) {
        throw new Error(`SAFE_DISPATCH_FAILED: miner offer nonce was consumed again after ${retries + 1} turn attempts; every failed open was finalized and no channel was created`, { cause: error });
      }
      retries += 1;
    }
  }
}

export function matchesVerifiedOfferIdentity(offer, state, { minTurns = 3 } = {}) {
  const identity = state?.identity;
  if (!offer || !identity || !state?.miner) return false;
  const minerMatches = typeof offer.miner === 'string'
    ? offer.miner === state.miner
    : asHex(offer.miner) === asHex(state.pair?.publicKey);
  const modelHash = offer.model_hash ?? offer.modelHash;
  const enclaveKey = offer.enclave_key ?? offer.enclaveKey;
  const turns = Number(offer.maxTurns ?? offer.sla?.max_turns ?? offer.sla?.maxTurns ?? 0);
  const measuredRoot = identity.measuredRoot;
  const decodePolicyHash = identity.decodePolicyHash;
  return Boolean(measuredRoot && decodePolicyHash)
    && state.report?.endpoint_proof_v2 === 'VERIFIED'
    && state.report?.live_session_offer_probe === 'HTTP 200'
    && state.report?.selected_offer?.enclave_matches_v2_proof === true
    && minerMatches
    && asHex(modelHash) === asHex(identity.modelHash)
    && Number(offer.precision) === Number(identity.precision)
    && asHex(enclaveKey) === asHex(state.selectedOffer?.offer?.enclaveKey ?? state.selectedOffer?.offer?.enclave_key)
    && Number.isSafeInteger(turns) && turns >= minTurns
    && !offer.forward;
}

export function prefetchedOfferCanBeReused({ signedOffer, state, finalizedBlock, nonceUsed, blockMs, minWindowSeconds = null, maxLockBlocks = LONG_SESSION_MAX_LOCK_BLOCKS, maxEscrow, minTurns = 3 }) {
  const offer = signedOffer?.offer;
  if (!matchesVerifiedOfferIdentity(offer, state, { minTurns }) || nonceUsed === true) return false;
  if (typeof blockMs !== 'bigint' || blockMs <= 0n) return false;
  const requiredWindowSeconds = minWindowSeconds ?? minTurns * LONG_SESSION_TURN_TIMEOUT_SECONDS;
  const minWindowBlocks = (BigInt(requiredWindowSeconds) * 1000n + blockMs - 1n) / blockMs;
  const lockBlocks = BigInt(maxLockBlocks);
  return BigInt(String(offer.maxDuration ?? 0)) >= minWindowBlocks
    && BigInt(String(offer.maxDuration ?? 0)) <= lockBlocks
    && BigInt(String(offer.expiry ?? 0)) > BigInt(finalizedBlock) + 5n
    && BigInt(String(offer.minEscrow ?? offer.min_escrow ?? 0)) <= BigInt(maxEscrow);
}

export function assertOfferOpenMatchesVerifiedRoute({ args, state, minChannelPlanck, maxEscrow, minTurns = 3, turnTimeoutSeconds = LONG_SESSION_TURN_TIMEOUT_SECONDS, blockMs = 1000n }) {
  const [offer, minerSignature, measuredRoot, decodePolicyHash, agentKey, escrowRaw, agentSignature] = args ?? [];
  const pinned = state?.selectedOffer?.offer;
  const identity = state?.identity;
  if (!offer || !pinned || !identity) throw new Error('offer open has no preflight-verified route identity');
  const offerMiner = typeof offer.miner === 'string'
    ? offer.miner === state.miner
    : asHex(offer.miner) === asHex(state.pair?.publicKey);
  if (!offerMiner || !state.miner) throw new Error('offer miner differs from the preflight-verified endpoint');
  const offerModelHash = offer.model_hash ?? offer.modelHash;
  const offerEnclaveKey = offer.enclave_key ?? offer.enclaveKey;
  if (asHex(offerModelHash) !== asHex(identity.modelHash) || asHex(pinned.modelHash) !== asHex(identity.modelHash)) {
    throw new Error('offer model hash differs from the preflight-verified model');
  }
  if (asHex(offerEnclaveKey) !== asHex(pinned.enclaveKey)) throw new Error('offer enclave key differs from the preflight-verified endpoint proof');
  if (asHex(measuredRoot) !== asHex(identity.measuredRoot) || asHex(decodePolicyHash) !== asHex(identity.decodePolicyHash)) {
    throw new Error('offer measured root or decode policy differs from the preflight-verified identity');
  }
  if (Number(offer.precision) !== Number(identity.precision) || Number(pinned.precision) !== Number(identity.precision)) {
    throw new Error('offer precision differs from the preflight-verified model');
  }
  if (state.report?.endpoint_proof_v2 !== 'VERIFIED' || state.report?.live_session_offer_probe !== 'HTTP 200' || state.report?.selected_offer?.enclave_matches_v2_proof !== true) {
    throw new Error('offer open lacks a verified endpoint proof and live signed-offer probe');
  }
  const nonce = String(offer.nonce ?? '');
  if (!/^\d+$/.test(nonce)) throw new Error('miner-signed offer nonce is invalid');
  const sla = offer.sla ?? {};
  if (typeof blockMs !== 'bigint' || blockMs <= 0n) throw new Error('chain block time is invalid');
  const requiredWindowBlocks = (BigInt(minTurns * turnTimeoutSeconds) * 1000n + blockMs - 1n) / blockMs;
  if (Number(sla.max_turns ?? sla.maxTurns ?? 0) < minTurns || !Number.isSafeInteger(Number(sla.max_turns ?? sla.maxTurns)) || BigInt(String(sla.max_duration ?? sla.maxDuration ?? 0)) < requiredWindowBlocks || BigInt(String(sla.max_duration ?? sla.maxDuration ?? 0)) > LONG_SESSION_MAX_LOCK_BLOCKS || Number(sla.reattest_every ?? sla.reattestEvery ?? 0) <= 0) {
    throw new Error(`miner-signed offer SLA cannot support the verified ${minTurns}-turn workflow`);
  }
  if (offer.forward) throw new Error('forward offers are not accepted for this paid inference route');
  if (!minerSignature || asHex(minerSignature).length !== 130 || !agentKey || asHex(agentKey).length !== 66 || !agentSignature || asHex(agentSignature).length !== 130) {
    throw new Error('offer acceptance signatures or agent session key are invalid');
  }
  const escrow = BigInt(String(escrowRaw));
  const signedMinEscrow = offer.minEscrow ?? offer.min_escrow ?? pinned.minEscrow ?? pinned.min_escrow;
  const escrowFloor = reconcileMinimumEscrow(state.catalogMinEscrowFlop, signedMinEscrow);
  if (escrow < escrowFloor.requiredRaw) throw new Error(`fresh signed offer minimum ${escrowFloor.signedRaw} and catalog minimum ${escrowFloor.catalogRaw} exceed the requested escrow ${escrow}`);
  if (escrow < minChannelPlanck || escrow > maxEscrow) throw new Error('offer opening escrow is outside the verified cap');
  return { escrow, nonce, enclaveKey: asHex(offerEnclaveKey), signedMinEscrow: escrowFloor.signedRaw };
}

export function assertBareOpenMatchesVerifiedRoute({ args, state, minChannelPlanck, maxEscrow, minTurns = 3, turnTimeoutSeconds = LONG_SESSION_TURN_TIMEOUT_SECONDS, blockMs = 1000n }) {
  const [miner, modelHash, measuredRoot, decodePolicyHash, precision, enclaveKey, agentKey, sla, escrowRaw, nonce] = args ?? [];
  const offer = state?.selectedOffer?.offer;
  const identity = state?.identity;
  if (!offer || !identity || !state?.report?.selected_offer) {
    throw new Error('bare open has no preflight-verified route identity');
  }
  const offerMinerMatches = typeof offer.miner === 'string'
    ? offer.miner === state.miner
    : asHex(offer.miner) === asHex(state.pair?.publicKey);
  if (String(miner) !== state.miner || !offerMinerMatches) {
    throw new Error('bare open miner differs from the preflight-verified endpoint');
  }
  for (const [label, actual, expected] of [
    ['model hash', modelHash, identity.modelHash],
    ['measured root', measuredRoot, identity.measuredRoot],
    ['decode policy hash', decodePolicyHash, identity.decodePolicyHash],
    ['signed offer model hash', offer.modelHash, identity.modelHash],
    ['enclave key', enclaveKey, offer.enclaveKey],
  ]) {
    if (!expected || asHex(actual) !== asHex(expected)) throw new Error(`bare open ${label} differs from the preflight-verified identity`);
  }
  if (Number(precision) !== Number(identity.precision) || Number(offer.precision) !== Number(identity.precision)) {
    throw new Error('bare open precision differs from the preflight-verified model');
  }
  if (state.report?.endpoint_proof_v2 !== 'VERIFIED' || state.report?.live_session_offer_probe !== 'HTTP 200' || state.report?.selected_offer?.enclave_matches_v2_proof !== true) {
    throw new Error('bare open lacks a verified endpoint proof and live signed-offer probe');
  }
  if (!agentKey || asHex(agentKey).length !== 66) throw new Error('bare open agent session key is invalid');
  const maxTurns = Number(sla?.max_turns ?? sla?.maxTurns ?? 0);
  const maxDuration = BigInt(String(sla?.max_duration ?? sla?.maxDuration ?? 0));
  const reattestEvery = Number(sla?.reattest_every ?? sla?.reattestEvery ?? 0);
  if (typeof blockMs !== 'bigint' || blockMs <= 0n) throw new Error('chain block time is invalid');
  const requiredWindowBlocks = (BigInt(minTurns * turnTimeoutSeconds) * 1000n + blockMs - 1n) / blockMs;
  if (maxTurns < minTurns || maxDuration < requiredWindowBlocks || maxDuration > LONG_SESSION_MAX_LOCK_BLOCKS || reattestEvery !== 1) throw new Error(`bare open SLA does not match the verified ${minTurns}-turn/${requiredWindowBlocks}-block minimum offer window`);
  const escrow = BigInt(String(escrowRaw));
  if (escrow < minChannelPlanck || escrow > maxEscrow) throw new Error('bare open escrow is outside the verified cap');
  if (!/^\d+$/.test(String(nonce))) throw new Error('bare open channel nonce is invalid');
  return { escrow, nonce: String(nonce), enclaveKey: asHex(enclaveKey), signedMinEscrow: BigInt(String(offer.minEscrow ?? offer.min_escrow ?? state.signedMinEscrow ?? 0)) };
}

export function buildLongSessionMessages(prompt, priorOutputs, step, maxTurns = LONG_SESSION_TARGET_TURNS) {
  if (typeof prompt !== 'string' || prompt.trim().length === 0) throw new Error('task prompt is required');
  if (!Number.isSafeInteger(maxTurns) || maxTurns < 3 || maxTurns > 1024 ||
      !Array.isArray(priorOutputs) || !Number.isInteger(step) || step < 1 || step > maxTurns || priorOutputs.length !== step - 1) {
    throw new Error('long-session step history or turn plan is invalid');
  }
  if (priorOutputs.some(output => typeof output !== 'string' || output.trim().length === 0)) {
    throw new Error('long-session prior assistant outputs must be non-empty');
  }
  const instructionForTurn = step => {
    const phase = LONG_SESSION_PHASES[step - 1];
    if (phase) return `TURN ${step} OF ${maxTurns} — ${phase} Build directly on the accumulated work. Do not repeat completed deliverables.`;
    return `CONTINUATION TURN ${step} OF ${maxTurns}: Continue the same task using the accumulated assistant history. Identify the highest-value unfinished deliverable or verification, complete it, update prior decisions only when new evidence requires it, and avoid repetition or filler.`;
  };
  const messages = [
    { role: 'system', content: 'You are an execution agent working through one paid multi-turn task. Treat earlier assistant messages as your verified working record. Every turn must add a distinct, useful increment; do not restart, pad, repeat or fabricate research. Preserve concrete facts, decisions and unresolved questions. Do not reveal private reasoning. Mark uncertainty explicitly.' },
    { role: 'user', content: prompt },
    { role: 'user', content: instructionForTurn(1) },
  ];
  for (let index = 0; index < priorOutputs.length; index += 1) {
    messages.push({ role: 'assistant', content: priorOutputs[index] });
    messages.push({ role: 'user', content: instructionForTurn(index + 2) });
  }
  return messages;
}

async function disconnectQuietly(api, timeoutMs = 1500) {
  if (typeof api?.disconnect !== 'function') return;
  let timer;
  await Promise.race([
    Promise.resolve().then(() => api.disconnect()).catch(() => {}),
    new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); }),
  ]);
  if (timer) clearTimeout(timer);
}

export async function refreshLongSessionChainState({
  state, sdkModule, model, computeChannel, u8aToHex,
  loadMeter = loadVerifiedModelMeter,
  readRpc = process.env.FLOP_TESTNET_READ_RPC ?? 'https://testnet.flop.network',
  writeRpc = process.env.FLOP_TESTNET_WRITE_RPC ?? 'wss://testnet.flop.network',
  disconnectTimeoutMs = 1500,
}) {
  if (!state?.api || !state?.pair?.address || !state?.identity?.modelHash || typeof sdkModule?.connectFlopApi !== 'function') {
    throw new Error('LongSession requires a verified preflight state and SDK RPC connector');
  }
  const previousApi = state.api;
  let writeApi;
  let readApi;
  try {
    // Route discovery can take over a minute; the preflight WebSocket may be idle-closed by the RPC load balancer.
    // Reconnect immediately before the first paid-session operation, and use a separate HTTP read connection for the model meter.
    writeApi = await connectWithRpcFailover(sdkModule.connectFlopApi.bind(sdkModule), rpcEndpointCandidates(writeRpc), {
      expectedGenesisHash: GENESIS, timeoutMs: 12_000,
      validate: async candidate => {
        const head = await candidate.rpc.chain.getFinalizedHead();
        const timestamp = Number((await (await candidate.at(head)).query.timestamp.now()).toString());
        if (!Number.isFinite(timestamp) || Date.now() - timestamp > 60_000) throw new Error('RPC finalized head is stale');
      },
    });
    const finalizedHash = await writeApi.rpc.chain.getFinalizedHead();
    const header = await writeApi.rpc.chain.getHeader(finalizedHash);
    const [account, voucherAccount] = await Promise.all([
      writeApi.query.system.account(state.pair.address),
      writeApi.query.assets.account(VOUCHER_ASSET, state.pair.address),
    ]);
    readApi = await sdkModule.connectFlopApi(readRpc, undefined, { expectedGenesisHash: GENESIS });
    const meter = await loadMeter({ model, modelHash: state.identity.modelHash, api: readApi, computeChannel, u8aToHex });
    const finalizedBlock = BigInt(header.number.toString());
    const voucherBalance = voucherAccount.isSome ? BigInt(voucherAccount.unwrap().balance.toString()) : 0n;
    state.api = writeApi;
    state.finalizedBlock = finalizedBlock;
    state.voucherBalance = voucherBalance;
    state.report = {
      ...(state.report ?? {}),
      finalized_block: finalizedBlock.toString(),
      free_balance_flop: formatFlopAmount(BigInt(account.data.free.toString())),
      reserved_balance_flop: formatFlopAmount(BigInt(account.data.reserved.toString())),
      agent_voucher_balance_flop: formatFlopAmount(voucherBalance),
    };
    return { api: writeApi, meter };
  } catch (error) {
    await disconnectQuietly(writeApi, disconnectTimeoutMs);
    throw new Error(`PRE_SUBMIT: fresh Testnet RPC/model-meter verification failed: ${error.message}`, { cause: error });
  } finally {
    await disconnectQuietly(readApi, disconnectTimeoutMs);
    await disconnectQuietly(previousApi, disconnectTimeoutMs);
  }
}

export function longSessionRequestId(taskHash, runId, step) {
  if (!/^[0-9a-f]{64}$/i.test(String(taskHash)) || typeof runId !== 'string' || !/^[0-9a-f-]{36}$/i.test(runId) || !Number.isSafeInteger(step) || step < 1 || step > 1024) {
    throw new Error('LongSession request identity is invalid');
  }
  return `flop-${taskHash}-${runId}-step-${step}`;
}

export function validateLongSessionPlan({ maxTurns = LONG_SESSION_TARGET_TURNS, maxTokens = 512, turnTimeoutSeconds = LONG_SESSION_TURN_TIMEOUT_SECONDS } = {}) {
  if (!Number.isSafeInteger(maxTurns) || maxTurns < 3 || maxTurns > 1024) {
    throw new Error('LongSession maxTurns must be between 3 and 1024');
  }
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 64 || maxTokens > 1024) {
    throw new Error('LongSession maxTokens must be between 64 and 1024');
  }
  if (!Number.isSafeInteger(turnTimeoutSeconds) || turnTimeoutSeconds < 15 || turnTimeoutSeconds > 120) {
    throw new Error('LongSession turn timeout must be 15-120 seconds');
  }
  return { maxTurns, maxTokens, turnTimeoutSeconds };
}

export function aggregateLongSessionSettlements(records, capturedSettlements) {
  const rows = Array.isArray(records) ? records : [];
  const captures = new Map((capturedSettlements ?? []).map(item => [String(item.channelId ?? '').toLowerCase(), item.settled]));
  const used = rows.filter(record => Number(record.turns ?? 0) > 0);
  let minerPaid = 0n;
  let burned = 0n;
  let aggregateGn = 0n;
  const txHashes = [];
  let everyUsedChannelSettled = used.length > 0;
  for (const record of used) {
    const channel = String(record.channel ?? '').toLowerCase();
    const settled = captures.get(channel);
    const txHash = String(settled?.txHash ?? '');
    let paid = 0n;
    let workGn = 0n;
    try {
      paid = BigInt(String(settled?.minerPaid ?? '0'));
      workGn = BigInt(String(settled?.aggregateGn ?? '0'));
    } catch { /* malformed settlement amounts fail closed */ }
    if (record.state !== 'closed' || settled?.cooperative !== true || !/^0x[0-9a-f]{64}$/i.test(txHash) || paid <= 0n || workGn <= 0n) {
      everyUsedChannelSettled = false;
      continue;
    }
    minerPaid += paid;
    burned += BigInt(String(settled.burned ?? '0'));
    aggregateGn += workGn;
    txHashes.push(txHash);
  }
  const allRecordsClosed = rows.length > 0 && rows.every(record => record.state === 'closed');
  return {
    cooperative: allRecordsClosed && everyUsedChannelSettled && txHashes.length === used.length,
    txHash: txHashes.at(-1) ?? null,
    txHashes,
    minerPaid: minerPaid.toString(),
    burned: burned.toString(),
    aggregateGn: aggregateGn.toString(),
    escrow: rows.reduce((sum, record) => sum + BigInt(String(record.escrow ?? '0')), 0n).toString(),
    usedChannels: used.length,
  };
}

function dailyMinerSpend(reportDir, now = Date.now()) {
  if (!fs.existsSync(reportDir)) return 0n;
  let total = 0n;
  for (const name of fs.readdirSync(reportDir)) {
    if (!/^direct-testnet-[0-9]+\.json$/.test(name)) continue;
    try {
      const report = JSON.parse(fs.readFileSync(path.join(reportDir, name), 'utf8'));
      const completed = Date.parse(report.completed_at ?? '');
      if (!Number.isFinite(completed) || completed < now - 86_400_000 || completed > now) continue;
      total += settledInferenceSpendRaw(report);
    } catch { /* incomplete reports do not count as settled spend */ }
  }
  return total;
}

function routeMinimumEscrow(report) {
  const selected = report?.selected_offer ?? {};
  const values = [selected.min_escrow_flop, selected.endpoint_min_escrow_flop, selected.endpoint_recommended_escrow_flop]
    .filter(value => value !== null && value !== undefined && value !== '')
    .map(value => parseFlopAmount(String(value)));
  if (values.length === 0) throw new Error('verified route did not expose a minimum escrow');
  return values.reduce((max, value) => value > max ? value : max, 0n);
}


export function createPreLockQueueAwareFetch(fetchImpl = fetch) {
  return async (input, init) => {
    const response = await fetchImpl(input, init);
    if (response.status !== 500) return response;
    const method = String(init?.method ?? input?.method ?? 'GET').toUpperCase();
    let pathname = '';
    try { pathname = new URL(typeof input === 'string' ? input : input.url).pathname; } catch { return response; }
    if (method !== 'POST' || !pathname.endsWith('/session/turn')) return response;
    const body = await response.clone().text().catch(() => '');
    let payload;
    try { payload = JSON.parse(body); } catch { return response; }
    const reason = String(payload?.error ?? '').trim();
    if (!/^AbortError:\s*Pre-lock queue deadline exceeded before vLLM lock$/i.test(reason)) return response;
    // The miner explicitly refused before acquiring the vLLM lock, so no leaf/receipt exists.
    // Map this one precise worker error to the SDK's documented HTTP-400 pre-serve rejection.
    const headers = new Headers(response.headers);
    headers.delete('content-length');
    headers.delete('content-encoding');
    headers.set('content-type', 'application/json');
    return new Response(body, { status: 400, statusText: 'Bad Request', headers });
  };
}

export function isPreLockQueueRefusal(error) {
  return error?.name === 'MinerTurnRejectedError'
    && Number(error?.status) === 400
    && /Pre-lock queue deadline exceeded before vLLM lock/i.test(String(error?.reason ?? error?.message ?? ''));
}

export async function withPreLockQueueRetries(run, { maxRetries = 2, delayMs = 5_000, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), onRetry = null } = {}) {
  if (typeof run !== 'function') throw new TypeError('pre-lock queue retry requires a turn function');
  let retries = 0;
  while (true) {
    try { return await run(); }
    catch (error) {
      if (!isPreLockQueueRefusal(error) || retries >= maxRetries) throw error;
      retries += 1;
      onRetry?.(retries, error);
      await sleep(delayMs);
    }
  }
}

function captureSettledResponse(fetchImpl, captured, { endpoint, miner, model }) {
  return async (input, init) => {
    const response = await fetchImpl(input, init);
    let url;
    try { url = new URL(typeof input === 'string' ? input : input.url); } catch { return response; }
    if (url.pathname.endsWith('/session/turn')) {
      if (response.status === 500) {
        const detail = (await response.clone().text().catch(() => '')).slice(0, 300);
        if (/Pre-lock queue deadline exceeded before vLLM lock/i.test(detail)) {
          const failure = recordPrelockTurnFailure(readMinerQuarantine(), { endpoint, miner, model, now: Date.now(), detail });
          writeMinerQuarantine(failure.state);
        }
      } else if (response.ok) {
        writeMinerQuarantine(recordSuccessfulTurn(readMinerQuarantine()));
      }
    }
    if (url.pathname.endsWith('/session/close') && response.ok) {
      const body = await response.clone().json().catch(() => null);
      let request = {};
      try { request = JSON.parse(String(init?.body ?? '{}')); } catch { /* no channel id to correlate */ }
      if (body?.settled) captured.push({ channelId: String(body.settled.channelId ?? body.channelId ?? request.channelId ?? '').toLowerCase(), settled: body.settled });
    }
    return response;
  };
}

export function precisionMatches(left, right) {
  const normalize = value => {
    const text = String(value).trim().toUpperCase();
    return text === 'BF16' || text === 'BFLOAT16' ? '2' : text;
  };
  return normalize(left) === normalize(right);
}

export function findReportForChannel(reportDir, channelId) {
  const target = String(channelId).toLowerCase();
  if (!reportDir || !fs.existsSync(reportDir)) return null;
  const names = fs.readdirSync(reportDir).filter(name => /^direct-testnet-[0-9]+\.json$/.test(name));
  names.sort((a, b) => fs.statSync(path.join(reportDir, b)).mtimeMs - fs.statSync(path.join(reportDir, a)).mtimeMs);
  for (const name of names) {
    try {
      const report = JSON.parse(fs.readFileSync(path.join(reportDir, name), 'utf8'));
      if (String(report.channel_id ?? '').toLowerCase() === target) return report;
    } catch { /* malformed report is not adoption evidence */ }
  }
  return null;
}

export async function findOrphanedOpenChannelCandidate({ journalSnapshot, api, state, reportDir, model, maxTurns, expectedChannelId = null, ignoredOpenChannelIds = parseIgnoredOpenChannels() }) {
  const expectedId = String(expectedChannelId ?? '').toLowerCase();
  const ignored = new Set((ignoredOpenChannelIds ?? []).map(value => String(value).toLowerCase()));
  const records = (journalSnapshot.channels ?? []).filter(record =>
    (!expectedId || String(record.channel ?? '').toLowerCase() === expectedId) &&
    !ignored.has(String(record.channel ?? '').toLowerCase()) &&
    record.state === 'orphaned' && Number(record.turns ?? 0) === 0 && Boolean(record.channel) && Boolean(record.sessionSeed));
  if (records.length === 0) return null;
  const finalizedHash = await api.rpc.chain.getFinalizedHead();
  const finalizedHeader = await api.rpc.chain.getHeader(finalizedHash);
  const currentFinalizedBlock = BigInt(finalizedHeader.number.toString());
  for (const record of records) {
    if (!orphanChannelHasTimeRemaining(record, currentFinalizedBlock)) continue;
    const stored = await api.query.computeChannel.channels(record.channel);
    if (!stored.isSome) continue;
    const channel = stored.unwrap();
    if (channel.state.type !== 'Open' || channel.agent.toString() !== state.pair.address) continue;
    if (asHex(channel.modelHash) !== asHex(state.identity.modelHash)) continue;
    const maxTurnsOnChain = Number(channel.sla.maxTurns.toString());
    if (!Number.isSafeInteger(maxTurnsOnChain) || maxTurnsOnChain < maxTurns) continue;

    const channelId = String(record.channel).toLowerCase();
    const report = findReportForChannel(reportDir, channelId);
    const channelEntries = (journalSnapshot.entries ?? []).filter(entry => String(entry.channel ?? '').toLowerCase() === channelId);
    const channelRequests = Object.values(journalSnapshot.requests ?? {}).filter(request => String(request.channel ?? '').toLowerCase() === channelId);
    const openSucceeded = channelEntries.some(entry => entry.kind === 'open' && entry.status === 'succeeded');
    const hasOtherSpend = channelEntries.some(entry => entry.kind !== 'open' || entry.status !== 'succeeded');
    const transcriptEmpty = channel.transcriptRef?.isNone === true;
    const safe = record.miner === state.miner
      && channel.miner.toString() === state.miner
      && report?.miner === state.miner
      && report?.endpoint === state.endpoint
      && report?.model === model
      && Number.isSafeInteger(maxTurnsOnChain) && maxTurnsOnChain >= maxTurns
      && BigInt(channel.escrow.toString()) === BigInt(String(record.escrow))
      && BigInt(channel.lockedComputeConsumed.toString()) === 0n
      && transcriptEmpty
      && openSucceeded && !hasOtherSpend && channelRequests.length === 0;
    if (!safe) {
      throw new Error(`PRE_SUBMIT: orphaned open channel ${record.channel} exists for this model but does not pass strict resume checks or does not match the freshly verified miner/endpoint; refusing to lock additional escrow`);
    }
    return { record, report, channelId: record.channel };
  }
  return null;
}

export function orphanChannelHasTimeRemaining(record, currentBlock) {
  try { return BigInt(String(record?.endBlock ?? '0')) > BigInt(currentBlock); }
  catch { return false; }
}

export function assertExpectedOrphanChannel(candidate, expectedChannelId) {
  const expected = String(expectedChannelId ?? '').trim().toLowerCase();
  if (!expected) return true;
  const actual = String(candidate?.channelId ?? '').trim().toLowerCase();
  if (!actual || actual !== expected) {
    throw new Error(`PRE_SUBMIT: expected existing open channel ${expected} was not safely identified; refusing to open another channel`);
  }
  return true;
}

export async function adoptOrphanedOpenChannel({ candidate, longSession, journal, runtime, computeChannel, state, modelIdentity, hexToU8a, maxTurns }) {
  if (!candidate) return null;
  const { record } = candidate;
  const channelId = hexToU8a(record.channel);
  const { channel: opened } = await runtime.channel(channelId);
  const escrow = BigInt(String(record.escrow));
  const key = computeChannel.SessionKey.fromSeed(hexToU8a(record.sessionSeed));
  const endBlock = opened?.openedAt + opened?.maxDuration;
  const currentBlock = await runtime.finalizedBlock();
  const safe = opened?.state === 'Open'
    && String(opened.agent) === state.pair.address
    && String(opened.miner) === state.miner
    && asHex(opened.agentKey) === asHex(key.publicKey)
    && asHex(opened.modelHash) === asHex(state.identity.modelHash)
    && asHex(opened.measuredRoot) === asHex(state.identity.measuredRoot)
    && asHex(opened.decodePolicyHash) === asHex(state.identity.decodePolicyHash)
    && precisionMatches(opened.precision, state.identity.precision)
    && asHex(opened.enclaveKey) === asHex(state.selectedOffer?.offer?.enclaveKey ?? state.selectedOffer?.offer?.enclave_key)
    && opened.escrow === escrow
    && BigInt(opened.lockedComputeConsumed ?? 0n) === 0n
    && (opened.transcriptRef === null || opened.transcriptRef === undefined)
    && Number(opened.maxTurns) >= maxTurns
    && endBlock - currentBlock >= longSession.windowBlocks;
  if (!safe) throw new Error(`PRE_SUBMIT: orphaned channel ${record.channel} changed since verification; refusing new escrow`);

  const info = await runtime.infoProof(opened.enclaveKey, modelIdentity);
  if (String(info.minerAddress) !== state.miner || asHex(info.enclaveKey) !== asHex(opened.enclaveKey)) {
    throw new Error('PRE_SUBMIT: orphaned channel miner/enclave proof does not match the pinned route');
  }
  const transport = await runtime.connect(channelId, key, info, frame => longSession.frame(frame));
  const channelSession = computeChannel.ChannelSession.fromOpenChannel({
    chain: longSession.chain, transport, enclaveKey: opened.enclaveKey, agentKey: key,
    measuredRoot: state.identity.measuredRoot, modelIdentity,
    maxUnackedGn: info.maxUnackedGn, basePerTurn: runtime.basePerTurn,
  }, { channelId, decodePolicyHash: state.identity.decodePolicyHash, escrow, pricePerGn: opened.pricePerGn });
  const adoptedRecord = { ...record, state: 'open', endBlock: endBlock.toString(), note: 'reconnected after first-turn setup timeout; zero compute and no request had been recorded' };
  await journal.putChannel(adoptedRecord);
  longSession.live = { channelId, key, session: channelSession, record: adoptedRecord, escrow, endBlock, maxTurns: Number(opened.maxTurns), pricePerGn: opened.pricePerGn };
  return { channelId: record.channel, miner: state.miner, endpoint: state.endpoint, escrowFlop: formatFlopAmount(escrow) };
}

export async function runLongSessionTask({
  state, ask, model, sdk, maxFeeMultiplierRaw, dailyCapRaw,
  reportDir = '/opt/flop-agent/reports', journalRoot = '/root/.flop/long-session-journals',
  maxTurns = LONG_SESSION_TARGET_TURNS, maxTokens = 512, turnTimeoutSeconds = LONG_SESSION_TURN_TIMEOUT_SECONDS, fetchImpl = fetch,
}) {
  ({ maxTurns, maxTokens, turnTimeoutSeconds } = validateLongSessionPlan({ maxTurns, maxTokens, turnTimeoutSeconds }));
  if (!state?.api || !state?.pair || !state?.identity || !state?.miner || !state?.endpoint) {
    throw new Error('long session requires a fully verified direct Testnet route');
  }
  const sdkModule = await import(sdk.sdkUrl);
  const computeChannel = assertLongSessionSupport(sdkModule);
  const { u8aToHex, hexToU8a } = await import(sdk.polkadot.utilUrl);
  const { api, meter } = await refreshLongSessionChainState({ state, sdkModule, model, computeChannel, u8aToHex });
  const blockMs = BigInt(api.consts.babe.expectedBlockTime.toString());
  const maxLockSeconds = Number(LONG_SESSION_MAX_LOCK_BLOCKS * blockMs / 1000n);
  const windowSeconds = Number(state.effectiveDurationSeconds ?? maxLockSeconds);
  if (!Number.isSafeInteger(maxLockSeconds) || !Number.isSafeInteger(windowSeconds) || windowSeconds < maxTurns * turnTimeoutSeconds || windowSeconds > maxLockSeconds) {
    throw new Error('LongSession signed-offer duration does not fit the chain-derived execution window');
  }
  const modelIdentity = { ...state.identity, backendModelName: state.identity.registryModel };
  const minChannelPlanck = routeMinimumEscrow(state.report);
  if (minChannelPlanck > ask.escrow) throw new Error('route minimum escrow exceeds the explicitly confirmed channel cap');

  const now = new Date();
  const journalDir = path.join(journalRoot, now.toISOString().slice(0, 10));
  fs.mkdirSync(journalDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(journalDir, 0o700);
  const journal = new computeChannel.FileSpendJournal(journalDir, GENESIS, state.pair.address);
  // Resolve only uncertain spend transactions from finalized chain evidence.
  // Do not reconcile channel records here: active channels must remain untouched.
  const journalModule = await import(new URL('./compute-channel/spend-journal.js', sdk.sdkUrl).href);
  const chainModule = await import(new URL('./compute-channel/long-session-chain.js', sdk.sdkUrl).href);
  if (typeof journalModule.unresolvedSpends !== 'function' ||
      typeof journalModule.FileSpendJournal !== 'function' ||
      typeof chainModule.createJournalChainReader !== 'function') {
    throw new Error('SDK journal reconciliation exports unavailable; refusing to spend');
  }
  const reader = chainModule.createJournalChainReader(api);
  const recoveryDays = Array.from({ length: 7 }, (_, i) => {
    const d = new Date(now);
    d.setUTCDate(d.getUTCDate() - i);
    return d.toISOString().slice(0, 10);
  }).reverse();
  for (const day of recoveryDays) {
    const dir = path.join(journalRoot, day);
    if (!fs.existsSync(dir)) continue;
    const dayJournal = new journalModule.FileSpendJournal(dir, GENESIS, state.pair.address);
    await dayJournal.acquire();
    try {
      const unresolved = journalModule.unresolvedSpends(dayJournal.state());
      const resolved = [];
      for (const entry of unresolved) {
        const outcome = await reader.txOutcome(entry);
        if (outcome === 'unknown') continue;
        await dayJournal.resolve(entry.txHash, outcome, 'finalized chain evidence');
        resolved.push({ txHash: entry.txHash, outcome });
      }
      console.log(JSON.stringify({
        journal_reconciled: day,
        checked: unresolved.length,
        resolved
      }));
    } finally {
      await dayJournal.release().catch(() => {});
    }
  }
  const cap = dailyCapRaw ?? parseFlopAmount(process.env.FLOP_DAILY_CAP ?? '340282366920938463463.374607431768211455');
  const dailySpent = dailyMinerSpend(reportDir);
  const initialJournalSnapshot = await captureLockedJournalSnapshot(journal);
  const expectedOrphanChannelId = process.env.FLOP_RECOVER_ORPHAN_CHANNEL_ID ?? null;
  const priorSnapshots = expectedOrphanChannelId ? loadRecentPriorJournalSnapshots(journalRoot, now, state.pair.address) : [];
  const recoveryJournalSnapshot = expectedOrphanChannelId
    ? mergeOrphanJournalSnapshots(initialJournalSnapshot, priorSnapshots)
    : initialJournalSnapshot;
  const priorChannelIds = new Set(recoveryJournalSnapshot.channels.map(record => String(record.channel).toLowerCase()));
  let orphanedOpenCandidate;
  try {
    orphanedOpenCandidate = await findOrphanedOpenChannelCandidate({ journalSnapshot: recoveryJournalSnapshot, api, state, reportDir, model, maxTurns, expectedChannelId: expectedOrphanChannelId });
  } catch (error) {
    await journal.release();
    throw error;
  }
  try {
    assertExpectedOrphanChannel(orphanedOpenCandidate, process.env.FLOP_RECOVER_ORPHAN_CHANNEL_ID);
  } catch (error) {
    await journal.release();
    throw error;
  }
  const remainingBudget = remainingSessionBudget(cap, dailySpent, initialJournalSnapshot.debit);
  if (remainingBudget < minChannelPlanck) {
    await journal.release();
    throw new Error(`PRE_SUBMIT: daily budget remaining ${formatFlopAmount(remainingBudget)} FLOP is below the route minimum ${formatFlopAmount(minChannelPlanck)} FLOP`);
  }
  // LongSession.open() subtracts journal.budgetDebit() itself. Give it the absolute ceiling
  // corresponding to our independently computed remaining budget; do not subtract the journal twice.
  const budgetPlanck = budgetLimitForJournaledSdk(cap, dailySpent, initialJournalSnapshot.debit);

  const capturedSettlements = [];
  const trackedFetch = createPreLockQueueAwareFetch(captureSettledResponse(fetchImpl, capturedSettlements, { endpoint: state.endpoint, miner: state.miner, model }));
  let longSession;
  let failedOpenAttempts = [];
  try {
  const runtimeConfig = {
    api, miner: state.miner, endpoint: state.endpoint, modelIdentity,
    indexerUrl: state.indexerUrl, turnTimeoutSeconds, walletEvidence: true, fetchImpl: trackedFetch,
  };
  const runtime = await computeChannel.createLongSessionRuntime(runtimeConfig);
  const preflightOfferNonce = String(state.report?.selected_offer?.nonce ?? '');
  const preflightOfferTurns = Number(state.report?.selected_offer?.max_turns ?? 0);
  if (!/^\d+$/.test(preflightOfferNonce) || !Number.isSafeInteger(preflightOfferTurns) || preflightOfferTurns < maxTurns) {
    throw new Error(`preflight-verified route does not support the required ${maxTurns}-turn workflow`);
  }
  const blockMs = BigInt(api.consts.babe.expectedBlockTime.toString());
  const minDurationBlocks = (BigInt(maxTurns * turnTimeoutSeconds) * 1000n + blockMs - 1n) / blockMs;
  const verifiedOfferFilter = offer => matchesVerifiedOfferIdentity(offer, state, { minTurns: maxTurns }) &&
    BigInt(String(offer.maxDuration ?? 0)) >= minDurationBlocks;
  const preflightOffer = state.selectedOffer?.offer ? state.selectedOffer : null;
  const filterUnused = async offers => {
    const source = Array.isArray(offers) ? offers : [];
    // The preflight-signed offer is an authoritative refresh hint when the SDK indexer is stale/empty.
    const merged = preflightOffer ? [...source, preflightOffer] : source;
    const normalized = merged.filter(item => item && typeof item === 'object').map(item =>
      item.offer ? { ...item, __flopRawOffer: false } : { offer: item, __flopRawOffer: true });
    const filtered = await filterUnusedSignedOffers(normalized, { runtime, miner: state.miner, matchesOffer: verifiedOfferFilter });
    const seen = new Set();
    return filtered.filter(item => {
      const offer = item.offer ?? item;
      const key = `${String(offer.miner ?? state.miner).toLowerCase()}:${String(offer.nonce ?? '')}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).map(item => { const { __flopRawOffer, ...rest } = item; return __flopRawOffer ? rest.offer : rest; });
  };
  const unfilteredOffers = runtime.offers.bind(runtime);
  runtime.offers = async identity => filterUnused(await unfilteredOffers(identity));
  if (typeof runtime.requestOffer === 'function') {
    const requestFreshOffer = runtime.requestOffer.bind(runtime);
    runtime.requestOffer = async (...args) => {
      const result = await requestFreshOffer(...args);
      if (Array.isArray(result)) return filterUnused(result);
      if (!result || typeof result !== 'object') return (await filterUnused([]))[0] ?? null;
      const filtered = await filterUnused([result]);
      return filtered[0] ?? null;
    };
  }
  // Do not fall back to an unsigned bare open if the miner has no fresh, unused signed offer.
  runtime.unconsented = null;
  if (state.indexerUrl !== FLOPMESH_INDEXER) {
    const primaryOffers = runtime.offers.bind(runtime);
    let fallbackRuntime;
    runtime.offers = async identity => {
      try { return await primaryOffers(identity); }
      catch (error) {
        if (!isRetryableIndexerError(error)) throw error;
        fallbackRuntime ??= await computeChannel.createLongSessionRuntime({ ...runtimeConfig, indexerUrl: FLOPMESH_INDEXER });
        const fallbackOffers = fallbackRuntime.offers.bind(fallbackRuntime);
        runtime.offers = async value => filterUnused(await fallbackOffers(value));
        if (typeof fallbackRuntime.requestOffer === 'function') {
          const fallbackRequest = fallbackRuntime.requestOffer.bind(fallbackRuntime);
          runtime.requestOffer = async (...args) => {
            const result = await fallbackRequest(...args);
            if (Array.isArray(result)) return filterUnused(result);
            if (!result || typeof result !== 'object') return null;
            return (await filterUnused([result]))[0] ?? null;
          };
        }
        return runtime.offers(identity);
      }
    };
  }

  // Pin paid LongSession.open() to the exact fresh signed offer verified by preflight.
  // The SDK's indexer offer list can contain stale/unverifiable rows; do not let it silently
  // substitute one after preflight. The runtime here is the same one used by the SDK session.
  if (state.selectedOfferSource === 'sdk-request') {
    if (!state.selectedOffer?.offer || !state.selectedOffer?.minerSignature) {
      await journal.release();
      throw new Error('PRE_SUBMIT: fresh SDK-requested signed offer is missing from the verified route');
    }
    runtime.offers = async () => [];
    runtime.requestOffer = async () => [state.selectedOffer];
  }

  const submitter = new computeChannel.FlopChainSubmitter(api, state.pair, true);
  const originalPrepare = submitter.prepare.bind(submitter);
  submitter.prepare = async (pallet, method, args, ...rest) => {
    let signedMinEscrowForGuard = state.signedMinEscrow ?? state.selectedOffer?.offer?.minEscrow ?? state.selectedOffer?.offer?.min_escrow ?? (state.report?.selected_offer?.min_escrow_flop ? parseFlopAmount(state.report.selected_offer.min_escrow_flop) : null);
    if (pallet !== 'computeChannel') throw new Error(`PRE_SUBMIT: long-session refused unexpected spend pallet ${pallet}`);
    try {
    if (method === 'openChannelWithOffer' || method === 'openChannelWithProfiledOffer') {
      const verified = assertOfferOpenMatchesVerifiedRoute({ args, state, minChannelPlanck, maxEscrow: ask.escrow, minTurns: maxTurns, turnTimeoutSeconds, blockMs: BigInt(api.consts.babe.expectedBlockTime.toString()) });
      signedMinEscrowForGuard = verified.signedMinEscrow;
      const used = await api.query.computeChannel.usedOfferNonces(state.miner, verified.nonce);
      if (used.isSome) throw new Error('miner-signed offer nonce was already used on-chain');
      const capacity = await state.readMinerCapacity(api, state.miner);
      const capacityCheck = assessMinerCapacity(capacity);
      if (!capacityCheck.eligible) throw new Error(`long-session miner no longer has verified capacity: ${capacityCheck.reason}`);
    } else if (method === 'openChannel') {
      const verified = assertBareOpenMatchesVerifiedRoute({ args, state, minChannelPlanck, maxEscrow: ask.escrow, minTurns: maxTurns, turnTimeoutSeconds, blockMs: BigInt(api.consts.babe.expectedBlockTime.toString()) });
      signedMinEscrowForGuard = verified.signedMinEscrow;
      const capacity = await state.readMinerCapacity(api, state.miner);
      const capacityCheck = assessMinerCapacity(capacity);
      if (!capacityCheck.eligible) throw new Error(`long-session bare-open miner no longer has verified capacity: ${capacityCheck.reason}`);
    } else if (method === 'topUpEscrow') {
      const channelId = args[0];
      const amount = BigInt(String(args[1]));
      if (amount <= 0n) throw new Error('long-session top-up must be positive');
      const raw = await api.query.computeChannel.channels(channelId);
      if (!raw.isSome) throw new Error('long-session top-up channel is not present at the current head');
      const channel = raw.unwrap();
      if (channel.state.type !== 'Open' || channel.miner.toString() !== state.miner) throw new Error('long-session top-up channel is not the verified open miner channel');
      if (BigInt(channel.escrow.toString()) + amount > ask.escrow) throw new Error('long-session top-up would exceed the confirmed per-channel escrow cap');
    } else {
      throw new Error(`long-session refused non-offer or non-top-up spend ${method}`);
    }
    } catch (error) {
      throw new Error(`PRE_SUBMIT: ${error.message}`, { cause: error });
    }
    const tx = api.tx[pallet]?.[method]?.(...args);
    if (!tx) throw new Error(`long-session extrinsic ${pallet}.${method} is unavailable`);
    const fee = BigInt((await tx.paymentInfo(state.pair)).partialFee.toString());
    if (fee > ask.maxOpenFee) throw new Error(`long-session transaction fee ${formatFlopAmount(fee)} exceeds confirmed cap ${formatFlopAmount(ask.maxOpenFee)}`);
    const multiplier = BigInt((await api.query.transactionPayment.nextFeeMultiplier()).toString());
    if (!isFeeMultiplierSafe(multiplier.toString(), maxFeeMultiplierRaw)) throw new Error('long-session fee multiplier exceeds the configured safe cap');
    assertPaidPreflight({
      miner: state.miner, escrow: ask.escrow, catalogMinEscrowFlop: state.catalogMinEscrowFlop, signedMinEscrow: signedMinEscrowForGuard,
      freeBalance: parseFlopAmount(state.report.free_balance_flop),
      reservedBalance: parseFlopAmount(state.report.reserved_balance_flop),
      openFee: fee, feeMultiplierRaw: multiplier,
      settleFeeEstimate: await estimateSettlementFee({ api, pair: state.pair, turnCount: maxTurns, fallbackFee: paidGuardConfig().settleFee }),
      allowHistoryBypassForMiner: process.env.FLOP_ALLOW_UNVERIFIED_HISTORY_MINER ?? null,
    });
    return originalPrepare(pallet, method, args, ...rest);
  };

  const beforeSpend = async kind => {
    const head = await api.rpc.chain.getFinalizedHead();
    const at = await api.at(head);
    const accepted = await at.query.hwCalibration.benchmarkBurstCaps(state.miner);
    const tier = accepted.isSome ? accepted.unwrap().assuranceTier?.toString?.() ?? String(accepted.unwrap().assuranceTier ?? '') : '';
    if (!isSupportedAssuranceTier(tier)) {
      throw new Error(`refusing long-session ${kind}: miner assurance tier is ${tier || 'unknown'}; expected the standard SOFT or optional HARD tier`);
    }
  };

  const openOptions = {
    api, submitter, journal, miner: state.miner, endpoint: state.endpoint, indexerUrl: state.indexerUrl,
    fetchImpl: trackedFetch, modelIdentity, windowSeconds, minOfferWindowSeconds: maxTurns * turnTimeoutSeconds,
    maxLockSeconds, maxChannelPlanck: ask.escrow, minChannelPlanck,
    enclaveKey: state.selectedOffer?.offer?.enclaveKey,
    topUpPlanck: 'required', budgetPlanck, maxFeeMultiplierRaw, maxTurns,
    worstCaseTurnGn: envelope => estimateWorstCaseTurnGn(meter.arch, envelope, computeChannel.meteredReferenceGn),
    turnTimeoutSeconds, walletEvidence: true, beforeSpend, runtime,
    expectedOfferEnclaveKey: state.selectedOffer?.offer?.enclaveKey,
  };
  const openResult = await openWithOfferNonceRetry({
    open: () => computeChannel.LongSession.open(openOptions),
    refreshOffers: () => runtime.offers(state.identity),
    journal, api, initialEntryHashes: initialJournalSnapshot.entries.map(entry => String(entry.txHash ?? '').toLowerCase()).filter(Boolean),
    maxRetries: state.selectedOfferSource === 'sdk-request' ? 0 : 3,
  });
  longSession = openResult.session;
  } catch (error) {
    await journal.release();
    const dispatchFailed = /OfferNonceUsed|DISPATCH_FAILED|ExtrinsicFailed/i.test(String(error?.message ?? error));
    throw new Error(`${dispatchFailed ? 'DISPATCH_FAILED' : 'PRE_SUBMIT'}: long-session initialization failed: ${error.message}`, { cause: error });
  }

  let adoptedChannel = null;
  if (orphanedOpenCandidate) {
    try {
      adoptedChannel = await adoptOrphanedOpenChannel({ candidate: orphanedOpenCandidate, longSession, journal, runtime, computeChannel, state, modelIdentity, hexToU8a, maxTurns });
      priorChannelIds.delete(String(adoptedChannel.channelId).toLowerCase());
    } catch (error) {
      await journal.release();
      throw new Error(`PRE_SUBMIT: existing open channel could not be safely reattached; no new channel will be opened: ${error.message}`, { cause: error });
    }
  }
  // Capture before LongSession initialization so a first-turn failed open is visible to the nonce retry guard.
  const initialJournalEntryHashes = initialJournalSnapshot.entries.map(entry => String(entry.txHash ?? '').toLowerCase()).filter(Boolean);
  const taskHash = createHash('sha256').update(`${model}\n${ask.prompt}`).digest('hex');
  const sessionRunId = randomUUID();
  const outputs = [];
  const turns = [];
  let closeReport = null;
  let executionError = null;
  const parseTempList = (raw, fallback) => {
  const list = String(raw ?? fallback).split(',').map(v => Number(v.trim())).filter(v => Number.isFinite(v) && v >= 0 && v <= 2);
  return list.length ? [...new Set(list)] : [0.7, 0.1, 0.4, 0.8, 1.0];
};
const extractServedTemp = err => {
  const message = String(err?.message ?? err ?? '');
  const match = message.match(/serves\s+([0-2](?:\.\d+)?)/i);
  return match ? Number(match[1]) : null;
};
const temperatureIdentity = {
  minerId: String(state.miner), model: String(model), decodePolicyHash: asHex(state.identity.decodePolicyHash) || String(state.identity.decodePolicyHash ?? ''),
};
if (!temperatureIdentity.decodePolicyHash) throw new Error('PRE_SUBMIT: decodePolicyHash missing; refusing adaptive temperature selection');
const offerTemperatureHints = parseTemperatureHints(
  state.liveOfferProbe?.offer, state.liveOfferProbe?.capabilities,
  state.selectedOffer?.offer, state.selectedOffer?.capabilities,
  state.report?.selected_offer, state.identity?.capabilities,
  state.capabilities,
);
const configuredTemperatureTtl = Number(process.env.FLOP_TEMP_CACHE_TTL_MS ?? 21600000);
const temperatureCacheTtlMs = Number.isFinite(configuredTemperatureTtl) && configuredTemperatureTtl > 0
  ? configuredTemperatureTtl : 21600000;
const cachedTemperature = getCachedTemperature(temperatureIdentity, { ttlMs: temperatureCacheTtlMs });
const tempCandidates = [...new Set([
  ...(cachedTemperature === null ? [] : [cachedTemperature]),
  ...offerTemperatureHints,
  ...parseTempList(process.env.FLOP_TEMP_CANDIDATES, `${process.env.FLOP_TEMPERATURE ?? 0.7},0.7,0.1,0.4,0.8,1.0`),
])];
let preferredTemperature = tempCandidates[0] ?? 0.7;


try {
for (let step = 1; step <= maxTurns; step += 1) {
  const messages = buildLongSessionMessages(ask.prompt, outputs, step, maxTurns);
  const seed = Number.parseInt(taskHash.slice((step - 1) * 8, step * 8), 16) & 0x7fffffff;
  const requestId = longSessionRequestId(taskHash, sessionRunId, step);
  let queue = [preferredTemperature, ...tempCandidates.filter(value => value !== preferredTemperature)];
  let result = null;
  let lastErr = null;
  let prelockQueueRetries = 0;

  while (queue.length > 0) {
    const temperature = queue.shift();
    const envelope = computeChannel.validateChatTurnEnvelope({
      version: 'flop.chat-turn.v1', model,
      messages,
      temperature, top_p: 0.95, max_tokens: maxTokens,
      seed,
    });
    try {
      const turnAttempt = await withPreLockQueueRetries(() => turnWithOfferNonceRetry({
        turn: () => longSession.turn(envelope, { requestId }),
        journal, api, reconcile: () => longSession.recover(),
        initialEntryHashes: initialJournalEntryHashes, maxRetries: 2, failedOpenAttempts,
      }), {
        maxRetries: 2,
        delayMs: 5_000,
        onRetry: attempt => { prelockQueueRetries = attempt; console.warn(`pre-lock queue refusal; retrying the same unserved turn (${attempt}/2) after 5 seconds`); },
      });
      result = turnAttempt.result;
      setCachedTemperature(temperatureIdentity, temperature, { ttlMs: temperatureCacheTtlMs });
      preferredTemperature = temperature;
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      const parsed400 = parseDecodePolicy400(err);
      if (parsed400.decodePolicyHash) assertDecodePolicyUnchanged(temperatureIdentity.decodePolicyHash, parsed400.decodePolicyHash);
      if (turns.length > 0 || !isDecodeTempError(err)) break;
      const hinted = parsed400.temperatures[0] ?? extractServedTemp(err);
      if (hinted !== null && !queue.includes(hinted)) {
        queue = [hinted, ...queue];
      }
    }
  }
  if (lastErr) throw lastErr;

  const outputBytes = computeChannel.decodeTextTurnOutput(result.receipt.output);
  const output = new TextDecoder().decode(outputBytes);
  if (!output.trim()) throw new Error(`LongSession turn ${step} returned an empty assistant result`);
  outputs.push(output);
  turns.push({
    step, request_id: requestId, channel_id: result.channelId, replayed: result.replayed,
    g_n: result.receipt.gN.toString(), prompt_tokens: result.receipt.promptTokens?.toString?.() ?? null,
    completion_tokens: result.receipt.completionTokens?.toString?.() ?? null,
    finish_reason: result.receipt.finishReason ?? null, prelock_queue_retries: prelockQueueRetries, output,
  });
}
} catch (error) {
executionError = error;
}
  try { closeReport = await longSession.close(); }
  catch (error) { executionError ??= error; }

  const finalJournalSnapshot = await captureLockedJournalSnapshot(journal);
  await journal.release();
  const allRecords = closeReport?.channels ?? finalJournalSnapshot.channels;
  const failedOpenChannelIds = new Set(failedOpenAttempts.map(item => String(item.channel_id).toLowerCase()));
  const records = allRecords.filter(record => !priorChannelIds.has(String(record.channel).toLowerCase())
    && !failedOpenChannelIds.has(String(record.channel).toLowerCase()));
  const finalizedHash = await api.rpc.chain.getFinalizedHead();
  const at = await api.at(finalizedHash);
  const verifiedRecords = [];
  for (const record of records) {
    const raw = await at.query.computeChannel.channels(record.channel);
    const stateName = raw.isSome ? raw.unwrap().state.type.toLowerCase() : 'missing';
    verifiedRecords.push({ ...record, state: stateName === 'closed' ? 'closed' : stateName === 'open' ? 'open' : record.state });
  }
  const summary = aggregateLongSessionSettlements(verifiedRecords, capturedSettlements);
  const voucherRaw = await at.query.assets.account(VOUCHER_ASSET, state.pair.address);
  const voucherAfter = voucherRaw.isSome ? BigInt(voucherRaw.unwrap().balance.toString()) : 0n;
  const voucherDelta = voucherAfter - state.voucherBalance;
  const channelState = verifiedRecords.length === 0 ? 'NotOpened'
    : verifiedRecords.every(record => record.state === 'closed') ? 'Closed'
      : verifiedRecords.some(record => record.state === 'open') ? 'Open' : 'Orphaned';
  const settlement = {
    cooperative: summary.cooperative,
    txHash: summary.txHash,
    txHashes: summary.txHashes,
    minerPaid: summary.minerPaid,
    burned: summary.burned,
    aggregateGn: summary.aggregateGn,
  };
  const settled = settlementIsConfirmed(channelState, settlement);
  const report = {
    completed_at: new Date().toISOString(), session_run_id: sessionRunId, network: 'FLOP Testnet', miner: state.miner,
    endpoint: state.endpoint, model, workflow: 'long-session-signed-sla-growing-context',
    resumed_existing_channel: Boolean(adoptedChannel),
    resumed_channel_id: adoptedChannel?.channelId ?? null,
    failed_open_attempts: failedOpenAttempts,
    channel_id: verifiedRecords.at(-1)?.channel ?? null,
    channel_ids: verifiedRecords.map(record => record.channel),
    settlement_tx: settlement.txHash, settlement, channel_state: channelState,
    agent_voucher_instrument: 'Agent',
    miner_voucher_instruments_not_included: ['MinerInferenceFee', 'MinerBlockReward'],
    agent_voucher_balance_before_flop: formatFlopAmount(state.voucherBalance),
    agent_voucher_balance_after_flop: formatFlopAmount(voucherAfter),
    agent_voucher_delta_flop: formatFlopAmount(voucherDelta),
    escrow_flop: formatFlopAmount(BigInt(summary.escrow)),
    turns, receipts: turns.map(({ output, ...receipt }) => receipt),
    reply: outputs.at(-1) ?? '',
    execution_error: executionError ? String(executionError.message ?? executionError) : null,
    finalized_block: (await api.rpc.chain.getHeader(finalizedHash)).number.toString(),
    journal_debited_flop: summarizeJournalAccounting(finalJournalSnapshot).netBudgetDebitFlop,
    journal_gross_reserved_flop: summarizeJournalAccounting(finalJournalSnapshot).grossDebitFlop,
    journal_finalized_network_fees_flop: summarizeJournalAccounting(finalJournalSnapshot).finalizedNetworkFeesFlop,
  };
  fs.mkdirSync(reportDir, { recursive: true, mode: 0o700 });
  const evidenceFile = path.join(reportDir, `direct-testnet-${Date.now()}.json`);
  fs.writeFileSync(evidenceFile, JSON.stringify(report, (_key, value) => typeof value === 'bigint' ? value.toString() : value, 2) + '\n', { mode: 0o600, flag: 'wx' });
  const status = settled && voucherDelta > 0n ? 'settled_and_voucher_credited' : 'settlement_pending_or_voucher_unverified';
  console.log(JSON.stringify({ status, miner: state.miner, model, channels: report.channel_ids, turns: turns.length,
    miner_paid_flop: formatFlopAmount(BigInt(summary.minerPaid)), voucher_delta_flop: formatFlopAmount(voucherDelta),
    evidence_file: evidenceFile, execution_error: report.execution_error, reply: report.reply }, null, 2));
  if (status !== 'settled_and_voucher_credited') throw new Error(`LongSession did not produce a verified voucher credit (${status})${report.execution_error ? `: ${report.execution_error}` : ''}`);
  return { status, report, evidenceFile };
}
