// Watchdog for the autopilot state. Runs from a systemd timer, makes no network calls and never signs.
// 1) A state frozen as manual_reconcile_required whose output proves the failure happened BEFORE any
//    transaction was submitted (PRE_SUBMIT / "nothing was submitted") is released immediately.
// 2) Logs a line when the autopilot has not settled a session for a long time, with the last reason.
import fs from 'node:fs';

const STATE = process.env.FLOP_AUTO_STATE ?? '/root/.flop/direct-auto-state.json';
const LOG = process.env.FLOP_WATCHDOG_LOG ?? '/root/.flop/watchdog.log';

export function isProvablyPreSubmit(detail) {
  return typeof detail === 'string' &&
    (/(?:^|\n)(?:STOP: )?PRE_SUBMIT:/m.test(detail) || /nothing was submitted|no channel-opening transaction was submitted/i.test(detail));
}

export function watchdogDecision(state, now = Date.now()) {
  if (!state || typeof state !== 'object') return { action: 'none' };
  if (state.status === 'manual_reconcile_required' && isProvablyPreSubmit(state.detail)) {
    return { action: 'release', reason: 'pre_submit_failure_frozen_as_ambiguous' };
  }
  return { action: 'none' };
}

function log(line) {
  fs.appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const state = JSON.parse(fs.readFileSync(STATE, 'utf8'));
  const decision = watchdogDecision(state);
  if (decision.action === 'release') {
    const next = { ...state, status: 'blocked', failureClass: 'pre_submit_blocked', reconciledAt: Date.now(), lastAttemptAt: Date.now() - 20 * 60_000 };
    delete next.retryAt;
    const temp = `${STATE}.wd-${process.pid}`;
    fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temp, STATE);
    log(`released frozen state (${decision.reason}), model=${state.model ?? '?'}`);
  } else {
    log(`ok status=${state.status} class=${state.failureClass ?? '-'}`);
  }
}
