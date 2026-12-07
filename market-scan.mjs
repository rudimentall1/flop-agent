import fs from 'node:fs';
import path from 'node:path';
import { summarizeMarket } from './market-scan-guard.mjs';

const ROOT = '/opt/flop-agent';
const EXPLORER = 'https://testnet.flopscan.io';
const REPORT_DIR = path.join(ROOT, 'reports');
const DATA_DIR = path.join(ROOT, 'data');
const USER_AGENT = 'Mozilla/5.0 (compatible; FLOP-Agent-MarketMonitor/1.0)';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function fetchJson(url, attempts = 3) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(20000),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(url + ' returned HTTP ' + response.status);
      return body;
    } catch (error) {
      lastError = error;
      if (attempt + 1 < attempts) await sleep(400 * (attempt + 1));
    }
  }
  throw lastError;
}

async function fetchPaged(endpoint, limit = 1000, maxPages = 40) {
  const page = async offset => {
    const url = new URL(EXPLORER + endpoint);
    url.searchParams.set('limit', String(limit));
    url.searchParams.set('offset', String(offset));
    if (endpoint === '/api/miners') {
      url.searchParams.set('sortBy', 'address');
      url.searchParams.set('sortOrder', 'asc');
    }
    return fetchJson(url.toString());
  };
  const first = await page(0);
  const rows = [...(first.data ?? [])];
  const total = Number(first.pagination?.total ?? rows.length);
  const actualLimit = Math.max(1, Number(first.pagination?.limit ?? first.data?.length ?? limit));
  let offset = Number(first.pagination?.offset ?? 0) + actualLimit;
  let pages = 1;
  while (offset < total && pages < maxPages) {
    await sleep(100);
    const next = await page(offset);
    rows.push(...(next.data ?? []));
    pages += 1;
    const pageLimit = Math.max(1, Number(next.pagination?.limit ?? next.data?.length ?? actualLimit));
    offset = Number(next.pagination?.offset ?? offset) + pageLimit;
    if (next.pagination?.hasMore === false) break;
  }
  const key = endpoint === '/api/miners' ? 'address' : 'miner';
  const unique = new Map();
  for (const row of rows) if (row[key]) unique.set(row[key], row);
  return { rows: [...unique.values()], total, pages };
}

function atomicJsonWrite(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'w' });
  fs.renameSync(temp, file);
  fs.chmodSync(file, 0o600);
}

async function main() {
  const startedAt = new Date().toISOString();
  const [minerResult, modelCatalog, modelUsage, statsResult, capacityResult, adsResult] = await Promise.all([
    fetchPaged('/api/miners'),
    fetchJson(EXPLORER + '/api/models'),
    fetchJson(EXPLORER + '/api/model-usage?days=1'),
    fetchJson(EXPLORER + '/api/stats').catch(error => ({ error: error.message })),
    fetchJson(EXPLORER + '/api/mining-capacity').catch(error => ({ error: error.message })),
    fetchJson('https://flopmesh.com/api/endpoint-ads').catch(error => ({ error: error.message, data: [] })),
  ]);

  let reliabilityResult = { rows: [], total: 0, pages: 0, error: null };
  try {
    reliabilityResult = await fetchPaged('/api/miner-reliability', 100, 40);
  } catch (error) {
    reliabilityResult.error = error.message;
  }

  const models = modelCatalog.models ?? modelCatalog.data ?? [];
  const usageRows = modelUsage.rows ?? modelUsage.data ?? [];
  const endpointAds = adsResult.data ?? [];
  const summary = summarizeMarket({
    miners: minerResult.rows,
    reliabilityRows: reliabilityResult.rows,
    models,
    usageRows,
    endpointAds,
  });

  const report = {
    startedAt,
    completedAt: new Date().toISOString(),
    sources: {
      minerRegistry: EXPLORER + '/api/miners',
      minerReliability: EXPLORER + '/api/miner-reliability',
      modelCatalog: EXPLORER + '/api/models',
      modelUsage: EXPLORER + '/api/model-usage?days=1',
      endpointDirectory: 'https://flopmesh.com/api/endpoint-ads',
    },
    fetch: {
      minerPages: minerResult.pages,
      minerRows: minerResult.rows.length,
      minerTotal: minerResult.total,
      reliabilityPages: reliabilityResult.pages,
      reliabilityRows: reliabilityResult.rows.length,
      reliabilityTotal: reliabilityResult.total,
      reliabilityError: reliabilityResult.error,
      models: models.length,
      modelUsageRows: usageRows.length,
      endpointAds: endpointAds.length,
      endpointDirectoryError: adsResult.error ?? null,
    },
    explorerStats: statsResult,
    miningCapacity: capacityResult,
    summary,
  };

  if (reliabilityResult.rows.length > 0 && reliabilityResult.rows.length >= reliabilityResult.total * 0.8) {
    atomicJsonWrite(path.join(DATA_DIR, 'market-cache.json'), {
      generatedAt: report.completedAt,
      reliabilityRows: reliabilityResult.rows,
      reliabilityTotal: reliabilityResult.total,
      modelSummaries: summary.topModels,
    });
  }
  atomicJsonWrite(path.join(REPORT_DIR, 'market-scan-latest.json'), report);
  atomicJsonWrite(path.join(REPORT_DIR, 'market-scan-' + Date.now() + '.json'), report);
  console.log(JSON.stringify({
    status: 'ok',
    completedAt: report.completedAt,
    fetch: report.fetch,
    counts: summary.counts,
    topModels: summary.topModels.slice(0, 5),
  }, null, 2));
}

main().catch(error => {
  console.error('market-scan failed: ' + error.message);
  process.exitCode = 1;
});
