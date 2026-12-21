import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../direct-testnet.mjs', import.meta.url), 'utf8');

test('RPC cleanup never waits indefinitely for a dead WebSocket disconnect handshake', () => {
  assert.ok(source.includes('async function disconnectApi(api, timeoutMs = 2_000)'));
  const helper = source.slice(source.indexOf('async function disconnectApi'), source.indexOf('async function connectWithRetry'));
  assert.ok(helper.includes('Promise.race'));
  assert.ok(helper.includes('setTimeout(resolve, timeoutMs)'));
  assert.ok(source.includes('await disconnectApi(api)'));
  assert.ok(!source.includes('await api?.disconnect().catch'));
  assert.ok(!source.includes('await api.disconnect().catch'));
});
