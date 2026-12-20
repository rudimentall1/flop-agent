import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_QUARANTINE_FILE = '/opt/flop-agent/data/miner-quarantine.json';
const BASE_COOLDOWN_MS = { 400: 60_000, 500: 2 * 60_000, 503: 60_000, timeout: 2 * 60_000 };
const MAX_COOLDOWN_MS = 5 * 60_000;

export function recordMinerFailure(state, miner, status, now = Date.now(), detail = '') {
  if (!miner || !BASE_COOLDOWN_MS[status]) return { state: state ?? { version: 1, miners: {} }, cooldownUntil: null, failureCount: 0 };
  const next = structuredClone(state ?? { version: 1, miners: {} });
  next.version = 1;
  next.miners ??= {};
  const previous = next.miners[miner] ?? {};
  const failureCount = Math.max(0, Number(previous.failureCount) || 0) + 1;
  const cooldownMs = Math.min(MAX_COOLDOWN_MS, BASE_COOLDOWN_MS[status] * (2 ** Math.min(failureCount - 1, 10)));
  const reason = `${status === 'timeout' ? 'timeout' : `HTTP ${status}`}${detail ? `: ${String(detail).slice(0, 240)}` : ''}`;
  const entry = { failureCount, lastStatus: status, lastFailureAt: now, cooldownUntil: now + cooldownMs, reason };
  next.miners[miner] = entry;
  return { state: next, ...entry };
}


const ENDPOINT_BASE_COOLDOWN_MS = 30 * 60_000;
const PRELOCK_QUARANTINE_BASE_MS = 2 * 60_000;
const PRELOCK_QUARANTINE_MAX_MS = 5 * 60_000;
export const PRELOCK_NETWORK_WINDOW_MS = 60 * 60_000;
export const PRELOCK_NETWORK_BACKOFF_MS = 3 * 60_000;
const PRELOCK_NETWORK_THRESHOLD = 3;
const PRELOCK_NETWORK_REASON = 'Pre-lock queue deadline exceeded before vLLM lock';

function normalizeEndpointKey(endpoint) {
  try { return new URL(String(endpoint)).origin.toLowerCase(); }
  catch { return ''; }
}

export function recordEndpointFailure(state, endpoint, status = 500, now = Date.now(), detail = '') {
  const key = normalizeEndpointKey(endpoint);
  if (!key || Number(status) !== 500) return { state: state ?? { version: 1, miners: {}, endpoints: {} }, cooldownUntil: null, failureCount: 0 };
  const next = structuredClone(state ?? { version: 1, miners: {}, endpoints: {} });
  next.version = 1;
  next.endpoints ??= {};
  const previous = next.endpoints[key] ?? {};
  const failureCount = Math.max(0, Number(previous.failureCount) || 0) + 1;
  const cooldownMs = Math.min(MAX_COOLDOWN_MS, ENDPOINT_BASE_COOLDOWN_MS * (2 ** Math.min(failureCount - 1, 10)));
  const entry = {
    failureCount, lastStatus: 500, lastFailureAt: now,
    cooldownUntil: now + cooldownMs,
    reason: `HTTP 500${detail ? `: ${String(detail).slice(0, 300)}` : ''}`,
  };
  next.endpoints[key] = entry;
  return { state: next, ...entry, endpoint: key };
}

export function isEndpointQuarantined(state, endpoint, now = Date.now()) {
  const key = normalizeEndpointKey(endpoint);
  return Boolean(key) && Number(state?.endpoints?.[key]?.cooldownUntil ?? 0) > now;
}

function minerModelKey(miner, model) {
  const m = String(miner ?? '').trim().toLowerCase();
  const modelKey = String(model ?? '').trim().toLowerCase();
  return m && modelKey ? `${m}::${modelKey}` : '';
}

export function isMinerModelQuarantined(state, miner, model, now = Date.now()) {
  const key = minerModelKey(miner, model);
  return Boolean(key) && Number(state?.minerModels?.[key]?.cooldownUntil ?? 0) > now;
}

export function recordPrelockTurnFailure(state, { endpoint, miner, model, now = Date.now(), detail = '' } = {}) {
  const next = structuredClone(state ?? { version: 1, miners: {}, endpoints: {} });
  next.version = 1;
  next.endpoints ??= {};
  next.minerModels ??= {};
  const endpointKey = normalizeEndpointKey(endpoint);
  const key = minerModelKey(miner, model);
  const reason = `${PRELOCK_NETWORK_REASON}${detail ? `: ${String(detail).slice(0, 240)}` : ''}`;
  let cooldownUntil = now;
  if (endpointKey) {
    const previous = next.endpoints[endpointKey] ?? {};
    const failureCount = Math.max(0, Number(previous.failureCount) || 0) + 1;
    const cooldownMs = Math.min(PRELOCK_QUARANTINE_MAX_MS, PRELOCK_QUARANTINE_BASE_MS * (2 ** Math.min(failureCount - 1, 1)));
    const entry = { lastStatus: 500, lastFailureAt: now, cooldownUntil: now + cooldownMs, reason, failureCount };
    next.endpoints[endpointKey] = { ...previous, ...entry };
    cooldownUntil = Math.max(cooldownUntil, entry.cooldownUntil);
  }
  if (key) {
    const previous = next.minerModels[key] ?? {};
    const failureCount = Math.max(0, Number(previous.failureCount) || 0) + 1;
    const cooldownMs = Math.min(PRELOCK_QUARANTINE_MAX_MS, PRELOCK_QUARANTINE_BASE_MS * (2 ** Math.min(failureCount - 1, 1)));
    const entry = { lastStatus: 500, lastFailureAt: now, cooldownUntil: now + cooldownMs, reason, failureCount, miner: String(miner), model: String(model) };
    next.minerModels[key] = { ...previous, ...entry };
    cooldownUntil = Math.max(cooldownUntil, entry.cooldownUntil);
  }
  const previousNetwork = next.prelockNetwork ?? {};
  const inWindow = Number(previousNetwork.windowStartedAt) > 0 && now - Number(previousNetwork.windowStartedAt) <= PRELOCK_NETWORK_WINDOW_MS;
  const count = inWindow ? Math.max(0, Number(previousNetwork.count) || 0) + 1 : 1;
  const windowStartedAt = inWindow ? Number(previousNetwork.windowStartedAt) : now;
  const backoffUntil = count >= PRELOCK_NETWORK_THRESHOLD ? now + PRELOCK_NETWORK_BACKOFF_MS : Number(previousNetwork.backoffUntil) > now ? Number(previousNetwork.backoffUntil) : 0;
  next.prelockNetwork = { count, windowStartedAt, lastFailureAt: now, backoffUntil, reason: count >= PRELOCK_NETWORK_THRESHOLD ? `network prelock HTTP 500 threshold reached (${count}/${PRELOCK_NETWORK_THRESHOLD})` : PRELOCK_NETWORK_REASON };
  return { state: next, endpoint: endpointKey, minerModel: key, failureCount: count, backoffUntil, backoffActive: backoffUntil > now, cooldownUntil };
}

export function recordSuccessfulTurn(state, now = Date.now()) {
  const next = structuredClone(state ?? { version: 1, miners: {}, endpoints: {} });
  next.prelockNetwork = { count: 0, windowStartedAt: now, lastSuccessAt: now, backoffUntil: 0, reason: 'successful turn reset consecutive prelock failures' };
  return next;
}

export function isPrelockNetworkBackoffActive(state, now = Date.now()) {
  return Number(state?.prelockNetwork?.backoffUntil ?? 0) > now;
}

export function activeQuarantines(state, now = Date.now()) {
  const active = {};
  for (const [miner, entry] of Object.entries(state?.miners ?? {})) {
    if (Number(entry?.cooldownUntil) > now) active[miner] = entry;
  }
  return active;
}

export function isMinerQuarantined(state, miner, now = Date.now()) {
  return Number(state?.miners?.[miner]?.cooldownUntil ?? 0) > now;
}

export function readMinerQuarantine(file = DEFAULT_QUARANTINE_FILE) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && parsed.miners && typeof parsed.miners === 'object' ? { ...parsed, endpoints: parsed.endpoints ?? {}, minerModels: parsed.minerModels ?? {} } : { version: 1, miners: {}, endpoints: {}, minerModels: {} };
  } catch (error) {
    if (error.code === 'ENOENT') return { version: 1, miners: {} };
    throw error;
  }
}

export function writeMinerQuarantine(state, file = DEFAULT_QUARANTINE_FILE) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600, flag: 'w' });
  fs.renameSync(temp, file);
  fs.chmodSync(file, 0o600);
}

export function quarantineMiner(miner, status, detail = '', { now = Date.now(), file = DEFAULT_QUARANTINE_FILE } = {}) {
  const next = recordMinerFailure(readMinerQuarantine(file), miner, status, now, detail);
  if (next.cooldownUntil !== null) writeMinerQuarantine(next.state, file);
  return next;
}

export function scorePoolCandidate({ httpStatus, freeSlots, minEscrow, freeBalance, reserve = 3, reliability = null, reliabilityUnavailable = false, quarantined = false } = {}) {
  const slots = Number(freeSlots ?? 0);
  const escrow = Number(minEscrow);
  const balance = Number(freeBalance);
  const reserveFlop = Number(reserve);
  const affordabilityKnown = Number.isFinite(balance) && Number.isFinite(escrow) && Number.isFinite(reserveFlop);
  const affordable = affordabilityKnown && escrow <= Math.max(0, balance - reserveFlop);
  const reliabilityKnown = Number.isFinite(Number(reliability)) && reliability !== null;
  const rel = reliabilityKnown ? Math.max(0, Math.min(1, Number(reliability))) : null;
  const statusPenalty = httpStatus === 503 ? 35 : httpStatus === 500 ? 45 : httpStatus === 400 ? 30 : 0;
  const reliabilityPenalty = reliabilityKnown ? (1 - rel) * 18 : (reliabilityUnavailable ? 12 : 10);
  const score = (httpStatus === 200 ? 60 : 0) + Math.min(Math.max(slots, 0), 30) * 1.5 +
    (affordable ? 12 : -100) + (reliabilityKnown ? rel * 18 : 0) - reliabilityPenalty - statusPenalty - (quarantined ? 1000 : 0);
  const eligible = httpStatus === 200 && slots > 0 && affordable && !quarantined;
  return { score: Number(score.toFixed(3)), eligible, affordable, affordabilityKnown, reliabilityKnown, reliability: rel, reliabilityPenalty, statusPenalty };
}

[executed on device: Gensyn2.play2go.cloud (bad1f085-4eb4-4f3f-8d36-17d66a56514d)]