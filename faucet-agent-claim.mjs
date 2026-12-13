import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import {
  assertFaucetClaimReady,
  nextFaucetClaimAction,
  canRequestAgentRefill,
  parseFlopAmount,
  nextFaucetNonce,
  isFaucetHttpBackoffActive,
  shouldPreflightAgentRefill,
  classifyFaucetClaimResult,
  latestFaucetGrant,
} from './direct-testnet-guard.mjs';

const WALLET_FILE = '/root/.flop/testnet-wallet-sr25519.json';
const PASSWORD_FILE = '/root/.flop/faucet-password';
const STATE_FILE = '/root/.flop/agent-claim-state.json';
const HTTP_BACKOFF_FILE = '/root/.flop/faucet-http-backoff.json';
const REPORT_DIR = '/opt/flop-agent/reports';
const WALLET_ADDRESS = '5CwFhhZoS2LP5tWAzurDznL949zEemjePH1XBdw6grgyrEPB';
const FAUCET = 'https://faucet.flop.network';
const EXPLORER_API = 'https://testnet.flopscan.io';
const TESTNET_RPC = 'https://testnet.flop.network';
const EXPECTED_GENESIS = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
const CONSERVATIVE_REFILL_SPEND_FLOOR_FLOP = '0.5';
function secureFile(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o600) {
    throw new Error(`secure credential/state file must be a regular mode-600 file: ${file}`);
  }
}

function atomicStateWrite(state) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true, mode: 0o700 });
  const temp = `${STATE_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  fs.renameSync(temp, STATE_FILE);
  fs.chmodSync(STATE_FILE, 0o600);
}

function readState() {
  if (!fs.existsSync(STATE_FILE)) return null;
  secureFile(STATE_FILE);
  return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
}

function loadSdk() {
  const cliDir = process.env.FLOP_CLI_DIR ?? '/root/.local/share/flop-cli/0.10.8';
  const cliPackage = path.join(cliDir, 'node_modules/@flop-labs/cli/package.json');
  const cliRequire = createRequire(cliPackage);
  const resolvedEntry = cliRequire.resolve('@flop-labs/sdk');
  let sdkRoot = path.dirname(resolvedEntry);
  while (path.basename(sdkRoot) !== 'sdk' && path.dirname(sdkRoot) !== sdkRoot) sdkRoot = path.dirname(sdkRoot);
  if (path.basename(sdkRoot) !== 'sdk') throw new Error('Unable to locate the installed FLOP SDK');
  const sdkRequire = createRequire(path.join(sdkRoot, 'package.json'));
  const packageUrl = name => {
    const resolved = sdkRequire.resolve(name);
    let root = path.dirname(resolved);
    const packageName = name.split('/').at(-1);
    while (path.basename(root) !== packageName && path.dirname(root) !== root) root = path.dirname(root);
    const entry = path.join(root, 'index.js');
    if (!fs.existsSync(entry)) throw new Error(`Installed FLOP SDK dependency entry is missing: ${name}`);
    return pathToFileURL(entry).href;
  };
  return { sdkRoot, keyringUrl: packageUrl('@polkadot/keyring'), utilCryptoUrl: packageUrl('@polkadot/util-crypto') };
}

function readHttpBackoff() {
  if (!fs.existsSync(HTTP_BACKOFF_FILE)) return null;
  secureFile(HTTP_BACKOFF_FILE);
  return JSON.parse(fs.readFileSync(HTTP_BACKOFF_FILE, 'utf8'));
}

function writeHttpBackoff(retryAt, retryAfterSeconds, url) {
  const temp = `${HTTP_BACKOFF_FILE}.${process.pid}.tmp`;
  const value = { retryAt, retryAfterSeconds, observedAt: new Date().toISOString(), endpoint: new URL(url).pathname };
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  fs.renameSync(temp, HTTP_BACKOFF_FILE);
  fs.chmodSync(HTTP_BACKOFF_FILE, 0o600);
}

function assertHttpBackoffExpired() {
  const backoff = readHttpBackoff();
  if (backoff && isFaucetHttpBackoffActive(backoff.retryAt)) {
    const retryAt = new Date(Number(backoff.retryAt)).toISOString();
    throw new Error(`Faucet HTTP rate limit active until ${retryAt}; no request sent`);
  }
}

async function getJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
  const body = await response.json().catch(() => ({}));
  if (response.status === 429) {
    const retry = response.headers.get('retry-after');
    const seconds = retry && /^\d+$/.test(retry) ? Number(retry) : retry ? Math.max(0, Math.ceil((Date.parse(retry) - Date.now()) / 1000)) : 900;
    const retryAfterSeconds = Math.max(60, Number.isFinite(seconds) ? seconds : 900);
    writeHttpBackoff(Date.now() + retryAfterSeconds * 1000, retryAfterSeconds, url);
    throw new Error(`Faucet HTTP rate limited; Retry-After ${retryAfterSeconds}s; future polls will pause`);
  }
  // Faucet /health can return 503 when global funding/sponsor readiness is degraded.
  // Agent claims may still be healthy; assertFaucetClaimReady checks signer, indexer and signing fence.
  const liveDegradedHealth = url.endsWith('/health') && body?.live === true;
  if (!response.ok && !liveDegradedHealth) throw new Error(`${url} returned HTTP ${response.status}`);
  return body;
}

async function loadWallet(sdk) {
  secureFile(WALLET_FILE);
  secureFile(PASSWORD_FILE);
  const { Keyring } = await import(sdk.keyringUrl);
  const { cryptoWaitReady } = await import(sdk.utilCryptoUrl);
  await cryptoWaitReady();
  const json = JSON.parse(fs.readFileSync(WALLET_FILE, 'utf8'));
  const pair = new Keyring({ type: 'sr25519', ss58Format: 42 }).addFromJson(json);
  pair.decodePkcs8(fs.readFileSync(PASSWORD_FILE, 'utf8').trim());
  if (pair.address !== WALLET_ADDRESS || pair.address !== json.address) throw new Error('Wallet identity mismatch; refusing to sign');
  return pair;
}

async function latestQualifyingSettlement(afterMs = 0, minimumSpendFlop = '0') {
  const minimumSpend = parseFlopAmount(String(minimumSpendFlop));
  const toFlop = raw => {
    const value = BigInt(String(raw ?? '0').replaceAll(',', ''));
    const whole = value / (10n ** 18n);
    const fraction = (value % (10n ** 18n)).toString().padStart(18, '0').replace(/0+$/, '');
    return { value, text: fraction ? `${whole}.${fraction}` : whole.toString() };
  };

  // First accept complete local direct-session evidence.
  if (fs.existsSync(REPORT_DIR)) {
    const files = fs.readdirSync(REPORT_DIR)
      .filter(name => /^direct-testnet-[0-9]+\.json$/.test(name))
      .map(name => path.join(REPORT_DIR, name))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    for (const file of files) {
      try {
        const report = JSON.parse(fs.readFileSync(file, 'utf8'));
        const completedAt = Date.parse(report.completed_at ?? '');
        const paid = toFlop(report.settlement?.minerPaid);
        if (completedAt > afterMs && report.channel_state === 'Closed' &&
            report.settlement?.cooperative === true &&
            typeof report.settlement?.txHash === 'string' && /^0x[0-9a-f]{64}$/i.test(report.settlement.txHash) &&
            paid.value >= minimumSpend) {
          return { source: 'local-report', file, completedAt, spendFlop: paid.text, settlementTx: report.settlement.txHash };
        }
      } catch { /* Ignore incomplete reports. */ }
    }
  }

  // Local reports are not authoritative: Chat/CLI sessions may settle on-chain
  // without writing direct-testnet-*.json. Reconcile against finalized Testnet data.
  try {
    const listResponse = await fetch(`${EXPLORER_API}/api/compute-channels?agent=${encodeURIComponent(WALLET_ADDRESS)}`, {
      signal: AbortSignal.timeout(12000),
    });
    if (!listResponse.ok) return null;
    const list = await listResponse.json();
    if (!Array.isArray(list.data)) return null;

    const candidates = list.data.filter(item => item.agent === WALLET_ADDRESS &&
      item.status === 'settled' && item.paymentStatus === 'PAID');
    for (const item of candidates) {
      if (typeof item.channelId !== 'string' || !/^0x[0-9a-f]{64}$/i.test(item.channelId)) continue;
      const detailResponse = await fetch(`${EXPLORER_API}/api/compute-channels/${item.channelId}`, {
        signal: AbortSignal.timeout(12000),
      });
      if (!detailResponse.ok) continue;
      const detail = await detailResponse.json();
      const settlement = detail.settlement ?? {};
      const completedAt = Number(settlement.timestamp ?? detail.updatedAt ?? 0);
      const paid = toFlop(detail.minerPaid ?? settlement.minerPaid);
      const blockNumber = Number(settlement.blockNumber ?? detail.statusBlockNumber ?? 0);
      const blockHash = String(settlement.blockHash ?? '');
      const settlementTx = String(settlement.extrinsicHash ?? '');
      if (detail.agent !== WALLET_ADDRESS || detail.miner === WALLET_ADDRESS ||
          detail.status !== 'settled' || detail.paymentStatus !== 'PAID' ||
          detail.observationHead !== 'finalized' || settlement.kind !== 'settled' ||
          settlement.event !== 'computeChannel.Settled' || detail.cooperative !== true ||
          !Number.isSafeInteger(completedAt) || completedAt <= afterMs ||
          !Number.isSafeInteger(blockNumber) || blockNumber <= 0 ||
          !/^0x[0-9a-f]{64}$/i.test(blockHash) || !/^0x[0-9a-f]{64}$/i.test(settlementTx) ||
          paid.value < minimumSpend) continue;

      // Cross-check the explorer's finalized block hash against the public Testnet RPC.
      const rpcResponse = await fetch(TESTNET_RPC, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'chain_getBlockHash', params: [blockNumber] }),
        signal: AbortSignal.timeout(10000),
      });
      if (!rpcResponse.ok) continue;
      const rpc = await rpcResponse.json();
      if (String(rpc.result ?? '').toLowerCase() !== blockHash.toLowerCase()) continue;

      return {
        source: 'finalized-explorer+rpc',
        channelId: item.channelId,
        miner: detail.miner,
        completedAt,
        blockNumber,
        blockHash,
        spendFlop: paid.text,
        settlementTx,
      };
    }
  } catch { /* Indexer/RPC unavailable: fail closed; never guess eligibility. */ }
  return null;
}

async function preflight() {
  assertHttpBackoffExpired();
  // Sequential reads stop at the first rate-limit response instead of hitting all endpoints in parallel.
  const health = await getJson(`${FAUCET}/health`);
  const limits = await getJson(`${FAUCET}/limits`);
  const chain = await getJson(`${FAUCET}/chain`);
  assertFaucetClaimReady({ health, limits, chain, expectedGenesis: EXPECTED_GENESIS });
  return {
    ready: true,
    health: { ready: health.ready, status: health.status, indexerReady: health.dependencies?.indexer?.ok === true, signingHeld: health.dependencies?.signing?.held === true },
    faucet: { status: limits.faucet?.status, sharedDailyRemainingFlop: limits.faucet?.dailyCap?.remainingFlop ?? null, pendingGrants: limits.faucet?.pendingGrants ?? null, signingHeld: limits.signingHeld ?? null },
    agent: {
      grantFlop: limits.faucet?.agent?.grantFlop ?? null,
      refillFlop: limits.faucet?.agent?.refillFlop ?? null,
      cooldownSeconds: limits.faucet?.agent?.cooldownSeconds ?? null,
      rolling24HourCapFlop: limits.faucet?.agent?.rolling24HourCapFlop ?? null,
      rolloverRequiresSpend: limits.faucet?.agent?.rolloverRequiresSpend ?? null,
      minimumRefillSpendFlop: limits.faucet?.agent?.minimumRefillSpendFlop ?? '0',
      pools: limits.faucet?.agent?.pools ?? null,
      chatStarterAvailable: limits.faucet?.agent?.chatStarter?.available ?? null,
      claimPath: limits.faucet?.agent?.claimPath ?? null,
    },
    minerSponsor: { status: limits.sponsor?.miner?.status ?? null, automaticOpen: limits.sponsor?.miner?.automatic?.open ?? null, uncalibrated: limits.sponsor?.miner?.automatic?.uncalibrated ?? null, max: limits.sponsor?.miner?.automatic?.max ?? null, dailyNewSponsorshipsUsed: limits.sponsor?.miner?.dailyNewSponsorships?.used ?? null, dailyNewSponsorshipsLimit: limits.sponsor?.miner?.dailyNewSponsorships?.limit ?? null, dailyStakeBudgetUsedFlop: limits.sponsor?.miner?.dailyStakeBudget?.usedFlop ?? null, dailyStakeBudgetLimitFlop: limits.sponsor?.miner?.dailyStakeBudget?.limitFlop ?? null },
    wallet: { address: WALLET_ADDRESS, freeFlop: null, balanceCheck: 'not-required-for-faucet-claim' },
  };
}

const FAUCET_SENDER = process.env.FLOP_FAUCET_SENDER ?? '5CcDr5BcVWGqdyk7EK3S43PPd4E1yTFHPMGjtjqvRLttgXtw';

// Record grants that reached the wallet without the worker seeing a success response
// (queued payout, lost response). Read-only explorer request; nothing is sent to the faucet.
async function reconcileGrantFromChain(existing) {
  if (!existing) return existing;
  try {
    const response = await fetch(`${EXPLORER_API}/api/accounts/${encodeURIComponent(WALLET_ADDRESS)}/transactions?limit=40`, { signal: AbortSignal.timeout(15000) });
    if (!response.ok) return existing;
    const body = await response.json();
    const grant = latestFaucetGrant(Array.isArray(body) ? body : (body.items ?? body.data ?? []), WALLET_ADDRESS, FAUCET_SENDER);
    if (!grant || grant.timestamp <= Number(existing.confirmedAt ?? 0)) return existing;
    const updated = {
      ...existing,
      status: 'confirmed',
      confirmedAt: grant.timestamp,
      confirmationSource: 'chain-reconciled',
      chainGrantTx: grant.hash,
      chainGrantWei: grant.valueRaw,
    };
    delete updated.pinnedNonce;
    atomicStateWrite(updated);
    console.log(JSON.stringify({ status: 'grant_reconciled_from_chain', confirmedAt: new Date(grant.timestamp).toISOString(), grantWei: grant.valueRaw, tx: grant.hash }));
    return updated;
  } catch { return existing; }
}

async function main() {
  const command = process.argv[2] ?? '--auto';
  if (!['--preflight', '--auto', '--reconcile'].includes(command)) {
    throw new Error('Usage: node faucet-agent-claim.mjs --preflight | --auto | --reconcile');
  }
  let existing = readState();
  if (command !== '--preflight') existing = await reconcileGrantFromChain(existing);
  const action = nextFaucetClaimAction(existing);
  // Report the authoritative HTTP Retry-After before the generic state-machine wait.
  // This is a server-imposed limit, not the 24-hour post-grant cooldown.
  if (command === '--auto') {
    const backoff = readHttpBackoff();
    if (backoff && isFaucetHttpBackoffActive(backoff.retryAt)) {
      console.log(JSON.stringify({
        status: 'faucet_http_backoff_wait',
        retryAt: new Date(Number(backoff.retryAt)).toISOString(),
        retryAfterSeconds: Math.max(0, Math.ceil((Number(backoff.retryAt) - Date.now()) / 1000)),
        networkRequestsSent: 0,
      }, null, 2));
      return;
    }
  }
  if (command === '--auto' && action === 'wait') {
    console.log(JSON.stringify({ status: 'cooldown_or_retry_wait', lastState: existing?.status ?? null, nextPoll: '5m', networkRequestsSent: 0 }, null, 2));
    return;
  }
  if (command === '--reconcile' && action !== 'reconcile') {
    console.log(JSON.stringify({ status: 'not_reconcilable', action, state: existing?.status ?? 'none' }, null, 2));
    return;
  }
  if (action === 'manual') {
    console.log(JSON.stringify({ status: 'manual_reconciliation_required', lastState: existing?.status ?? null, note: 'No new nonce will be generated.' }, null, 2));
    return;
  }

  if (command === '--auto' && existing?.status === 'confirmed' && action === 'claim') {
    const qualifying = await latestQualifyingSettlement(existing.confirmedAt ?? 0, CONSERVATIVE_REFILL_SPEND_FLOOR_FLOP);
    if (!shouldPreflightAgentRefill({ action, state: existing, hasQualifyingSettlement: Boolean(qualifying) })) {
      console.log(JSON.stringify({
        status: 'waiting_for_qualifying_settlement',
        minimumKnownSpendFlop: CONSERVATIVE_REFILL_SPEND_FLOOR_FLOP,
        lastConfirmedGrantAt: existing.confirmedAt ?? null,
        networkRequestsSent: 0,
      }, null, 2));
      return;
    }
  }

  const check = await preflight();
  if (command === '--preflight') {
    console.log(JSON.stringify(check, null, 2));
    return;
  }

  const sdk = loadSdk();
  const { sdkRoot } = sdk;

  if (action === 'claim') {
    const qualifying = await latestQualifyingSettlement(existing?.confirmedAt ?? 0, check.agent.minimumRefillSpendFlop);
    const eligible = canRequestAgentRefill({
      rolloverRequiresSpend: check.agent.rolloverRequiresSpend,
      settledComputeAfterGrant: Boolean(qualifying),
      settledSpendFlop: qualifying?.spendFlop ?? '0',
      minimumSpendFlop: check.agent.minimumRefillSpendFlop,
    });
    if (!eligible) {
      console.log(JSON.stringify({ status: 'waiting_for_qualifying_settlement', minimumSpendFlop: check.agent.minimumRefillSpendFlop, qualifyingSettlement: qualifying, lastConfirmedGrantAt: existing?.confirmedAt ?? null }, null, 2));
      return;
    }
  }

  const pair = await loadWallet(sdk);
  const { claimTestnetAgentFunds } = await import(pathToFileURL(path.join(sdkRoot, 'dist/faucet.js')).href);
  const now = Date.now();
  const nonce = action === 'reconcile' ? existing.nonce : nextFaucetNonce(existing?.nonce ?? null, now);
  let signatureHex = action === 'reconcile' ? existing.signature : null;
  const attempts = action === 'reconcile' ? Number(existing.attempts ?? 0) + 1 : 1;
  const pending = {
    address: WALLET_ADDRESS,
    nonce,
    signature: signatureHex,
    status: 'pending',
    attempts,
    lastAttemptAt: now,
    createdAt: action === 'reconcile' ? existing.createdAt : new Date(now).toISOString(),
    confirmedAt: existing?.confirmedAt ?? null,
    ...(action === 'reconcile' && existing?.pinnedNonce === true ? { pinnedNonce: true } : {}),
  };
  atomicStateWrite(pending);

  const result = await claimTestnetAgentFunds(WALLET_ADDRESS, {
    nonce,
    timeout: 30000,
    // llms.txt: queue "busy" -> wait Retry-After and resend the SAME signed request (SDK >= 0.17 does this once).
    retryBusy: true,
    ...(process.env.FLOP_CHAT_STARTER_TOKEN ? { chatStarterToken: process.env.FLOP_CHAT_STARTER_TOKEN } : {}),
    sign: async message => {
      if (action === 'reconcile') {
        const expected = Buffer.from(`flop-faucet-agent/v1|${EXPECTED_GENESIS}|${WALLET_ADDRESS}|${nonce}`, 'utf8');
        if (!Buffer.from(message).equals(expected)) throw new Error('Pending claim message does not match the stored D10 nonce');
        if (signatureHex) return Uint8Array.from(Buffer.from(signatureHex.slice(2), 'hex'));
        const signature = pair.sign(message);
        signatureHex = `0x${Buffer.from(signature).toString('hex')}`;
        pending.signature = signatureHex;
        atomicStateWrite(pending);
        return signature;
      }
      const signature = pair.sign(message);
      signatureHex = `0x${Buffer.from(signature).toString('hex')}`;
      pending.signature = signatureHex;
      atomicStateWrite(pending);
      return signature;
    },
  });

  if (Number(result.status) === 429) {
    const retryAfterSeconds = Math.max(60, Number(result.retryAfterSeconds ?? 3600));
    writeHttpBackoff(Date.now() + retryAfterSeconds * 1000, retryAfterSeconds, FAUCET + (check.agent.claimPath ?? '/v1/testnet/agent-claims'));
  }

  const status = classifyFaucetClaimResult(result);
  const finalState = {
    ...pending,
    signature: signatureHex,
    status,
    result: {
      success: result.success,
      outcome: result.outcome ?? null,
      amount: result.amount ?? null,
      txHash: result.txHash ?? null,
      httpStatus: result.status ?? null,
      reason: result.reason ?? null,
      retryAfterSeconds: result.retryAfterSeconds ?? null,
      queue: result.queue ?? null,
      nextEligibleAt: result.nextEligibleAt ?? null,
      nextFreeAt: result.nextFreeAt ?? null,
      transferStatus: result.transferStatus ?? null,
      action: result.action ?? null,
      error: result.error ?? null,
    },
  };
  atomicStateWrite(finalState);

  let confirmed = result.success === true && result.transferStatus === 'finalized';
  if (confirmed) {
    finalState.status = 'confirmed';
    finalState.confirmedAt = Date.now();
    finalState.confirmationSource = 'faucet-response-finalized';
    atomicStateWrite(finalState);
  }

  console.log(JSON.stringify({
    status: confirmed ? 'claim_confirmed_finalized' : status,
    amountFlop: result.amount ?? null,
    txHash: result.txHash ?? null,
    httpStatus: result.status ?? null,
    reason: result.reason ?? null,
    retryAfterSeconds: result.retryAfterSeconds ?? null,
    transferStatus: result.transferStatus ?? null,
    noncePersisted: true,
    signaturePersisted: Boolean(signatureHex),
  }, null, 2));
}

main().catch(error => {
  console.error('FAUCET CLAIM STOP:', error.message);
  process.exitCode = 1;
});
