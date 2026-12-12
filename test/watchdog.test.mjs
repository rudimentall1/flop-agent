import test from 'node:test';
import assert from 'node:assert/strict';
import { watchdogDecision } from '../watchdog.mjs';

test('releases a state frozen by a pre-submit failure (real production output)', () => {
  const detail = '\nSTOP: PRE_SUBMIT: Testnet preflight failed on wss://testnet.flop.network; no channel-opening transaction was submitted. primary mailbox returned HTTP 503';
  assert.equal(watchdogDecision({ status: 'manual_reconcile_required', detail }).action, 'release');
});

test('never releases a possibly paid operation', () => {
  assert.equal(watchdogDecision({ status: 'manual_reconcile_required', detail: 'STOP: channel open timed out' }).action, 'none');
  assert.equal(watchdogDecision({ status: 'running', detail: 'PRE_SUBMIT: x' }).action, 'none');
  assert.equal(watchdogDecision(null).action, 'none');
});
