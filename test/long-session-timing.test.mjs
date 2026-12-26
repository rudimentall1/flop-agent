import test from 'node:test';
import assert from 'node:assert/strict';
import { effectiveLongSessionTurnBudget } from '../direct-testnet-guard.mjs';

test('signed turn count is not reduced by an agent-invented per-turn timeout or settlement buffer', () => {
  const result = effectiveLongSessionTurnBudget({
    targetTurns: 1024,
    offerMaxTurns: 1024,
    offerMaxDuration: 3600n,
    blockMs: 6000n,
    minTurns: 3,
  });
  assert.equal(result.maxTurns, 1024);
  assert.equal(result.durationSeconds, 21600);
});

test('a short signed duration does not get rejected by a fixed 90s turn estimate or 120s reserve', () => {
  const result = effectiveLongSessionTurnBudget({
    targetTurns: 1024,
    offerMaxTurns: 5,
    offerMaxDuration: 180n,
    blockMs: 6000n,
    minTurns: 3,
  });
  assert.equal(result.maxTurns, 5);
  assert.equal(result.durationSeconds, 1080);
});

test('block duration is converted using the observed chain block time', () => {
  const result = effectiveLongSessionTurnBudget({
    targetTurns: 1024,
    offerMaxTurns: 1024,
    offerMaxDuration: 3600n,
    blockMs: 1000n,
    minTurns: 3,
  });
  assert.equal(result.maxTurns, 1024);
  assert.equal(result.durationSeconds, 3600);
});
