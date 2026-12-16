import fs from 'node:fs';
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
  mergeMailboxOffersWithEndpointAds,
  mergeOfferDiscoverySources,
  attachFallbackEndpointsToPrimaryOffers,
  offerVerificationIndexer,
  hasSufficientSessionBalance,
  hasVoucherTransferSupport,
  mergeReliabilityMaps,
  isFeeMultiplierSafe,
  feeWindowDecision,
  budgetedOpenFee,
  parseAvoidMiners,
  bucketMinExpiry,
  isNodeStale,
  isBlockTimestampStale,
} from './direct-testnet-guard.mjs';

const WALLET_FILE = '/root/.flop/testnet-wallet-sr25519.json';
const PASSWORD_FILE = '/root/.flop/faucet-password';
const WALLET_ADDRESS = '5CwFhhZoS2LP5tWAzurDznL949zEemjePH1XBdw6grgyrEPB';
const OFFICIAL_OFFER_INDEXER = 'https://mailbox.testnet.flop.network';
const DISCOVERY_INDEXER = process.env.FLOP_INDEXER_URL ?? OFFICIAL_OFFER_INDEXER;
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
const MAX_ESCROW = parseFlopAmount(process.env.FLOP_MAX_ESCROW ?? '5');
const MAX_FEE_MULTIPLIER = parseFlopAmount(process.env.FLOP_MAX_FEE_MULTIPLIER ?? '2.5');
const MIN_RELIABILITY_SCORE = Number(process.env.FLOP_MIN_RELIABILITY_SCORE ?? '0.55');
if (!Number.isFinite(MIN_RELIABILITY_SCORE) || MIN_RELIABILITY_SCORE < 0 || MIN_RELIABILITY_SCORE > 1) throw new Error('FLOP_MIN_RELIABILITY_SCORE must be between 0 and 1');
const MAX_TOKENS = 512;
const MAX_DURATION_SECONDS = 1200;
// When > 0, direct-ask keeps the verified route and watches every block for a fee
// window (projected opening fee <= --max-open-fee) instead of failing immediately.
const FEE_WINDOW_WAIT_SECONDS = Number(process.env.FLOP_FEE_WINDOW_WAIT_SECONDS ?? '0');
if (!Number.isInteger(FEE_WINDOW_WAIT_SECONDS) || FEE_WINDOW_WAIT_SECONDS < 0 || FEE_WINDOW_WAIT_SECONDS > 1800) {
  throw new Error('FLOP_FEE_WINDOW_WAIT_SECONDS must be an integer between 0 and 1800');
}
// Route search limits: every candidate is fully verified (identity, calibration, signed offer,
// endpoint proof), so the search stays bounded to fit the caller's timeout.
const ROUTE_MAX_CANDIDATES = Number(process.env.FLOP_ROUTE_MAX_CANDIDATES ?? '15');
const ROUTE_BUDGET_MS = Number(process.env.FLOP_ROUTE_BUDGET_SECONDS ?? '80') * 1000;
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
  if (tail[0] && !tail[0].startsWith('--')) model = tail.shift();
  for (let i = 0; i < tail.length; i += 1) {
    const item = tail[i];
    if (item === '--max-escrow') escrowCap = parseFlopAmount(String(tail[++i] ?? ''));
    else if (item.startsWith('--max-escrow=')) escrowCap = parseFlopAmount(item.slice('--max-escrow='.length));
    else throw new Error('Unknown direct-status option: ' + item);
  }
  if (escrowCap <= 0n || escrowCap > MAX_ESCROW) throw new Error('--max-escrow must be greater than zero and no more than ' + formatFlopAmount(MAX_ESCROW) + ' FLOP');
  return { model, escrowCap };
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

// The mailbox sits behind a 9 s Cloudflare cache keyed by the full URL. A minExpiry that changes every
// block always misses the cache and hits an origin that answers 503/502/504 under load, and one failed
// page used to discard the whole read. Round minExpiry DOWN (a superset: stale offers are still filtered
// by `expiry > finalizedBlock` later) and retry each page.
const MAILBOX_EXPIRY_BUCKET = 25n;
const MAILBOX_PAGE_ATTEMPTS = 4;
async function fetchOfferPage(url, indexerUrl) {
  let lastError;
  for (let attempt = 1; attempt <= MAILBOX_PAGE_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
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

async function fetchAllOfferRows(indexerUrl, modelHash, minExpiry) {
  const rows = [];
  const bucketedExpiry = bucketMinExpiry(minExpiry, MAILBOX_EXPIRY_BUCKET);
  for (let offset = 0; offset < 1000; offset += 100) {
    const url = new URL('/api/session-offers', indexerUrl);
    url.searchParams.set('model', modelHash);
    url.searchParams.set('minExpiry', bucketedExpiry.toString());
    url.searchParams.set('limit', '100');
    url.searchParams.set('offset', String(offset));
    const page = await fetchOfferPage(url, indexerUrl);
    rows.push(...(page.data ?? []));
    if (!page.pagination?.hasMore) break;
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
    const url = new URL(base);
    url.searchParams.set('limit', String(limit));
    url.searchParams.set('offset', String(offset));
    const response = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 (compatible; FLOP-Agent/1.0)' },
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(`FLOPScan miner-reliability HTTP ${response.status}`);
    return response.json();
  };
  const first = await fetchPage(0);
  const rows = [...(first.data ?? [])];
  const total = Number(first.pagination?.total ?? rows.length);
  const offsets = [];
  const actualLimit = Math.max(1, Number(first.pagination?.limit ?? first.data?.length ?? limit));
  for (let offset = actualLimit; offset < total && offset < 5000; offset += actualLimit) offsets.push(offset);
  for (let index = 0; index < offsets.length; index += 4) {
    const pages = await Promise.all(offsets.slice(index, index + 4).map(fetchPage));
    for (const page of pages) rows.push(...(page.data ?? []));
  }
  const byMiner = new Map();
  for (const row of rows) if (row.miner) byMiner.set(row.miner, row);
  return { byMiner, rows: rows.length, total, source: 'live explorer API' };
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

async function connectWithRetry(connectFlopApi, rpcEndpoint, readOnly) {
  const endpoints = [rpcEndpoint];
  if (readOnly) {
    endpoints.push(rpcEndpoint.startsWith('wss://') ? rpcEndpoint.replace(/^wss:\/\//, 'https://') : rpcEndpoint.replace(/^https:\/\//, 'wss://'));
  }
  let lastError;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      const api = await connectFlopApi(endpoints[attempt % endpoints.length], undefined, { expectedGenesisHash: GENESIS });
      // The load-balanced public RPC can route to a node hundreds of blocks behind: balances and offers would
      // be stale. Reconnecting usually lands on another node. Connecting has no side effects.
      const bestHeader = await api.rpc.chain.getHeader();
      const headAge = await blockAgeMs(api, bestHeader.hash);
      if (headAge !== null && isBlockTimestampStale(Date.now() - headAge, Date.now(), MAX_HEAD_AGE_MS)) {
        await api.disconnect().catch(() => {});
        lastError = new Error(`RPC node is stale: best block ${bestHeader.number.toString()} is ${Math.round(headAge / 1000)}s old`);
        await new Promise(resolve => setTimeout(resolve, 800 + Math.floor(Math.random() * 700)));
        continue;
      }
      const reference = await networkHeadReference();
      if (reference !== null) {
        const head = Number(bestHeader.number.toString());
        const finalizedNumber = Number((await api.rpc.chain.getHeader(await api.rpc.chain.getFinalizedHead())).number.toString());
        // Balances/offers are read at the finalized state, so a node whose finalized head trails is just as stale.
        if (isNodeStale(head, reference, MAX_NODE_LAG_BLOCKS) || isNodeStale(finalizedNumber, reference, MAX_FINALIZED_LAG_BLOCKS)) {
          await api.disconnect().catch(() => {});
          lastError = new Error(`RPC node is stale: head ${head} / finalized ${finalizedNumber} are behind the network head ${reference}`);
          await new Promise(resolve => setTimeout(resolve, 800 + Math.floor(Math.random() * 700)));
          continue;
        }
      }
      return api;
    } catch (error) {
      lastError = error;
      if (/genesis/i.test(String(error?.message ?? ''))) throw error;
      await new Promise(resolve => setTimeout(resolve, 2000 * (attempt + 1) + Math.floor(Math.random() * 1000)));
    }
  }
  throw lastError;
}

// The load-balanced public RPC may answer different requests from nodes on different heights, so a plain
// `query.system.account` can return a balance from before a fresh faucet grant. Pin the reads to one
// finalized hash: a lagging backend does not have that block and errors, which triggers a retry.
async function readConsistentFinalizedState(api, address) {
  let lastError;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      const reference = await networkHeadReference();
      const finalizedHash = await api.rpc.chain.getFinalizedHead();
      const header = await api.rpc.chain.getHeader(finalizedHash);
      const number = Number(header.number.toString());
      const finalizedAge = await blockAgeMs(api, finalizedHash);
      if (finalizedAge !== null && finalizedAge > MAX_FINALIZED_AGE_MS) {
        throw new Error(`RPC node is stale: finalized block ${number} is ${Math.round(finalizedAge / 1000)}s old`);
      }
      if (reference !== null && isNodeStale(number, reference, MAX_FINALIZED_LAG_BLOCKS)) {
        throw new Error(`RPC node is stale: finalized ${number} trails the network head ${reference}`);
      }
      const apiAt = await api.at(finalizedHash);
      const account = await apiAt.query.system.account(address);
      const voucherAccount = await apiAt.query.assets.account(AGENT_VOUCHER_ASSET_ID, address);
      return { finalizedHash, header, account, voucherAccount };
    } catch (error) {
      lastError = error;
      await new Promise(resolve => setTimeout(resolve, 700 + Math.floor(Math.random() * 600)));
    }
  }
  throw lastError;
}

async function connectAndPreflight(model, sdk, { allowInsufficientBalance = false, escrowCap = MAX_ESCROW, rpcEndpoint = WRITE_RPC, feeBudget, readOnly = false } = {}) {
  const pair = await loadWallet(sdk);
  const { connectFlopApi } = await import(sdk.sdkUrl);
  const { createDirectSessionRuntime } = await import(sdk.directRuntimeUrl);
  const { fetchProvenSessionInfo } = await import(sdk.peerInfoUrl);
  const { SessionKey } = await import(new URL('./compute-channel/crypto.js', sdk.sdkUrl).href);
  const { signOfferAcceptance } = await import(new URL('./compute-channel/offers.js', sdk.sdkUrl).href);
  const { offerOpenCall } = await import(new URL('./compute-channel/chain.js', sdk.sdkUrl).href);
  // Runtime 1014049 reserves miner capacity per channel; an open fails (fee spent) when it is full.
  // Older SDKs lack the module: the check is then skipped and behaviour stays as before.
  let readMinerCapacity = null;
  try { ({ readMinerCapacity } = await import(new URL('./compute-channel/capacity-reservation.js', sdk.sdkUrl).href)); } catch { /* older SDK */ }
  const { decodeAddress, randomAsU8a } = await import(sdk.polkadot.utilCryptoUrl);
  const { u8aToHex } = await import(sdk.polkadot.utilUrl);
  const api = await connectWithRetry(connectFlopApi, rpcEndpoint, readOnly);
  try {
    const genesisHash = api.genesisHash.toHex();
    if (genesisHash.toLowerCase() !== GENESIS.toLowerCase()) throw new Error('FLOP Testnet genesis mismatch');
    const { finalizedHash, header, account, voucherAccount } = await readConsistentFinalizedState(api, pair.address);
    const finalizedBlock = BigInt(header.number.toString());
    const free = BigInt(account.data.free.toString());
    const reserved = BigInt(account.data.reserved.toString());
    const voucherBalance = assetBalanceRaw(voucherAccount);
    const assetEscrowCounter = BigInt((await api.query.hasStation.assetEscrowCounter()).toString());

    const catalogResponse = await fetch('https://gateway.testnet.flop.network/v1/models', { signal: AbortSignal.timeout(15000) });
    if (!catalogResponse.ok) throw new Error(`FLOP model catalog returned HTTP ${catalogResponse.status}`);
    const catalog = await catalogResponse.json();
    const catalogModel = catalog.data?.find(item => item.id === model)?.['x-flop'];
    const modelHashHint = catalogModel?.model_hash;
    if (!modelHashHint || Number(catalogModel.precision) !== 2 && model === DEFAULT_MODEL) {
      throw new Error(`Model ${model} is missing a valid registered identity in the Testnet catalog`);
    }

    let mailboxRows = [];
    let mailboxStatus = 'unavailable';
    let mailboxError = null;
    try {
      mailboxRows = await fetchAllOfferRows(OFFICIAL_OFFER_INDEXER, modelHashHint, finalizedBlock + 1n);
      mailboxStatus = 'official mailbox HTTP 200; ' + mailboxRows.length + ' signed-offer rows';
    } catch (error) {
      mailboxError = error.message;
      mailboxStatus = error.message;
    }

    let configuredDiscoveryRows = [];
    let configuredDiscoveryStatus = 'same as official mailbox';
    if (DISCOVERY_INDEXER !== OFFICIAL_OFFER_INDEXER) {
      try {
        configuredDiscoveryRows = await fetchAllOfferRows(DISCOVERY_INDEXER, modelHashHint, finalizedBlock + 1n);
        configuredDiscoveryStatus = String(configuredDiscoveryRows.length) + ' untrusted discovery rows from ' + DISCOVERY_INDEXER;
      } catch (error) {
        configuredDiscoveryStatus = 'unavailable (' + error.message + ')';
      }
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
      const fetched = await fetchExplorerMinerReliability();
      explorerReliability = fetched.byMiner;
      explorerReliabilityStatus = `${fetched.rows}/${fetched.total} official explorer miner reliability rows via ${fetched.source}`;
    } catch (error) {
      explorerReliabilityStatus = `unavailable (${error.message})`;
    }
    const reliabilityByMiner = mergeReliabilityMaps(mailboxReliability, explorerReliability);
    const reliabilityFeedStatus = `mailbox facts ${mailboxReliability.size}; ${explorerReliabilityStatus}; merged ${reliabilityByMiner.size} miners`;

    let candidateRows = [];
    let endpointAdsCache = [];
    let endpointDirectoryStatus = 'not queried';
    if (mailboxRows.length > 0) {
      try {
        const endpointUrl = new URL('/api/endpoint-ads', ENDPOINT_DIRECTORY);
        const endpointResponse = await fetch(endpointUrl, { signal: AbortSignal.timeout(15000) });
        if (!endpointResponse.ok) throw new Error(`endpoint directory HTTP ${endpointResponse.status}`);
        const endpointFeed = await endpointResponse.json();
        endpointAdsCache = endpointFeed.data ?? [];
        endpointDirectoryStatus = `${endpointFeed.readyCount ?? endpointAdsCache.length} ready endpoint ads from ${ENDPOINT_DIRECTORY}`;
        candidateRows = mergeMailboxOffersWithEndpointAds(mailboxRows, endpointAdsCache, model, modelHashHint)
          .map(row => ({ ...row, indexerUrl: OFFICIAL_OFFER_INDEXER }));
      } catch (error) {
        endpointDirectoryStatus = `unavailable (${error.message})`;
      }
    }

    const primaryCandidateRows = candidateRows.map(row => ({ ...row, indexerUrl: OFFICIAL_OFFER_INDEXER }));
    const configuredCandidateRows = mergeMailboxOffersWithEndpointAds(
      configuredDiscoveryRows, endpointAdsCache, model, modelHashHint,
    ).map(row => ({ ...row, indexerUrl: DISCOVERY_INDEXER }));
    let fallbackCandidateRows = [];
    let fallbackDirectoryStatus = 'not queried';
    try {
      fallbackCandidateRows = await fetchFlopMeshOffers(model, finalizedBlock + 1n);
      fallbackDirectoryStatus = String(fallbackCandidateRows.length) + ' candidate rows from ' + FLOPMESH_INDEXER;
    } catch (error) {
      fallbackDirectoryStatus = 'unavailable (' + error.message + ')';
    }
    const fallbackEndpointCandidates = attachFallbackEndpointsToPrimaryOffers(
      mailboxRows, fallbackCandidateRows, model, modelHashHint,
    ).map(row => ({ ...row, indexerUrl: OFFICIAL_OFFER_INDEXER }));
    candidateRows = mergeOfferDiscoverySources(
      primaryCandidateRows,
      [...configuredCandidateRows, ...fallbackEndpointCandidates],
    );
    const discoveryStatus = 'official mailbox: ' + mailboxStatus + '; configured discovery: ' + configuredDiscoveryStatus +
      '; endpoint directory: ' + endpointDirectoryStatus + '; fallback discovery: ' + fallbackDirectoryStatus +
      '; merged candidates: ' + candidateRows.length;
    if (candidateRows.length === 0) {
      throw new Error(`No fresh ${model} offers have a matching ready endpoint. ${discoveryStatus}`);
    }

    const avoidMiners = parseAvoidMiners(process.env.FLOP_AVOID_MINERS);
    // The fee-window waiter stops OFFER_EXPIRY_SAFETY_BLOCKS before the offer expires; an offer with less
    // life than that fails at once ("offer expiry near", 0 blocks watched; seen 2026-12-16). Skip such
    // offers when choosing candidates instead of burning the whole run on them.
    const minCandidateExpiry = finalizedBlock + OFFER_EXPIRY_SAFETY_BLOCKS;
    const candidates = selectRoutableOffers(candidateRows, model, escrowCap, MAX_DURATION_SECONDS, finalizedBlock, reliabilityByMiner, MIN_RELIABILITY_SCORE)
      .filter(candidate => !avoidMiners.has(candidate.offer.miner))
      .filter(candidate => BigInt(candidate.offer.expiry) > minCandidateExpiry);
    if (candidates.length === 0) {
      throw new Error(`No verified ${model} offers fit escrow ${formatFlopAmount(escrowCap)} FLOP after endpoint-recommended escrow and reliability filters. ${discoveryStatus}`);
    }

    let selectedRoute = null;
    let identityCache = null;
    const failures = [];
    const seenCandidates = new Set();
    const capacityBlocked = new Set();
    const searchStartedAt = Date.now();
    for (const candidate of candidates) {
      const miner = candidate.offer.miner;
      const endpoint = candidate.endpoint;
      const candidateKey = miner.toLowerCase() + ':' + String(candidate.offer.nonce);
      if (seenCandidates.has(candidateKey) || capacityBlocked.has(miner)) continue;
      if (seenCandidates.size >= ROUTE_MAX_CANDIDATES || Date.now() - searchStartedAt > ROUTE_BUDGET_MS) {
        failures.push(`route search limit reached after ${seenCandidates.size} candidates of ${candidates.length}`);
        break;
      }
      seenCandidates.add(candidateKey);
      try {
        // Runtime 1014049 reserves miner capacity per channel; a full miner rejects the open (fee spent).
        if (readMinerCapacity) {
          const capacity = await readMinerCapacity(api, miner).catch(() => null);
          if (capacity && capacity.fits === false) {
            capacityBlocked.add(miner);
            failures.push(`${miner}: no live capacity on chain (${capacity.reason})`);
            continue;
          }
        }
        const verificationIndexerUrl = offerVerificationIndexer(candidate.indexerUrl, OFFICIAL_OFFER_INDEXER);
        const runtimeOptions = {
          api, signer: pair, miner, model, maxFlop: escrowCap,
          maxDurationSeconds: MAX_DURATION_SECONDS, via: 'offer',
          endpoint, indexerUrl: verificationIndexerUrl,
        };
        const runtime = await createDirectSessionRuntime(runtimeOptions);
        const identity = identityCache ?? await runtime.resolveIdentity();
        identityCache = identity;
        if (candidate.offer.modelHash.toLowerCase() !== u8aToHex(identity.modelHash).toLowerCase()) {
          failures.push(`${miner}: model hash mismatch`);
          continue;
        }
        const nonceState = await api.query.computeChannel.usedOfferNonces(miner, candidate.offer.nonce);
        if (nonceState.isSome) {
          failures.push(`${miner}: offer nonce already used on-chain`);
          continue;
        }
        const calibrated = await runtime.minerCalibrated();
        if (!calibrated) {
          capacityBlocked.add(miner);
          failures.push(`${miner}: miner not calibrated`);
          continue;
        }
        const offers = await runtime.offers(identity);
        const eligibleOffers = offers.filter(({ offer }) =>
          offer.maxDuration >= runtime.maxDuration &&
          offer.minEscrow <= escrowCap &&
          offer.precision === identity.precision &&
          offer.expiry > finalizedBlock
        );
        const selected = eligibleOffers.find(({ offer }) =>
          offer.nonce.toString() === String(candidate.offer.nonce)
        );
        if (!selected) {
          const candidateNonce = String(candidate.offer.nonce);
          const noncePresent = offers.some(({ offer }) => offer.nonce.toString() === candidateNonce);
          failures.push(`${miner}: offer not returned as a valid signed offer by SDK (candidate nonce ${candidateNonce}; SDK offers ${offers.length}; eligible ${eligibleOffers.length}; nonce present ${noncePresent}; required duration ${runtime.maxDuration}; finalized block ${finalizedBlock})`);
          continue;
        }
        const enclaveKey = selected.offer.enclaveKey;
        const modelIdentity = { ...identity, backendModelName: identity.registryModel };
        const proven = await fetchProvenSessionInfo(endpoint, {
          genesisHash: api.genesisHash.toU8a(),
          account: decodeAddress(miner),
          minerAddress: miner,
          enclaveKey,
          modelIdentity,
        }, fetch, AbortSignal.timeout(20000), 2);
        const proofMatches = u8aToHex(proven.modelIdentity.modelHash) === u8aToHex(identity.modelHash) &&
          u8aToHex(proven.enclaveKey) === u8aToHex(enclaveKey);
        if (!proofMatches || !proven.isReady) {
          capacityBlocked.add(miner);
          failures.push(`${miner}: endpoint proof not ready or identity mismatch`);
          continue;
        }
        selectedRoute = { runtime, identity, calibrated, eligibleOffers, selected, proven, miner, endpoint, candidate, indexerUrl: verificationIndexerUrl };
        break;
      } catch (error) {
        // A miner whose endpoint/identity check throws will fail for every one of its nonces: skip them all.
        capacityBlocked.add(miner);
        failures.push(`${miner}: ${error.message}`);
      }
    }
    if (!selectedRoute) {
      throw new Error(`No verified direct Testnet route found after checking ${seenCandidates.size} signed offers. ${failures.slice(0, 5).join(' | ')}; ${discoveryStatus}`);
    }

    const { runtime, identity, calibrated, eligibleOffers, selected, proven, miner, endpoint, candidate, indexerUrl } = selectedRoute;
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
    const feeMultiplierRaw = BigInt(feeMultiplier.toString());
    const feeMultiplierSafe = isFeeMultiplierSafe(feeMultiplierRaw.toString(), MAX_FEE_MULTIPLIER);
    const balanceFee = feeBudget === undefined ? openFeeEstimate : budgetedOpenFee(openFeeEstimate, feeBudget, true);
    const sufficientBalance = hasSufficientSessionBalance(free, escrowCap, balanceFee);
    if (!sufficientBalance && !allowInsufficientBalance) {
      throw new Error(`Insufficient free FLOP for escrow plus opening fee: have ${formatFlopAmount(free)}, need at least ${formatFlopAmount(escrowCap + balanceFee)}`);
    }

    return {
      api, pair, runtime, identity, eligibleOffers, finalizedBlock, openFeeEstimate, feeMultiplierRaw, feeMultiplierSafe, voucherBalance, readMinerCapacity,
      miner, endpoint, indexerUrl,
      report: {
        network: 'FLOP Testnet',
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
        voucher_transfer_supported: hasVoucherTransferSupport(api.tx),
        voucher_transfer_end_to_end_verified: assetEscrowCounter > 0n,
        voucher_transfer_mode: api.tx.hasStation?.openAssetEscrow ? 'hasStation.openAssetEscrow (registered-asset HTLC)' : 'assets transfer extrinsic',
        voucher_asset_escrow_count: assetEscrowCounter.toString(),
        voucher_asset_escrow_seen_on_chain: assetEscrowCounter > 0n,
        voucher_transfer_pallets: [...Object.keys(api.tx).filter(name => /asset|htlc|swap/i.test(name)), ...(api.tx.hasStation?.openAssetEscrow ? ['hasStation.assetEscrow'] : [])],
        miner_reliability: reliabilityByMiner.get(miner) ?? null,
        miner_calibrated: calibrated,
        endpoint_proof_v2: 'VERIFIED',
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
          endpoint_recommended_escrow_flop: candidate.recommendedEscrowFlop ?? null,
          max_turns: selected.offer.maxTurns,
          max_duration_seconds: MAX_DURATION_SECONDS,
          expiry_block: selected.offer.expiry.toString(),
          nonce: selected.offer.nonce.toString(),
          capacity_free_slots: candidate.capacity_free_slots ?? null,
          enclave_matches_v2_proof: true,
        },
        escrow_filter_flop: formatFlopAmount(escrowCap),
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
    await api.disconnect().catch(() => {});
    throw error;
  }
}

export async function runDirectTestnetCli(args = process.argv.slice(2)) {
  const [mode, ...rest] = args;
  if (!['preflight', 'ask'].includes(mode)) {
    throw new Error('Usage: node agent.mjs direct-status [model] [--max-escrow FLOP] | direct-ask <model> "prompt" --confirm-escrow 5 --max-open-fee <FLOP> --confirm-chain-fees');
  }
  const ask = mode === 'ask' ? parseAskArgs(rest) : null;
  const preflightArgs = mode === 'preflight' ? parsePreflightArgs(rest) : null;
  const model = ask?.model ?? preflightArgs?.model ?? DEFAULT_MODEL;
  const sdk = loadSdk();
  // Used after settlement to write the evidence report; it was previously only imported inside
  // connectAndPreflight, so every successful paid session crashed here ("u8aToHex is not defined").
  const { u8aToHex } = await import(sdk.polkadot.utilUrl);
  const rpcEndpoint = mode === 'preflight' ? READ_RPC : WRITE_RPC;
  let state;
  try {
    state = await connectAndPreflight(model, sdk, {
      allowInsufficientBalance: mode === 'preflight',
      escrowCap: ask?.escrow ?? preflightArgs?.escrowCap ?? MAX_ESCROW,
      rpcEndpoint,
      feeBudget: ask && FEE_WINDOW_WAIT_SECONDS > 0 ? ask.maxOpenFee : undefined,
      readOnly: mode === 'preflight',
    });
  } catch (error) {
    if (mode === 'ask') {
      throw new Error('PRE_SUBMIT: Testnet preflight failed on ' + WRITE_RPC + '; no channel-opening transaction was submitted. ' + error.message, { cause: error });
    }
    throw error;
  }
  try {
    if (mode === 'preflight') {
      console.log(jsonSafe(state.report));
      await state.api.disconnect().catch(() => {});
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
      state.feeMultiplierSafe = isFeeMultiplierSafe(window.multiplierRaw.toString(), MAX_FEE_MULTIPLIER);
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
    console.log('Verified direct Testnet route. No automatic retries will be made.');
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
        const nonceState = await state.api.query.computeChannel.usedOfferNonces(state.miner, offerNonce);
        if (nonceState.isSome) throw new Error(`Offer nonce ${offerNonce} was already used; no transaction submitted`);
        // Last look right before submission: slots are taken by other agents between preflight and open.
        if (state.readMinerCapacity) {
          const capacity = await state.readMinerCapacity(state.api, state.miner).catch(() => null);
          if (capacity && capacity.fits === false) {
            throw new Error(`PRE_SUBMIT: miner ${state.miner} has no live capacity on chain (${capacity.reason}); nothing was submitted`);
          }
        }
        const tx = state.api.tx.computeChannel[method](...callArgs);
        const fee = BigInt((await tx.paymentInfo(state.pair)).partialFee.toString());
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
    await state.api.disconnect().catch(() => {});
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  runDirectTestnetCli().catch(error => {
    console.error('DIRECT TESTNET STOP:', error.message);
    process.exitCode = 1;
  });
}
