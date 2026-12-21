import test from 'node:test';
import assert from 'node:assert/strict';
import { disconnectApi } from '../rpc-cleanup.mjs';

test('disconnect cleanup returns when a dead WebSocket never completes its close handshake', async () => {
  const started = Date.now();
  await disconnectApi({ disconnect: () => new Promise(() => {}) }, 15);
  assert.ok(Date.now() - started < 250);
});

test('disconnect cleanup waits for a normal close and absorbs close errors', async () => {
  let closed = false;
  await disconnectApi({ disconnect: async () => { closed = true; } }, 100);
  assert.equal(closed, true);
  await disconnectApi({ disconnect: async () => { throw new Error('socket already closed'); } }, 100);
});
