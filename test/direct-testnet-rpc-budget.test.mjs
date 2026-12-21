import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../direct-testnet.mjs', import.meta.url), 'utf8');

test('direct preflight bounds SDK RPC connection and avoids nested eight-attempt retry loops', () => {
  const connect = source.slice(source.indexOf('async function connectWithRetry'), source.indexOf('// The load-balanced public RPC may answer'));
  assert.match(connect, /rpcEndpointCandidates\(rpcEndpoint, process\.env\.FLOP_TESTNET_WRITE_RPC_FALLBACKS\)/);
  assert.match(connect, /for \(const endpoint of candidates\)/);
  assert.match(connect, /timeoutMs:\s*12_000/);
  assert.doesNotMatch(connect, /attempt\s*<\s*8/);
});

test('finalized account and voucher reads reuse one validated snapshot with bounded parallel reads', () => {
  const read = source.slice(source.indexOf('async function readConsistentFinalizedState'), source.indexOf('async function connectAndPreflight'));
  assert.match(read, /snapshot\.finalizedHash/);
  assert.doesNotMatch(read, /getFinalizedHead|networkHeadReference/);
  assert.match(read, /withRpcReadTimeout\(apiAt\.query\.system\.account\(address\), 'agent balance'\)/);
  assert.match(read, /withRpcReadTimeout\(apiAt\.query\.assets\.account\(AGENT_VOUCHER_ASSET_ID, address\), 'Agent voucher balance'\)/);
  assert.match(source, /const RPC_READ_TIMEOUT_MS = 8_000/);
});


test('miner capacity checks reuse the same finalized snapshot instead of fetching a new head per candidate', () => {
  const capacity = source.slice(source.indexOf('readMinerCapacity = async'), source.indexOf('const { decodeAddress'));
  assert.match(capacity, /snapshotHash/);
  assert.match(capacity, /snapshotHash \?\? await withRpcReadTimeout\(targetApi\.rpc\.chain\.getFinalizedHead\(\), 'miner capacity finalized head'\)/);
  assert.match(source, /readMinerCapacity\(api, miner, finalizedHash\)/);
});

test('route discovery refreshes an idle RPC connection before candidate verification', () => {
  assert.match(source, /route_search_rpc_health/);
  assert.match(source, /connection = await connectWithRetry\(connectFlopApi, rpcEndpoint, readOnly\)/);
});

test('every per-miner capacity and nonce storage read is bounded', () => {
  assert.match(source, /withRpcReadTimeout\(capacityModule\.readMinerCapacityState\(targetApi, miner, finalizedHash\), 'miner capacity state'\)/);
  assert.match(source, /withRpcReadTimeout\(at\.query\.hwCalibration\.benchmarkBurstCaps\(miner\), 'miner assurance tier'\)/);
  assert.match(source, /withRpcReadTimeout\(api\.query\.computeChannel\.usedOfferNonces\(miner, candidate\.offer\.nonce\), 'offer nonce'\)/);
});
