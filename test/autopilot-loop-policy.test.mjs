import test from 'node:test';
import assert from 'node:assert/strict';
import { nextAutopilotDelayMs } from '../autopilot-loop-policy.mjs';

test('starts the next paid cycle promptly after a settled session', () => {
  assert.equal(nextAutopilotDelayMs({ status: 'success' }, 1000), 2000);
});

test('honors an explicit retry time instead of hammering discovery', () => {
  assert.equal(nextAutopilotDelayMs({ status: 'blocked', retryAt: new Date(11000).toISOString() }, 1000), 10000);
});

test('rechecks ambiguous paid operations promptly without starting a new paid operation', () => {
  assert.equal(nextAutopilotDelayMs({ status: 'manual_reconcile_required' }, 1000), 15000);
});

test('honors direct-auto waiting retryAt instead of treating stale success as complete', () => {
  assert.equal(nextAutopilotDelayMs({ status: 'waiting', retryAt: new Date(61000).toISOString() }, 1000), 60000);
});

test('does not spin when a stale retryAt is already in the past', () => {
  assert.equal(nextAutopilotDelayMs({ status: 'blocked', retryAt: new Date(500).toISOString() }, 1000), 15000);
});

test('retries a clean pre-submit failure without waiting for a daily schedule', () => {
  assert.equal(nextAutopilotDelayMs({ status: 'blocked' }, 1000), 15000);
});

test('rechecks an interrupted in-flight cycle promptly on the reconciliation path', () => {
  assert.equal(nextAutopilotDelayMs({ status: 'running' }, 1000), 15000);
});

test('uses a short retry for an unknown state instead of permanently stopping', () => {
  assert.equal(nextAutopilotDelayMs({ status: 'unexpected_new_state' }, 1000), 30000);
});
