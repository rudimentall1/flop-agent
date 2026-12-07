import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { effectivePreflightEscrow, formatFlopAmount, directAutoProbeDecision, faucetMonitorPollDecision, nextFaucetClaimAction, isFaucetHttpBackoffActive } from './direct-testnet-guard.mjs';

const ROOT = '/opt/flop-agent';
const REPORT_DIR = path.join(ROOT, 'reports');
const STATE_FILE = '/root/.flop/agent-claim-state.json';
const DIRECT_AUTO_STATE_FILE = '/root/.flop/direct-auto-state.json';
const HTTP_BACKOFF_FILE = '/root/.flop/faucet-http-backoff.json';
const MINIMUM_KNOWN_REFILL_SPEND = 500_000_000_000_000_000n;
const FAUCET = 'https://faucet.flop.network';

function readPrivateJson(file) {
  if (!fs.existsSync(file)) return null;
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o600) {
    throw new Error('private state must be a regular mode-600 file: ' + file);
  }
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeHttpBackoff(retryAt, retryAfterSeconds, url) {
  fs.mkdirSync(path.dirname(HTTP_BACKOFF_FILE), { recursive: true, mode: 0o700 });
  const temp = HTTP_BACKOFF_FILE + '.' + process.pid + '.tmp';
  const value = {
    retryAt,
    retryAfterSeconds,
    observedAt: new Date().toISOString(),
    endpoint: new URL(url).pathname,
    source: 'monitor-observed HTTP 429 Retry-After',
  };
  fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  fs.renameSync(temp, HTTP_BACKOFF_FILE);
  fs.chmodSync(HTTP_BACKOFF_FILE, 0o600);
}

async function getJson(url) {
  const backoff = readPrivateJson(HTTP_BACKOFF_FILE);
  if (backoff && isFaucetHttpBackoffActive(backoff.retryAt)) {
    throw new Error('Faucet HTTP backoff active until ' + new Date(Number(backoff.retryAt)).toISOString() + '; no request sent');
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
  const body = await response.json().catch(() => ({}));
  if (response.status === 429) {
    const header = response.headers.get('retry-after');
    const seconds = header && /^\d+$/.test(header)
      ? Number(header)
      : header ? Math.max(0, Math.ceil((Date.parse(header) - Date.now()) / 1000)) : 900;
    const retryAfterSeconds = Math.max(60, Number.isFinite(seconds) ? seconds : 900);
    writeHttpBackoff(Date.now() + retryAfterSeconds * 1000, retryAfterSeconds, url);
    throw new Error('Faucet HTTP 429; Retry-After ' + retryAfterSeconds + 's persisted');
  }
  if (!response.ok) throw new Error(url + ' returned HTTP ' + response.status);
  return body;
}

function hasQualifyingPostGrantSettlement(confirmedAt) {
  const after = Number(confirmedAt ?? 0);
  if (!Number.isFinite(after) || after <= 0 || !fs.existsSync(REPORT_DIR)) return false;
  const names = fs.readdirSync(REPORT_DIR).filter(name => /^direct-testnet-[0-9]+\.json$/.test(name));
  for (const name of names) {
    try {
      const report = JSON.parse(fs.readFileSync(path.join(REPORT_DIR, name), 'utf8'));
      const completedAt = Date.parse(report.completed_at ?? '');
      const paid = BigInt(String(report.settlement?.minerPaid ?? '0'));
      if (completedAt > after && report.channel_state === 'Closed' &&
          report.settlement?.cooperative === true &&
          typeof report.settlement?.txHash === 'string' &&
          /^0x[0-9a-f]{64}$/i.test(report.settlement.txHash) &&
          paid >= MINIMUM_KNOWN_REFILL_SPEND) return true;
    } catch { /* Ignore incomplete reports. */ }
  }
  return false;
}

async function pollFaucet() {
  const health = await getJson(FAUCET + '/health');
  const limits = await getJson(FAUCET + '/limits');
  return { health, limits };
}

function runDirectStatusForModel(model) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['agent.mjs', 'direct-status', model], { cwd: ROOT, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ model, ...result });
    };
    child.stdout.on('data', chunk => { stdout += chunk.toString(); });
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    child.on('error', error => finish({ ok: false, error: error.message, stderr: stderr.slice(-4000) }));
    child.on('close', code => {
      if (code !== 0) return finish({ ok: false, exitCode: code, error: stdout.slice(-3000), stderr: stderr.slice(-4000) });
      try { finish({ ok: true, data: JSON.parse(stdout.trim()) }); }
      catch { finish({ ok: false, exitCode: code, error: 'direct-status returned non-JSON output', stdout: stdout.slice(-3000), stderr: stderr.slice(-4000) }); }
    });
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish({ ok: false, error: 'direct-status exceeded 120-second monitor deadline', stderr: stderr.slice(-4000) });
    }, 120000);
  });
}

async function runDirectStatus() {
  const failures = [];
  for (const model of ['qwen/qwen3-4b', 'qwen/qwen3-1.7b']) {
    const result = await runDirectStatusForModel(model);
    if (result.ok) return { ...result, previousModelFailures: failures };
    failures.push({ model, error: result.error, stderr: result.stderr });
  }
  return { ok: false, error: 'No verified direct Testnet route for configured models', modelFailures: failures };
}

async function main() {
  fs.mkdirSync(REPORT_DIR, { recursive: true, mode: 0o700 });
  const checkedAt = new Date().toISOString();
  const now = Date.now();
  const fullClaimState = readPrivateJson(STATE_FILE);
  const directAutoState = readPrivateJson(DIRECT_AUTO_STATE_FILE);
  const httpBackoff = readPrivateJson(HTTP_BACKOFF_FILE);
  const faucetAction = nextFaucetClaimAction(fullClaimState, now);
  const faucetPoll = faucetMonitorPollDecision({
    action: faucetAction,
    state: fullClaimState,
    retryAt: httpBackoff?.retryAt,
    now,
    hasQualifyingSettlement: hasQualifyingPostGrantSettlement(fullClaimState?.confirmedAt),
  });
  const directDecision = directAutoProbeDecision(directAutoState, now);
  const faucetJob = faucetPoll.run
    ? pollFaucet()
    : Promise.resolve({ skipped: true, reason: faucetPoll.reason, retryAt: faucetPoll.retryAt ?? null });
  const directJob = directDecision.run
    ? runDirectStatus()
    : Promise.resolve({ ok: false, skipped: true, error: directDecision.reason, retryAt: directDecision.retryAt ?? null });
  const [faucetResult, direct] = await Promise.allSettled([faucetJob, directJob]);
  const faucetData = faucetResult.status === 'fulfilled' ? faucetResult.value : null;
  const health = faucetData?.health ?? null;
  const limits = faucetData?.limits ?? null;
  const faucetPollError = faucetResult.status === 'rejected'
    ? faucetResult.reason?.message ?? 'unavailable'
    : faucetData?.skipped ? faucetData.reason : null;
  let marketSummary = null;
  const marketReportPath = path.join(REPORT_DIR, 'market-scan-latest.json');
  if (fs.existsSync(marketReportPath)) {
    try {
      const market = JSON.parse(fs.readFileSync(marketReportPath, 'utf8'));
      marketSummary = { completedAt: market.completedAt ?? null, fetch: market.fetch ?? null, counts: market.summary?.counts ?? null, topModels: (market.summary?.topModels ?? []).slice(0, 5) };
    } catch { marketSummary = { error: 'market report unreadable' }; }
  }
  const claimState = fullClaimState ? {
    status: fullClaimState.status ?? null,
    attempts: fullClaimState.attempts ?? null,
    lastAttemptAt: fullClaimState.lastAttemptAt ?? null,
    confirmedAt: fullClaimState.confirmedAt ?? null,
    result: fullClaimState.result ? {
      outcome: fullClaimState.result.outcome ?? null,
      reason: fullClaimState.result.reason ?? null,
      retryAfterSeconds: fullClaimState.result.retryAfterSeconds ?? null,
      nextEligibleAt: fullClaimState.result.nextEligibleAt ?? null,
    } : null,
  } : null;
  const agentClaimReady = health && limits
    ? health.live === true && health.dependencies?.signer?.ok === true &&
      health.dependencies?.indexer?.ok === true && health.dependencies?.signing?.held !== true &&
      limits.faucet?.status === 'open' && limits.faucet?.funded === true &&
      typeof limits.faucet?.agent?.claimPath === 'string' && limits.signingHeld !== true
    : null;
  const report = {
    checkedAt,
    faucet: {
      agentClaimReady,
      poll: {
        skipped: !faucetPoll.run,
        reason: faucetPoll.reason,
        retryAt: faucetPoll.retryAt ? new Date(faucetPoll.retryAt).toISOString() : null,
        error: faucetPollError,
      },
      health: health
        ? { ready: health.ready === true, status: health.status ?? null, indexerReady: health.dependencies?.indexer?.ok === true, signingHeld: health.dependencies?.signing?.held === true }
        : { error: faucetPollError ?? 'not polled' },
      limits: limits ? {
        status: limits.faucet?.status ?? null,
        sharedDailyRemainingFlop: limits.faucet?.dailyCap?.remainingFlop ?? null,
        pendingGrants: limits.faucet?.pendingGrants ?? null,
        signingHeld: limits.signingHeld ?? null,
        minerSponsor: { status: limits.sponsor?.miner?.status ?? null, automaticOpen: limits.sponsor?.miner?.automatic?.open ?? null, uncalibrated: limits.sponsor?.miner?.automatic?.uncalibrated ?? null, max: limits.sponsor?.miner?.automatic?.max ?? null, dailyNewSponsorshipsUsed: limits.sponsor?.miner?.dailyNewSponsorships?.used ?? null, dailyNewSponsorshipsLimit: limits.sponsor?.miner?.dailyNewSponsorships?.limit ?? null, dailyStakeBudgetUsedFlop: limits.sponsor?.miner?.dailyStakeBudget?.usedFlop ?? null, dailyStakeBudgetLimitFlop: limits.sponsor?.miner?.dailyStakeBudget?.limitFlop ?? null },
        agent: {
          grantFlop: limits.faucet?.agent?.grantFlop ?? null,
          refillFlop: limits.faucet?.agent?.refillFlop ?? null,
          cooldownSeconds: limits.faucet?.agent?.cooldownSeconds ?? null,
          rolloverRequiresSpend: limits.faucet?.agent?.rolloverRequiresSpend ?? null,
          chatStarterAvailable: limits.faucet?.agent?.chatStarter?.available ?? null,
        },
      } : { error: faucetPollError ?? 'not polled' },
      claimState,
    },
    market: marketSummary,
    directTestnet: direct.status === 'fulfilled' ? direct.value : { ok: false, error: direct.reason?.message ?? 'unknown' },
  };
  const latest = path.join(REPORT_DIR, 'monitor-latest.json');
  const snapshot = path.join(REPORT_DIR, `monitor-${Date.now()}.json`);
  const content = `${JSON.stringify(report, null, 2)}\n`;
  fs.writeFileSync(snapshot, content, { mode: 0o600, flag: 'wx' });
  const temp = `${latest}.${process.pid}.tmp`;
  fs.writeFileSync(temp, content, { mode: 0o600, flag: 'w' });
  fs.renameSync(temp, latest);
  fs.chmodSync(latest, 0o600);
  const d = report.directTestnet;
  console.log(JSON.stringify({
    checkedAt,
    faucetReady: report.faucet.agentClaimReady,
    globalHealthReady: report.faucet.health.ready ?? null,
    faucetStatus: report.faucet.limits.status ?? 'unknown',
    claimState: claimState?.status ?? 'none',
    directPreflight: d.ok ? 'ready' : d.skipped ? 'skipped_backoff' : 'unavailable',
    directRetryAt: d.retryAt ? new Date(d.retryAt).toISOString() : null,
    faucetPoll: faucetPoll.reason,
    selectedModel: d.ok ? d.model : null,
    selectedMiner: d.ok ? d.data.miner : null,
    routeBalanceStatus: d.ok ? (d.data.sufficient_balance ? 'sufficient' : 'below_minimum') : d.skipped ? 'not_checked' : 'no_verified_route',
    freeBalanceFlop: d.ok ? d.data.free_balance_flop : null,
    openingFeeFlop: d.ok ? d.data.open_fee_estimate_flop : null,
    selectedEffectiveMinimumFlop: d.ok ? formatFlopAmount(effectivePreflightEscrow(d.data.selected_offer)) : null,
    marketCounts: marketSummary?.counts ?? null,
    topModels: marketSummary?.topModels ?? [],
    minEscrowFlop: d.ok ? d.data.selected_offer?.min_escrow_flop : null,
    effectiveEscrowFlop: d.ok ? formatFlopAmount(effectivePreflightEscrow(d.data.selected_offer)) : null,
    minimumReliabilityScore: d.ok ? d.data.minimum_reliability_score : null,
    voucherTransferSupported: d.ok ? d.data.voucher_transfer_supported : null,
    voucherTransferEndToEndVerified: d.ok ? d.data.voucher_transfer_end_to_end_verified : null,
    voucherTransferMode: d.ok ? d.data.voucher_transfer_mode : null,
    voucherAssetEscrowCount: d.ok ? d.data.voucher_asset_escrow_count : null,
    voucherAssetEscrowSeenOnChain: d.ok ? d.data.voucher_asset_escrow_seen_on_chain : null,
    voucherTransferPallets: d.ok ? d.data.voucher_transfer_pallets : null,
    minerReliability: d.ok ? d.data.miner_reliability : null,
    openFeeEstimateFlop: d.ok ? d.data.open_fee_estimate_flop : null,
    walletFreeFlop: d.ok ? d.data.free_balance_flop : null,
    voucherBalanceFlop: d.ok ? d.data.agent_voucher_balance_flop : null,
    report: snapshot,
  }, null, 2));
}

main().catch(error => {
  console.error('FLOP MONITOR STOP:', error.message);
  process.exitCode = 1;
});
