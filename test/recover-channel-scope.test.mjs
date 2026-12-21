import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('regression: openFromExplorer is available to the post-loop auto reconciliation', () => {
  const source = readFileSync(new URL('../recover-channel.mjs', import.meta.url), 'utf8');
  const autoBlock = source.indexOf('if (auto) {');
  const declaration = source.indexOf('const openFromExplorer = async () =>');
  const laterCall = source.indexOf('const remaining = await openFromExplorer();');
  assert.ok(autoBlock >= 0 && declaration >= 0 && laterCall >= 0, 'auto recovery flow must retain its explorer lookup');
  assert.ok(declaration < autoBlock, 'openFromExplorer must be declared outside and before the auto-only block');
  assert.ok(laterCall > autoBlock, 'post-loop reconciliation must be able to call the shared explorer lookup');
});

test('recovery RPC connection is bounded before it can hold the shared autopilot lock', () => {
  const source = readFileSync(new URL('../recover-channel.mjs', import.meta.url), 'utf8');
  assert.match(source, /RECOVERY_RPC_CONNECT_TIMEOUT_MS\s*=\s*12_000/);
  assert.match(source, /for \(const endpoint of RPC_ENDPOINTS\)/);
  assert.match(source, /rpcEndpointCandidates\(RPC\)/);
  assert.match(source, /Promise\.race\(\[\s*createApiPromise/);
  assert.doesNotMatch(source, /attempt\s*<\s*10/);
  assert.match(source, /no fresh RPC backend found across configured endpoints/);
});
