import { disconnectApi } from './rpc-cleanup.mjs';

const DEFAULT_RPC_FALLBACKS = 'wss://flop-testnet-rpc.rubynodes.io/';

export function rpcEndpointCandidates(primary, fallbackList = process.env.FLOP_TESTNET_WRITE_RPC_FALLBACKS ?? DEFAULT_RPC_FALLBACKS) {
  const values = [primary, ...String(fallbackList ?? '').split(/[\s,;]+/)];
  const seen = new Set();
  return values.map(value => String(value ?? '').trim()).filter(value => {
    if (!/^wss?:\/\//i.test(value) || seen.has(value)) return false;
    seen.add(value);
    return true;
  });
}

export async function connectWithRpcFailover(connect, endpoints, options = {}) {
  if (typeof connect !== 'function') throw new TypeError('RPC connector must be a function');
  const candidates = [...new Set((endpoints ?? []).filter(value => /^wss?:\/\//i.test(String(value))))];
  const { validate, disconnectTimeoutMs = 2_000, ...connectOptions } = options;
  if (!candidates.length) throw new Error('no valid WebSocket RPC endpoints configured');
  let lastError;
  for (const endpoint of candidates) {
    let api = null;
    try {
      api = await connect(endpoint, undefined, connectOptions);
      if (typeof validate === 'function') await validate(api, endpoint);
      return api;
    } catch (error) {
      lastError = error;
      await disconnectApi(api, disconnectTimeoutMs);
      if (/genesis/i.test(String(error?.message ?? error))) throw error;
    }
  }
  throw new Error(`all configured Testnet RPC endpoints failed: ${lastError?.message ?? 'unknown connection error'}`, { cause: lastError });
}
