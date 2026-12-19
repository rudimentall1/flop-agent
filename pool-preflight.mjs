import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { ApiPromise, HttpProvider } from '@polkadot/api';
import { activeQuarantines, isMinerQuarantined, quarantineMiner, readMinerQuarantine, scorePoolCandidate } from './miner-pool.mjs';
import { minerReliabilityScore } from './direct-testnet-guard.mjs';

const MODEL_HASH = '0x4f8fcb1427199f8eaeaab751b6df123366a5792d021a695223c2c78e9e2634ce';
const WALLET = '5CwFhhZoS2LP5tWAzurDznL949zEemjePH1XBdw6grgyrEPB';
const RESERVE = 3;
const CONCURRENCY = Math.max(1, Math.min(8, Number(process.env.FLOP_POOL_PREFLIGHT_CONCURRENCY ?? 4)));
const TIMEOUT_MS = Math.max(2000, Math.min(20000, Number(process.env.FLOP_POOL_PREFLIGHT_TIMEOUT_MS ?? 10000)));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function configuredAvoid() {
  const result = spawnSync('systemctl', ['show', 'flop-agent-autopilot.service', '-p', 'Environment', '--value'], { encoding: 'utf8' });
  const text = result.status === 0 ? result.stdout : '';
  const match = text.match(/FLOP_AVOID_MINERS=([^\s]+)/);
  return new Set((match?.[1] ?? '').split(',').filter(Boolean));
}

async function getFreeBalance() {
  const api = await ApiPromise.create({ provider: new HttpProvider('https://testnet.flop.network') });
  try {
    const hash = await api.rpc.chain.getFinalizedHead();
    const at = await api.at(hash);
    const account = await at.query.system.account(WALLET);
    const data = account.data;
    const free = BigInt(data.free.toString());
    const reserved = BigInt(data.reserved.toString());
    return { freeFlop: Number(free) / 1e18, reservedFlop: Number(reserved) / 1e18, finalizedBlock: (await api.rpc.chain.getHeader(hash)).number.toString() };
  } finally { await api.disconnect(); }
}

async function probe(ad) {
  const url = new URL('/session/offer', ad.endpoint);
  try {
    const response = await fetch(url, { method: 'POST', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: 'application/json' } });
    const text = await response.text();
    let body = null;
    try { body = JSON.parse(text); } catch {}
    if ([400, 500, 503].includes(response.status)) quarantineMiner(ad.miner, response.status, text.slice(0, 180));
    const offer = body?.offer ?? body?.data?.offer ?? body?.data ?? body;
    const rawOfferEscrow = Number(offer?.minEscrowFlop ?? offer?.minEscrow ?? 0);
    const normalizedOfferEscrow = rawOfferEscrow > 1e6 ? rawOfferEscrow / 1e18 : rawOfferEscrow;
    const minEscrow = Math.max(Number(ad.minEscrowFlop ?? 0), Number(ad.recommendedEscrowFlop ?? 0), normalizedOfferEscrow);
    return { miner: ad.miner, endpoint: ad.endpoint, httpStatus: response.status, freeSlots: Number(ad.capacity_free_slots ?? 0), minEscrow, offerReceived: response.status === 200, error: response.ok ? null : text.slice(0, 200) };
  } catch (error) {
    return { miner: ad.miner, endpoint: ad.endpoint, httpStatus: null, freeSlots: Number(ad.capacity_free_slots ?? 0), minEscrow: Math.max(Number(ad.minEscrowFlop ?? 0), Number(ad.recommendedEscrowFlop ?? 0)), offerReceived: false, error: error.message.slice(0, 200) };
  }
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) { const i = cursor++; if (i >= items.length) return; results[i] = await fn(items[i]); }
  }));
  return results;
}

async function main() {
  const [balance, response] = await Promise.all([
    getFreeBalance(),
    fetch('https://flopmesh.com/api/endpoint-ads', { signal: AbortSignal.timeout(15000), headers: { accept: 'application/json' } }),
  ]);
  if (!response.ok) throw new Error(`endpoint ads HTTP ${response.status}`);
  const feed = await response.json();
  const avoid = configuredAvoid();
  const quarantine = readMinerQuarantine();
  const ads = (feed.data ?? []).filter(ad => ad?.ready === true && ad?.gasPaused !== true && ad?.modelHash?.toLowerCase() === MODEL_HASH &&
    Number(ad.capacity_free_slots ?? 0) > 0 && typeof ad.endpoint === 'string' && ad.endpoint.startsWith('https://') && !avoid.has(ad.miner));
  const active = activeQuarantines(quarantine);
  const eligibleAds = ads.filter(ad => !isMinerQuarantined(quarantine, ad.miner));
  const probes = await mapLimit(eligibleAds, CONCURRENCY, probe);
  let reliabilityByMiner = new Map();
  let reliabilitySource = 'unavailable; soft penalty applied';
  try {
    const cache = JSON.parse(fs.readFileSync('/opt/flop-agent/data/market-cache.json', 'utf8'));
    const age = Date.now() - Date.parse(cache.generatedAt ?? '');
    if (age >= 0 && age <= 45 * 60_000 && Array.isArray(cache.reliabilityRows)) {
      reliabilityByMiner = new Map(cache.reliabilityRows.filter(row => row.miner).map(row => [row.miner, row]));
      reliabilitySource = `market-cache ${Math.round(age / 60000)}m old (${reliabilityByMiner.size} profiles)`;
    }
  } catch {}
  const ranked = probes.map(row => {
    const stats = reliabilityByMiner.get(row.miner);
    const rawReliability = stats ? minerReliabilityScore(stats) : -1;
    const reliability = Number.isFinite(rawReliability) && rawReliability >= 0 ? rawReliability : null;
    const score = scorePoolCandidate({ ...row, freeBalance: balance.freeFlop, reserve: RESERVE, reliability, reliabilityUnavailable: !stats, quarantined: false });
    return { ...row, reliability: Number.isFinite(reliability) ? reliability : null, score: score.score, eligible: score.eligible, reliabilityKnown: score.reliabilityKnown, affordable: score.affordable };
  }).sort((a, b) => Number(b.eligible) - Number(a.eligible) || b.score - a.score || b.freeSlots - a.freeSlots);
  const report = {
    generatedAt: new Date().toISOString(), model: 'qwen/qwen3-14b', modelHash: MODEL_HASH,
    finalizedBlock: balance.finalizedBlock, freeBalanceFlop: balance.freeFlop, reservedFlop: balance.reservedFlop, protectedBufferFlop: RESERVE,
    concurrency: CONCURRENCY, timeoutMs: TIMEOUT_MS, adsReady: ads.length, quarantinedCount: Object.keys(activeQuarantines(readMinerQuarantine())).length,
    probed: probes.length, reliabilitySource,
    top10: ranked.filter(row => row.eligible).slice(0, 10),
    failures: ranked.filter(row => !row.eligible).map(({ miner, endpoint, httpStatus, freeSlots, minEscrow, error }) => ({ miner, endpoint, httpStatus, freeSlots, minEscrow, error })).slice(0, 20),
  };
  fs.mkdirSync('/opt/flop-agent/reports', { recursive: true, mode: 0o700 });
  fs.writeFileSync('/opt/flop-agent/reports/pool-preflight-latest.json', JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  console.log(JSON.stringify(report, null, 2));
}

main().catch(error => { console.error(`POOL PREFLIGHT FAILED: ${error.message}`); process.exitCode = 1; });
