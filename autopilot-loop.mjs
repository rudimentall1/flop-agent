import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { nextAutopilotDelayMs } from './autopilot-loop-policy.mjs';

const ROOT = process.env.FLOP_AGENT_ROOT ?? '/opt/flop-agent';
const STATE_FILE = process.env.FLOP_AUTO_STATE_FILE ?? '/root/.flop/direct-auto-state.json';
const RUNNER = process.env.FLOP_DIRECT_AUTO_SCRIPT ?? 'direct-auto.mjs';
let stopping = false;
let activeChild = null;
let sleepResolve = null;

function readState() {
  try {
    const stat = fs.lstatSync(STATE_FILE);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('autopilot state is not a regular file');
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function sleep(ms) {
  return new Promise(resolve => {
    sleepResolve = resolve;
    setTimeout(() => {
      sleepResolve = null;
      resolve();
    }, ms);
  });
}

function runCycle() {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [RUNNER], {
      cwd: ROOT,
      env: process.env,
      stdio: 'inherit',
    });
    activeChild = child;
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      if (activeChild === child) activeChild = null;
      resolve(result);
    };
    child.once('error', error => finish({ code: null, error: error.message }));
    child.once('close', code => finish({ code }));
  });
}

function requestStop(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`[autopilot-loop] received ${signal}; stopping after current child exits`);
  sleepResolve?.();
}

process.on('SIGTERM', () => requestStop('SIGTERM'));
process.on('SIGINT', () => requestStop('SIGINT'));

console.log('[autopilot-loop] continuous worker started');
while (!stopping) {
  const startedAt = Date.now();
  const result = await runCycle();
  if (stopping) break;

  let state;
  try {
    state = readState();
  } catch (error) {
    console.error(`[autopilot-loop] cannot read state: ${error.message}`);
    state = null;
  }

  const unresolvedPaidState = ['running', 'pending', 'manual_reconcile_required'].includes(String(state?.status ?? '').toLowerCase());
  const delayMs = result.error || result.code !== 0
    ? (unresolvedPaidState ? nextAutopilotDelayMs(state, Date.now()) : 30_000)
    : nextAutopilotDelayMs(state, Date.now());
  console.log(JSON.stringify({
    event: 'cycle_finished',
    childExitCode: result.code,
    childError: result.error ?? null,
    state: state?.status ?? 'missing',
    failureClass: state?.failureClass ?? null,
    elapsedMs: Date.now() - startedAt,
    nextCycleInMs: delayMs,
  }));
  await sleep(delayMs);
}
console.log('[autopilot-loop] stopped');
