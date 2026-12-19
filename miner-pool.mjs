import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_QUARANTINE_FILE = '/opt/flop-agent/data/miner-quarantine.json';
const BASE_COOLDOWN_MS = { 400: 30 * 60_000, 500: 60 * 60_000, 503: 10 * 60_000, timeout: 2 * 60 * 60_000 };
const MAX_COOLDOWN_MS = 6 * 60 * 60_000;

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
    return parsed && typeof parsed === 'object' && parsed.miners && typeof parsed.miners === 'object' ? parsed : { version: 1, miners: {} };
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
