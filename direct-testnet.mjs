import fs from 'node:fs';
import { rpcEndpointCandidates } from './rpc-failover.mjs';
import { disconnectApi } from './rpc-cleanup.mjs';
import { isEndpointQuarantined, isMinerQuarantined, isMinerModelQuarantined, isPrelockNetworkBackoffActive, quarantineMiner, readMinerQuarantine, recordEndpointFailure, scorePoolCandidate } from './miner-pool.mjs';
import { assertPaidPreflight, estimateSettlementFee, paidGuardConfig, reconcileMinimumEscrow, resolvePreflightGuardEscrow } from './paid-preflight-guard.mjs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import {
  formatFlopAmount,
  parseFlopAmount,
  requireEscrowConfirmation,
  requireScoredPhase,
  settlementIsConfirmed,
  selectRoutableOffers,
  effectiveOfferEscrow,
  minerReliabilityScore,
  mergeMailboxOffersWithEndpointAds,
  mergeOfferFeedsWithEndpointAds,
  isRetryableIndexerError,
  hasSufficientSessionBalance,
  requiredSessionBalance,
  hasVoucherTransferSupport,
  mergeReliabilityMaps,
  collectPartialPages,
  isFeeMultiplierSafe,
  feeWindowDecision,
  budgetedOpenFee,
  parseAvoidMiners,
  isNodeStale,
  isBlockTimestampStale,
  assessMinerCapacity,
  assessMinerOfferProbe,
  prioritizePreferredRoute,
  restrictPreferredRoute,
  resolveModelHashHint,
  offerNoncePreflightAllowed,
  isValidLongSessionOfferTurnLimit,
  selectPreflightSignedOffer,
  effectiveLongSessionTurnBudget,
} from './direct-testnet-guard.mjs';

const WALLET_FILE = '/root/.flop/testnet-wallet-sr25519.json';
const PASSWORD_FILE = '/root/.flop/faucet-password';
const WALLET_ADDRESS = '5CwFhhZoS2LP5tWAzurDznL949zEemjePH1XBdw6grgyrEPB';
const INDEXER = process.env.FLOP_INDEXER_URL ?? 'https://mailbox.testnet.flop.network';
const FLOPMESH_INDEXER = process.env.FLOP_FALLBACK_INDEXER_URL ?? 'https://flopmesh.com';
const ENDPOINT_DIRECTORY = process.env.FLOP_ENDPOINT_DIRECTORY_URL ?? 'https://flopmesh.com';
// Same official Testnet host; HTTP is used only for read-only preflight.
// Paid operations retain the documented WebSocket transport.
const READ_RPC = process.env.FLOP_TESTNET_READ_RPC ?? 'https://testnet.flop.network';
const WRITE_RPC = process.env.FLOP_TESTNET_WRITE_RPC ?? 'wss://testnet.flop.network';
const GENESIS = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
const DEFAULT_MODEL = 'qwen/qwen3-4b';
const SCORING_ACTIVATION_BLOCK = process.env.FLOP_TESTNET_SCORING_BLOCK ?? '448897';
const AGENT_VOUCHER_ASSET_ID = '0x9eeb574d95c5fec6786b691f65a4b78ca519c5241883113a15418f44f7f076ee';
const MAX_ESCROW = parseFlopAmount(process.env.FLOP_MAX_ESCROW ?? '340282366920938463463.374607431768211455');
const MAX_FEE_MULTIPLIER = parseFlopAmount(process.env.FLOP_MAX_FEE_MULTIPLIER ?? '340282366920938463463.374607431768211455');
const MIN_RELIABILITY_SCORE = Number(process.env.FLOP_MIN_RELIABILITY_SCORE ?? '0');
if (!Number.isFinite(MIN_RELIABILITY_SCORE) || MIN_RELIABILITY_SCORE < 0 || MIN_RELIABILITY_SCORE > 1) throw new Error('FLOP_MIN_RELIABILITY_SCORE must be between 0 and 1');
const MAX_TOKENS = 512;
const LONG_SESSION_MAX_TURNS = Number(process.env.FLOP_LONG_SESSION_MAX_TURNS ?? '1024');
const LONG_SESSION_MAX_TOKENS = Number(process.env.FLOP_LONG_SESSION_MAX_TOKENS ?? '512');
const LONG_SESSION_TURN_TIMEOUT_SECONDS = Number(process.env.FLOP_LONG_SESSION_TURN_TIMEOUT_SECONDS ?? '90');
const LONG_SESSION_SETTLEMENT_BUFFER_SECONDS = Number(process.env.FLOP_LONG_SESSION_SETTLEMENT_BUFFER_SECONDS ?? '120');
if (!Number.isSafeInteger(LONG_SESSION_MAX_TURNS) || LONG_SESSION_MAX_TURNS < 3 || LONG_SESSION_MAX_TURNS > 1024 ||
    !Number.isSafeInteger(LONG_SESSION_MAX_TOKENS) || LONG_SESSION_MAX_TOKENS < 64 || LONG_SESSION_MAX_TOKENS > 1024 ||
    !Number.isSafeInteger(LONG_SESSION_TURN_TIMEOUT_SECONDS) || LONG_SESSION_TURN_TIMEOUT_SECONDS < 15 || LONG_SESSION_TURN_TIMEOUT_SECONDS > 120 ||
    !Number.isSafeInteger(LONG_SESSION_SETTLEMENT_BUFFER_SECONDS) || LONG_SESSION_SETTLEMENT_BUFFER_SECONDS < 60) {
  throw new Error('LongSession plan must use 3-1024 turns, 64-1024 tokens per turn, and 15-120s per-turn timeout; execution count is derived from the signed SLA');
}
const MAX_DURATION_SECONDS = 1200;
const LONG_SESSION_MAX_LOCK_BLOCKS = 3600n;
// When > 0, direct-ask keeps the verified route and watches every block for a fee
// window (projected opening fee <= --max-open-fee) instead of failing immediately.
const FEE_WINDOW_WAIT_SECONDS = Number(process.env.FLOP_FEE_WINDOW_WAIT_SECONDS ?? '0');
if (!Number.isInteger(FEE_WINDOW_WAIT_SECONDS) || FEE_WINDOW_WAIT_SECONDS < 0 || FEE_WINDOW_WAIT_SECONDS > 1800) {
  throw new Error('FLOP_FEE_WINDOW_WAIT_SECONDS must be an integer between 0 and 1800');
}
// Route search limits: every candidate is fully verified (identity, calibration, signed offer,
// endpoint proof), so the search stays bounded to fit the caller's timeout.
const ROUTE_MAX_CANDIDATES = Number(process.env.FLOP_ROUTE_MAX_CANDIDATES ?? '40');
const ROUTE_BUDGET_MS = Number(process.env.FLOP_ROUTE_BUDGET_SECONDS ?? '120') * 1000;
if (!Number.isInteger(ROUTE_MAX_CANDIDATES) || ROUTE_MAX_CANDIDATES < 1 || !Number.isFinite(ROUTE_BUDGET_MS) || ROUTE_BUDGET_MS < 10_000) {
  throw new Error('FLOP_ROUTE_MAX_CANDIDATES must be a positive integer and FLOP_ROUTE_BUDGET_SECONDS at least 10');
}
// Stop watching this many blocks before the signed offer expires.
const OFFER_EXPIRY_SAFETY_BLOCKS = 90n;

function jsonSafe(value) {
  return JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? item.toString() : item, 2);
}

function assetBalanceRaw(option) {
  return option?.isSome ? BigInt(option.unwrap().balance.toString()) : 0n;
}

function requirePrivateFile(filename) {
  const stat = fs.lstatSync(filename);
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o600) {
    throw new Error(`secure credential file must be a regular mode-600 file: ${filename}`);
  }
}

function loadSdk() {
  const cliDir = process.env.FLOP_CLI_DIR ?? '/root/.local/share/flop-cli/0.10.8';
  const cliPackage = path.join(cliDir, 'node_modules/@flop-labs/cli/package.json');
  const cliRequire = createRequire(cliPackage);
  const resolvedEntry = cliRequire.resolve('@flop-labs/sdk');
  let sdkRoot = path.dirname(resolvedEntry);
  while (path.basename(sdkRoot) !== 'sdk' && path.dirname(sdkRoot) !== sdkRoot) {
    sdkRoot = path.dirname(sdkRoot);
  }
  if (path.basename(sdkRoot) !== 'sdk') throw new Error('Unable to locate the installed FLOP SDK package');
  const sdkEntry = path.join(sdkRoot, 'dist/index.js');
  if (!fs.existsSync(sdkEntry)) throw new Error('Installed FLOP SDK dist/index.js is missing');
  const sdkUrl = pathToFileURL(sdkEntry).href;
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
  return {
    sdkUrl,
    polkadot: {
      keyringUrl: packageUrl('@polkadot/keyring'),
      utilCryptoUrl: packageUrl('@polkadot/util-crypto'),
      utilUrl: packageUrl('@polkadot/util'),
    },
    directRuntimeUrl: pathToFileURL(path.join(sdkRoot, 'dist/compute-channel/direct-session-chain.js')).href,
    peerInfoUrl: pathToFileURL(path.join(sdkRoot, 'dist/compute-channel/peer-info.js')).href,
  };
}

async function loadWallet(sdk) {
  requirePrivateFile(WALLET_FILE);
  requirePrivateFile(PASSWORD_FILE);
  const { Keyring } = await import(sdk.polkadot.keyringUrl);
  const { cryptoWaitReady } = await import(sdk.polkadot.utilCryptoUrl);
  await cryptoWaitReady();
  const json = JSON.parse(fs.readFileSync(WALLET_FILE, 'utf8'));
  const pair = new Keyring({ type: 'sr25519', ss58Format: 42 }).addFromJson(json);
  pair.decodePkcs8(fs.readFileSync(PASSWORD_FILE, 'utf8').trim());
  if (pair.address !== WALLET_ADDRESS || pair.address !== json.address) {
    throw new Error('Testnet wallet identity mismatch; refusing to sign');
  }
  return pair;
}

function parsePreflightArgs(args) {
  const tail = [...args];
  let model = DEFAULT_MODEL;
  let escrowCap = MAX_ESCROW;
  let dryRunOne = false;
  if (tail[0] && !tail[0].startsWith('--')) model = tail.shift();
  for (let i = 0; i < tail.length; i += 1) {
    const item = tail[i];
    if (item === '--dry-run-one') dryRunOne = true;
    else if (item === '--max-escrow') escrowCap = parseFlopAmount(String(tail[++i] ?? ''));
    else if (item.startsWith('--max-escrow=')) escrowCap = parseFlopAmount(item.slice('--max-escrow='.length));
    else throw new Error('Unknown direct-status option: ' + item);
  }
  if (dryRunOne) escrowCap = escrowCap < paidGuardConfig().maxTestEscrow ? escrowCap : paidGuardConfig().maxTestEscrow;
  if (escrowCap <= 0n || escrowCap > MAX_ESCROW) throw new Error('--max-escrow must be greater than zero and no more than ' + formatFlopAmount(MAX_ESCROW) + ' FLOP');
  return { model, escrowCap, dryRunOne };
}

function parseAskArgs(args) {
  const [model, ...tail] = args;
  if (!model) throw new Error('Usage: node agent.mjs direct-ask <model> "prompt" --confirm-escrow 3 --max-open-fee <FLOP> --confirm-chain-fees');
  let escrowConfirmation;
  let maxOpenFeeText;
  let chainFeesConfirmed = false;
  const prompt = [];
  for (let i = 0; i < tail.length; i += 1) {
    const item = tail[i];
    if (item === '--confirm-escrow') escrowConfirmation = tail[++i];
    else if (item.startsWith('--confirm-escrow=')) escrowConfirmation = item.slice('--confirm-escrow='.length);
    else if (item === '--max-open-fee') maxOpenFeeText = tail[++i];
    else if (item.startsWith('--max-open-fee=')) maxOpenFeeText = item.slice('--max-open-fee='.length);
    else if (item === '--confirm-chain-fees') chainFeesConfirmed = true;
    else prompt.push(item);
  }
  if (!prompt.join(' ').trim()) throw new Error('Prompt is required');
  const escrow = parseFlopAmount(String(escrowConfirmation ?? ''));
  requireEscrowConfirmation(escrowConfirmation, escrow);
  if (escrow <= 0n || escrow > MAX_ESCROW) throw new Error(`--confirm-escrow must be greater than zero and no more than ${formatFlopAmount(MAX_ESCROW)} FLOP`);
  if (!maxOpenFeeText) throw new Error('Set --max-open-fee after reviewing the open-transaction fee estimate from a dry-run/preflight.');
  const maxOpenFee = parseFlopAmount(maxOpenFeeText);
  if (maxOpenFee <= 0n) throw new Error('--max-open-fee must be positive');
  if (!chainFeesConfirmed) throw new Error('Chain transaction fees are additional to escrow; pass --confirm-chain-fees to acknowledge them.');
  return { model, prompt: prompt.join(' ').trim(), escrow, maxOpenFee };
}

const MAILBOX_EXPIRY_BUCKET = 25n;
const MAILBOX_PAGE_ATTEMPTS = 4;
async function fetchOfferPage(url, indexerUrl, fetchImpl = fetch) {
  let lastError;
  for (let attempt = 1; attempt <= MAILBOX_PAGE_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(15000) });
      if (response.ok) return await response.json();
      lastError = new Error(`${indexerUrl} returned HTTP ${response.status}`);
      if (![429, 500, 502, 503, 504].includes(response.status)) throw lastError;
    } catch (error) {
      lastError = error;
      if (/returned HTTP (?!429|50[0234])/.test(String(error?.message ?? ''))) throw error;
    }
    if (attempt < MAILBOX_PAGE_ATTEMPTS) await new Promise(resolve => setTimeout(resolve, 1500 * attempt + Math.floor(Math.random() * 500)));
  }
  throw lastError;
}

async function probeMinerSessionOffer(endpoint, miner = null) {
  const url = new URL('/session/offer', endpoint);
  const response = await fetch(url, {
    method: 'POST', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(10000),
  });
  const text = await response.text();
  let body = null;
  if (text && text.length <= 16 * 1024) {
    try { body = JSON.parse(text); } catch { body = null; }
  }
  const result = assessMinerOfferProbe(response.status, body);
  if ([400, 500, 503].includes(response.status) && miner) quarantineMiner(miner, response.status, text.slice(0, 180));
  if (response.status === 500) {
    const result = recordEndpointFailure(readMinerQuarantine(), endpoint, 500, Date.now(), text.slice(0, 240));
    if (result.cooldownUntil !== null) {
      const temp = '/opt/flop-agent/data/miner-quarantine.json.' + process.pid + '.tmp';
      fs.writeFileSync(temp, JSON.stringify(result.state, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(temp, '/opt/flop-agent/data/miner-quarantine.json');
      fs.chmodSync('/opt/flop-agent/data/miner-quarantine.json', 0o600);
    }
  }
  if (!result.eligible) {
    throw new Error(`${result.reason}${text ? `: ${text.slice(0, 300)}` : ''}`);
  }
  return { status: response.status, offer: body };
}

export async function fetchAllOfferRows(indexerUrl, modelHash, minExpiry, { fetchImpl = fetch } = {}) {
  const rows = [];
  const bucketedExpiry = (BigInt(minExpiry) / MAILBOX_EXPIRY_BUCKET) * MAILBOX_EXPIRY_BUCKET;
  const pageSize = 100;
  let offset = 0;
  while (true) {
    const url = new URL('/api/session-offers', indexerUrl);
    url.searchParams.set('model', modelHash);
    url.searchParams.set('minExpiry', bucketedExpiry.toString());
    url.searchParams.set('limit', String(pageSize));
    url.searchParams.set('offset', String(offset));
    const page = await fetchOfferPage(url, indexerUrl, fetchImpl);
    const data = Array.isArray(page.data) ? page.data : [];
    rows.push(...data);
    if (page.pagination?.hasMore !== true || data.length === 0) break;
    const reportedLimit = Number(page.pagination?.limit ?? data.length);
    const advance = Number.isSafeInteger(reportedLimit) && reportedLimit > 0 ? reportedLimit : data.length;
    offset += advance;
    const total = Number(page.pagination?.total);
    if (Number.isSafeInteger(total) && total >= 0 && offset >= total) break;
  }
  return rows;
}

async function fetchExplorerMinerReliability() {
  const cachePath = '/opt/flop-agent/data/market-cache.json';
  if (fs.existsSync(cachePath)) {
    try {
      const cache = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      const ageMs = Date.now() - Date.parse(cache.generatedAt ?? '');
      if (ageMs >= 0 && ageMs <= 45 * 60 * 1000 && Array.isArray(cache.reliabilityRows) && cache.reliabilityRows.length > 0 && cache.reliabilityRows.length >= Number(cache.reliabilityTotal ?? cache.reliabilityRows.length) * 0.8) {
        const byMiner = new Map(cache.reliabilityRows.filter(row => row.miner).map(row => [row.miner, row]));
        return { byMiner, rows: byMiner.size, total: Number(cache.reliabilityTotal ?? byMiner.size), source: `market cache age ${Math.round(ageMs / 60000)}m` };
      }
    } catch {}
  }
  const base = 'https://testnet.flopscan.io/api/miner-reliability';
  const limit = 100;
  const fetchPage = async offset => {
    let lastError;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const url = new URL(base);
        url.searchParams.set('limit', String(limit));
        url.searchParams.set('offset', String(offset));
        const response = await fetch(url, {
          headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 (compatible; FLOP-Agent/1.0)' },
          signal: AbortSignal.timeout(15000),
        });
        if (!response.ok) throw new Error(`FLOPScan miner-reliability HTTP ${response.status}`);
        return await response.json();
      } catch (error) {
        lastError = error;
        if (/HTTP (?!429|500|502|503|504)/.test(String(error?.message ?? ''))) throw error;
        if (attempt < 3) await new Promise(resolve => setTimeout(resolve, 500 * attempt));
      }
    }
    throw lastError;
  };
  const first = await fetchPage(0);
  const rows = [...(first.data ?? [])];
  const total = Number(first.pagination?.total ?? rows.length);
  const offsets = [];
  const actualLimit = Math.max(1, Number(first.pagination?.limit ?? first.data?.length ?? limit));
  for (let offset = actualLimit; offset < total && offset < 5000; offset += actualLimit) offsets.push(offset);
  const collected = await collectPartialPages(offsets, fetchPage, 4);
  rows.push(...collected.rows);
  const byMiner = new Map();
  for (const row of rows) if (row.miner) byMiner.set(row.miner, row);
  const source = collected.failedOffsets.length > 0
    ? `live explorer API (partial: ${collected.failedOffsets.length}/${offsets.length} pages unavailable after retries)`
    : 'live explorer API';
  return { byMiner, rows: byMiner.size, total, source, failedOffsets: collected.failedOffsets };
}

async function fetchFlopMeshOffers(model, minExpiry) {
  const url = new URL('/api/session-offers', FLOPMESH_INDEXER);
  url.searchParams.set('model', model);
  url.searchParams.set('minExpiry', minExpiry.toString());
  url.searchParams.set('limit', '100');
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`${FLOPMESH_INDEXER} returned HTTP ${response.status}`);
  const feed = await response.json();
  return feed.data ?? [];
}

export async function waitForFeeWindow(state, maxOpenFee) {
  const expiry = BigInt(state.report.selected_offer.expiry_block);
  const deadline = Date.now() + FEE_WINDOW_WAIT_SECONDS * 1000;
  let minSeen = null;
  let checks = 0;
  const missed = why => new Error(`PRE_SUBMIT: FEE_WINDOW_MISSED (${why}); ${checks} blocks watched, lowest multiplier ` +
    `${minSeen === null ? 'n/a' : formatFlopAmount(minSeen)}, cap ${formatFlopAmount(MAX_FEE_MULTIPLIER)}, ` +
    `max open fee ${formatFlopAmount(maxOpenFee)} FLOP; nothing was submitted`);
  return new Promise((resolve, reject) => {
    let unsub = null;
    let done = false;
    let busy = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (unsub) unsub();
      fn(value);
    };
    const timer = setTimeout(() => finish(reject, missed('wait limit')), FEE_WINDOW_WAIT_SECONDS * 1000 + 15_000);
    state.api.rpc.chain.subscribeNewHeads(async header => {
      if (done || busy) return;
      busy = true;
      try {
        const head = BigInt(header.number.toString());
        if (head + OFFER_EXPIRY_SAFETY_BLOCKS >= expiry) return finish(reject, missed('offer expiry near'));
        if (Date.now() >= deadline) return finish(reject, missed('wait limit'));
        const at = await state.api.at(header.hash);
        const multiplier = BigInt((await at.query.transactionPayment.nextFeeMultiplier()).toString());
        checks += 1;
        if (minSeen === null || multiplier < minSeen) minSeen = multiplier;
        const decision = feeWindowDecision({
          estimate: state.openFeeEstimate,
          estimateMultiplierRaw: state.feeMultiplierRaw,
          currentMultiplierRaw: multiplier,
          maxOpenFee,
          maxMultiplier: MAX_FEE_MULTIPLIER,
        });
        if (decision.open) finish(resolve, { multiplierRaw: multiplier, projected: decision.projected, head, checks });
      } catch (error) {
        finish(reject, new Error('PRE_SUBMIT: fee window watch failed: ' + error.message + '; nothing was submitted'));
      } finally {
        busy = false;
      }
    }).then(u => { unsub = u; if (done) u(); })
      .catch(error => finish(reject, new Error('PRE_SUBMIT: fee window subscription failed: ' + error.message + '; nothing was submitted')));
  });
}

// The public RPC sits behind Cloudflare and intermittently answers 429 / closes the socket (1006).
// Connecting has no side effects, so retry with backoff; read-only preflight may also alternate
// between https and wss. Paid operations keep the documented WebSocket transport only.
const MAX_NODE_LAG_BLOCKS = Number(process.env.FLOP_MAX_NODE_LAG_BLOCKS ?? '40');
const MAX_FINALIZED_LAG_BLOCKS = Number(process.env.FLOP_MAX_FINALIZED_LAG_BLOCKS ?? '150');
const MAX_HEAD_AGE_MS = Number(process.env.FLOP_MAX_HEAD_AGE_SECONDS ?? '90') * 1000;
const MAX_FINALIZED_AGE_MS = Number(process.env.FLOP_MAX_FINALIZED_AGE_SECONDS ?? '300') * 1000;
// Age of a block (by its on-chain timestamp) relative to the local clock; null when it cannot be read.
async function blockAgeMs(api, hash) {
  try {
    const at = await api.at(hash);
    const timestamp = Number((await at.query.timestamp.now()).toString());
    return Number.isFinite(timestamp) && timestamp > 0 ? Date.now() - timestamp : null;
  } catch {
    return null;
  }
}
async function networkHeadReference() {
  try {
    const response = await fetch('https://testnet.flopscan.io/api/stats', { signal: AbortSignal.timeout(8000) });
    if (!response.ok) return null;
    const stats = await response.json();
    const head = Number(stats?.latestBlockNumber);
    return Number.isSafeInteger(head) && head > 0 ? head : null;
  } catch {
    return null; // no reference -> do not block on the freshness check
  }
}

const PREFLIGHT_PROGRESS_FILE = '/root/.flop/direct-status-progress.jsonl';
function preflightProgress(stage, detail = {}) {
  try { fs.appendFileSync(PREFLIGHT_PROGRESS_FILE, JSON.stringify({ at: new Date().toISOString(), pid: process.pid, stage, ...detail }) + '\n', { mode: 0o600 }); } catch {}
}

const RPC_READ_TIMEOUT_MS = 8_000;

function withRpcReadTimeout(promise, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`RPC read timed out: ${label}`)), RPC_READ_TIMEOUT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function connectWithRetry(connectFlopApi, rpcEndpoint, readOnly) {
  const endpoints = rpcEndpointCandidates(rpcEndpoint, process.env.FLOP_TESTNET_WRITE_RPC_FALLBACKS);
  if (readOnly) {
    const http = rpcEndpoint.startsWith('wss://') ? rpcEndpoint.replace(/^wss:\/\//, 'https://') : rpcEndpoint;
    const ws = rpcEndpoint.startsWith('https://') ? rpcEndpoint.replace(/^https:\/\//, 'wss://') : rpcEndpoint;
    endpoints.unshift(...rpcEndpointCandidates(ws, process.env.FLOP_TESTNET_WRITE_RPC_FALLBACKS));
    endpoints.push(http);
  }
  const candidates = [...new Set(endpoints)];
  const reference = await networkHeadReference();
  let lastError;
  // Each endpoint gets one bounded SDK handshake; a genesis mismatch is terminal.
  for (const endpoint of candidates) {
    let api = null;
    try {
      api = await connectFlopApi(endpoint, undefined, {
        expectedGenesisHash: GENESIS,
        timeoutMs: 12_000,
      });
      const finalizedHash = await withRpcReadTimeout(api.rpc.chain.getFinalizedHead(), 'finalized head');
      const header = await withRpcReadTimeout(api.rpc.chain.getHeader(finalizedHash), 'finalized header');
      const finalizedAge = await withRpcReadTimeout(blockAgeMs(api, finalizedHash), 'finalized timestamp');
      const number = Number(header.number.toString());
      if (finalizedAge !== null && finalizedAge > MAX_FINALIZED_AGE_MS) {
        throw new Error(`RPC node is stale: finalized block ${number} is ${Math.round(finalizedAge / 1000)}s old`);
      }
      if (reference !== null && isNodeStale(number, reference, MAX_FINALIZED_LAG_BLOCKS)) {
        throw new Error(`RPC node is stale: finalized ${number} trails the network head ${reference}`);
      }
      return { api, finalizedHash, header, rpcEndpoint: endpoint };
    } catch (error) {
      lastError = error;
      await disconnectApi(api);
      if (/genesis/i.test(String(error?.message ?? ''))) throw error;
    }
  }
  throw lastError;
}

async function readConsistentFinalizedState(api, address, snapshot) {
  const apiAt = await api.at(snapshot.finalizedHash);
  const [account, voucherAccount] = await Promise.all([
    withRpcReadTimeout(apiAt.query.system.account(address), 'agent balance'),
    withRpcReadTimeout(apiAt.query.assets.account(AGENT_VOUCHER_ASSET_ID, address), 'Agent voucher balance'),
  ]);
  return { account, voucherAccount };
}

async function connectAndPreflight(model, sdk, { allowInsufficientBalance = false, escrowCap = MAX_ESCROW, rpcEndpoint = WRITE_RPC, feeBudget, readOnly = false } = {}) {
  preflightProgress('wallet_load_start');
  const pair = await loadWallet(sdk);
  preflightProgress('wallet_load_done', { address: pair.address });
  preflightProgress('sdk_imports_start');
  const { connectFlopApi } = await import(sdk.sdkUrl);
  const { createDirectSessionRuntime } = await import(sdk.directRuntimeUrl);
  const { createLongSessionRuntime } = await import(new URL('./compute-channel/long-session-chain.js', sdk.sdkUrl).href);
  const { fetchProvenSessionInfo } = await import(sdk.peerInfoUrl);
  const { SessionKey } = await import(new URL('./compute-channel/crypto.js', sdk.sdkUrl).href);
  const { signOfferAcceptance } = await import(new URL('./compute-channel/offers.js', sdk.sdkUrl).href);
  const { offerOpenCall } = await import(new URL('./compute-channel/chain.js', sdk.sdkUrl).href);
  // Runtime 1014049 reserves miner capacity per channel; an open fails (fee spent) when it is full.
  // Missing capacity/tier APIs are fail-closed; recognized SOFT/HARD tiers must prove positive finalized unreserved capacity.
  let readMinerCapacity = null;
  try {
    const capacityModule = await import(new URL('./compute-channel/capacity-reservation.js', sdk.sdkUrl).href);
    if (typeof capacityModule.readMinerCapacityState === 'function' && typeof capacityModule.minerCapacity === 'function') {
      readMinerCapacity = async (targetApi, miner, snapshotHash) => {
        const finalizedHash = snapshotHash ?? await withRpcReadTimeout(targetApi.rpc.chain.getFinalizedHead(), 'miner capacity finalized head');
        const state = await withRpcReadTimeout(capacityModule.readMinerCapacityState(targetApi, miner, finalizedHash), 'miner capacity state');
        if (!state) return undefined;
        const at = await withRpcReadTimeout(targetApi.at(finalizedHash), 'miner capacity snapshot');
        const accepted = await withRpcReadTimeout(at.query.hwCalibration.benchmarkBurstCaps(miner), 'miner assurance tier');
        const assuranceTier = accepted?.isSome
          ? accepted.unwrap().assuranceTier?.toString?.() ?? String(accepted.unwrap().assuranceTier ?? '')
          : '';
        return { ...capacityModule.minerCapacity(state), assuranceTier };
      };
    }
  } catch { /* missing capacity API is refused below */ }
  const { decodeAddress, randomAsU8a } = await import(sdk.polkadot.utilCryptoUrl);
  preflightProgress('utility_import_start');
  const { u8aToHex } = await import(sdk.polkadot.utilUrl);
  preflightProgress('utility_import_done');
  preflightProgress('rpc_connect_start', { rpcEndpoint });
  let connection = await connectWithRetry(connectFlopApi, rpcEndpoint, readOnly);
  preflightProgress('rpc_connect_done', { rpcEndpoint: connection.rpcEndpoint, finalizedBlock: connection.header.number.toString() });
  let api = connection.api;
  let finalizedHash = connection.finalizedHash;
  let header = connection.header;
  try {
    const genesisHash = api.genesisHash.toHex();
    if (genesisHash.toLowerCase() !== GENESIS.toLowerCase()) throw new Error('FLOP Testnet genesis mismatch');
    preflightProgress('finalized_balances_start');
    const { account, voucherAccount } = await readConsistentFinalizedState(api, pair.address, connection);
    preflightProgress('finalized_balances_done');
    let finalizedBlock = BigInt(header.number.toString());
    const free = BigInt(account.data.free.toString());
    const reserved = BigInt(account.data.reserved.toString());
    const voucherBalance = assetBalanceRaw(voucherAccount);
    preflightProgress('asset_escrow_counter_start');
    const assetEscrowCounter = BigInt((await withRpcReadTimeout(api.query.hasStation.assetEscrowCounter(), 'asset escrow counter')).toString());
    preflightProgress('asset_escrow_counter_done');

    let catalogModel = null;
    let catalogStatus = 'unavailable';
    try {
      const catalogResponse = await fetch('https://gateway.testnet.flop.network/v1/models', { signal: AbortSignal.timeout(15000) });
      if (!catalogResponse.ok) throw new Error(`HTTP ${catalogResponse.status}`);
      const catalog = await catalogResponse.json();
      catalogModel = catalog.data?.find(item => item.id === model)?.['x-flop'] ?? null;
      catalogStatus = catalogModel ? 'gateway catalog identity found' : 'gateway catalog had no matching model';
    } catch (error) {
      catalogStatus = `gateway catalog unavailable (${error.message})`;
    }
    let registryIdentityFallback = null;
    let modelHint = resolveModelHashHint(catalogModel, null);
    if (!modelHint.modelHash) {
      // The gateway's public catalog can briefly return an empty list during runtime changes.
      // The finalized model registry is authoritative; resolve the exact signed model identity there.
      try {
        const identityRuntime = await createDirectSessionRuntime({
          api, signer: pair, miner: pair.address, model, maxFlop: escrowCap,
          maxDurationSeconds: MAX_DURATION_SECONDS, via: 'offer',
          endpoint: 'https://127.0.0.1', indexerUrl: INDEXER,
        });
        registryIdentityFallback = await identityRuntime.resolveIdentity();
        modelHint = resolveModelHashHint(null, u8aToHex(registryIdentityFallback.modelHash));
      } catch (error) {
        throw new Error(`PRE_SUBMIT: gateway model catalog has no ${model}; finalized model-registry fallback failed: ${error.message}`);
      }
    }
    const modelHashHint = modelHint.modelHash;
    const MIN_LONG_SESSION_TURNS = 3;
    // Require the protocol's minimum usable workflow, then adapt execution up to the miner's signed turn/duration limit.
    const requiredOfferDurationSeconds = process.env.FLOP_USE_LONG_SESSION === '1' ? MIN_LONG_SESSION_TURNS * LONG_SESSION_TURN_TIMEOUT_SECONDS : MAX_DURATION_SECONDS;
    if (!modelHashHint || (catalogModel && Number(catalogModel.precision) !== 2 && model === DEFAULT_MODEL)) {
      throw new Error(`PRE_SUBMIT: Model ${model} is missing a valid finalized identity; nothing was submitted`);
    }

    let mailboxRows = [];
    let mailboxStatus = 'unavailable';
    let mailboxError = null;
    try {
      preflightProgress('mailbox_offers_start');
      mailboxRows = await fetchAllOfferRows(INDEXER, modelHashHint, finalizedBlock + 1n);
      preflightProgress('mailbox_offers_done', { rows: mailboxRows.length });
      mailboxStatus = `HTTP 200; ${mailboxRows.length} signed-offer rows`;
    } catch (error) {
      mailboxError = error.message;
      mailboxStatus = error.message;
    }

    const mailboxReliability = new Map();
    for (const row of mailboxRows) {
      if (row.offer?.miner && row.onChainFacts?.reliability) {
        mailboxReliability.set(row.offer.miner, row.onChainFacts.reliability);
      }
    }
    let explorerReliability = new Map();
    let explorerReliabilityStatus = 'unavailable';
    try {
      preflightProgress('explorer_reliability_start');
      const fetched = await fetchExplorerMinerReliability();
      preflightProgress('explorer_reliability_done', { rows: fetched.rows, total: fetched.total });
      explorerReliability = fetched.byMiner;
      explorerReliabilityStatus = `${fetched.rows}/${fetched.total} official explorer miner reliability rows via ${fetched.source}`;
    } catch (error) {
      explorerReliabilityStatus = `unavailable (${error.message})`;
    }
    const reliabilityByMiner = mergeReliabilityMaps(mailboxReliability, explorerReliability);
    const reliabilityFeedStatus = `mailbox facts ${mailboxReliability.size}; ${explorerReliabilityStatus}; merged ${reliabilityByMiner.size} miners`;

    let candidateRows = [];
    let endpointDirectoryStatus = 'unavailable';
    let endpointAds = [];
    try {
      const endpointUrl = new URL('/api/endpoint-ads', ENDPOINT_DIRECTORY);
      const endpointResponse = await fetch(endpointUrl, { signal: AbortSignal.timeout(15000) });
      if (!endpointResponse.ok) throw new Error(`endpoint directory HTTP ${endpointResponse.status}`);
      const endpointFeed = await endpointResponse.json();
      endpointAds = endpointFeed.data ?? [];
      endpointDirectoryStatus = `${endpointFeed.readyCount ?? endpointAds.length} ready endpoint ads from ${ENDPOINT_DIRECTORY}`;
    } catch (error) {
      endpointDirectoryStatus = `unavailable (${error.message})`;
    }

    const primaryMerge = mergeOfferFeedsWithEndpointAds({ mailboxRows, endpointAds, modelSlug: model, modelHash: modelHashHint });
    candidateRows = primaryMerge.rows.map(row => ({ ...row, indexerUrl: INDEXER }));
    let offerSource = INDEXER;
    let discoveryStatus = `primary mailbox: ${mailboxStatus}; endpoint directory: ${endpointDirectoryStatus}`;
    if (candidateRows.length > 0) {
      // Keep fallback offers in the same verification queue: primary offers may all fail
      // later live checks (capacity, nonce, calibration, endpoint proof or fresh SDK signature).
      try {
        const fallbackRows = await fetchFlopMeshOffers(model, finalizedBlock + 1n);
        const fallbackMerge = mergeOfferFeedsWithEndpointAds({ fallbackRows, endpointAds, modelSlug: model, modelHash: modelHashHint });
        const supplemental = fallbackMerge.rows.map(row => ({ ...row, indexerUrl: FLOPMESH_INDEXER }));
        candidateRows = [...candidateRows, ...supplemental];
        discoveryStatus += `; fallback FLOPMesh supplement: ${fallbackRows.length} rows, ${supplemental.length} matched endpoint ads`;
      } catch (error) {
        discoveryStatus += `; fallback FLOPMesh supplement failed: ${error.message}`;
      }
    }
    if (candidateRows.length === 0) {
      try {
        const fallbackRows = await fetchFlopMeshOffers(model, finalizedBlock + 1n);
        const fallbackMerge = mergeOfferFeedsWithEndpointAds({ fallbackRows, endpointAds, modelSlug: model, modelHash: modelHashHint });
        candidateRows = fallbackMerge.rows.map(row => ({ ...row, indexerUrl: FLOPMESH_INDEXER }));
        offerSource = FLOPMESH_INDEXER;
        discoveryStatus += `; fallback FLOPMesh: ${fallbackRows.length} rows, ${candidateRows.length} matched ready endpoint ads`;
      } catch (error) {
        discoveryStatus += `; fallback FLOPMesh failed: ${error.message}`;
      }
    }
    if (candidateRows.length === 0) {
      throw new Error(`No fresh ${model} offers have a matching ready endpoint. ${discoveryStatus}`);
    }

    const avoidMiners = parseAvoidMiners(process.env.FLOP_AVOID_MINERS);
    // The fee-window waiter stops OFFER_EXPIRY_SAFETY_BLOCKS before the offer expires; an offer with less
    // life than that fails at once ("offer expiry near", 0 blocks watched; seen 2026-12-16). Skip such
    // offers when choosing candidates instead of burning the whole run on them.
    const minCandidateExpiry = finalizedBlock + OFFER_EXPIRY_SAFETY_BLOCKS;
    const preferredMiner = process.env.FLOP_PREFERRED_MINER?.trim() || null;
    const preferredEndpoint = process.env.FLOP_PREFERRED_ENDPOINT?.trim() || null;
    // Keep the autopilot's preflight choice first, but retain the full ranked candidate list.
    // The verification loop below advances to another miner on any stale offer, capacity,
    // nonce, proof, endpoint or live-queue failure.
    const quarantineState = readMinerQuarantine();
    if (isPrelockNetworkBackoffActive(quarantineState)) {
      const retryAt = Number(quarantineState.prelockNetwork.backoffUntil);
      throw new Error(`PRE_SUBMIT: NETWORK_PRELOCK_BACKOFF until ${new Date(retryAt).toISOString()} (${quarantineState.prelockNetwork.reason}); no new open_tx submitted`);
    }
    preflightProgress('route_search_rpc_health_start');
    try {
      await withRpcReadTimeout(api.rpc.chain.getFinalizedHead(), 'route search RPC health');
    } catch (healthError) {
      preflightProgress('route_search_rpc_refresh', { reason: String(healthError?.message ?? healthError) });
      await disconnectApi(api);
      connection = await connectWithRetry(connectFlopApi, rpcEndpoint, readOnly);
      api = connection.api;
      finalizedHash = connection.finalizedHash;
      header = connection.header;
      finalizedBlock = BigInt(header.number.toString());
      if (api.genesisHash.toHex().toLowerCase() !== GENESIS.toLowerCase()) throw new Error('FLOP Testnet genesis mismatch after route-search RPC refresh');
      preflightProgress('route_search_rpc_reconnected', { rpcEndpoint: connection.rpcEndpoint, finalizedBlock: finalizedBlock.toString() });
    }
    preflightProgress('route_candidates_start', { rows: candidateRows.length });
    const routeCandidates = selectRoutableOffers(candidateRows, model, escrowCap, requiredOfferDurationSeconds, finalizedBlock, reliabilityByMiner, MIN_RELIABILITY_SCORE, { allowUnknownReliability: true, softReliability: true })
      .filter(candidate => !avoidMiners.has(candidate.offer.miner))
      .filter(candidate => !isMinerQuarantined(quarantineState, candidate.offer.miner))
      .filter(candidate => !isEndpointQuarantined(quarantineState, candidate.endpoint))
      .filter(candidate => !isMinerModelQuarantined(quarantineState, candidate.offer.miner, model))
      // Directory slot counts are cached hints. Live finalized capacity is checked per candidate below.
      .filter(candidate => BigInt(candidate.offer.expiry) > minCandidateExpiry);
    preflightProgress('route_candidates_selected', { count: routeCandidates.length });
    const rankedRouteCandidates = routeCandidates.map(candidate => {
      const stats = reliabilityByMiner.get(candidate.offer.miner);
      const reliabilityScore = stats ? minerReliabilityScore(stats) : null;
      const poolScore = scorePoolCandidate({
        httpStatus: 200, freeSlots: candidate.capacity_free_slots,
        minEscrow: Number(effectiveOfferEscrow(candidate)) / 1e18,
        freeBalance: Number(free) / 1e18, reserve: 0,
        reliability: reliabilityScore, reliabilityUnavailable: reliabilityScore === null,
      });
      return { candidate, poolScore };
    }).filter(item => item.poolScore.eligible)
      .sort((a, b) => b.poolScore.score - a.poolScore.score ||
        (effectiveOfferEscrow(a.candidate) < effectiveOfferEscrow(b.candidate) ? -1 : effectiveOfferEscrow(a.candidate) > effectiveOfferEscrow(b.candidate) ? 1 : 0))
      .map(item => item.candidate);
    const prioritizedCandidates = prioritizePreferredRoute(
      rankedRouteCandidates,
      preferredMiner,
      preferredEndpoint,
    );
    // Explicit single-miner mode is fail-closed: never silently route a paid ask to another miner.
    const candidates = process.env.FLOP_PREFERRED_MINER_ONLY === '1'
      ? restrictPreferredRoute(prioritizedCandidates, preferredMiner, preferredEndpoint)
      : prioritizedCandidates;
    if (candidates.length === 0) {
      throw new Error(process.env.FLOP_PREFERRED_MINER_ONLY === '1'
        ? `PRE_SUBMIT: preferred-only route ${preferredMiner ?? '(unset)'} @ ${preferredEndpoint ?? '(unset)'} has no verified ${model} offer; no other miner or endpoint will be tried. ${discoveryStatus}`
        : `No verified ${model} offers fit escrow ${formatFlopAmount(escrowCap)} FLOP after protocol identity, capacity and signed-offer checks. ${discoveryStatus}`);
    }

    let selectedRoute = null;
    let identityCache = registryIdentityFallback;
    const failures = [];
    const seenRoutes = new Set();
    const searchStartedAt = Date.now();
    for (const candidate of candidates) {
      const miner = candidate.offer.miner;
      const endpoint = candidate.endpoint;
      if (isEndpointQuarantined(readMinerQuarantine(), endpoint)) {
        failures.push(`${miner}: endpoint ${endpoint} is in temporary HTTP 500 quarantine`);
        continue;
      }
      const routeKey = `${miner.toLowerCase()}@${endpoint.toLowerCase()}`;
      if (seenRoutes.has(routeKey)) continue;
      if (seenRoutes.size >= ROUTE_MAX_CANDIDATES || Date.now() - searchStartedAt > ROUTE_BUDGET_MS) {
        failures.push(`route search limit reached after ${seenRoutes.size} miner/endpoint routes of ${candidates.length} candidates`);
        break;
      }
      seenRoutes.add(routeKey);
      try {
        if (typeof readMinerCapacity !== 'function') {
          failures.push(`${miner}: installed SDK cannot verify finalized miner capacity; refusing paid route`);
          continue;
        }
        // Do not turn an RPC/read failure or unsupported storage into an approval. That previously
        // allowed zero-cap miners through to a paid open; the channel then had no settleable work.
        preflightProgress('miner_capacity_start', { miner, endpoint });
        const capacity = await readMinerCapacity(api, miner, finalizedHash);
        preflightProgress('miner_capacity_done', { miner, capacity });
        const capacityCheck = assessMinerCapacity(capacity);
        if (!capacityCheck.eligible) {
          failures.push(`${miner}: ${capacityCheck.reason}; cap=${capacityCheck.cap ?? 'unknown'} free=${capacityCheck.free ?? 'unknown'}`);
          continue;
        }
        const runtimeOptions = {
          api, signer: pair, miner, model, maxFlop: escrowCap,
          // Require only the minimum viable offer here. The selected signed offer's maxTurns and
          // maxDuration determine the actual executable turn budget immediately below.
          maxDurationSeconds: requiredOfferDurationSeconds, via: 'offer',
          endpoint, indexerUrl: candidate.indexerUrl ?? offerSource,
        };
        preflightProgress('runtime_create_start', { miner });
        const runtime = await createDirectSessionRuntime(runtimeOptions);
        preflightProgress('runtime_create_done', { miner });
        let activeIndexerUrl = runtimeOptions.indexerUrl;
        let runtimeOffers = runtime.offers.bind(runtime);
        let fallbackRuntime = null;
        runtime.offers = async identity => {
          try {
            return await runtimeOffers(identity);
          } catch (error) {
            if (!isRetryableIndexerError(error) || activeIndexerUrl === FLOPMESH_INDEXER) throw error;
            if (!fallbackRuntime) {
              fallbackRuntime = await createDirectSessionRuntime({ ...runtimeOptions, indexerUrl: FLOPMESH_INDEXER });
            }
            activeIndexerUrl = FLOPMESH_INDEXER;
            runtimeOffers = fallbackRuntime.offers.bind(fallbackRuntime);
            runtime.offers = runtimeOffers;
            return runtimeOffers(identity);
          }
        };
        preflightProgress('identity_resolve_start', { miner });
        const identity = identityCache ?? await runtime.resolveIdentity();
        preflightProgress('identity_resolve_done', { miner });
        identityCache = identity;
        if (candidate.offer.modelHash.toLowerCase() !== u8aToHex(identity.modelHash).toLowerCase()) {
          failures.push(`${miner}: model hash mismatch`);
          continue;
        }
        preflightProgress('offer_nonce_start', { miner });
        const nonceState = await withRpcReadTimeout(api.query.computeChannel.usedOfferNonces(miner, candidate.offer.nonce), 'offer nonce');
        preflightProgress('offer_nonce_done', { miner });
        const nonceUsed = nonceState.isSome;
        if (!offerNoncePreflightAllowed(nonceUsed, process.env.FLOP_USE_LONG_SESSION === '1')) {
          failures.push(`${miner}: offer nonce already used on-chain and LongSession refresh is disabled`);
          continue;
        }
        preflightProgress('miner_calibration_start', { miner });
        const calibrated = await withRpcReadTimeout(runtime.minerCalibrated(), 'miner calibration');
        preflightProgress('miner_calibration_done', { miner, calibrated });
        if (!calibrated) {
          failures.push(`${miner}: miner not calibrated`);
          continue;
        }
        let offers = [];
        try { preflightProgress('sdk_offers_start', { miner }); offers = await runtime.offers(identity); preflightProgress('sdk_offers_done', { miner, count: offers.length }); }
        catch (error) {
          if (process.env.FLOP_USE_LONG_SESSION !== '1') throw error;
          failures.push(`${miner}: SDK offer indexer lookup failed; relying on the mailbox row only as a refresh hint (${error.message})`);
        }
        const blockMs = BigInt(api.consts.babe.expectedBlockTime.toString());
        const maxLongSessionDurationBlocks = LONG_SESSION_MAX_LOCK_BLOCKS;
        const offerSort = (a, b) => BigInt(a.offer.minEscrow) < BigInt(b.offer.minEscrow) ? -1
          : BigInt(a.offer.minEscrow) > BigInt(b.offer.minEscrow) ? 1
            : Number(b.offer.maxTurns) - Number(a.offer.maxTurns);
        const sdkEligibleOffers = offers.filter(({ offer }) =>
          offer.maxDuration >= runtime.maxDuration &&
          offer.maxDuration <= maxLongSessionDurationBlocks &&
          offer.minEscrow <= escrowCap &&
          offer.precision === identity.precision &&
          offer.expiry > finalizedBlock &&
          isValidLongSessionOfferTurnLimit(offer.maxTurns, MIN_LONG_SESSION_TURNS)
        ).sort(offerSort);
        let requestedEligibleOffers = [];
        if (process.env.FLOP_USE_LONG_SESSION === '1') {
          preflightProgress('sdk_request_offer_start', { miner });
          let requestedOffers = [];
          try {
            const longSessionRuntime = await createLongSessionRuntime({
              api, miner, endpoint, indexerUrl: activeIndexerUrl,
              turnTimeoutSeconds: LONG_SESSION_TURN_TIMEOUT_SECONDS,
            });
            requestedOffers = await longSessionRuntime.requestOffer();
          }
          catch (error) { failures.push(`${miner}: SDK POST /session/offer failed: ${error.message}`); continue; }
          requestedEligibleOffers = requestedOffers.filter(item => {
            const offer = item?.offer;
            if (!offer || offer.nonce == null || offer.forward === true) return false;
            const offerMiner = offer.miner?.toString?.() ?? String(offer.miner ?? '');
            const offerModelHash = (typeof offer.modelHash === 'string' ? offer.modelHash : u8aToHex(offer.modelHash)).toLowerCase();
            return offerMiner === miner && offerModelHash === u8aToHex(identity.modelHash).toLowerCase()
              && Number(offer.precision) === Number(identity.precision)
              && BigInt(String(offer.maxDuration)) >= BigInt(runtime.maxDuration)
              && BigInt(String(offer.maxDuration)) <= maxLongSessionDurationBlocks
              && BigInt(String(offer.minEscrow)) <= escrowCap
              && BigInt(String(offer.expiry)) > BigInt(finalizedBlock)
              && isValidLongSessionOfferTurnLimit(offer.maxTurns, MIN_LONG_SESSION_TURNS);
          }).sort(offerSort);
          preflightProgress('sdk_request_offer_done', { miner, count: requestedEligibleOffers.length });
        }
        const selectedResult = selectPreflightSignedOffer(sdkEligibleOffers, candidate, process.env.FLOP_USE_LONG_SESSION === '1', MIN_LONG_SESSION_TURNS, requestedEligibleOffers);
        const selected = selectedResult.selected;
        const selectedOfferSource = selectedResult.source;
        const eligibleOffers = selected ? (selectedOfferSource === 'sdk-indexer' ? sdkEligibleOffers : [selected]) : [];
        if (!selected) {
          failures.push(`${miner}: no fresh SDK-signed offer from the indexer or POST /session/offer; refusing a bare open`);
          continue;
        }
        const selectedNonce = String(selected.offer.nonce);
        const selectedNonceUsed = selectedNonce === String(candidate.offer.nonce)
          ? nonceUsed
          : (await withRpcReadTimeout(api.query.computeChannel.usedOfferNonces(miner, selected.offer.nonce), 'selected SDK offer nonce')).isSome;
        if (selectedNonceUsed) {
          failures.push(`${miner}: selected SDK offer nonce ${selectedNonce} is already used; no transaction submitted`);
          continue;
        }
        const selectedDuration = BigInt(selected.offer.maxDuration);
        if (selectedDuration < runtime.maxDuration || selectedDuration > maxLongSessionDurationBlocks) {
          failures.push(`${miner}: signed offer duration ${selectedDuration} blocks is outside the LongSession window ${runtime.maxDuration}-${maxLongSessionDurationBlocks}`);
          continue;
        }
        const effectiveBudget = process.env.FLOP_USE_LONG_SESSION === '1'
          ? effectiveLongSessionTurnBudget({ targetTurns: LONG_SESSION_MAX_TURNS, offerMaxTurns: selected.offer.maxTurns, offerMaxDuration: selectedDuration, blockMs, turnTimeoutSeconds: LONG_SESSION_TURN_TIMEOUT_SECONDS, settlementBufferSeconds: LONG_SESSION_SETTLEMENT_BUFFER_SECONDS, minTurns: MIN_LONG_SESSION_TURNS })
          : { maxTurns: 1, durationSeconds: MAX_DURATION_SECONDS, requiredDurationSeconds: MAX_DURATION_SECONDS };
        if (!effectiveBudget) {
          failures.push(`${miner}: signed offer cannot support the minimum ${MIN_LONG_SESSION_TURNS}-turn workflow; checking another miner`);
          continue;
        }
        const effectiveMaxTurns = effectiveBudget.maxTurns;
        let escrowFloor;
        try { escrowFloor = reconcileMinimumEscrow(candidate.minEscrowFlop, selected.offer.minEscrow); }
        catch (error) { failures.push(`${miner}: ${error.message}`); continue; }
        if (escrowCap < escrowFloor.requiredRaw) {
          failures.push(`${miner}: requested escrow ${formatFlopAmount(escrowCap)} is below reconciled catalog/signed minimum ${formatFlopAmount(escrowFloor.requiredRaw)} (catalog=${formatFlopAmount(escrowFloor.catalogRaw)}, signed=${formatFlopAmount(escrowFloor.signedRaw)})`);
          continue;
        }
        // The signed mailbox offer can remain valid after the miner fills its serving slots.
        // Ask the endpoint itself immediately before purchase; busy miners return HTTP 503.
        preflightProgress('live_offer_probe_start', { miner, endpoint });
        const liveOfferProbe = await probeMinerSessionOffer(endpoint, miner);
        preflightProgress('live_offer_probe_done', { miner, endpoint });
        const enclaveKey = selected.offer.enclaveKey;
        const modelIdentity = { ...identity, backendModelName: identity.registryModel };
        preflightProgress('endpoint_proof_start', { miner, endpoint });
        const proven = await fetchProvenSessionInfo(endpoint, {
          genesisHash: api.genesisHash.toU8a(),
          account: decodeAddress(miner),
          minerAddress: miner,
          enclaveKey,
          modelIdentity,
        }, fetch, AbortSignal.timeout(20000), 2);
        const proofMatches = u8aToHex(proven.modelIdentity.modelHash) === u8aToHex(identity.modelHash) &&
          u8aToHex(proven.enclaveKey) === u8aToHex(enclaveKey);
        preflightProgress('endpoint_proof_done', { miner, endpoint, proofMatches, isReady: proven.isReady });
        if (!proofMatches || !proven.isReady) {
          failures.push(`${miner}: endpoint proof not ready or identity mismatch`);
          continue;
        }
        selectedRoute = { runtime, identity, calibrated, eligibleOffers, selected, selectedOfferSource, proven, miner, endpoint, candidate, escrowFloor, effectiveMaxTurns, effectiveBudget, blockMs, indexerUrl: activeIndexerUrl, minerCapacity: capacity, liveOfferProbe, nonceUsed };
        break;
      } catch (error) {
        const detail = String(error?.message ?? error);
        failures.push(`${miner}: ${detail}`);
        if (/WebSocket is not connected|disconnected|RPC read timed out/i.test(detail)) {
          try {
            await disconnectApi(api);
            connection = await connectWithRetry(connectFlopApi, rpcEndpoint, readOnly);
            api = connection.api;
            finalizedHash = connection.finalizedHash;
            header = connection.header;
            finalizedBlock = BigInt(header.number.toString());
            preflightProgress('route_search_rpc_reconnected', { rpcEndpoint: connection.rpcEndpoint, finalizedBlock: finalizedBlock.toString(), afterMiner: miner });
          } catch (reconnectError) {
            failures.push(`RPC reconnect after ${miner}: ${String(reconnectError?.message ?? reconnectError)}`);
            break;
          }
        }
        // A queue refusal is local to this endpoint. Keep searching other routes/miners in this tick.
      }
    }
    if (!selectedRoute) {
      throw new Error(`No verified direct Testnet route found after checking ${seenRoutes.size} miner/endpoint routes. ${failures.slice(0, 5).join(' | ')}; ${discoveryStatus}`);
    }

    const { runtime, identity, calibrated, eligibleOffers, selected, selectedOfferSource, proven, miner, endpoint, candidate, escrowFloor, effectiveMaxTurns, effectiveBudget, blockMs, indexerUrl, minerCapacity, nonceUsed } = selectedRoute;
    const quoteKey = SessionKey.fromSeed(randomAsU8a(32));
    const accepted = {
      agent: pair.address,
      offer: selected.offer,
      measuredRoot: identity.measuredRoot,
      decodePolicyHash: identity.decodePolicyHash,
      agentKey: quoteKey.publicKey,
      escrow: escrowCap,
    };
    const agentSignature = signOfferAcceptance(api.genesisHash.toU8a(), accepted, quoteKey);
    const [openMethod, openArgs] = offerOpenCall({
      ...accepted,
      minerSignature: selected.minerSignature,
      agentSignature,
    });
    const [openFeeInfo, feeMultiplier] = await Promise.all([
      api.tx.computeChannel[openMethod](...openArgs).paymentInfo(pair),
      api.query.transactionPayment.nextFeeMultiplier(),
    ]);
    const openFeeEstimate = BigInt(openFeeInfo.partialFee.toString());
    const settleFeeEstimate = await estimateSettlementFee({ api, pair, turnCount: process.env.FLOP_USE_LONG_SESSION === '1' ? effectiveMaxTurns : 1, fallbackFee: paidGuardConfig().settleFee });
    const feeMultiplierRaw = BigInt(feeMultiplier.toString());
    const feeMultiplierSafe = MAX_FEE_MULTIPLIER <= 0n || isFeeMultiplierSafe(feeMultiplierRaw.toString(), MAX_FEE_MULTIPLIER);
    const balanceFee = feeBudget === undefined ? openFeeEstimate : budgetedOpenFee(openFeeEstimate, feeBudget, true);
    // Read-only route discovery uses an unbounded search ceiling; report sufficiency against
    // the actual signed/catalog minimum, while paid asks use their explicitly confirmed escrow.
    const balanceCheckEscrow = readOnly ? escrowFloor.requiredRaw : escrowCap;
    const sufficientBalance = hasSufficientSessionBalance(free, balanceCheckEscrow, balanceFee);
    if (!sufficientBalance && !allowInsufficientBalance) {
      throw new Error(`Insufficient free FLOP after the protected reserve: have ${formatFlopAmount(free)}, need at least ${formatFlopAmount(requiredSessionBalance(balanceCheckEscrow, balanceFee))}`);
    }

    return {
      api, pair, runtime, identity, eligibleOffers, selectedOffer: selected, effectiveMaxTurns,
      effectiveDurationSeconds: effectiveBudget.durationSeconds,
      maxLockSeconds: Number(LONG_SESSION_MAX_LOCK_BLOCKS * blockMs / 1000n), liveOfferProbe: selectedRoute.liveOfferProbe, finalizedBlock, openFeeEstimate, settleFeeEstimate, feeMultiplierRaw, feeMultiplierSafe, voucherBalance, readMinerCapacity, minerCapacity,
      miner, endpoint, indexerUrl, catalogMinEscrowFlop: candidate.minEscrowFlop, signedMinEscrow: selected.offer.minEscrow, requiredMinEscrow: escrowFloor.requiredRaw,
      report: {
        network: 'FLOP Testnet',
        model_hash_source: modelHint.source,
        model_catalog_status: catalogStatus,
        rpc_endpoint: rpcEndpoint,
        genesis_match: true,
        finalized_block: finalizedBlock.toString(),
        wallet: pair.address,
        free_balance_flop: formatFlopAmount(free),
        reserved_balance_flop: formatFlopAmount(reserved),
        miner,
        endpoint,
        indexer: indexerUrl,
        discovery: discoveryStatus,
        reliability_source: reliabilityFeedStatus,
        minimum_reliability_score: MIN_RELIABILITY_SCORE,
        reliability_filter_mode: 'telemetry only; no reputation threshold or ordering',
        voucher_transfer_supported: hasVoucherTransferSupport(api.tx),
        voucher_transfer_end_to_end_verified: assetEscrowCounter > 0n,
        voucher_transfer_mode: api.tx.hasStation?.openAssetEscrow ? 'hasStation.openAssetEscrow (registered-asset HTLC)' : 'assets transfer extrinsic',
        voucher_asset_escrow_count: assetEscrowCounter.toString(),
        voucher_asset_escrow_seen_on_chain: assetEscrowCounter > 0n,
        voucher_transfer_pallets: [...Object.keys(api.tx).filter(name => /asset|htlc|swap/i.test(name)), ...(api.tx.hasStation?.openAssetEscrow ? ['hasStation.assetEscrow'] : [])],
        miner_reliability: reliabilityByMiner.get(miner) ?? null,
        miner_calibrated: calibrated,
        miner_capacity_gflops_per_sec: minerCapacity.cap.toString(),
        miner_capacity_free_gflops_per_sec: minerCapacity.free.toString(),
        miner_assurance_tier: minerCapacity.assuranceTier,
        endpoint_proof_v2: 'VERIFIED',
        live_session_offer_probe: 'HTTP 200',
        backend: proven.backend ?? null,
        model: {
          requested: identity.requestedSlug,
          registry: identity.registryModel,
          version: identity.registryVersion,
          precision: identity.precision,
          model_hash: u8aToHex(identity.modelHash),
          measured_root: u8aToHex(identity.measuredRoot),
        },
        selected_offer: {
          min_escrow_flop: formatFlopAmount(selected.offer.minEscrow),
          endpoint_min_escrow_flop: candidate.minEscrowFlop ?? null,
          reconciled_min_escrow_flop: formatFlopAmount(escrowFloor.requiredRaw),
          min_escrow_mismatch: escrowFloor.mismatch,
          endpoint_recommended_escrow_flop: candidate.recommendedEscrowFlop ?? null,
          max_turns: selected.offer.maxTurns,
          effective_max_turns: effectiveMaxTurns,
          max_duration_blocks: selected.offer.maxDuration.toString(),
          max_duration_seconds: effectiveBudget.durationSeconds,
          required_min_duration_seconds: effectiveBudget.requiredDurationSeconds,
          max_lock_blocks: LONG_SESSION_MAX_LOCK_BLOCKS.toString(),
          max_lock_seconds: Number(LONG_SESSION_MAX_LOCK_BLOCKS * blockMs / 1000n),
          expiry_block: selected.offer.expiry.toString(),
          nonce: selected.offer.nonce.toString(),
          nonce_used_at_preflight: nonceUsed,
          fresh_offer_required: nonceUsed || selectedOfferSource === 'mailbox-refresh-hint',
          offer_source: selectedOfferSource,
          capacity_free_slots: candidate.capacity_free_slots ?? null,
          enclave_matches_v2_proof: true,
        },
        escrow_filter_flop: formatFlopAmount(escrowCap),
        balance_check_escrow_flop: formatFlopAmount(balanceCheckEscrow),
        sufficient_balance: sufficientBalance,
        open_fee_estimate_flop: formatFlopAmount(openFeeEstimate),
        open_fee_weight_ref_time: openFeeInfo.weight?.refTime?.toString?.() ?? null,
        open_fee_weight_proof_size: openFeeInfo.weight?.proofSize?.toString?.() ?? null,
        open_fee_dispatch_class: openFeeInfo.class?.toString?.() ?? null,
        open_fee_pays_fee: openFeeInfo.paysFee?.toString?.() ?? null,
        chain_fee_multiplier: formatFlopAmount(feeMultiplierRaw),
        chain_fee_multiplier_raw: feeMultiplierRaw.toString(),
        max_fee_multiplier: formatFlopAmount(MAX_FEE_MULTIPLIER),
        fee_multiplier_safe: feeMultiplierSafe,
        agent_voucher_balance_flop: formatFlopAmount(voucherBalance),
        scoring_activation_block: SCORING_ACTIVATION_BLOCK,
        transaction_submitted: false,
      },
    };
  } catch (error) {
    await disconnectApi(api);
    throw error;
  }
}

export async function runDirectTestnetCli(args = process.argv.slice(2)) {
  preflightProgress('cli_start', { args });
  const [mode, ...rest] = args;
  if (!['preflight', 'ask'].includes(mode)) {
    throw new Error('Usage: node agent.mjs direct-status [model] [--max-escrow FLOP] | direct-ask <model> "prompt" --confirm-escrow 5 --max-open-fee <FLOP> --confirm-chain-fees');
  }
  const ask = mode === 'ask' ? parseAskArgs(rest) : null;
  const preflightArgs = mode === 'preflight' ? parsePreflightArgs(rest) : null;
  const model = ask?.model ?? preflightArgs?.model ?? DEFAULT_MODEL;
  preflightProgress('sdk_load_start', { model, mode });
  const sdk = loadSdk();
  preflightProgress('sdk_load_done');
  // Used after settlement to write the evidence report; it was previously only imported inside
  // connectAndPreflight, so every successful paid session crashed here ("u8aToHex is not defined").
  const { u8aToHex } = await import(sdk.polkadot.utilUrl);
  const rpcEndpoint = mode === 'preflight' ? READ_RPC : WRITE_RPC;
  let state;
  try {
    preflightProgress('connect_preflight_start', { rpcEndpoint, readOnly: mode === 'preflight' });
    state = await connectAndPreflight(model, sdk, {
      allowInsufficientBalance: mode === 'preflight',
      escrowCap: ask?.escrow ?? preflightArgs?.escrowCap ?? MAX_ESCROW,
      rpcEndpoint,
      feeBudget: ask && FEE_WINDOW_WAIT_SECONDS > 0 ? ask.maxOpenFee : undefined,
      readOnly: mode === 'preflight',
    });
    preflightProgress('connect_preflight_done', { miner: state.miner });
  } catch (error) {
    if (mode === 'ask') {
      throw new Error('PRE_SUBMIT: Testnet preflight failed on ' + WRITE_RPC + '; no channel-opening transaction was submitted. ' + error.message, { cause: error });
    }
    throw error;
  }
  try {
    if (mode === 'preflight') {
      try {
        const guard = assertPaidPreflight({
          miner: state.miner, escrow: resolvePreflightGuardEscrow({ requiredMinEscrow: state.requiredMinEscrow }), catalogMinEscrowFlop: state.catalogMinEscrowFlop, signedMinEscrow: state.signedMinEscrow,
          freeBalance: parseFlopAmount(state.report.free_balance_flop),
          reservedBalance: parseFlopAmount(state.report.reserved_balance_flop),
          openFee: state.openFeeEstimate, feeMultiplierRaw: state.feeMultiplierRaw, settleFeeEstimate: state.settleFeeEstimate, allowHistoryBypassForMiner: process.env.FLOP_ALLOW_UNVERIFIED_HISTORY_MINER ?? null,
        });
        state.report.paid_preflight = { status: 'ready', transaction_submitted: false, estimated_settle_fee_flop: formatFlopAmount(guard.estimatedSettleFeeRaw), settle_fee_source: guard.settleFeeSource, settle_fee_fallback_reason: state.settleFeeEstimate.reason ?? null, max_test_escrow_flop: formatFlopAmount(paidGuardConfig().maxTestEscrow), dry_run_one: preflightArgs.dryRunOne };
      } catch (error) {
        state.report.paid_preflight = { status: 'blocked', transaction_submitted: false, settle_fee_source: state.settleFeeEstimate.source, settle_fee_fallback_reason: state.settleFeeEstimate.reason ?? null, settle_fee_estimate_flop: formatFlopAmount(state.settleFeeEstimate.fee), max_test_escrow_flop: formatFlopAmount(paidGuardConfig().maxTestEscrow), dry_run_one: preflightArgs.dryRunOne, reason: error.message };
      }
      console.log(jsonSafe(state.report));
      await disconnectApi(state.api);
      return;
    }

    requireScoredPhase(SCORING_ACTIVATION_BLOCK, state.finalizedBlock);
    if (FEE_WINDOW_WAIT_SECONDS > 0) {
      const window = await waitForFeeWindow(state, ask.maxOpenFee);
      console.log(jsonSafe({
        fee_window: 'open',
        block: window.head.toString(),
        chain_fee_multiplier: formatFlopAmount(window.multiplierRaw),
        projected_open_fee_flop: formatFlopAmount(window.projected),
        blocks_watched: window.checks,
      }));
      state.feeMultiplierRaw = window.multiplierRaw;
      state.feeMultiplierSafe = MAX_FEE_MULTIPLIER <= 0n || isFeeMultiplierSafe(window.multiplierRaw.toString(), MAX_FEE_MULTIPLIER);
      state.openFeeEstimate = window.projected;
    }
    if (!state.feeMultiplierSafe) {
      throw new Error('PRE_SUBMIT: chain fee multiplier ' + formatFlopAmount(state.feeMultiplierRaw) +
        ' exceeds the configured safe cap ' + formatFlopAmount(MAX_FEE_MULTIPLIER) +
        '; no channel-opening transaction was submitted');
    }
    if (state.openFeeEstimate > ask.maxOpenFee) {
      throw new Error(`opening fee estimate ${formatFlopAmount(state.openFeeEstimate)} FLOP exceeds the confirmed cap ${formatFlopAmount(ask.maxOpenFee)} FLOP; nothing was submitted`);
    }
    assertPaidPreflight({
      miner: state.miner, escrow: ask.escrow, catalogMinEscrowFlop: state.catalogMinEscrowFlop, signedMinEscrow: state.signedMinEscrow,
      freeBalance: parseFlopAmount(state.report.free_balance_flop),
      reservedBalance: parseFlopAmount(state.report.reserved_balance_flop),
      openFee: state.openFeeEstimate, feeMultiplierRaw: state.feeMultiplierRaw, settleFeeEstimate: state.settleFeeEstimate, allowHistoryBypassForMiner: process.env.FLOP_ALLOW_UNVERIFIED_HISTORY_MINER ?? null,
    });
    console.log('Verified direct Testnet route. No automatic retries will be made.');
    if (process.env.FLOP_USE_LONG_SESSION === '1') {
      const { runLongSessionTask } = await import('./long-session-runner.mjs');
      await runLongSessionTask({
        state, ask, model, sdk, maxFeeMultiplierRaw: MAX_FEE_MULTIPLIER,
        dailyCapRaw: parseFlopAmount(process.env.FLOP_DAILY_CAP ?? '340282366920938463463.374607431768211455'),
        probeOffer: probeMinerSessionOffer,
        maxTurns: state.effectiveMaxTurns ?? LONG_SESSION_MAX_TURNS,
        maxTokens: LONG_SESSION_MAX_TOKENS,
        turnTimeoutSeconds: LONG_SESSION_TURN_TIMEOUT_SECONDS,
      });
      return;
    }
    const { runDirectSession } = await import(sdk.sdkUrl);
    const result = await runDirectSession({
      api: state.api,
      signer: state.pair,
      miner: state.miner,
      model,
      prompt: ask.prompt,
      maxTokens: MAX_TOKENS,
      maxFlop: ask.escrow,
      maxDurationSeconds: MAX_DURATION_SECONDS,
      via: 'offer',
      endpoint: state.endpoint,
      indexerUrl: state.indexerUrl,
      // SDK >= 0.16 refuses to open above 50x by default; keep our own configured cap authoritative
      // (older SDKs ignore the option). Same 1e18 scale as the on-chain fee multiplier.
      maxFeeMultiplierRaw: MAX_FEE_MULTIPLIER,
      beforeOpen: async (method, callArgs) => {
        if (!['openChannelWithOffer', 'openChannelWithProfiledOffer'].includes(method)) {
          throw new Error('Refusing any non-offer or force-open path');
        }
        const escrowArg = BigInt(callArgs[5]?.toString?.() ?? callArgs[5]);
        if (escrowArg !== ask.escrow) throw new Error('SDK open call escrow differs from the confirmed amount');
        const actualOffer = callArgs[0];
        const offerMiner = actualOffer?.miner?.toString?.();
        if (offerMiner && offerMiner !== state.miner) throw new Error('SDK selected a miner different from the verified endpoint');
        const offerNonce = actualOffer?.nonce?.toString?.();
        if (!offerNonce) throw new Error('SDK open call did not expose a miner offer nonce');
        const expectedOfferNonce = state.selectedOffer?.offer?.nonce;
        if (expectedOfferNonce != null && BigInt(offerNonce) !== BigInt(String(expectedOfferNonce))) {
          throw new Error('PRE_SUBMIT: SDK selected a different signed offer than preflight verified; no transaction submitted');
        }
        const nonceState = await state.api.query.computeChannel.usedOfferNonces(state.miner, offerNonce);
        if (nonceState.isSome) throw new Error(`Offer nonce ${offerNonce} was already used; no transaction submitted`);
        // Last look right before submission: slots are taken by other agents between preflight and open.
        if (typeof state.readMinerCapacity !== 'function') {
          throw new Error('PRE_SUBMIT: SDK cannot verify finalized miner capacity; nothing was submitted');
        }
        const finalCapacity = await state.readMinerCapacity(state.api, state.miner);
        const finalCapacityCheck = assessMinerCapacity(finalCapacity);
        if (!finalCapacityCheck.eligible) {
          throw new Error(`PRE_SUBMIT: miner ${state.miner} no longer has positive unreserved calibrated capacity (${finalCapacityCheck.reason}); nothing was submitted`);
        }
        try {
          await probeMinerSessionOffer(state.endpoint, state.miner);
        } catch (error) {
          throw new Error(`PRE_SUBMIT: miner ${state.miner} is not accepting a new session (${error.message}); nothing was submitted`);
        }
        const tx = state.api.tx.computeChannel[method](...callArgs);
        const [feeInfo, multiplierNow, accountNow] = await Promise.all([
          tx.paymentInfo(state.pair),
          state.api.query.transactionPayment.nextFeeMultiplier(),
          state.api.query.system.account(state.pair.address),
        ]);
        const fee = BigInt(feeInfo.partialFee.toString());
        assertPaidPreflight({
          miner: state.miner, escrow: ask.escrow, catalogMinEscrowFlop: state.catalogMinEscrowFlop, signedMinEscrow: actualOffer?.minEscrow ?? state.signedMinEscrow,
          freeBalance: BigInt(accountNow.data.free.toString()),
          reservedBalance: BigInt(accountNow.data.reserved.toString()),
          openFee: fee, feeMultiplierRaw: BigInt(multiplierNow.toString()),
          settleFeeEstimate: await estimateSettlementFee({ api: state.api, pair: state.pair, turnCount: 1, fallbackFee: paidGuardConfig().settleFee }),
        });
        console.log(jsonSafe({
          miner: state.miner,
          endpoint: state.endpoint,
          offer_nonce: offerNonce,
          opening_transaction_fee_estimate_flop: formatFlopAmount(fee),
          maximum_opening_fee_flop: formatFlopAmount(ask.maxOpenFee),
        }));
        if (fee > ask.maxOpenFee) throw new Error('Opening transaction fee exceeds --max-open-fee; nothing was submitted');
      },
    }, state.runtime);

    const [channelEntry, voucherAccountAfter] = await Promise.all([
      state.api.query.computeChannel.channels(result.channelId),
      state.api.query.assets.account(AGENT_VOUCHER_ASSET_ID, state.pair.address),
    ]);
    const channelState = channelEntry.isSome ? channelEntry.unwrap().state.type : 'Missing';
    const voucherBalanceAfter = assetBalanceRaw(voucherAccountAfter);
    const voucherDelta = voucherBalanceAfter - state.voucherBalance;
    const settled = settlementIsConfirmed(channelState, result.settlement);
    const report = {
      completed_at: new Date().toISOString(),
      network: 'FLOP Testnet',
      miner: result.miner,
      model,
      channel_id: u8aToHex(result.channelId),
      settlement_tx: result.settleTx,
      settlement: result.settlement,
      channel_state: channelState,
      agent_voucher_instrument: 'Agent',
      miner_voucher_instruments_not_included: ['MinerInferenceFee', 'MinerBlockReward'],
      agent_voucher_balance_before_flop: formatFlopAmount(state.voucherBalance),
      agent_voucher_balance_after_flop: formatFlopAmount(voucherBalanceAfter),
      agent_voucher_delta_flop: formatFlopAmount(voucherDelta),
      receipts: result.receipts,
      escrow_flop: formatFlopAmount(ask.escrow),
      reply: result.reply,
    };
    const dir = '/opt/flop-agent/reports';
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `direct-testnet-${Date.now()}.json`);
    fs.writeFileSync(file, jsonSafe(report) + '\n', { mode: 0o600, flag: 'wx' });
    console.log(jsonSafe({ status: settled && voucherDelta > 0n ? 'settled_and_voucher_credited' : 'settlement_pending_or_voucher_unverified', miner: result.miner, model, channel_id: report.channel_id, settlement_tx: result.settleTx, channel_state: channelState, voucher_delta_flop: formatFlopAmount(voucherDelta), evidence_file: file, reply: result.reply }));
    if (!settled || voucherDelta <= 0n) process.exitCode = 2;
  } finally {
    await disconnectApi(state.api);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  runDirectTestnetCli().catch(error => {
    console.error('DIRECT TESTNET STOP:', error.message);
    process.exitCode = 1;
  });
}
