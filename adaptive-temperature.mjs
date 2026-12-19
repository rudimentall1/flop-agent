const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000;
const temperatureCache = new Map();

function finiteTemperature(value) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 2 ? n : null;
}

function walk(value, visit, depth = 0) {
  if (depth > 6 || value == null) return;
  if (Array.isArray(value)) { for (const item of value) walk(item, visit, depth + 1); return; }
  if (typeof value !== 'object') return;
  visit(value);
  for (const child of Object.values(value)) walk(child, visit, depth + 1);
}

export function parseTemperatureHints(...sources) {
  const found = [];
  const keys = new Set(['temperature', 'defaulttemperature', 'recommendedtemperature', 'servingtemperature', 'decodetemperature', 'preferredtemperature']);
  const arrayKeys = new Set(['temperatures', 'supportedtemperatures', 'allowedtemperatures', 'temperatureoptions', 'temperaturevalues']);
  for (const source of sources) walk(source, object => {
    for (const [rawKey, value] of Object.entries(object)) {
      const key = rawKey.toLowerCase().replace(/[-_]/g, '');
      if (keys.has(key)) {
        const n = finiteTemperature(value);
        if (n !== null) found.push(n);
      } else if (arrayKeys.has(key) && Array.isArray(value)) {
        for (const item of value) {
          const n = finiteTemperature(typeof item === 'object' ? item?.value ?? item?.temperature : item);
          if (n !== null) found.push(n);
        }
      }
    }
  });
  return [...new Set(found)];
}

function parseJsonString(value) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!(trimmed.startsWith('{') || trimmed.startsWith('['))) return value;
  try { return JSON.parse(trimmed); } catch { return value; }
}

function errorPayloads(error) {
  const values = [error, error?.response, error?.response?.data, error?.data, error?.body, error?.cause];
  return values.map(parseJsonString);
}

export function parseDecodePolicy400(error) {
  const payloads = errorPayloads(error);
  const texts = [String(error?.message ?? '')];
  for (const payload of payloads) {
    if (typeof payload === 'string') texts.push(payload);
    else if (payload && typeof payload === 'object') {
      for (const key of ['message', 'error', 'detail', 'reason', 'body']) {
        const value = payload[key];
        if (typeof value === 'string') texts.push(value);
        else if (value && typeof value === 'object') texts.push(JSON.stringify(value));
      }
      try { texts.push(JSON.stringify(payload)); } catch { /* circular payload */ }
    }
  }
  const status = Number(error?.status ?? error?.statusCode ?? error?.response?.status ?? error?.cause?.status ?? 0);
  const text = texts.join('\n');
  const decodePolicyError = /decode[\s_-]*policy|decodepolicyhash|temperature.{0,100}(?:conflict|mismatch|invalid|unsupported|not supported)|(?:conflict|mismatch).{0,100}temperature/i.test(text);
  const temperatures = parseTemperatureHints(...payloads);
  const numericPatterns = [
    /(?:serves|expected|must be|requires?|allowed(?: value)?s?\s*(?:are|:))\s*[:=]?\s*([0-2](?:\.\d+)?)/ig,
    /temperature\s*[:=]\s*([0-2](?:\.\d+)?)/ig,
  ];
  for (const pattern of numericPatterns) {
    for (const match of text.matchAll(pattern)) {
      const n = finiteTemperature(match[1]);
      if (n !== null && !temperatures.includes(n)) temperatures.push(n);
    }
  }
  const hashMatch = text.match(/(?:expected|current|required|actual)?\s*decode[\s_-]*policy[\s_-]*hash\s*[:=]\s*["']?(0x[a-f\d]{16,}|[a-f\d]{32,})/i);
  return { status, isHttp400: status === 400 || /\bHTTP\s*400\b/i.test(text), isDecodePolicyError: decodePolicyError && (status === 400 || /\bHTTP\s*400\b/i.test(text) || !status), temperatures, decodePolicyHash: hashMatch?.[1] ?? null, raw: text.slice(0, 4000) };
}

function cacheKey({ minerId, model, decodePolicyHash }) {
  if (![minerId, model, decodePolicyHash].every(value => typeof value === 'string' && value.length)) {
    throw new Error('adaptive temperature cache requires minerId, model and decodePolicyHash');
  }
  return `${minerId.toLowerCase()}|${model.toLowerCase()}|${decodePolicyHash.toLowerCase()}`;
}

export function getCachedTemperature(identity, { now = Date.now(), ttlMs = DEFAULT_TTL_MS } = {}) {
  const key = cacheKey(identity);
  const entry = temperatureCache.get(key);
  if (!entry) return null;
  if (now - entry.savedAt >= Math.min(entry.ttlMs, ttlMs)) { temperatureCache.delete(key); return null; }
  return entry.temperature;
}

export function setCachedTemperature(identity, temperature, { now = Date.now(), ttlMs = DEFAULT_TTL_MS } = {}) {
  const value = finiteTemperature(temperature);
  if (value === null) throw new Error('temperature must be between 0 and 2');
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error('temperature cache TTL must be positive');
  temperatureCache.set(cacheKey(identity), { temperature: value, savedAt: now, ttlMs });
  return value;
}

export function clearTemperatureCache() { temperatureCache.clear(); }

export function assertDecodePolicyUnchanged(expectedHash, observedHash) {
  if (!expectedHash || !observedHash || String(expectedHash).toLowerCase() !== String(observedHash).toLowerCase()) {
    const error = new Error('decodePolicyHash changed or is missing; aborting this session. Run a complete route preflight and create a new offer-acceptance signature before retrying.');
    error.code = 'FLOP_REPREFLIGHT_REQUIRED';
    error.expectedDecodePolicyHash = expectedHash ?? null;
    error.observedDecodePolicyHash = observedHash ?? null;
    throw error;
  }
  return true;
}
