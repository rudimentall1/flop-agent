import test from 'node:test';
import assert from 'node:assert/strict';
import { rpcEndpointCandidates, connectWithRpcFailover } from '../rpc-failover.mjs';

test('RPC candidates preserve primary order, remove duplicates, and ignore invalid schemes', () => {
  assert.deepEqual(rpcEndpointCandidates('wss://primary.example', 'wss://backup.example,https://read.example,wss://primary.example,ftp://bad'), [
    'wss://primary.example', 'wss://backup.example',
  ]);
});

test('RPC failover advances only after a failed connection and passes genesis verification to each endpoint', async () => {
  const tried = [];
  const result = await connectWithRpcFailover(async (endpoint, _unused, options) => {
    tried.push({ endpoint, options });
    if (endpoint.includes('primary')) throw new Error('connection timeout');
    return { endpoint };
  }, ['wss://primary.example', 'wss://backup.example'], { expectedGenesisHash: '0xabc', timeoutMs: 12000 });
  assert.equal(result.endpoint, 'wss://backup.example');
  assert.deepEqual(tried.map(x => x.endpoint), ['wss://primary.example', 'wss://backup.example']);
  assert.equal(tried[1].options.expectedGenesisHash, '0xabc');
});

test('RPC failover stops immediately on genesis mismatch and never tries another network', async () => {
  const tried = [];
  await assert.rejects(() => connectWithRpcFailover(async endpoint => {
    tried.push(endpoint);
    throw new Error('expected genesis hash mismatch');
  }, ['wss://primary.example', 'wss://backup.example'], {}), /genesis/i);
  assert.deepEqual(tried, ['wss://primary.example']);
});

test('RPC failover releases a connected but stale backend before using the next endpoint', async () => {
  const tried = []; const disconnected = [];
  const result = await connectWithRpcFailover(async endpoint => {
    tried.push(endpoint); return { endpoint, disconnect: async () => disconnected.push(endpoint) };
  }, ['wss://stale.example', 'wss://fresh.example'], {
    validate: async api => { if (api.endpoint.includes('stale')) throw new Error('stale finalized head'); },
  });
  assert.equal(result.endpoint, 'wss://fresh.example');
  assert.deepEqual(tried, ['wss://stale.example', 'wss://fresh.example']);
  assert.deepEqual(disconnected, ['wss://stale.example']);
});

test('RPC failover does not hang while closing a failed WebSocket', async () => {
  const tried = [];
  const started = Date.now();
  const result = await connectWithRpcFailover(async endpoint => {
    tried.push(endpoint);
    if (endpoint.includes('primary')) return { disconnect: () => new Promise(() => {}) };
    return { endpoint };
  }, ['wss://primary.example', 'wss://backup.example'], {
    validate: async (_api, endpoint) => { if (endpoint.includes('primary')) throw new Error('stale finalized head'); },
    disconnectTimeoutMs: 15,
  });
  assert.equal(result.endpoint, 'wss://backup.example');
  assert.deepEqual(tried, ['wss://primary.example', 'wss://backup.example']);
  assert.ok(Date.now() - started < 250);
});
