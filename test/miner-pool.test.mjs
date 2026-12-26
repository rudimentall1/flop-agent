import test from 'node:test';
import assert from 'node:assert/strict';
import { recordMinerFailure, activeQuarantines, isMinerQuarantined, isEndpointQuarantined, isMinerModelQuarantined, isPrelockNetworkBackoffActive, recordPrelockTurnFailure, recordSuccessfulTurn, scorePoolCandidate } from '../miner-pool.mjs';

test('TTL quarantine records 400/500/503 with exponential cooldown and reason', () => {
  const state = {};
  const first = recordMinerFailure(state, 'miner-a', 503, 1_000, 'offer busy');
  assert.equal(first.failureCount, 1);
  assert.equal(first.reason, 'HTTP 503: offer busy');
  assert.equal(first.cooldownUntil, 1_000 + 60_000);
  const second = recordMinerFailure(first.state, 'miner-a', 503, 2_000, 'still busy');
  assert.equal(second.cooldownUntil, 2_000 + 2 * 60_000);
  const third = recordMinerFailure(second.state, 'miner-b', 400, 2_000, 'bad request');
  assert.equal(third.cooldownUntil, 2_000 + 60_000);
  const fourth = recordMinerFailure(third.state, 'miner-c', 500, 2_000, 'server error');
  assert.equal(fourth.cooldownUntil, 2_000 + 2 * 60_000);
});

test('expired cooldown returns miner to rotation without deleting history', () => {
  const state = { miners: { 'miner-a': { cooldownUntil: 5_000, reason: 'HTTP 503', failureCount: 2 } } };
  assert.equal(isMinerQuarantined(state, 'miner-a', 4_999), true);
  assert.equal(isMinerQuarantined(state, 'miner-a', 5_000), false);
  assert.deepEqual(activeQuarantines(state, 5_000), {});
  assert.equal(state.miners['miner-a'].failureCount, 2);
});

test('pool score ignores subjective reliability and respects actual affordability', () => {
  const unknown = scorePoolCandidate({ httpStatus: 200, freeSlots: 8, minEscrow: 0.5, freeBalance: 2, reserve: 0, reliability: null });
  const known = scorePoolCandidate({ httpStatus: 200, freeSlots: 8, minEscrow: 0.5, freeBalance: 2, reserve: 0, reliability: 0.7 });
  assert.equal(unknown.eligible, true);
  assert.equal(unknown.reliabilityKnown, false);
  assert.equal(unknown.score, known.score);
  const staleZeroSlots = scorePoolCandidate({ httpStatus: 200, freeSlots: 0, minEscrow: 0.5, freeBalance: 2, reserve: 0 });
  assert.equal(staleZeroSlots.eligible, true, 'cached directory slots must not veto a route before finalized on-chain capacity is checked');
  const missingSlots = scorePoolCandidate({ httpStatus: 200, minEscrow: 0.5, freeBalance: 2, reserve: 0 });
  assert.equal(missingSlots.eligible, true, 'missing cached slot data must not veto a route');
  const underfunded = scorePoolCandidate({ httpStatus: 200, freeSlots: 8, minEscrow: 2.01, freeBalance: 2, reserve: 0 });
  assert.equal(underfunded.affordable, false);
  assert.equal(underfunded.eligible, true, 'wallet balance must not prevent route discovery; paid preflight enforces affordability');
  assert.equal(scorePoolCandidate({ httpStatus: 503, freeSlots: 8, minEscrow: 0.5, freeBalance: 5, reserve: 3 }).eligible, false);
});

test('previously timed-out and refunded miner can be held in TTL quarantine without a permanent avoid entry', () => {
  const result = recordMinerFailure({}, 'miner-timeout', 'timeout', 10_000, 'prior channel timed out; refund confirmed');
  assert.equal(result.cooldownUntil, 10_000 + 2 * 60_000);
  assert.match(result.reason, /timeout.*refund confirmed/);
});

test('prelock turn failures use a short endpoint-only cooldown, extending repeats to at most 4 minutes', () => {
  const first = recordPrelockTurnFailure({}, { endpoint: 'https://m48.flopmesh.com', miner: 'miner-a', model: 'qwen/qwen3-4b', now: 10_000, detail: 'Pre-lock queue deadline exceeded before vLLM lock' });
  assert.equal(first.cooldownUntil, 10_000 + 2 * 60_000);
  assert.equal(isEndpointQuarantined(first.state, 'https://m48.flopmesh.com', 10_001), true);
  assert.equal(isMinerModelQuarantined(first.state, 'miner-a', 'qwen/qwen3-4b', 10_001), false);
  assert.equal(isMinerModelQuarantined(first.state, 'miner-a', 'qwen/qwen3-1.7b', 10_001), false);
  assert.equal(isEndpointQuarantined(first.state, 'https://m48.flopmesh.com', first.cooldownUntil), false);
  const second = recordPrelockTurnFailure(first.state, { endpoint: 'https://m48.flopmesh.com', miner: 'miner-a', model: 'qwen/qwen3-4b', now: 20_000, detail: 'repeated pre-lock failure' });
  assert.equal(second.cooldownUntil, 20_000 + 4 * 60_000);
  assert.equal(isEndpointQuarantined(second.state, 'https://m48.flopmesh.com', 20_001), true);
});

test('prelock queue failures quarantine only the endpoint; they never impose a global network backoff', () => {
  let state = {};
  for (let i = 0; i < 3; i += 1) state = recordPrelockTurnFailure(state, { endpoint: `https://m${48+i}.flopmesh.com`, miner: `miner-${i}`, model: 'qwen/qwen3-4b', now: 10_000 + i * 1000 }).state;
  assert.equal(state.prelockNetwork.count, 3);
  assert.equal(isPrelockNetworkBackoffActive(state, 12_001), false);
  assert.equal(state.prelockNetwork.backoffUntil, 0);
  const reset = recordSuccessfulTurn(state, 13_000);
  assert.equal(reset.prelockNetwork.count, 0);
  assert.equal(isPrelockNetworkBackoffActive(reset, 13_001), false);
});
