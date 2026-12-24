import test from 'node:test';
import assert from 'node:assert/strict';
import { nextAutopilotDelayMs } from '../autopilot-loop-policy.mjs';

test('starts the next paid cycle promptly after a settled session', () => {
  assert.equal(nextAutopilotDelayMs({ status: 'success' }, 1000), 2000);
});

test('honors an explicit retry time instead of hammering discovery', () => {
  assert.equal(nextAutopilotDelayMs({ status: 'blocked', retryAt: new Date(11000).toISOString() }, 1000), 10000);
});

test('keeps ambiguous paid operations in reconciliation with a slow retry', () => {
  assert.equal(nextAutopilotDelayMs({ status: 'manual_reconcile_required' }, 1000), 300000);
});

test('retries a clean pre-submit failure without waiting for a daily schedule', () => {
  assert.equal(nextAutopilotDelayMs({ status: 'blocked' }, 1000), 15000);
});
