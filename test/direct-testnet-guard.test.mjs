import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseFlopAmount,
  requireScoredPhase,
  requireEscrowConfirmation,
  settlementIsConfirmed,
  selectRoutableOffers,
  mergeMailboxOffersWithEndpointAds,
  projectOpenFee,
  feeWindowDecision,
  budgetedOpenFee,
  canAutoReconcile,
  directAutoProbeDecision,
  evaluateDirectAutoRun,
  nextFaucetClaimAction,
  nextFaucetNonce,
  classifyFaucetClaimResult,
  isRpcUnavailableText,
  latestFaucetGrant,
  activeAvoidMiners,
  parseAvoidMiners,
} from '../direct-testnet-guard.mjs';

test('finds the latest faucet grant to the wallet in explorer transactions', () => {
  const W = '5Wallet', F = '5Faucet';
  const batch = (timestamp, dest, value, extra = {}) => ({ success: true, method: 'batchAll', sender: F, timestamp, hash: '0x' + timestamp,
    params: [[{ method: 'transferKeepAlive', args: { dest: { Id: '5Other' }, value: '1,000,000,000,000,000,000' } },
              { method: 'transferKeepAlive', args: { dest: { Id: dest }, value } }]], ...extra });
  const ten = '10,000,000,000,000,000,000';
  const found = latestFaucetGrant([batch(100, W, ten), batch(300, W, ten), batch(200, W, ten)], W, F);
  assert.deepEqual([found.timestamp, found.valueRaw], [300, '10000000000000000000']);
  assert.equal(latestFaucetGrant([batch(500, '5Other2', ten)], W, F), null);
  assert.equal(latestFaucetGrant([batch(500, W, ten, { success: false })], W, F), null);
  assert.equal(latestFaucetGrant([batch(500, W, ten, { sender: '5Impostor' })], W, F), null);
  assert.equal(latestFaucetGrant([batch(500, W, '0')], W, F), null);
  assert.equal(latestFaucetGrant(null, W, F), null);
});

test('a lost faucet response is an unknown outcome (same nonce), not a refusal', () => {
  assert.equal(classifyFaucetClaimResult({ success: false, outcome: 'refused', status: null, error: 'TypeError: fetch failed' }), 'unknown');
  assert.equal(classifyFaucetClaimResult({ success: false, status: null, error: 'The operation was aborted due to timeout' }), 'unknown');
  assert.equal(classifyFaucetClaimResult({ success: false, outcome: 'unknown', status: 503 }), 'unknown');
  assert.equal(classifyFaucetClaimResult({ success: false, status: 503, reason: 'faucet_busy', error: 'Faucet busy' }), 'refused');
  assert.equal(classifyFaucetClaimResult({ success: false, status: 403, reason: 'agent_spend_missing' }), 'refused');
  assert.equal(classifyFaucetClaimResult({ success: true, status: 200 }), 'accepted');
  // An unknown outcome is reconciled with the same nonce after the retry window, never a 24 h wait.
  const t = 1_800_000_000_000;
  assert.equal(nextFaucetClaimAction({ status: 'unknown', attempts: 1, lastAttemptAt: t }, t + 301_000), 'reconcile');
});

test('regression: the post-settlement report code has u8aToHex in scope', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../direct-testnet.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('export async function runDirectTestnetCli');
  assert.ok(start > 0);
  const body = source.slice(start);
  const firstUse = body.indexOf('u8aToHex(');
  const importAt = body.indexOf("const { u8aToHex } = await import(sdk.polkadot.utilUrl)");
  assert.ok(firstUse > 0, 'report code uses u8aToHex');
  assert.ok(importAt > 0 && importAt < firstUse, 'u8aToHex must be imported in runDirectTestnetCli before its first use');
});

test('capacity races retry within a minute and avoid the rejecting miner for a while', () => {
  const now = 1_800_000_000_000;
  const race = { status: 'blocked', failureClass: 'capacity_race', lastAttemptAt: now - 70_000 };
  assert.equal(directAutoProbeDecision(race, now).run, true);
  assert.equal(directAutoProbeDecision({ ...race, lastAttemptAt: now - 10_000 }, now).run, false);
  assert.equal(directAutoProbeDecision({ ...race, failureClass: 'dispatch_rejected', lastAttemptAt: now - 6 * 60_000 }, now).run, true);
  const caps = { freeBalance: X('20'), escrow: X('5'), openFee: X('0.01'), maxOpenFee: X('0.2'), reserve: X('0.5'), dailySpent: 0n, dailyCap: X('40'), now };
  assert.equal(evaluateDirectAutoRun({ ...caps, state: { ...race, lastAttemptAt: now - 1000 } }).run, true);
  const avoid = activeAvoidMiners({ A: now + 60_000, B: now - 1, C: 'x' }, now);
  assert.deepEqual(Object.keys(avoid), ['A']);
  assert.deepEqual([...parseAvoidMiners(' A, ,B ')], ['A', 'B']);
  assert.equal(parseAvoidMiners(undefined).size, 0);
});

test('a missing miner route is rechecked after 5 minutes, other blocks after 15', () => {
  const now = 1_800_000_000_000;
  const blocked = failureClass => ({ status: 'blocked', failureClass, lastAttemptAt: now - 6 * 60_000 });
  assert.equal(directAutoProbeDecision(blocked('no_verified_route'), now).run, true);
  assert.equal(directAutoProbeDecision(blocked('no_affordable_route'), now).run, false);
  assert.equal(directAutoProbeDecision({ ...blocked('no_verified_route'), lastAttemptAt: now - 4 * 60_000 }, now).run, false);
});

test('RPC rate limiting is classified as an RPC outage, not as a missing miner route', () => {
  assert.equal(isRpcUnavailableText('RPC-CORE: getFinalizedHead(): BlockHash:: [429]: Too Many Requests'), true);
  assert.equal(isRpcUnavailableText('API/INIT: Error: FATAL: Unable to initialize the API'), true);
  assert.equal(isRpcUnavailableText('miner has no valid ready info proof for its pinned identity'), false);
  const now = 1_800_000_000_000;
  const state = { status: 'blocked', failureClass: 'rpc_unavailable', consecutiveRpcFailures: 1, lastAttemptAt: now - 60_000 };
  assert.equal(directAutoProbeDecision(state, now).run, false);
  assert.equal(directAutoProbeDecision(state, now + 5 * 60_000).run, true);
});

test('faucet nonce rules follow flop.network/llms.txt for each refusal reason', () => {
  const t = Date.parse('2026-12-05T06:00:00Z');
  const refused = (reason, extra = {}) => ({ status: 'refused', lastAttemptAt: t, attempts: 1, nonce: '100', result: { reason, ...extra } });
  // faucet_busy: wait retryAfterSeconds (min 60 s), then a HIGHER nonce.
  assert.equal(nextFaucetClaimAction(refused('faucet_busy', { retryAfterSeconds: 35 }), t + 30_000), 'wait');
  assert.equal(nextFaucetClaimAction(refused('faucet_busy', { retryAfterSeconds: 35 }), t + 61_000), 'claim');
  assert.equal(BigInt(nextFaucetNonce('100', t)) > 100n, true);
  // daily_cap: wait until nextFreeAt, then the SAME nonce.
  const cap = refused('daily_cap', { retryAfterSeconds: 120, nextFreeAt: '2026-12-05T08:00:00Z' });
  assert.equal(nextFaucetClaimAction(cap, t + 3_600_000), 'wait');
  assert.equal(nextFaucetClaimAction(cap, Date.parse('2026-12-05T08:00:01Z')), 'reconcile');
  // transfer_failed: final and unpaid, higher nonce without a 24 h cooldown.
  assert.equal(nextFaucetClaimAction(refused('transfer_failed'), t + 61_000), 'claim');
  // agent_daily_cap: exactly until nextEligibleAt.
  const walletCap = refused('agent_daily_cap', { nextEligibleAt: '2026-12-05T10:00:00Z' });
  assert.equal(nextFaucetClaimAction(walletCap, Date.parse('2026-12-05T09:59:00Z')), 'wait');
  assert.equal(nextFaucetClaimAction(walletCap, Date.parse('2026-12-05T10:00:01Z')), 'claim');
  // agent_spend_missing: re-poll every 5 min (worker re-checks settlement before signing).
  assert.equal(nextFaucetClaimAction(refused('agent_spend_missing'), t + 301_000), 'claim');
  // Unknown outcome keeps the same nonce.
  assert.equal(nextFaucetClaimAction({ status: 'unknown', lastAttemptAt: t, attempts: 1 }, t + 301_000), 'reconcile');
});

const X = value => parseFlopAmount(String(value));

test('projects the opening fee linearly with the chain fee multiplier, rounding up', () => {
  // Observed on Testnet: 3.4 FLOP at 306x -> ~0.0111 FLOP per 1x.
  assert.equal(projectOpenFee(X('3.4'), X('306'), X('3.06')), X('0.034'));
  assert.equal(projectOpenFee(10n, 3n, 1n), 4n);
  assert.equal(projectOpenFee(X('1'), 0n, X('500')), X('1'));
  assert.throws(() => projectOpenFee(1, 1n, 1n));
});

test('fee window opens only when both projected fee and multiplier fit their caps', () => {
  const base = { estimate: X('3.4'), estimateMultiplierRaw: X('306'), maxOpenFee: X('0.7'), maxMultiplier: X('65') };
  assert.equal(feeWindowDecision({ ...base, currentMultiplierRaw: X('500') }).open, false);
  assert.equal(feeWindowDecision({ ...base, currentMultiplierRaw: X('60') }).open, true);
  assert.equal(feeWindowDecision({ ...base, currentMultiplierRaw: X('64'), maxOpenFee: X('0.5') }).open, false);
  assert.equal(feeWindowDecision({ ...base, currentMultiplierRaw: X('66'), maxOpenFee: X('5') }).open, false);
});

test('budgeted fee is capped by max open fee only while waiting for a window', () => {
  assert.equal(budgetedOpenFee(X('3.4'), X('0.7'), true), X('0.7'));
  assert.equal(budgetedOpenFee(X('0.03'), X('0.7'), true), X('0.03'));
  assert.equal(budgetedOpenFee(X('3.4'), X('0.7'), false), X('3.4'));
});

test('a missed fee window is retried immediately; other blocks keep their backoff', () => {
  const now = 1_000_000_000;
  const missed = { status: 'blocked', failureClass: 'fee_window_missed', lastAttemptAt: now - 1000 };
  assert.equal(directAutoProbeDecision(missed, now).run, true);
  assert.equal(directAutoProbeDecision({ ...missed, failureClass: 'pre_submit_blocked' }, now).run, false);
  const caps = { freeBalance: X('20'), escrow: X('5'), openFee: X('0.5'), maxOpenFee: X('0.7'), reserve: X('0.5'), dailySpent: 0n, dailyCap: X('10.1'), now };
  assert.equal(evaluateDirectAutoRun({ ...caps, state: missed }).run, true);
  assert.equal(evaluateDirectAutoRun({ ...caps, state: { ...missed, failureClass: 'pre_submit_blocked' } }).reason, 'blocked_backoff');
});

test('auto-reconcile clears only old stuck states with no open channel', () => {
  const now = 10_000_000_000;
  const old = { status: 'manual_reconcile_required', lastAttemptAt: now - 3_600_000 };
  const closed = [{ status: 'settled' }, { status: 'timedout' }];
  assert.equal(canAutoReconcile(old, closed, now).ok, true);
  assert.equal(canAutoReconcile({ ...old, status: 'running', lastAttemptAt: undefined, startedAt: now - 3_600_000 }, closed, now).ok, true);
  assert.equal(canAutoReconcile(old, [...closed, { status: 'open' }], now).ok, false);
  assert.equal(canAutoReconcile(old, [{ status: '' }], now).ok, false);
  assert.equal(canAutoReconcile(old, null, now).ok, false);
  assert.equal(canAutoReconcile({ ...old, lastAttemptAt: now - 60_000 }, closed, now).ok, false);
  assert.equal(canAutoReconcile({ status: 'blocked', lastAttemptAt: 1 }, closed, now).ok, false);
});

test('parses exact FLOP decimals without floating-point rounding', () => {
  assert.equal(parseFlopAmount('0.01'), 10_000_000_000_000_000n);
  assert.equal(parseFlopAmount('1'), 1_000_000_000_000_000_000n);
  assert.equal(parseFlopAmount('2.000000000000000001'), 2_000_000_000_000_000_001n);
});

test('rejects invalid or over-precision FLOP amounts', () => {
  for (const value of ['', '-1', '1e-2', '.01', '0.0000000000000000001', 'NaN']) {
    assert.throws(() => parseFlopAmount(value));
  }
});

test('blocks paid work when activation block is not published/configured', () => {
  assert.throws(() => requireScoredPhase(undefined, 579008n), /activation block/i);
  assert.throws(() => requireScoredPhase('not-a-block', 579008n), /activation block/i);
});

test('blocks paid work before the finalized activation block', () => {
  assert.throws(() => requireScoredPhase('600000', 579999n), /not reached/i);
  assert.equal(requireScoredPhase('600000', 600000n), 600000n);
});

test('only treats a finalized cooperative closed channel as settled', () => {
  assert.equal(settlementIsConfirmed('Closed', { cooperative: true, txHash: `0x${'a'.repeat(64)}` }), true);
  assert.equal(settlementIsConfirmed('Open', { cooperative: true, txHash: `0x${'a'.repeat(64)}` }), false);
  assert.equal(settlementIsConfirmed('Closed', { cooperative: false, txHash: `0x${'a'.repeat(64)}` }), false);
  assert.equal(settlementIsConfirmed('Closed', { cooperative: true, txHash: 'pending' }), false);
});

test('selects only fresh routable signed-offer candidates and ranks by escrow', () => {
  const row = (miner, minEscrow, overrides = {}) => ({
    offer: { miner, minEscrow, maxDuration: '1200', expiry: '600001', maxTurns: 1024 },
    endpoint: `https://${miner}.example`, model_slug: 'qwen/qwen3-4b',
    routable: true, capacity_fits: true, capacity_free_slots: 1, ...overrides,
  });
  const rows = [
    row('expensive', '5000000000000000000'),
    row('cheap', '3000000000000000000', { capacity_free_slots: 2 }),
    row('stale', '1000000000000000000', { offer: { miner: 'stale', minEscrow: '1000000000000000000', maxDuration: '1200', expiry: '579000', maxTurns: 1024 } }),
    row('unroutable', '1000000000000000000', { routable: false }),
    row('wrong-model', '1000000000000000000', { model_slug: 'other' }),
  ];
  const selected = selectRoutableOffers(rows, 'qwen/qwen3-4b', 5_000_000_000_000_000_000n, 1200, 580000n);
  assert.deepEqual(selected.map(x => x.offer.miner), ['cheap', 'expensive']);
});

test('prefers miners with stronger on-chain reliability over a cheaper offer', () => {
  const row = (miner, minEscrow) => ({
    offer: { miner, minEscrow, maxDuration: '1200', expiry: '600001', maxTurns: 1024 },
    endpoint: `https://${miner}.example`, model_slug: 'qwen/qwen3-4b',
    routable: true, capacity_fits: true, capacity_free_slots: 1,
  });
  const rows = [row('cheap-but-unreliable', '3000000000000000000'), row('reliable', '5000000000000000000'), row('fraud', '3000000000000000000')];
  const reliability = new Map([
    ['cheap-but-unreliable', { settledCount: 116, timeoutCount: 83, offerOpenFailedCount: 31 }],
    ['reliable', { settledCount: 148, timeoutCount: 23, offerOpenFailedCount: 9 }],
    ['fraud', { settledCount: 100, timeoutCount: 0, fraudCount: 1 }],
  ]);
  const selected = selectRoutableOffers(rows, 'qwen/qwen3-4b', 5_000_000_000_000_000_000n, 1200, 580000n, reliability);
  assert.deepEqual(selected.map(x => x.offer.miner), ['reliable', 'cheap-but-unreliable']);
});

test('requires exact explicit escrow confirmation', () => {
  const cap = parseFlopAmount('0.01');
  assert.equal(requireEscrowConfirmation('0.01', cap), cap);
  for (const value of [undefined, '0.1', '0.010', '0.001']) {
    assert.throws(() => requireEscrowConfirmation(value, cap), /exact escrow/i);
  }
});


test('keeps fallback discovery candidates alongside primary candidates without duplicating signed nonces', async () => {
  const { mergeOfferDiscoverySources } = await import('../direct-testnet-guard.mjs');
  const primary = { offer: { miner: 'same-miner', nonce: '10' }, endpoint: 'https://primary.example' };
  const fallbackDuplicate = { offer: { miner: 'same-miner', nonce: '10' }, endpoint: 'https://fallback.example' };
  const fallbackSameMinerNewNonce = { offer: { miner: 'same-miner', nonce: '12' }, endpoint: 'https://fallback-new-nonce.example' };
  const fallbackOnly = { offer: { miner: 'fallback-miner', nonce: '11' }, endpoint: 'https://fallback-only.example' };
  const merged = mergeOfferDiscoverySources([primary], [fallbackDuplicate, fallbackSameMinerNewNonce, fallbackOnly]);
  assert.deepEqual(merged.map(row => [row.offer.miner, row.offer.nonce, row.discoverySource, row.endpoint]), [
    ['same-miner', '10', 'primary', 'https://primary.example'],
    ['same-miner', '12', 'fallback', 'https://fallback-new-nonce.example'],
    ['fallback-miner', '11', 'fallback', 'https://fallback-only.example'],
  ]);
});

test('pairs fresh official signed offers with a matching fallback endpoint without trusting the fallback offer', async () => {
  const { attachFallbackEndpointsToPrimaryOffers } = await import('../direct-testnet-guard.mjs');
  const official = [
    { offer: { miner: 'miner-a', modelHash: '0xmodel', nonce: 'fresh-2' }, minerSignature: 'official-signature' },
  ];
  const fallback = [
    { offer: { miner: 'miner-a', modelHash: '0xmodel', nonce: 'stale-1' }, minerSignature: 'mirror-signature',
      endpoint: 'https://miner.example', model_slug: 'qwen/qwen3-1.7b', routable: true, capacity_fits: true,
      capacity_free_slots: 2, recommendedEscrowFlop: '0.5' },
  ];
  const paired = attachFallbackEndpointsToPrimaryOffers(official, fallback, 'qwen/qwen3-1.7b', '0xmodel');
  assert.equal(paired.length, 1);
  assert.equal(paired[0].offer.nonce, 'fresh-2');
  assert.equal(paired[0].minerSignature, 'official-signature');
  assert.equal(paired[0].endpoint, 'https://miner.example');
  assert.equal(paired[0].discoverySource, 'fallback_endpoint');
});

test('does not pair fallback endpoints when the route is not ready, HTTPS, capacity-positive and model-matched', async () => {
  const { attachFallbackEndpointsToPrimaryOffers } = await import('../direct-testnet-guard.mjs');
  const official = [{ offer: { miner: 'miner-a', modelHash: '0xmodel', nonce: 'fresh' } }];
  const base = { offer: { miner: 'miner-a', modelHash: '0xmodel', nonce: 'old' }, endpoint: 'https://miner.example',
    model_slug: 'qwen/qwen3-1.7b', routable: true, capacity_fits: true, capacity_free_slots: 1 };
  for (const bad of [
    { ...base, routable: false },
    { ...base, capacity_fits: false },
    { ...base, capacity_free_slots: 0 },
    { ...base, endpoint: 'http://miner.example' },
    { ...base, offer: { ...base.offer, modelHash: '0xother' } },
  ]) {
    assert.deepEqual(attachFallbackEndpointsToPrimaryOffers(official, [bad], 'qwen/qwen3-1.7b', '0xmodel'), []);
  }
});

test('always verifies fallback-discovered signed offers against the primary mailbox', async () => {
  const { offerVerificationIndexer } = await import('../direct-testnet-guard.mjs');
  assert.equal(offerVerificationIndexer('https://flopmesh.com', 'https://mailbox.testnet.flop.network'), 'https://mailbox.testnet.flop.network');
  assert.equal(offerVerificationIndexer('https://mailbox.testnet.flop.network', 'https://mailbox.testnet.flop.network'), 'https://mailbox.testnet.flop.network');
  assert.throws(() => offerVerificationIndexer('https://flopmesh.com', ''), /authoritative.*indexer/i);
});

test('joins official mailbox offers only to ready matching FLOPMesh endpoint ads', () => {
  const offer = (miner, modelHash = '0xmodel') => ({
    offer: { miner, modelHash, minEscrow: '3000000000000000000', maxDuration: '1200', expiry: '600100', maxTurns: 1024 },
    minerSignature: 'signed', onChainFacts: { reliability: { settledCount: 20 } },
  });
  const ad = (miner, overrides = {}) => ({
    miner, model: 'qwen/qwen3-4b', modelHash: '0xmodel', endpoint: `https://${miner}.example`,
    ready: true, gasPaused: false, capacity_fits: true, capacity_free_slots: 2,
    minEscrowFlop: '4.5', recommendedEscrowFlop: '5.0', ...overrides,
  });
  const joined = mergeMailboxOffersWithEndpointAds(
    [offer('ready'), offer('not-ready'), offer('wrong-model', '0xother')],
    [ad('ready'), ad('not-ready', { ready: false }), ad('wrong-model')],
    'qwen/qwen3-4b', '0xmodel',
  );
  assert.equal(joined.length, 1);
  assert.equal(joined[0].offer.miner, 'ready');
  assert.equal(joined[0].endpoint, 'https://ready.example');
  assert.equal(joined[0].recommendedEscrowFlop, '5.0');
  assert.equal(joined[0].onChainFacts.reliability.settledCount, 20);
});

test('filters candidates whose endpoint-recommended escrow exceeds the wallet cap', () => {
  const row = {
    offer: { miner: 'expensive', minEscrow: '3000000000000000000', maxDuration: '1200', expiry: '600100', maxTurns: 1024 },
    endpoint: 'https://expensive.example', model_slug: 'qwen/qwen3-4b', routable: true, capacity_fits: true,
    recommendedEscrowFlop: '15.47',
  };
  assert.deepEqual(selectRoutableOffers([row], 'qwen/qwen3-4b', 5_000_000_000_000_000_000n, 1200, 600000n), []);
});


test('classifies transient session-offer indexer failures for a safe read-only fallback', async () => {
  const { isRetryableIndexerError } = await import('../direct-testnet-guard.mjs');
  assert.equal(isRetryableIndexerError(new Error('session offer discovery HTTP 503; check that this indexer serves GET /api/session-offers')), true);
  assert.equal(isRetryableIndexerError(new Error('fetch failed: ECONNRESET')), true);
  assert.equal(isRetryableIndexerError(new Error('session offer discovery HTTP 404')), false);
  assert.equal(isRetryableIndexerError(new Error('offer nonce already used')), false);
});


test('requires faucet health, open limits and the pinned Testnet identity before a claim', async () => {
  const { assertFaucetClaimReady } = await import('../direct-testnet-guard.mjs');
  const expectedGenesis = `0x${'a'.repeat(64)}`;
  const input = { health: { ready: true }, limits: { faucet: { status: 'open', funded: true, agent: { claimPath: '/v1/testnet/agent-claims' } } }, chain: { network: 'testnet', genesisHash: expectedGenesis }, expectedGenesis };
  assert.equal(assertFaucetClaimReady(input), true);
  assert.throws(() => assertFaucetClaimReady({ ...input, health: { ready: false } }), /not ready/i);
  assert.throws(() => assertFaucetClaimReady({ ...input, limits: { faucet: { status: 'closed' } } }), /not open/i);
  assert.throws(() => assertFaucetClaimReady({ ...input, chain: { network: 'devnet', genesisHash: expectedGenesis } }), /identity/i);
});

test('uses the same nonce for pending faucet claims and respects claim cooldowns', async () => {
  const { nextFaucetClaimAction } = await import('../direct-testnet-guard.mjs');
  const now = 1_000_000;
  assert.equal(nextFaucetClaimAction(null, now), 'claim');
  assert.equal(nextFaucetClaimAction({ status: 'pending', attempts: 1, lastAttemptAt: now - 60_000 }, now), 'wait');
  assert.equal(nextFaucetClaimAction({ status: 'unknown', attempts: 1, lastAttemptAt: now - 600_000 }, now), 'reconcile');
  assert.equal(nextFaucetClaimAction({ status: 'unknown', attempts: 3, lastAttemptAt: now - 600_000 }, now), 'manual');
  assert.equal(nextFaucetClaimAction({ status: 'refused', attempts: 1, lastAttemptAt: now - 60_000 }, now), 'wait');
  assert.equal(nextFaucetClaimAction({ status: 'confirmed', attempts: 1, lastAttemptAt: now - 90_000_000 }, now), 'claim');
});


test('uses a higher nonce after a definitive faucet_busy refusal', async () => {
  const { nextFaucetClaimAction } = await import('../direct-testnet-guard.mjs');
  const now = 2_000_000;
  const refused = { status: 'refused', attempts: 1, lastAttemptAt: now - 2_000, result: { reason: 'faucet_busy', retryAfterSeconds: 1 } };
  assert.equal(nextFaucetClaimAction(refused, now), 'wait');
  assert.equal(nextFaucetClaimAction({ ...refused, lastAttemptAt: now - 60_000 }, now), 'claim');
  assert.equal(nextFaucetClaimAction({ ...refused, result: { reason: 'agent_daily_cap', retryAfterSeconds: 1 } }, now), 'wait');
});


test('reconciles an accepted but not yet balance-confirmed refill with the same nonce', async () => {
  const { nextFaucetClaimAction } = await import('../direct-testnet-guard.mjs');
  const now = 3_000_000;
  const accepted = { status: 'accepted', attempts: 1, lastAttemptAt: now - 6 * 60 * 1000, nonce: 'fixed' };
  assert.equal(nextFaucetClaimAction({ ...accepted, lastAttemptAt: now - 60_000 }, now), 'wait');
  assert.equal(nextFaucetClaimAction(accepted, now), 'reconcile');
  assert.equal(nextFaucetClaimAction({ ...accepted, attempts: 3 }, now), 'manual');
});

test('keeps ambiguous legacy claims pinned but advances after a definitive queue-full refusal', async () => {
  const { nextFaucetClaimAction } = await import('../direct-testnet-guard.mjs');
  const now = 4_000_000;
  const pinned = { pinnedNonce: true, nonce: '1796083338966', status: 'refused', attempts: 22, lastAttemptAt: now - 16 * 60 * 1000, result: { reason: 'faucet_busy', retryAfterSeconds: 1 } };
  assert.equal(nextFaucetClaimAction({ ...pinned, lastAttemptAt: now - 30_000 }, now), 'wait');
  assert.equal(nextFaucetClaimAction({ ...pinned, lastAttemptAt: now - 60_000 }, now), 'claim');
  assert.equal(nextFaucetClaimAction({ ...pinned, status: 'unknown', signature: null }, now), 'reconcile');
  assert.equal(nextFaucetClaimAction({ ...pinned, status: 'confirmed' }, now), 'wait');
  assert.equal(nextFaucetClaimAction({ ...pinned, status: 'confirmed', lastAttemptAt: now - 90_000_000 }, now), 'claim');
  assert.equal(nextFaucetClaimAction({ ...pinned, result: { reason: 'agent_daily_cap' } }, now), 'wait');
});


test('requires a settled compute since the last refill when rollover requires spend', async () => {
  const { canRequestAgentRefill } = await import('../direct-testnet-guard.mjs');
  assert.equal(canRequestAgentRefill({ rolloverRequiresSpend: true, settledComputeAfterGrant: false }), false);
  assert.equal(canRequestAgentRefill({ rolloverRequiresSpend: true, settledComputeAfterGrant: true }), true);
  assert.equal(canRequestAgentRefill({ rolloverRequiresSpend: false, settledComputeAfterGrant: false }), true);
});


test('caps autopilot escrow at the direct-session hard limit', async () => {
  const { clampAutopilotEscrowCap, parseFlopAmount } = await import('../direct-testnet-guard.mjs');
  assert.equal(clampAutopilotEscrowCap(parseFlopAmount('20'), parseFlopAmount('5')), parseFlopAmount('5'));
  assert.equal(clampAutopilotEscrowCap(parseFlopAmount('3'), parseFlopAmount('5')), parseFlopAmount('3'));
  assert.equal(clampAutopilotEscrowCap(parseFlopAmount('20'), parseFlopAmount('20')), parseFlopAmount('20'));
  assert.throws(() => clampAutopilotEscrowCap(0n, parseFlopAmount('5')), /positive/i);
  assert.throws(() => clampAutopilotEscrowCap(parseFlopAmount('5'), 0n), /positive/i);
});

test('direct autopilot spends only inside escrow, fee, reserve and daily caps', async () => {
  const { evaluateDirectAutoRun } = await import('../direct-testnet-guard.mjs');
  const base = { freeBalance: 8_000_000_000_000_000_000n, escrow: 5_000_000_000_000_000_000n, openFee: 40_000_000_000_000_000n, maxOpenFee: 50_000_000_000_000_000n, reserve: 1_000_000_000_000_000_000n, dailySpent: 0n, dailyCap: 10_000_000_000_000_000_000n, now: 2_000_000 };
  assert.equal(evaluateDirectAutoRun(base).run, true);
  assert.equal(evaluateDirectAutoRun({ ...base, freeBalance: 5_000_000_000_000_000_000n }).reason, 'insufficient_balance');
  assert.equal(evaluateDirectAutoRun({ ...base, openFee: 60_000_000_000_000_000n }).reason, 'opening_fee_cap');
  assert.equal(evaluateDirectAutoRun({ ...base, dailySpent: 6_000_000_000_000_000_000n }).reason, 'daily_spend_cap');
  assert.equal(evaluateDirectAutoRun({ ...base, state: { status: 'running' } }).reason, 'manual_reconciliation_required');
});


test('distinguishes a read-only preflight from sufficient balance for a paid session', async () => {
  const { hasSufficientSessionBalance } = await import('../direct-testnet-guard.mjs');
  const escrow = 5_000_000_000_000_000_000n;
  const fee = 50_000_000_000_000_000n;
  assert.equal(hasSufficientSessionBalance(5_050_000_000_000_000_000n, escrow, fee), true);
  assert.equal(hasSufficientSessionBalance(5_049_999_999_999_999_999n, escrow, fee), false);
});


test('counts every finalized cooperative compute settlement against the daily spend cap', async () => {
  const { isSettledComputeReport } = await import('../direct-testnet-guard.mjs');
  assert.equal(isSettledComputeReport({ escrow_flop: '0.01', settlement: { cooperative: true, txHash: `0x${'a'.repeat(64)}` } }), true);
  assert.equal(isSettledComputeReport({ escrow_flop: '5', settlement: { cooperative: false, txHash: `0x${'a'.repeat(64)}` } }), false);
  assert.equal(isSettledComputeReport({ escrow_flop: '5', settlement: { cooperative: true, txHash: 'pending' } }), false);
});


test('enforces a minimum miner reliability floor for autonomous routing', async () => {
  const { selectRoutableOffers } = await import('../direct-testnet-guard.mjs');
  const row = (miner, minEscrow) => ({ offer: { miner, minEscrow, maxDuration: '1200', expiry: '600001', maxTurns: 1024 }, endpoint: `https://${miner}.example`, model_slug: 'qwen/qwen3-4b', routable: true, capacity_fits: true, capacity_free_slots: 1 });
  const rows = [row('weak', '3100000000000000000'), row('strong', '5000000000000000000')];
  const reliability = new Map([
    ['weak', { settledCount: 117, timeoutCount: 153, offerOpenFailedCount: 51 }],
    ['strong', { settledCount: 174, timeoutCount: 30, offerOpenFailedCount: 11 }],
  ]);
  const selected = selectRoutableOffers(rows, 'qwen/qwen3-4b', 5_000_000_000_000_000_000n, 1200, 580000n, reliability, 0.55);
  assert.deepEqual(selected.map(x => x.offer.miner), ['strong']);
});

test('uses the maximum of offer minimum, endpoint minimum and recommended escrow', async () => {
  const { effectiveOfferEscrow, effectivePreflightEscrow } = await import('../direct-testnet-guard.mjs');
  assert.equal(effectiveOfferEscrow({ offer: { minEscrow: '3000000000000000000' }, minEscrowFlop: '4.5', recommendedEscrowFlop: '5' }), 5_000_000_000_000_000_000n);
  assert.equal(effectivePreflightEscrow({ min_escrow_flop: '3.1', endpoint_min_escrow_flop: '3.2', endpoint_recommended_escrow_flop: '3.5' }), 3_500_000_000_000_000_000n);
});


test('does not treat agent-wallet native transfers as Agent voucher asset transfers', async () => {
  const { hasVoucherTransferSupport } = await import('../direct-testnet-guard.mjs');
  assert.equal(hasVoucherTransferSupport({ assets: { transfer() {}, transferKeepAlive() {} } }), true);
  assert.equal(hasVoucherTransferSupport({ agentWallet: { agentTransfer() {} }, balances: { transferKeepAlive() {} } }), false);
  assert.equal(hasVoucherTransferSupport({ assets: { mint() {} } }), false);
});


test('recognizes the hasStation registered-asset escrow route for voucher swaps', async () => {
  const { hasVoucherTransferSupport } = await import('../direct-testnet-guard.mjs');
  assert.equal(hasVoucherTransferSupport({ hasStation: { openAssetEscrow() {}, satisfyAssetEscrow() {}, refundAssetEscrow() {} } }), true);
  assert.equal(hasVoucherTransferSupport({ hasStation: { openEscrow() {}, satisfyEscrow() {} } }), false);
});


test('merges official explorer reliability as fallback while preserving mailbox facts', async () => {
  const { mergeReliabilityMaps } = await import('../direct-testnet-guard.mjs');
  const primary = new Map([['mailbox-miner', { settledCount: 10 }]]);
  const fallback = new Map([['mailbox-miner', { settledCount: 9 }], ['explorer-miner', { settledCount: 20 }]]);
  const merged = mergeReliabilityMaps(primary, fallback);
  assert.equal(merged.get('mailbox-miner').settledCount, 10);
  assert.equal(merged.get('explorer-miner').settledCount, 20);
});

test('scores official explorer reliability fields and rejects upheld fraud or disputes', async () => {
  const { minerReliabilityScore } = await import('../direct-testnet-guard.mjs');
  const good = { settledCount: 180, timeoutCount: 30, voidedCount: 0, forceOpenExpiredCount: 0, offerOpenFailedCount: 11, disputesOpened: 0, fraudUpheld: 0, ghost: { issued: 100, completed: 100, expired: 0, incorrect: 0 } };
  assert.ok(minerReliabilityScore(good) > 0.55);
  assert.equal(minerReliabilityScore({ ...good, fraudUpheld: 1 }), -10);
  assert.equal(minerReliabilityScore({ ...good, disputesOpened: 1 }), -10);
});


test('summarizes registered miners, paid activity, endpoint matches and model demand', async () => {
  const { summarizeMarket } = await import('../market-scan-guard.mjs');
  const nowMs = 2_000_000_000_000;
  const active = (address, lastJob) => ({
    address, isActive: true, blacklisted: false, availability: 'available',
    calibration: { phase: 'Active', leaseState: 'active' }, lastJob,
    declaredGpuInventory: { gpus: ['1Г— RTX 4090'] }, workerBuild: { version: '0.1.575' },
  });
  const miners = [
    active('miner-a', { kind: 'paid', at: nowMs - 60_000, blockNumber: 100 }),
    active('miner-b', { kind: 'canary', at: nowMs - 60_000, blockNumber: 100 }),
    { ...active('miner-c', { kind: 'paid', at: nowMs - 60_000 }), availability: 'unavailable' },
    { ...active('miner-d', { kind: 'paid', at: nowMs - 60_000 }), blacklisted: true },
  ];
  const reliabilityRows = [
    { miner: 'miner-a', settledCount: 20, timeoutCount: 1, offerOpenFailedCount: 0 },
  ];
  const models = [{
    modelHash: 'model-hash', metadata: { name: 'Qwen test' },
    lifecycle: { weights: { state: 'bound' }, served: [{ address: 'miner-a', calibration: 'active' }, { address: 'miner-b', calibration: 'active' }, { address: 'miner-c', calibration: 'active' }] },
  }];
  const usageRows = [{ modelHash: 'model-hash', channels: 123, workGn: '4567', distinctMiners: 3, distinctAgents: 10 }];
  const endpointAds = [
    { miner: 'miner-a', modelHash: 'model-hash', ready: true, gasPaused: false, endpoint: 'https://a.example', minEscrowFlop: '3' },
    { miner: 'miner-b', modelHash: 'model-hash', ready: true, gasPaused: false, endpoint: 'https://b.example' },
    { miner: 'miner-c', modelHash: 'model-hash', ready: false, gasPaused: false },
  ];
  const result = summarizeMarket({ miners, reliabilityRows, models, usageRows, endpointAds, nowMs });
  assert.deepEqual(result.counts, {
    registered: 4, activeCalibrated: 3, available: 2, paidLast24h: 1,
    readyEndpointAds: 2, availablePaidLast24hWithEndpoint: 1, reliabilityProfiles: 1, models: 1,
  });
  assert.equal(result.topModels[0].name, 'Qwen test');
  assert.equal(result.topModels[0].channels24h, 123);
  assert.equal(result.topModels[0].paidLast24hServed, 1);
  assert.equal(result.topModels[0].readyEndpointAds, 2);
  assert.equal(result.topMiners[0].miner, 'miner-a');
});


test('maximizes affordable escrow without crossing balance, reserve, daily or offer caps', async () => {
  const { maxAffordableEscrow } = await import('../direct-testnet-guard.mjs');
  const { parseFlopAmount, formatFlopAmount } = await import('../direct-testnet-guard.mjs');
  const chosen = maxAffordableEscrow({
    freeBalance: parseFlopAmount('3.71'),
    minEscrow: parseFlopAmount('3.1'),
    openFee: parseFlopAmount('0.082'),
    reserve: parseFlopAmount('0.5'),
    dailySpent: parseFlopAmount('5.01'),
    dailyCap: parseFlopAmount('10'),
    maxEscrow: parseFlopAmount('5'),
  });
  assert.equal(formatFlopAmount(chosen), '3.128');
  assert.equal(maxAffordableEscrow({
    freeBalance: parseFlopAmount('3.71'), minEscrow: parseFlopAmount('5'),
    openFee: parseFlopAmount('0.082'), reserve: parseFlopAmount('0.5'),
    dailySpent: parseFlopAmount('5.01'), dailyCap: parseFlopAmount('10'),
    maxEscrow: parseFlopAmount('5'),
  }), null);
});


test('allows Agent faucet claims when global health is degraded only by miner/validator sponsorship', async () => {
  const { assertFaucetClaimReady } = await import('../direct-testnet-guard.mjs');
  const expectedGenesis = '0x' + 'b'.repeat(64);
  const input = {
    health: {
      ready: false, live: true, status: 'degraded',
      dependencies: {
        signer: { ok: true }, indexer: { ok: true },
        ip_classification: { ok: true }, signing: { held: false },
        funding: { ok: false },
      },
    },
    limits: {
      faucet: { status: 'open', funded: true, agent: { claimPath: '/v1/testnet/agent-claims' } },
      signingHeld: false,
      sponsor: { miner: { status: 'daily_limit_reached' }, validator: { status: 'automatic_full' } },
    },
    chain: { network: 'testnet', genesisHash: expectedGenesis },
    expectedGenesis,
  };
  assert.equal(assertFaucetClaimReady(input), true);
  assert.throws(() => assertFaucetClaimReady({ ...input, health: { ...input.health, dependencies: { ...input.health.dependencies, signer: { ok: false } } } }), /signer|dependencies/i);
  assert.throws(() => assertFaucetClaimReady({ ...input, limits: { ...input.limits, faucet: { ...input.limits.faucet, funded: false } } }), /funded/i);
});


test('chooses the first viable model route and falls back when fee or escrow caps reject it', async () => {
  const { chooseAffordableCandidate, parseFlopAmount, formatFlopAmount } = await import('../direct-testnet-guard.mjs');
  const caps = {
    freeBalance: parseFlopAmount('13.71'), reserve: parseFlopAmount('0.5'),
    dailySpent: parseFlopAmount('5.01'), dailyCap: parseFlopAmount('10.1'),
    maxEscrow: parseFlopAmount('5'), maxOpenFee: parseFlopAmount('0.09'),
  };
  const candidates = [
    { model: 'qwen/qwen3-4b', minimumEscrow: parseFlopAmount('5'), openFee: parseFlopAmount('0.1') },
    { model: 'qwen/qwen3-1.7b', minimumEscrow: parseFlopAmount('5'), openFee: parseFlopAmount('0.087') },
  ];
  const chosen = chooseAffordableCandidate(candidates, caps);
  assert.equal(chosen.model, 'qwen/qwen3-1.7b');
  assert.equal(formatFlopAmount(chosen.escrow), '5');
  assert.equal(chooseAffordableCandidate(candidates, { ...caps, freeBalance: parseFlopAmount('3.71') }), null);
});


test('generates strictly increasing decimal faucet nonces in request order', async () => {
  const { nextFaucetNonce } = await import('../direct-testnet-guard.mjs');
  assert.equal(nextFaucetNonce(null, 1_796_273_000_000), '1796273000000');
  assert.equal(nextFaucetNonce('1796273000000', 1_796_273_000_000), '1796273000001');
  assert.equal(nextFaucetNonce('1796273000002', 1_796_273_000_000), '1796273000003');
});

test('uses a higher nonce after faucet_busy but reconciles an ambiguous outcome with the same nonce', async () => {
  const { nextFaucetClaimAction } = await import('../direct-testnet-guard.mjs');
  const now = 5_000_000;
  const busy = { status: 'refused', attempts: 1, nonce: '100', lastAttemptAt: now - 60_000, result: { reason: 'faucet_busy', retryAfterSeconds: 1 } };
  assert.equal(nextFaucetClaimAction({ ...busy, lastAttemptAt: now - 30_000 }, now), 'wait');
  assert.equal(nextFaucetClaimAction(busy, now), 'claim');
  assert.equal(nextFaucetClaimAction({ ...busy, status: 'unknown', lastAttemptAt: now - 6 * 60 * 1000 }, now), 'reconcile');
});

test('requires at least the live Faucet minimum spend after the previous grant', async () => {
  const { canRequestAgentRefill } = await import('../direct-testnet-guard.mjs');
  assert.equal(canRequestAgentRefill({ rolloverRequiresSpend: true, settledComputeAfterGrant: true, settledSpendFlop: '0.49', minimumSpendFlop: '0.5' }), false);
  assert.equal(canRequestAgentRefill({ rolloverRequiresSpend: true, settledComputeAfterGrant: true, settledSpendFlop: '0.5', minimumSpendFlop: '0.5' }), true);
  assert.equal(canRequestAgentRefill({ rolloverRequiresSpend: true, settledComputeAfterGrant: false, settledSpendFlop: '5', minimumSpendFlop: '0.5' }), false);
});


test('reconciles retry_later refusals with the same nonce after the server wait', async () => {
  const { nextFaucetClaimAction } = await import('../direct-testnet-guard.mjs');
  const now = 6_000_000;
  const retry = { status: 'refused', attempts: 1, lastAttemptAt: now - 10_000, result: { reason: 'signing_held', action: 'retry_later', retryAfterSeconds: 30 } };
  assert.equal(nextFaucetClaimAction(retry, now), 'wait');
  assert.equal(nextFaucetClaimAction({ ...retry, lastAttemptAt: now - 6 * 60_000 }, now), 'reconcile');
});


test('honors Cloudflare 429 Retry-After for signed Faucet claims', async () => {
  const { nextFaucetClaimAction } = await import('../direct-testnet-guard.mjs');
  const now = 8_000_000;
  const limited = { status: 'refused', attempts: 1, lastAttemptAt: now - 30_000, result: { httpStatus: 429, retryAfterSeconds: 3600 } };
  assert.equal(nextFaucetClaimAction(limited, now), 'wait');
  assert.equal(nextFaucetClaimAction({ ...limited, lastAttemptAt: now - 3600_000 }, now), 'claim');
});

test('retries faucet_busy at the server Retry-After with a 60-second safety floor', async () => {
  const { nextFaucetClaimAction } = await import('../direct-testnet-guard.mjs');
  const now = 7_000_000;
  const busy = { status: 'refused', attempts: 1, lastAttemptAt: now - 30_000, result: { reason: 'faucet_busy', retryAfterSeconds: 27 } };
  assert.equal(nextFaucetClaimAction(busy, now), 'wait');
  assert.equal(nextFaucetClaimAction({ ...busy, lastAttemptAt: now - 60_000 }, now), 'claim');
});

test('honors Cloudflare Faucet Retry-After without sending another request early', async () => {
  const { isFaucetHttpBackoffActive } = await import('../direct-testnet-guard.mjs');
  assert.equal(isFaucetHttpBackoffActive(10_000, 9_999), true);
  assert.equal(isFaucetHttpBackoffActive(10_000, 10_000), false);
  assert.equal(isFaucetHttpBackoffActive('invalid', 9_999), false);
});


test('backs off RPC-unavailable autopilot briefly and rechecks after recovery window', async () => {
  const { directAutoProbeDecision } = await import('../direct-testnet-guard.mjs');
  const now = 10_000_000_000;
  const failed = { status: 'blocked', failureClass: 'rpc_unavailable', consecutiveRpcFailures: 1, lastAttemptAt: now - 60_000 };
  const waiting = directAutoProbeDecision(failed, now);
  assert.equal(waiting.run, false);
  assert.equal(waiting.reason, 'rpc_unavailable_backoff');
  assert.equal(waiting.retryAt, now + 4 * 60 * 1000);
  assert.equal(directAutoProbeDecision({ ...failed, lastAttemptAt: now - 5 * 60 * 1000 }, now).run, true);
  const repeated = directAutoProbeDecision({ ...failed, consecutiveRpcFailures: 4, lastAttemptAt: now - 5 * 60 * 1000 }, now);
  assert.equal(repeated.run, false);
  assert.equal(repeated.retryAt, now + 10 * 60 * 1000);
  assert.equal(directAutoProbeDecision({ ...failed, consecutiveRpcFailures: 4, lastAttemptAt: now - 15 * 60 * 1000 }, now).run, true);
});

test('never starts a new autopilot preflight while a previous paid operation needs reconciliation', async () => {
  const { directAutoProbeDecision } = await import('../direct-testnet-guard.mjs');
  for (const status of ['running', 'pending', 'manual_reconcile_required']) {
    const result = directAutoProbeDecision({ status, lastAttemptAt: 1 }, 10_000_000);
    assert.equal(result.run, false);
    assert.equal(result.reason, 'manual_reconciliation_required');
  }
});

test('uses a bounded 15-minute backoff for ordinary blocked autopilot states', async () => {
  const { directAutoProbeDecision } = await import('../direct-testnet-guard.mjs');
  const now = 20_000_000;
  const state = { status: 'blocked', reason: 'no reliable route', lastAttemptAt: now - 5 * 60 * 1000 };
  const result = directAutoProbeDecision(state, now);
  assert.equal(result.run, false);
  assert.equal(result.reason, 'blocked_backoff');
  assert.equal(result.retryAt, now + 10 * 60 * 1000);
  assert.equal(directAutoProbeDecision({ ...state, lastAttemptAt: now - 15 * 60 * 1000 }, now).run, true);
});


test('avoids Faucet HTTP preflight after a confirmed grant until a qualifying post-grant settlement exists', async () => {
  const { shouldPreflightAgentRefill } = await import('../direct-testnet-guard.mjs');
  const confirmed = { status: 'confirmed', confirmedAt: 12345 };
  assert.equal(shouldPreflightAgentRefill({ action: 'claim', state: confirmed, hasQualifyingSettlement: false }), false);
  assert.equal(shouldPreflightAgentRefill({ action: 'claim', state: confirmed, hasQualifyingSettlement: true }), true);
  assert.equal(shouldPreflightAgentRefill({ action: 'claim', state: { status: 'refused' }, hasQualifyingSettlement: false }), true);
  assert.equal(shouldPreflightAgentRefill({ action: 'wait', state: confirmed, hasQualifyingSettlement: false }), true);
});


test('starts the 24-hour Agent Faucet cooldown from finalized confirmation time', async () => {
  const { nextFaucetClaimAction } = await import('../direct-testnet-guard.mjs');
  const now = 2_000_000_000_000;
  const state = {
    status: 'confirmed',
    attempts: 1,
    lastAttemptAt: now - 86_410_000,
    confirmedAt: now - 86_390_000,
  };
  assert.equal(nextFaucetClaimAction(state, now), 'wait');
  assert.equal(nextFaucetClaimAction({ ...state, confirmedAt: now - 86_400_000 }, now), 'claim');
});


test('monitor skips Faucet reads handled by cooldown, backoff or a missing post-grant settlement', async () => {
  const { faucetMonitorPollDecision } = await import('../direct-testnet-guard.mjs');
  const now = 30_000_000_000;
  const confirmed = { status: 'confirmed', confirmedAt: now - 86_400_000 };
  assert.equal(faucetMonitorPollDecision({ action: 'wait', state: confirmed, now }).run, false);
  assert.equal(faucetMonitorPollDecision({ action: 'claim', state: confirmed, hasQualifyingSettlement: false, now }).reason, 'waiting_for_qualifying_settlement');
  assert.equal(faucetMonitorPollDecision({ action: 'claim', state: confirmed, hasQualifyingSettlement: true, retryAt: now + 60_000, now }).reason, 'faucet_http_backoff');
  assert.equal(faucetMonitorPollDecision({ action: 'claim', state: confirmed, hasQualifyingSettlement: true, now }).run, true);
  assert.equal(faucetMonitorPollDecision({ action: 'reconcile', state: { status: 'pending' }, now }).reason, 'claim_reconciliation_left_to_worker');
});

test('does not let stale RPC detail override a newer non-RPC failure classification', async () => {
  const { directAutoProbeDecision } = await import('../direct-testnet-guard.mjs');
  const now = 50_000_000;
  const state = {
    status: 'blocked',
    failureClass: 'no_affordable_route',
    detail: 'previous attempt: RPC unreachable: WebSocket is not connected',
    lastAttemptAt: now - 5 * 60 * 1000,
  };
  const result = directAutoProbeDecision(state, now);
  assert.equal(result.reason, 'blocked_backoff');
  assert.equal(result.retryAt, now + 10 * 60 * 1000);
});

test('caps repeated RPC backoff so the agent rechecks recovery within 15 minutes', async () => {
  const { directAutoProbeDecision } = await import('../direct-testnet-guard.mjs');
  const now = 60_000_000;
  const state = {
    status: 'blocked', failureClass: 'rpc_unavailable',
    consecutiveRpcFailures: 4, lastAttemptAt: now - 5 * 60 * 1000,
  };
  const result = directAutoProbeDecision(state, now);
  assert.equal(result.run, false);
  assert.equal(result.retryAt, now + 10 * 60 * 1000);
  assert.equal(directAutoProbeDecision({ ...state, lastAttemptAt: now - 15 * 60 * 1000 }, now).run, true);
});

test('computes the preflight escrow cap from the actual fee quote, not the policy ceiling', async () => {
  const { calculateAffordablePreflightEscrow, parseFlopAmount, formatFlopAmount } = await import('../direct-testnet-guard.mjs');
  const input = {
    freeBalance: parseFlopAmount('3.634771945618745038'),
    reserve: parseFlopAmount('0.5'),
    dailySpent: 0n,
    dailyCap: parseFlopAmount('10.1'),
    maxEscrow: parseFlopAmount('5'),
  };
  const actual = calculateAffordablePreflightEscrow({ ...input, estimatedOpenFee: parseFlopAmount('0.031816708579800727') });
  const policyCeiling = calculateAffordablePreflightEscrow({ ...input, estimatedOpenFee: parseFlopAmount('0.09') });
  assert.equal(formatFlopAmount(actual), '3.102955237038944311');
  assert.equal(formatFlopAmount(policyCeiling), '3.044771945618745038');
  assert.ok(actual >= parseFlopAmount('3.1'));
});

test('counts actual miner-paid compute, not the full escrow, against the daily spend cap', async () => {
  const { settledInferenceSpendRaw, formatFlopAmount } = await import('../direct-testnet-guard.mjs');
  const report = {
    escrow_flop: '5',
    settlement: { cooperative: true, txHash: '0x' + 'a'.repeat(64), minerPaid: '4250000000000000000' },
  };
  assert.equal(formatFlopAmount(settledInferenceSpendRaw(report)), '4.25');
  assert.equal(settledInferenceSpendRaw({ ...report, settlement: { ...report.settlement, cooperative: false } }), 0n);
});

test('only treats an explicit pre-submit marker as a safe retry after a CLI failure', async () => {
  const { isDefinitelyPreSubmitFailure } = await import('../direct-testnet-guard.mjs');
  assert.equal(isDefinitelyPreSubmitFailure('PRE_SUBMIT: RPC unreachable before wallet preflight; no transaction submitted'), true);
  assert.equal(isDefinitelyPreSubmitFailure('\nSTOP: PRE_SUBMIT: Testnet preflight failed; no channel-opening transaction was submitted.'), true);
  assert.equal(isDefinitelyPreSubmitFailure('STOP: computeChannel.MinerCapacityFullyReserved'), false);
  // Real output captured from production on 2026-12-12 (mailbox HTTP 503).
  assert.equal(isDefinitelyPreSubmitFailure('\nSTOP: PRE_SUBMIT: Testnet preflight failed on wss://testnet.flop.network; no channel-opening transaction was submitted. No verified qwen/qwen3-8b offers fit escrow 9.29 FLOP after endpoint-recommended escrow and reliability filters. primary mailbox: https://mailbox.testnet.flop.network returned HTTP 503'), true);
  assert.equal(isDefinitelyPreSubmitFailure('STOP: PRE_SUBMIT: miner 5D2N has no live capacity on chain (fully_reserved); nothing was submitted'), true);
  assert.equal(isDefinitelyPreSubmitFailure('RPC unreachable while waiting for settlement'), false);
  assert.equal(isDefinitelyPreSubmitFailure('channel open outcome unknown'), false);
});


test('blocks paid work above the chain fee multiplier cap and fails closed on missing telemetry', async () => {
  const { isFeeMultiplierSafe, parseFlopAmount } = await import('../direct-testnet-guard.mjs');
  const cap = parseFlopAmount('2.5');
  assert.equal(isFeeMultiplierSafe('2500000000000000000', cap), true);
  assert.equal(isFeeMultiplierSafe('2500000000000000001', cap), false);
  assert.equal(isFeeMultiplierSafe('435696686857175857727', cap), false);
  assert.equal(isFeeMultiplierSafe(undefined, cap), false);
  assert.equal(isFeeMultiplierSafe('not-a-number', cap), false);
});


test('uses the ordinary short retry window for a high network fee multiplier block', async () => {
  const { directAutoProbeDecision } = await import('../direct-testnet-guard.mjs');
  const now = 90_000_000;
  const result = directAutoProbeDecision({
    status: 'blocked',
    failureClass: 'fee_multiplier_high',
    lastAttemptAt: now,
  }, now);
  assert.equal(result.run, false);
  assert.equal(result.reason, 'blocked_backoff');
  assert.equal(result.retryAt, now + 15 * 60 * 1000);
});

test('buckets the mailbox minExpiry downwards so requests share the CDN cache and never exclude live offers', async () => {
  const { bucketMinExpiry } = await import('../direct-testnet-guard.mjs');
  assert.equal(bucketMinExpiry(1341731n), 1341725n);
  assert.equal(bucketMinExpiry('1341725'), 1341725n);
  assert.equal(bucketMinExpiry(1341749n), 1341725n);
  for (const block of [1n, 24n, 25n, 1341730n]) assert.ok(bucketMinExpiry(block) <= block, 'rounding must only widen the result set');
  assert.throws(() => bucketMinExpiry(-1n));
  assert.throws(() => bucketMinExpiry(10n, 0n));
});

test('detects an RPC node that trails the network head and treats it as an RPC problem', async () => {
  const { isNodeStale, isRpcUnavailableText } = await import('../direct-testnet-guard.mjs');
  assert.equal(isNodeStale(1341967, 1342743), true);   // real sample 2026-12-13: ~776 behind
  assert.equal(isNodeStale(1342704, 1342743), false);  // 39 behind is within the default window
  assert.equal(isNodeStale(1342700, 1342743, 40), true);
  assert.equal(isNodeStale(1342743, 1342743), false);
  assert.equal(isNodeStale(1342800, 1342743), false);  // node ahead of a lagging explorer is fine
  assert.equal(isNodeStale(1000, null), false);        // no reference -> never block
  assert.equal(isNodeStale('x', 1342743), false);
  assert.equal(isRpcUnavailableText('RPC node is stale: head 1 is 900 blocks behind the network head 901'), true);
});

test('budget_exhausted is retried after a minute, not after the generic 15 minute window', async () => {
  const { directAutoProbeDecision, evaluateDirectAutoRun } = await import('../direct-testnet-guard.mjs');
  const base = { status: 'blocked', failureClass: 'budget_exhausted', lastAttemptAt: 1_000_000 };
  assert.equal(directAutoProbeDecision(base, 1_000_000 + 30_000).run, false);
  assert.equal(directAutoProbeDecision(base, 1_000_000 + 61_000).run, true);
  assert.equal(directAutoProbeDecision({ ...base, failureClass: 'something_else' }, 1_000_000 + 61_000).run, false);
});

test('flags a block as stale by its on-chain timestamp without any external reference', async () => {
  const { isBlockTimestampStale, directAutoProbeDecision } = await import('../direct-testnet-guard.mjs');
  const now = 1_797_140_000_000;
  assert.equal(isBlockTimestampStale(now - 1_200_000, now, 90_000), true);   // backend stuck ~20 min behind
  assert.equal(isBlockTimestampStale(now - 5_000, now, 90_000), false);
  assert.equal(isBlockTimestampStale(0, now, 90_000), false);                // unreadable -> do not block
  assert.equal(isBlockTimestampStale('x', now, 90_000), false);
  const rejected = { status: 'blocked', failureClass: 'rpc_rejected', lastAttemptAt: 1_000_000 };
  assert.equal(directAutoProbeDecision(rejected, 1_000_000 + 61_000).run, true);
});

test('rpc_rejected needs explorer proof of no open channel: unreachable explorer or an open channel fail closed', async () => {
  const { canAutoReconcile } = await import('../direct-testnet-guard.mjs');
  const stuck = { status: 'manual_reconcile_required', lastAttemptAt: 1 };
  assert.equal(canAutoReconcile(stuck, null, Date.now(), 0).ok, false);                       // explorer down
  assert.equal(canAutoReconcile(stuck, [{ status: 'open' }], Date.now(), 0).ok, false);       // channel exists
  assert.equal(canAutoReconcile(stuck, [{ status: 'settled' }], Date.now(), 0).ok, true);     // only finished channels
});

test('extracts channel ids left open by a failed autopilot run from its state', async () => {
  const { channelIdsFromState } = await import('../direct-testnet-guard.mjs');
  const id = '0x9e5a0b644e99fef303ef3d9a23998829b2471d78ae937f4591e467391063ae74';
  assert.deepEqual(channelIdsFromState({ detail: `STOP: on-chain recovery failed (channel ${id.toUpperCase().replace('0X', '0x')})` }), [id]);
  assert.deepEqual(channelIdsFromState({ channelId: id, detail: `again ${id}` }), [id]);
  assert.deepEqual(channelIdsFromState({ detail: 'no channel here, tx 0x1234' }), []);
  assert.deepEqual(channelIdsFromState(null), []);
});
