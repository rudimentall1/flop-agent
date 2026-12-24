import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { parseFlopAmount, formatFlopAmount, evaluateDirectAutoRun, directAutoProbeDecision, settledInferenceSpendRaw, effectivePreflightEscrow, calculateAffordablePreflightEscrow, chooseAffordableCandidate, isDefinitelyPreSubmitFailure, isVerifiedDispatchFailure, budgetedOpenFee, canAutoReconcile, parseIgnoredOpenChannels, isRpcUnavailableText, activeAvoidMiners, parseAvoidMiners, isNodeStale, extractSubmittedMiner, isMinerTurnTimeout, minerAvoidanceMs, isZeroTurnMinerQueueFailure, isCapacityRaceText, isSettledComputeReport, orphanedChannelRoute, isFinalizedFailedOpenEvidence, isKnownOrphanedOpenEvidence, isAbandonableZeroTurnOrphanReport, isSafePreSubmitNoOpenReport, carryForwardAutopilotSafetyState } from './direct-testnet-guard.mjs';

const ROOT = '/opt/flop-agent';
const REPORT_DIR = path.join(ROOT, 'reports');
const STATE_FILE = '/root/.flop/direct-auto-state.json';
let IGNORED_OPEN_CHANNELS = parseIgnoredOpenChannels(process.env.FLOP_IGNORE_OPEN_CHANNELS);
const MODELS = (process.env.FLOP_AUTO_MODELS ?? 'qwen/qwen3-4b,qwen/qwen3-1.7b').split(',').map(value => value.trim()).filter(Boolean);
// Post-runtime-1014057 Agent Vouchers track verified aggregate G_n, not escrow size.
// Escrow is only the spend ceiling; long-session metering must determine the useful session size.
const ESCROW_CAP = parseFlopAmount(process.env.FLOP_AUTO_MAX_ESCROW ?? '340282366920938463463.374607431768211455');
// `let`: raised to the keepalive caps for one run when the faucet needs a settled spend.
let MAX_OPEN_FEE = parseFlopAmount(process.env.FLOP_MAX_OPEN_FEE ?? '340282366920938463463.374607431768211455');
let MAX_FEE_MULTIPLIER = parseFlopAmount(process.env.FLOP_MAX_FEE_MULTIPLIER ?? '340282366920938463463.374607431768211455');
// Faucet keepalive: the next refill requires a settled spend after the last grant. If none happened
// within FLOP_KEEPALIVE_AFTER_HOURS, accept a pricier fee window once so the daily refill keeps flowing.
// Disabled unless FLOP_KEEPALIVE_MAX_OPEN_FEE is set.
const KEEPALIVE_MAX_OPEN_FEE = process.env.FLOP_KEEPALIVE_MAX_OPEN_FEE ? parseFlopAmount(process.env.FLOP_KEEPALIVE_MAX_OPEN_FEE) : null;
const KEEPALIVE_MAX_FEE_MULTIPLIER = process.env.FLOP_KEEPALIVE_MAX_FEE_MULTIPLIER ?? '200';
const KEEPALIVE_AFTER_MS = Number(process.env.FLOP_KEEPALIVE_AFTER_HOURS ?? '6') * 3_600_000;
const FAUCET_STATE_FILE = '/root/.flop/agent-claim-state.json';
const FEE_WINDOW_WAIT_SECONDS = Number(process.env.FLOP_FEE_WINDOW_WAIT_SECONDS ?? '0');
const WAIT_FOR_FEE_WINDOW = Number.isInteger(FEE_WINDOW_WAIT_SECONDS) && FEE_WINDOW_WAIT_SECONDS > 0;
// Keep a fixed operating float, while the rest of the free balance remains available
// for verified inference. The cap is calculated from the live fee quote on every run.
const RESERVE = parseFlopAmount(process.env.FLOP_AUTO_RESERVE ?? '0');
const DAILY_CAP = parseFlopAmount(process.env.FLOP_DAILY_CAP ?? '340282366920938463463.374607431768211455');
// The direct-status child must be allowed to finish the configured signed-offer route search.
const ROUTE_PROBE_TIMEOUT_MS = Math.max(120_000, (Number(process.env.FLOP_ROUTE_BUDGET_SECONDS ?? '120') + 30) * 1000);
// The chain SLA is block-based, not wall-clock based. During the 2026-12-18 incident
// 3,596 SLA blocks took materially longer than the nominal 20-minute channel duration.
// Keep the child alive long enough to execute the SDK's own on-chain timeout/refund path.
const SESSION_WALL_TIMEOUT_MULTIPLIER = 10;
const TIMEOUT_MS = Math.max(25 * 60_000, 1200 * SESSION_WALL_TIMEOUT_MULTIPLIER * 1000) +
  (WAIT_FOR_FEE_WINDOW ? FEE_WINDOW_WAIT_SECONDS * 1000 : 0);
const AGENT_ADDRESS = process.env.FLOP_AGENT_ADDRESS ?? '5CwFhhZoS2LP5tWAzurDznL949zEemjePH1XBdw6grgyrEPB';
const GENESIS = process.env.FLOP_TESTNET_GENESIS ?? '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
const EXPLORER_CHANNELS_URL = 'https://testnet.flopscan.io/api/compute-channels?agent=';
const PROMPT = 'Write a detailed technical explanation of how an autonomous inference marketplace can route requests among independent GPU miners. Cover signed offers, endpoint proof, calibration, model identity, latency, reliability scoring, escrow, cooperative settlement, and safe failover. Use clear sections and concrete examples. Use the full available response budget.';

function writeState(state) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true, mode: 0o700 });
  const temp = `${STATE_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  fs.renameSync(temp, STATE_FILE);
  fs.chmodSync(STATE_FILE, 0o600);
}

function readState() {
  if (!fs.existsSync(STATE_FILE)) return null;
  const stat = fs.lstatSync(STATE_FILE);
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o600) throw new Error('autopilot state must be a regular mode-600 file');
  return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
}

function runNode(args, timeoutMs, envOverrides = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, args, { cwd: ROOT, env: { ...process.env, ...envOverrides }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    child.stdout.on('data', chunk => { stdout += chunk.toString(); });
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    child.on('error', error => finish({ code: null, error: error.message, stdout, stderr }));
    child.on('close', code => finish({ code, stdout, stderr }));
    // A child stuck in an RPC call or a socket read may ignore SIGTERM; give it 5 s and then SIGKILL.
    // (2026-12-16: a timed-out run left an OPEN channel because the killed child never closed it.)
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      const hard = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 5000);
      hard.unref();
      finish({ code: null, timedOut: true, stdout, stderr });
    }, timeoutMs);
  });
}

function latestPreflight(stdout) {
  try { return JSON.parse(stdout.trim()); }
  catch { throw new Error('direct-status did not return valid JSON'); }
}

function dailySuccessfulSpend(now = Date.now()) {
  if (!fs.existsSync(REPORT_DIR)) return 0n;
  let total = 0n;
  for (const name of fs.readdirSync(REPORT_DIR)) {
    if (!/^direct-testnet-[0-9]+\.json$/.test(name)) continue;
    try {
      const report = JSON.parse(fs.readFileSync(path.join(REPORT_DIR, name), 'utf8'));
      const completed = Date.parse(report.completed_at ?? '');
      if (completed < now - 86_400_000 || completed > now) continue;
      total += settledInferenceSpendRaw(report);
    } catch { /* Ignore incomplete reports. */ }
  }
  return total;
}

function latestSuccessfulReport(afterMs) {
  if (!fs.existsSync(REPORT_DIR)) return null;
  const files = fs.readdirSync(REPORT_DIR)
    .filter(name => /^direct-testnet-[0-9]+\.json$/.test(name))
    .map(name => path.join(REPORT_DIR, name))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  for (const file of files) {
    try {
      const report = JSON.parse(fs.readFileSync(file, 'utf8'));
      const settlementTx = String(report.settlement?.txHash ?? '');
      if (Date.parse(report.completed_at ?? '') >= afterMs && report.channel_state === 'Closed' &&
          isSettledComputeReport(report) && report.settlement_tx === settlementTx &&
          Number(report.agent_voucher_delta_flop ?? 0) > 0) return { file, report };
    } catch { /* Ignore incomplete reports. */ }
  }
  return null;
}

function hasManualDirectAsk() {
  const result = spawnSync('pgrep', ['-f', 'node agent.mjs direct-ask'], { encoding: 'utf8' });
  return result.status === 0 && result.stdout.trim().split('\n').some(line => {
    const pid = Number(line.trim());
    return Number.isInteger(pid) && pid !== process.pid;
  });
}

async function fetchAgentChannels() {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(EXPLORER_CHANNELS_URL + AGENT_ADDRESS, { signal: AbortSignal.timeout(20000) });
      if (response.ok) {
        const body = await response.json();
        const list = body.items ?? body.channels ?? body.data ?? body;
        if (Array.isArray(list)) return list;
      } else if (![429, 500, 502, 503, 504].includes(response.status)) {
        return null;
      }
    } catch { /* retry transient explorer/network failures; reconciliation remains fail-closed */ }
    if (attempt < 3) await new Promise(resolve => setTimeout(resolve, 750 * attempt));
  }
  return null;
}

// Clears an old running/manual-reconcile state only when no non-ignored open channel remains;
// explicitly allowlisted legacy channels stay untouched and all other open channels remain blocking.
function finalizedFailedOpenInRecentJournals(previous) {
  const root = '/root/.flop/long-session-journals';
  if (!previous || !fs.existsSync(root)) return false;
  const days = fs.readdirSync(root).filter(name => /^\d{4}-\d{2}-\d{2}$/.test(name)).sort().reverse().slice(0, 3);
  for (const day of days) {
    const dir = path.join(root, day);
    for (const name of fs.readdirSync(dir).filter(value => value.endsWith('.json'))) {
      try {
        const journal = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
        if (isFinalizedFailedOpenEvidence(previous, journal, AGENT_ADDRESS)) return true;
      } catch { /* An unreadable journal is not reconciliation evidence. */ }
    }
  }
  return false;
}

function knownOrphanedOpenChannels(previous) {
  const root = '/root/.flop/long-session-journals';
  if (!previous || !fs.existsSync(root)) return [];
  const days = fs.readdirSync(root).filter(name => /^\d{4}-\d{2}-\d{2}$/.test(name)).sort().reverse().slice(0, 3);
  const channels = [];
  for (const day of days) {
    const dir = path.join(root, day);
    for (const name of fs.readdirSync(dir).filter(value => value.endsWith('.json'))) {
      try {
        const journal = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
        if (journal.owner !== AGENT_ADDRESS || journal.genesis !== GENESIS) continue;
        for (const record of journal.channels ?? []) {
          const probeState = { status: 'manual_reconcile_required', miner: record.miner, submittedMiner: record.miner };
          if (isKnownOrphanedOpenEvidence(probeState, { ...journal, channels: [record] }, AGENT_ADDRESS)) channels.push({ channel: record.channel, miner: record.miner, note: record.note, turns: Number(record.turns ?? 0) });
        }
      } catch (error) {
        if (!(error instanceof SyntaxError)) console.warn(`[orphan-scan] skipped ${name}: ${error.message}`);
        /* malformed or partial journals are never ignore evidence */
      }
    }
  }
  return channels;
}

function knownPreSubmitNoOpenReport(previous) {
  const match = String(previous?.detail ?? '').match(/"evidence_file"\s*:\s*"([^"]+)"/);
  const reportPath = match?.[1];
  if (!reportPath || !reportPath.startsWith('/opt/flop-agent/reports/direct-testnet-') || !fs.existsSync(reportPath)) return null;
  try {
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    if (!isSafePreSubmitNoOpenReport(report) || report.miner !== previous.miner || report.model !== previous.model || report.endpoint !== previous.endpoint) return null;
    const completedAt = Date.parse(report.completed_at ?? '');
    const attemptAt = Number(previous.lastAttemptAt || previous.startedAt || 0);
    if (!Number.isFinite(completedAt) || !attemptAt || Math.abs(completedAt - attemptAt) > 5 * 60_000) return null;
    return { report, reportPath };
  } catch { return null; }
}

async function autoReconcile(previous, now) {
  if (!previous) return previous;
  const orphaned = knownOrphanedOpenChannels(previous);
  if (orphaned.length > 0) {
    IGNORED_OPEN_CHANNELS = [...new Set([...IGNORED_OPEN_CHANNELS, ...orphaned.map(item => String(item.channel).toLowerCase())])];
    process.env.FLOP_IGNORE_OPEN_CHANNELS = IGNORED_OPEN_CHANNELS.join(',');
  }
  const previousMiners = new Set([previous.submittedMiner, previous.miner].filter(Boolean).map(value => String(value)));
  const matchingOrphaned = orphaned.filter(item => previousMiners.has(String(item.miner)));
  if (previous.status === 'manual_reconcile_required') {
    const reportMatch = String(previous.detail ?? '').match(/\"evidence_file\"\s*:\s*\"([^\"]+)\"/);
    const reportPath = reportMatch?.[1];
    if (reportPath && reportPath.startsWith('/opt/flop-agent/reports/direct-testnet-') && fs.existsSync(reportPath)) {
      try {
        const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
        if (isAbandonableZeroTurnOrphanReport(report, previous)) {
          const channel = String(report.channel_id).toLowerCase();
          const ignoredOpenChannels = [...new Set([...(previous.ignoredOrphanChannels ?? []), channel])];
          IGNORED_OPEN_CHANNELS = [...new Set([...IGNORED_OPEN_CHANNELS, channel])];
          process.env.FLOP_IGNORE_OPEN_CHANNELS = IGNORED_OPEN_CHANNELS.join(',');
          const avoidMiners = { ...(previous.avoidMiners ?? {}), [report.miner]: now + 2 * 60_000 };
          const state = { ...previous, status: 'blocked', failureClass: 'zero_turn_orphan_abandoned', reason: `zero-turn orphan ${channel} retained for recovery; continue discovery with another miner`, lastAttemptAt: 0, avoidMiners, ignoredOrphanChannels, abandonedOrphanEvidence: reportPath };
          writeState(state);
          console.log(JSON.stringify({ status: 'auto_reconciled_zero_turn_orphan', channel, miner: report.miner, retry: 'fresh miner discovery', escrow: 'retained in spend journal; not treated as refunded' }));
          return state;
        }
      } catch (error) { console.warn(`[orphan-report] not safe to auto-abandon: ${error.message}`); }
    }
    const preSubmit = knownPreSubmitNoOpenReport(previous);
    if (preSubmit) {
      const avoidMiners = { ...(previous.avoidMiners ?? {}), [preSubmit.report.miner]: now + 60_000 };
      const state = { ...previous, status: 'blocked', failureClass: 'no_verified_route', reason: 'previous attempt failed before channel/escrow creation; retry with a fresh signed route', lastAttemptAt: 0, avoidMiners, preSubmitNoOpenEvidence: preSubmit.reportPath };
      writeState(state);
      console.log(JSON.stringify({ status: 'auto_reconciled_pre_submit_no_open', reportPath: preSubmit.reportPath, miner: preSubmit.report.miner, retry: 'fresh route' }));
      return state;
    }
  }
  if (previous.status === 'manual_reconcile_required' && matchingOrphaned.length > 0) {
    const latest = matchingOrphaned[0];
    const cooldown = minerAvoidanceMs({ output: [latest.note, previous.detail, previous.reason].filter(Boolean).join(' ') });
    const avoidMiners = cooldown > 0 ? { ...(previous.avoidMiners ?? {}), [latest.miner]: now + cooldown } : (previous.avoidMiners ?? {});
    const state = { ...previous, status: 'blocked', failureClass: 'miner_queue_busy', reason: `known orphan channel ${latest.channel} left to flop-recover; continue with another verified miner`, lastAttemptAt: 0, avoidMiners, ignoredOrphanChannels: orphaned.map(item => item.channel) };
    writeState(state);
    console.log(JSON.stringify({ status: 'auto_reconciled_orphaned_channel', ignoredOpenChannels: orphaned.map(item => item.channel), retry: 'fresh miner discovery' }));
    return state;
  }
  if (!['running', 'pending', 'manual_reconcile_required'].includes(previous.status)) return previous;
  // A finalized dispatch failure with exact journal proof is conclusive: the open extrinsic
  // reverted, no channel exists, and only the finalized network fee was charged. Do not let an
  // unavailable Explorer turn this known-safe case into a permanent manual lock.
  if (finalizedFailedOpenInRecentJournals(previous)) {
    const state = { ...previous, status: 'blocked', failureClass: 'dispatch_rejected', reason: 'finalized OfferNonceUsed failed-open reconciled from wallet spend journal; fresh miner offer may be requested', reconciledAt: now, lastAttemptAt: 0, avoidMiners: {} };
    writeState(state);
    console.log(JSON.stringify({ status: 'auto_reconciled_failed_open', miner: state.submittedMiner || state.miner, networkFeeOnly: true, routeSearch: 'fresh_multi_miner' }));
    return state;
  }
  const channels = await fetchAgentChannels();
  const verdict = canAutoReconcile(previous, channels, now, 12 * 60 * 1000, IGNORED_OPEN_CHANNELS);
  if (!verdict.ok) return previous;
  const state = {
    ...previous,
    status: 'blocked',
    failureClass: 'auto_reconciled',
    reason: 'stale ' + previous.status + ' state cleared: explorer shows no non-ignored open channel for this wallet',
    reconciledAt: now,
    lastAttemptAt: 0,
  };
  writeState(state);
  console.log(JSON.stringify({ status: 'auto_reconciled', previousStatus: previous.status, channelsChecked: channels.length, ignoredLegacyChannels: IGNORED_OPEN_CHANNELS }));
  return state;
}

function lastFaucetGrantAt() {
  try {
    const value = Number(JSON.parse(fs.readFileSync(FAUCET_STATE_FILE, 'utf8')).confirmedAt);
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch { return null; }
}

async function faucetKeepaliveNeeded(now) {
  if (KEEPALIVE_MAX_OPEN_FEE === null) return { needed: false, reason: 'disabled' };
  const grantAt = lastFaucetGrantAt();
  if (grantAt === null) return { needed: false, reason: 'no_grant_recorded' };
  if (now - grantAt < KEEPALIVE_AFTER_MS) return { needed: false, reason: 'grant_recent' };
  if (latestSuccessfulReport(grantAt)) return { needed: false, reason: 'settled_after_grant_local' };
  const channels = await fetchAgentChannels();
  if (channels === null) return { needed: false, reason: 'explorer_unavailable' };
  const settledAfter = channels.some(channel => String(channel?.status).toLowerCase() === 'settled' && Number(channel?.openedAt ?? 0) > grantAt);
  return settledAfter ? { needed: false, reason: 'settled_after_grant_explorer' } : { needed: true, reason: 'no_settled_spend_since_grant', grantAt };
}

const MAX_FINALIZED_LAG_BLOCKS = Number(process.env.FLOP_MAX_FINALIZED_LAG_BLOCKS ?? '150');

async function networkHeadReference() {
  try {
    const response = await fetch('https://testnet.flopscan.io/api/stats', { signal: AbortSignal.timeout(8000) });
    if (!response.ok) return null;
    const head = Number((await response.json())?.latestBlockNumber);
    return Number.isSafeInteger(head) && head > 0 ? head : null;
  } catch {
    return null;
  }
}

// The public RPC is load-balanced over nodes that can trail by hundreds of blocks; a stale read showed
// 0.5 FLOP right after a 19 FLOP grant and the autopilot concluded "no budget". Re-run the read-only
// status when its finalized block trails the network head. No transaction is involved.
function previousOrphanedRoute(previous) {
  try {
    if (!previous?.report) return null;
    const reportPath = path.resolve(previous.report);
    const reportsRoot = path.resolve(REPORT_DIR) + path.sep;
    if (!reportPath.startsWith(reportsRoot)) return null;
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    return orphanedChannelRoute(previous, report);
  } catch { return null; }
}

async function runFreshStatus(model, recoveryRoute = null) {
  const routeEnv = recoveryRoute && recoveryRoute.model === model ? {
    FLOP_PREFERRED_MINER: recoveryRoute.miner,
    FLOP_PREFERRED_ENDPOINT: recoveryRoute.endpoint,
    FLOP_PREFERRED_MINER_ONLY: '1',
  } : {};
  let run;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    run = await runNode(['agent.mjs', 'direct-status', model], ROUTE_PROBE_TIMEOUT_MS, routeEnv);
    if (run.code !== 0) return run;
    let parsed;
    try { parsed = latestPreflight(run.stdout); } catch { return run; }
    const reference = await networkHeadReference();
    if (reference === null || !isNodeStale(Number(parsed.finalized_block), reference, MAX_FINALIZED_LAG_BLOCKS)) return run;
    await new Promise(resolve => setTimeout(resolve, 4000));
  }
  return run;
}

async function main() {
  fs.mkdirSync(REPORT_DIR, { recursive: true, mode: 0o700 });
  const now = Date.now();
  const previous = await autoReconcile(readState(), now);
  // Miners that rejected an open recently are excluded from route search (read by direct-testnet.mjs).
  const avoidNow = activeAvoidMiners(previous?.avoidMiners, now);
  const configuredAvoid = parseAvoidMiners(process.env.FLOP_AVOID_MINERS);
  process.env.FLOP_AVOID_MINERS = [...new Set([...configuredAvoid, ...Object.keys(avoidNow)])].join(',');
  const probeDecision = directAutoProbeDecision(previous, now);
  if (!probeDecision.run) {
    writeState({
      ...(previous ?? {}),
      status: ['running', 'pending'].includes(previous?.status) ? previous.status : (probeDecision.reason === 'manual_reconciliation_required' ? 'manual_reconcile_required' : 'waiting'),
      failureClass: probeDecision.failureClass ?? previous?.failureClass ?? null,
      retryAt: probeDecision.retryAt ? new Date(probeDecision.retryAt).toISOString() : null,
      lastAttemptAt: previous?.lastAttemptAt ?? now,
      reason: probeDecision.reason,
    });
    console.log(JSON.stringify({
      status: probeDecision.reason === 'manual_reconciliation_required' ? 'manual_reconciliation_required' : 'waiting',
      reason: probeDecision.reason,
      retryAt: probeDecision.retryAt ? new Date(probeDecision.retryAt).toISOString() : null,
      networkRequestsSent: 0,
    }, null, 2));
    return;
  }
  if (hasManualDirectAsk()) {
    const state = { ...(previous ?? {}), status: 'blocked', reason: 'another direct-ask process is already running', failureClass: 'manual_conflict', lastAttemptAt: Date.now() };
    writeState(state);
    console.log(JSON.stringify({ status: 'blocked', reason: state.reason }, null, 2));
    return;
  }

  const keepalive = WAIT_FOR_FEE_WINDOW ? await faucetKeepaliveNeeded(now) : { needed: false, reason: 'fee_window_disabled' };
  if (keepalive.needed && KEEPALIVE_MAX_OPEN_FEE > MAX_OPEN_FEE) {
    MAX_OPEN_FEE = KEEPALIVE_MAX_OPEN_FEE;
    MAX_FEE_MULTIPLIER = parseFlopAmount(KEEPALIVE_MAX_FEE_MULTIPLIER);
    process.env.FLOP_MAX_FEE_MULTIPLIER = KEEPALIVE_MAX_FEE_MULTIPLIER; // inherited by direct-ask
  }
  console.log(JSON.stringify({ policy: keepalive.needed ? 'faucet_keepalive' : 'cheap_window', reason: keepalive.reason, maxOpenFeeFlop: formatFlopAmount(MAX_OPEN_FEE), maxFeeMultiplier: formatFlopAmount(MAX_FEE_MULTIPLIER) }));

  const spent = dailySuccessfulSpend();
  const failures = [];
  let free = null;
  let chosen = null;
  let affordableCap = null;
  let feeMultiplierBlocked = false;
  let observedFeeMultiplier = null;

  const recoveryRoute = previousOrphanedRoute(previous);
  if (recoveryRoute) console.log(JSON.stringify({ policy: 'orphan_reuse', channelId: recoveryRoute.channelId, miner: recoveryRoute.miner, endpoint: recoveryRoute.endpoint, routeSearch: 'pinned_to_existing_open_channel' }));
  for (const model of MODELS) {
    let preflightRun = await runFreshStatus(model, recoveryRoute);
    if (preflightRun.code !== 0) {
      failures.push(model + ': ' + (preflightRun.stderr || preflightRun.stdout).slice(-1200));
      continue;
    }

    let candidatePreflight;
    try { candidatePreflight = latestPreflight(preflightRun.stdout); }
    catch (error) {
      failures.push(model + ': ' + error.message);
      continue;
    }

    const candidateFree = parseFlopAmount(String(candidatePreflight.free_balance_flop));
    free = free === null || candidateFree < free ? candidateFree : free;
    const candidateMultiplier = parseFlopAmount(String(candidatePreflight.chain_fee_multiplier ?? ''));
    observedFeeMultiplier = formatFlopAmount(candidateMultiplier);
    // With fee-window waiting, a high multiplier right now is not a blocker: direct-ask watches
    // every block and submits only when the projected opening fee fits MAX_OPEN_FEE.
    if (!WAIT_FOR_FEE_WINDOW && (candidatePreflight.fee_multiplier_safe !== true || candidateMultiplier > MAX_FEE_MULTIPLIER)) {
      feeMultiplierBlocked = true;
      failures.push(model + ': PRE_SUBMIT: chain fee multiplier ' + formatFlopAmount(candidateMultiplier) +
        ' exceeds safe cap ' + formatFlopAmount(MAX_FEE_MULTIPLIER));
      continue;
    }
    let estimatedOpenFee = budgetedOpenFee(parseFlopAmount(String(candidatePreflight.open_fee_estimate_flop)), MAX_OPEN_FEE, WAIT_FOR_FEE_WINDOW);
    affordableCap = calculateAffordablePreflightEscrow({
      freeBalance: free, estimatedOpenFee, reserve: RESERVE,
      dailySpent: spent, dailyCap: DAILY_CAP, maxEscrow: ESCROW_CAP,
    });
    if (affordableCap === null || affordableCap <= 0n) break;

    let minimumEscrow = effectivePreflightEscrow(candidatePreflight.selected_offer);
    if (minimumEscrow > affordableCap) {
      preflightRun = await runNode(['agent.mjs', 'direct-status', model, '--max-escrow', formatFlopAmount(affordableCap)], ROUTE_PROBE_TIMEOUT_MS, recoveryRoute ? { FLOP_PREFERRED_MINER: recoveryRoute.miner, FLOP_PREFERRED_ENDPOINT: recoveryRoute.endpoint, FLOP_PREFERRED_MINER_ONLY: '1' } : {});
      if (preflightRun.code !== 0) {
        failures.push(model + ': no verified route fits affordable escrow ' + formatFlopAmount(affordableCap) + ' FLOP; ' + (preflightRun.stderr || preflightRun.stdout).slice(-900));
        continue;
      }
      try { candidatePreflight = latestPreflight(preflightRun.stdout); }
      catch (error) {
        failures.push(model + ': constrained preflight: ' + error.message);
        continue;
      }
      minimumEscrow = effectivePreflightEscrow(candidatePreflight.selected_offer);
      estimatedOpenFee = budgetedOpenFee(parseFlopAmount(String(candidatePreflight.open_fee_estimate_flop)), MAX_OPEN_FEE, WAIT_FOR_FEE_WINDOW);
      affordableCap = calculateAffordablePreflightEscrow({
        freeBalance: free, estimatedOpenFee, reserve: RESERVE,
        dailySpent: spent, dailyCap: DAILY_CAP, maxEscrow: ESCROW_CAP,
      });
      if (affordableCap === null || affordableCap <= 0n || minimumEscrow > affordableCap) {
        failures.push(model + ': refreshed route exceeds the exact fee-adjusted affordable escrow');
        continue;
      }
    }

    const openFee = budgetedOpenFee(parseFlopAmount(String(candidatePreflight.open_fee_estimate_flop)), MAX_OPEN_FEE, WAIT_FOR_FEE_WINDOW);
    const candidate = chooseAffordableCandidate([{ model, preflight: candidatePreflight, minimumEscrow, openFee }], {
      freeBalance: free, reserve: RESERVE, dailySpent: spent, dailyCap: DAILY_CAP,
      maxEscrow: ESCROW_CAP, maxOpenFee: MAX_OPEN_FEE,
    });
    if (candidate) {
      chosen = candidate;
      break;
    }
    failures.push(model + ': route exceeds fee, reserve, balance or daily-spend limits');
  }

  if (free === null) {
    const rpcUnavailable = failures.some(value => isRpcUnavailableText(value));
    const previousFailureEvidence = [
      previous?.detail,
      ...(Array.isArray(previous?.modelFailures) ? previous.modelFailures : []),
    ].filter(Boolean).join('\n');
    const previousFailureClass = typeof previous?.failureClass === 'string'
      ? (previous.failureClass === 'rpc_unavailable' ? 'rpc_unavailable' : null)
      : (isRpcUnavailableText(previousFailureEvidence)
          ? 'rpc_unavailable' : null);
    const consecutiveRpcFailures = rpcUnavailable
      ? (previousFailureClass === 'rpc_unavailable' ? Math.min(4, Math.max(1, Number(previous?.consecutiveRpcFailures ?? 1)) + 1) : 1)
      : 0;
    const failureClass = rpcUnavailable ? 'rpc_unavailable' : 'no_verified_route';
    const retryDecision = directAutoProbeDecision({
      status: 'blocked', failureClass, consecutiveRpcFailures, lastAttemptAt: now,
    }, now);
    const state = {
      ...(previous ?? {}),
      status: 'blocked',
      reason: 'no configured model returned a verified direct Testnet route',
      failureClass,
      consecutiveRpcFailures: rpcUnavailable ? consecutiveRpcFailures : 0,
      detail: null,
      retryAt: new Date(retryDecision.retryAt).toISOString(),
      lastAttemptAt: now,
      modelFailures: failures,
    };
    writeState(state);
    console.log(JSON.stringify({
      status: 'waiting',
      reason: state.reason,
      failureClass,
      consecutiveRpcFailures: rpcUnavailable ? consecutiveRpcFailures : null,
      retryAt: state.retryAt,
      modelFailures: failures,
      }, null, 2));
    return;
  }
  if (feeMultiplierBlocked && !chosen) {
    const retryDecision = directAutoProbeDecision({
      status: 'blocked', failureClass: 'fee_multiplier_high', lastAttemptAt: now,
    }, now);
    const state = {
      ...(previous ?? {}),
      status: 'blocked',
      reason: 'Testnet chain fee multiplier is above the safe operating cap',
      failureClass: 'fee_multiplier_high',
      detail: null,
      consecutiveRpcFailures: 0,
      lastAttemptAt: now,
      retryAt: new Date(retryDecision.retryAt).toISOString(),
      freeFlop: free === null ? null : formatFlopAmount(free),
      dailySpentFlop: formatFlopAmount(spent),
      affordableEscrowCapFlop: null,
      chainFeeMultiplier: observedFeeMultiplier,
      maxFeeMultiplier: formatFlopAmount(MAX_FEE_MULTIPLIER),
      modelFailures: failures,
    };
    writeState(state);
    console.log(JSON.stringify({
      status: 'waiting', reason: state.reason, failureClass: state.failureClass,
      chainFeeMultiplier: state.chainFeeMultiplier, maxFeeMultiplier: state.maxFeeMultiplier,
      retryAt: state.retryAt, modelFailures: failures,
    }, null, 2));
    return;
  }
  if (affordableCap === null || affordableCap <= 0n) {
    const state = {
      ...(previous ?? {}),
      status: 'blocked',
      reason: 'no escrow budget remains after fee, reserve and daily caps',
      failureClass: 'budget_exhausted',
      detail: null,
      consecutiveRpcFailures: 0,
      lastAttemptAt: now,
      freeFlop: free === null ? null : formatFlopAmount(free),
      dailySpentFlop: formatFlopAmount(spent),
      affordableEscrowCapFlop: null,
      modelFailures: failures,
    };
    writeState(state);
    console.log(JSON.stringify({ status: 'waiting', reason: state.reason, failureClass: state.failureClass, freeFlop: state.freeFlop, dailySpentFlop: state.dailySpentFlop, modelFailures: failures }, null, 2));
    return;
  }
  if (!chosen) {
    const feeMultiplierBlocked = failures.some(value => /chain fee multiplier .* exceeds safe cap/i.test(value));
    const reason = feeMultiplierBlocked
      ? 'Testnet chain fee multiplier is above the safe operating cap'
      : 'no configured model has a reliable route within current balance and caps';
    const failureClass = feeMultiplierBlocked ? 'fee_multiplier_high' : 'no_affordable_route';
    const state = { ...(previous ?? {}), status: 'blocked', reason, failureClass, detail: null, consecutiveRpcFailures: 0, lastAttemptAt: now, freeFlop: formatFlopAmount(free), dailySpentFlop: formatFlopAmount(spent), affordableEscrowCapFlop: affordableCap === null ? null : formatFlopAmount(affordableCap), modelFailures: failures };
    writeState(state);
    console.log(JSON.stringify({ status: 'waiting', reason: state.reason, failureClass, freeFlop: state.freeFlop, dailySpentFlop: state.dailySpentFlop, affordableEscrowCapFlop: state.affordableEscrowCapFlop, modelFailures: failures }, null, 2));
    return;
  }

  const selectedModel = chosen.model;
  const preflight = chosen.preflight;
  const minimumEscrow = chosen.minimumEscrow;
  const fee = chosen.openFee;
  // Lock only the reconciled signed/catalog minimum. The available-balance cap is a ceiling, not a target.
  const escrow = minimumEscrow;
  if (minimumEscrow > ESCROW_CAP) {
    const state = { ...(previous ?? {}), status: 'blocked', reason: 'selected escrow exceeds the autopilot cap', failureClass: 'policy_cap', detail: null, consecutiveRpcFailures: 0, lastAttemptAt: now };
    writeState(state);
    console.log(JSON.stringify({ status: 'waiting', reason: state.reason, selectedEscrowFlop: formatFlopAmount(minimumEscrow), escrowCapFlop: formatFlopAmount(ESCROW_CAP) }, null, 2));
    return;
  }
  const baseDecision = evaluateDirectAutoRun({
    freeBalance: free,
    escrow: minimumEscrow,
    openFee: fee,
    maxOpenFee: MAX_OPEN_FEE,
    reserve: RESERVE,
    dailySpent: spent,
    dailyCap: DAILY_CAP,
    state: previous,
    now,
  });
  if (!baseDecision.run) {
    const state = { ...(previous ?? {}), status: 'blocked', reason: baseDecision.reason, failureClass: baseDecision.reason, detail: null, consecutiveRpcFailures: 0, lastAttemptAt: now, freeFlop: formatFlopAmount(free), dailySpentFlop: formatFlopAmount(spent) };
    writeState(state);
    console.log(JSON.stringify({ status: 'waiting', reason: baseDecision.reason, model: selectedModel, freeFlop: state.freeFlop, dailySpentFlop: state.dailySpentFlop, minimumEscrowFlop: formatFlopAmount(minimumEscrow), maxOpenFeeFlop: formatFlopAmount(MAX_OPEN_FEE), dailyCapFlop: formatFlopAmount(DAILY_CAP) }, null, 2));
    return;
  }

  const decision = evaluateDirectAutoRun({
    freeBalance: free, escrow, openFee: fee, maxOpenFee: MAX_OPEN_FEE,
    reserve: RESERVE, dailySpent: spent, dailyCap: DAILY_CAP, state: previous, now,
  });
  if (!decision.run) {
    const state = { ...(previous ?? {}), status: 'blocked', reason: decision.reason, failureClass: decision.reason, detail: null, consecutiveRpcFailures: 0, lastAttemptAt: now, freeFlop: formatFlopAmount(free), dailySpentFlop: formatFlopAmount(spent) };
    writeState(state);
    console.log(JSON.stringify({ status: 'waiting', reason: decision.reason, freeFlop: state.freeFlop, dailySpentFlop: state.dailySpentFlop, escrowFlop: formatFlopAmount(escrow), minimumEscrowFlop: formatFlopAmount(minimumEscrow), maxOpenFeeFlop: formatFlopAmount(MAX_OPEN_FEE), dailyCapFlop: formatFlopAmount(DAILY_CAP) }, null, 2));
    return;
  }

  const startedAt = Date.now();
  const running = carryForwardAutopilotSafetyState(previous, {
    status: 'running',
    startedAt,
    model: selectedModel,
    miner: preflight.miner,
    endpoint: preflight.endpoint,
    indexer: preflight.indexer,
    escrowFlop: formatFlopAmount(escrow),
    minimumEscrowFlop: formatFlopAmount(minimumEscrow),
    openFeeEstimateFlop: preflight.open_fee_estimate_flop,
    dailySpentBeforeFlop: formatFlopAmount(spent),
    freeBeforeFlop: formatFlopAmount(free),
    ...(recoveryRoute ? { channelId: recoveryRoute.channelId, report: previous.report, recoveryRoute: true } : {}),
  });
  writeState(running);

  const execution = await runNode([
    'agent.mjs', 'direct-ask', selectedModel, PROMPT,
    '--confirm-escrow', formatFlopAmount(escrow),
    '--max-open-fee', formatFlopAmount(MAX_OPEN_FEE),
    '--confirm-chain-fees',
  ], TIMEOUT_MS, {
    // Prefer the preflight route, but preserve the proven multi-miner fallback on stale or unavailable offers.
    FLOP_PREFERRED_MINER: preflight.miner,
    FLOP_PREFERRED_ENDPOINT: preflight.endpoint,
    FLOP_PREFERRED_MINER_ONLY: recoveryRoute ? '1' : '0',
    FLOP_RECOVER_ORPHAN_CHANNEL_ID: recoveryRoute?.channelId ?? '',
  });
  const verified = execution.code === 0 ? latestSuccessfulReport(startedAt - 1000) : null;
  if (verified) {
    const state = {
      ...running,
      miner: verified.report.miner ?? running.miner,
      endpoint: verified.report.endpoint ?? running.endpoint,
      status: 'success',
      completedAt: Date.now(),
      channelId: verified.report.channel_id,
      settlementTx: verified.report.settlement_tx,
      voucherDeltaFlop: verified.report.agent_voucher_delta_flop,
      report: verified.file,
    };
    writeState(state);
    console.log(JSON.stringify({ status: 'settled_and_voucher_credited', miner: state.miner, channelId: state.channelId, settlementTx: state.settlementTx, voucherDeltaFlop: state.voucherDeltaFlop, report: state.report }, null, 2));
    return;
  }

  const output = `${execution.stdout}\n${execution.stderr}`;
  const submittedMiner = extractSubmittedMiner(output);
  // `1010: Invalid Transaction` from submitAndWatchExtrinsic: the node refused the extrinsic at pool validation
  // (e.g. a lagging RPC backend), so nothing was included and no fee was charged.
  // The 1010 text alone is not proof (it could belong to a later extrinsic after a successful open), so it counts
  // only without a timeout and when the explorer confirms the wallet has no open channel; if the explorer is
  // unreachable the state stays manual_reconcile_required (fail closed).
  const rpcRejected = !execution.timedOut && /submitAndWatchExtrinsic[^\n]*1010: Invalid Transaction/.test(output) &&
    canAutoReconcile({ status: 'manual_reconcile_required', lastAttemptAt: 1 }, await fetchAgentChannels(), Date.now(), 0, IGNORED_OPEN_CHANNELS).ok;
  const knownPreSubmit = rpcRejected || isDefinitelyPreSubmitFailure(output) ||
    /nothing was submitted|no channel was submitted|no live signed offer matches|session offer discovery HTTP 5[0-9]{2}|opening fee estimate .* exceeds|insufficient free FLOP|No verified direct Testnet route|No fresh .* offers|NETWORK_PRELOCK_BACKOFF/i.test(output);
  const feeWindowMissed = knownPreSubmit && /FEE_WINDOW_MISSED/.test(output);
  // The miner explicitly refused before acquiring its vLLM lock. The SDK has already orphaned
  // the zero-turn channel for timeout refund; retrying another miner cannot double-pay this turn.
  const zeroTurnQueueFailure = isZeroTurnMinerQueueFailure(output);
  // A dispatch error (`STOP: computeChannel.<Error>`) means the open extrinsic was included but
  // failed: the chain reverts it, so no channel exists and only the fee was spent. Confirm that with
  // the explorer before treating it as safe; anything else stays a manual reconcile.
  const dispatchRejected = !knownPreSubmit && !execution.timedOut && (isVerifiedDispatchFailure(output) || /STOP: computeChannel\.[A-Za-z]+/.test(output));
  const noChannelCreated = dispatchRejected &&
    canAutoReconcile({ status: 'manual_reconcile_required', lastAttemptAt: 1 }, await fetchAgentChannels(), Date.now(), 0, IGNORED_OPEN_CHANNELS).ok;
  const safeFailure = knownPreSubmit || noChannelCreated || zeroTurnQueueFailure;
  const capacityRace = safeFailure && isCapacityRaceText(output);
  const avoidDurationMs = minerAvoidanceMs({ output, timedOut: execution.timedOut, capacityRace, noChannelCreated });
  const avoidMiner = submittedMiner || running.miner;
  const avoidMiners = avoidDurationMs > 0 && avoidMiner
    ? { ...avoidNow, [avoidMiner]: Date.now() + avoidDurationMs }
    : avoidNow;
  const state = {
    ...running,
    miner: submittedMiner || running.miner,
    submittedMiner,
    status: safeFailure ? 'blocked' : 'manual_reconcile_required',
    failureClass: zeroTurnQueueFailure ? 'miner_queue_busy'
      : feeWindowMissed ? 'fee_window_missed'
      : /NETWORK_PRELOCK_BACKOFF/.test(output) ? 'network_prelock_backoff'
      : capacityRace ? 'capacity_race'
      : noChannelCreated ? 'dispatch_rejected'
      : rpcRejected ? 'rpc_rejected'
      : (knownPreSubmit ? 'pre_submit_blocked' : 'ambiguous_paid_operation'),
    avoidMiners,
    reason: zeroTurnQueueFailure ? 'miner queue deadline exceeded before vLLM lock; retry another miner'
      : capacityRace ? 'preflight miner has no free capacity; retry another miner'
      : execution.timedOut ? 'execution timeout; reconcile before any retry' : `direct-ask ended without a verified settlement (code ${execution.code})`,
    detail: output.slice(-5000),
    lastAttemptAt: Date.now(),
  };
  writeState(state);
  console.log(JSON.stringify({ status: state.status, reason: state.reason, detail: state.detail }, null, 2));
}

main().catch(error => {
  console.error('FLOP AUTOPILOT STOP:', error.message);
  process.exitCode = 1;
});
