import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseFlopAmount,
  formatFlopAmount,
  hasSufficientSessionBalance,
  requiredSessionBalance,
  collectPartialPages,
  extractSubmittedMiner,
  requireScoredPhase,
  requireEscrowConfirmation,
  settlementIsConfirmed,
  selectRoutableOffers,
  mergeMailboxOffersWithEndpointAds,
  projectOpenFee,
  feeWindowDecision,
  budgetedOpenFee,
  canAutoReconcile,
  parseIgnoredOpenChannels,
  directAutoProbeDecision,
  evaluateDirectAutoRun,
  nextFaucetClaimAction,
  nextFaucetNonce,
  classifyFaucetClaimResult,
  isRpcUnavailableText,
  latestFaucetGrant,
  activeAvoidMiners,
  parseAvoidMiners,
  isMinerTurnTimeout,
  isMinerOfferUnavailable,
  isCapacityRaceText, minerAvoidanceMs, effectiveLongSessionTurnBudget, isSafePreSubmitNoOpenReport, carryForwardAutopilotSafetyState, orphanedChannelRoute, isFinalizedFailedOpenEvidence, isKnownOrphanedOpenEvidence, isAbandonableZeroTurnOrphanReport, mergeOfferFeedsWithEndpointAds,
  offerNoncePreflightAllowed,
  isValidOfferTurnLimit,
  isValidLongSessionOfferTurnLimit,
  normalizeMailboxSignedOffer,
  selectPreflightSignedOffer,
  isOfferExpiredAtBlock,
  secondsToBlocksCeil,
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
  assert.equal(directAutoProbeDecision({ ...race, failureClass: 'dispatch_rejected', lastAttemptAt: now - 2 * 60_000 }, now).run, true);
  const caps = { freeBalance: X('20'), escrow: X('5'), openFee: X('0.01'), maxOpenFee: X('0.2'), reserve: X('0.5'), dailySpent: 0n, dailyCap: X('40'), now };
  assert.equal(evaluateDirectAutoRun({ ...caps, state: { ...race, lastAttemptAt: now - 1000 } }).run, true);
  const routeFoundAfterProbe = { status: 'blocked', failureClass: 'no_verified_route', lastAttemptAt: now - 2 * 60_000 };
  assert.equal(evaluateDirectAutoRun({ ...caps, state: routeFoundAfterProbe }).run, true, 'a newly verified route must not be blocked by the generic 15-minute gate');
  const avoid = activeAvoidMiners({ A: now + 60_000, B: now - 1, C: 'x' }, now);
  assert.deepEqual(Object.keys(avoid), ['A']);
  assert.deepEqual([...parseAvoidMiners(' A, ,B ')], ['A', 'B']);
  assert.equal(parseAvoidMiners(undefined).size, 0);
});

test('a missing miner route is rechecked after 1 minute, ordinary blocks after 2', () => {
  const now = 1_800_000_000_000;
  const blocked = (failureClass, age) => ({ status: 'blocked', failureClass, lastAttemptAt: now - age });
  assert.equal(directAutoProbeDecision(blocked('no_verified_route', 60_000), now).run, true);
  assert.equal(directAutoProbeDecision(blocked('no_affordable_route', 30_000), now).run, false);
  assert.equal(directAutoProbeDecision(blocked('no_verified_route', 30_000), now).run, false);
});

test('RPC rate limiting is classified as an RPC outage, not as a missing miner route', () => {
  assert.equal(isRpcUnavailableText('RPC-CORE: getFinalizedHead(): BlockHash:: [429]: Too Many Requests'), true);
  assert.equal(isRpcUnavailableText('API/INIT: Error: FATAL: Unable to initialize the API'), true);
  assert.equal(isRpcUnavailableText('miner has no valid ready info proof for its pinned identity'), false);
  const now = 1_800_000_000_000;
  const state = { status: 'blocked', failureClass: 'rpc_unavailable', consecutiveRpcFailures: 1, lastAttemptAt: now - 30_000 };
  assert.equal(directAutoProbeDecision(state, now).run, false);
  assert.equal(directAutoProbeDecision(state, now + 60_000).run, true);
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
  const networkBackoff = directAutoProbeDecision({ ...missed, failureClass: 'network_prelock_backoff' }, now);
  assert.equal(networkBackoff.run, false);
  assert.equal(networkBackoff.retryAt, now - 1000 + 3 * 60_000);
  const caps = { freeBalance: X('20'), escrow: X('5'), openFee: X('0.5'), maxOpenFee: X('0.7'), reserve: X('0.5'), dailySpent: 0n, dailyCap: X('10.1'), now };
  assert.equal(evaluateDirectAutoRun({ ...caps, state: missed }).run, true);
  assert.equal(evaluateDirectAutoRun({ ...caps, state: { ...missed, failureClass: 'pre_submit_blocked' } }).reason, 'blocked_backoff');
});

test('auto-reconcile accepts any explicitly configured valid channel ID and rejects malformed IDs', () => {
  const legacyA = '0x9617eb95b50663a5c8146da0c1b60e5618f986619eaf87cafd7682261269b6d0';
  const legacyB = '0xeee230f880b3b590946839fef74b8ba63adfbf68218666099cb7d75edc0058d7';
  const approvedOpen = '0x2295c3f60222a80cd1d72f92e0bfb7e8e9509f1ef31bd9de1f08668f62bc8bcd';
  const expiredOrphaned = '0x4f071a907da15427bf3795985fff281b4b23d467db568afab56e26faee810ecc';
  const expiredOrphanedPrelock500 = '0x0af22b53dffe639b3a16b00a1d3aca6a9bc23768f05e6461fda3f70157f78e82';
  const expiredOrphanedPrelock500Next = '0xc8db15d4167d0fc4de9e66c4c314221a0d7841dc48afb56e43ac8e7e06c4db61';
  const expiredOrphanedPrelock500Latest = '0xe416eba43caeb12f13b94f9b5c02e97652219a004fc301bb894a12abe1875838';
  const latestExpiredPrelock = '0x774b185f5ede7146f06abcf534898064e8876a5be32ed4773f9b5cfd18931f08';
  const zeroTurnPrelockA = '0xe7391fab734c546343648801cff273c775891cd7b460c1a6e7f9d0b3482806eb';
  const zeroTurnPrelockB = '0xea5b0f20aa0171233117755936963fb2525163e914bfdbe1ed65cb2fa9c74470';
  const unknown = '0x' + 'a'.repeat(64);
  const malformed = '0x1234';
  const now = 10_000_000_000;
  const old = { status: 'running', startedAt: now - 3_600_000 };
  const channels = [
    { id: legacyA, status: 'Open' },
    { channel_id: legacyB, status: 'Open' },
    { id: approvedOpen, status: 'Open' },
    { id: expiredOrphaned, status: 'Open' },
    { id: expiredOrphanedPrelock500, status: 'Open' },
    { id: expiredOrphanedPrelock500Next, status: 'Open' },
    { id: expiredOrphanedPrelock500Latest, status: 'Open' },
    { id: latestExpiredPrelock, status: 'Open' },
    { id: zeroTurnPrelockA, status: 'Open' },
    { id: zeroTurnPrelockB, status: 'Open' },
  ];
  assert.deepEqual(parseIgnoredOpenChannels(`${legacyA}, ${legacyB},${approvedOpen},${expiredOrphaned},${latestExpiredPrelock},${zeroTurnPrelockA},${zeroTurnPrelockB},${unknown},${malformed}`), [legacyA, legacyB, approvedOpen, expiredOrphaned, latestExpiredPrelock, zeroTurnPrelockA, zeroTurnPrelockB, unknown, expiredOrphanedPrelock500, expiredOrphanedPrelock500Next, expiredOrphanedPrelock500Latest]);
  assert.ok(parseIgnoredOpenChannels().includes(expiredOrphaned), 'expired_orphaned channel is included even when systemd env omits it');
  assert.ok(parseIgnoredOpenChannels().includes(expiredOrphanedPrelock500), 'expired_orphaned_prelock_500 channel is always ignored for new-session gating');
  assert.ok(parseIgnoredOpenChannels().includes(expiredOrphanedPrelock500Next), 'second expired_orphaned_prelock_500 channel is always ignored for new-session gating');
  assert.ok(parseIgnoredOpenChannels().includes(expiredOrphanedPrelock500Latest), 'latest expired_orphaned_prelock_500 channel is always ignored for new-session gating');
  assert.ok(parseIgnoredOpenChannels().includes(latestExpiredPrelock), 'current expired pre-lock channel is allowlisted for local reconciliation only');
  assert.ok(parseIgnoredOpenChannels().includes(zeroTurnPrelockA) && parseIgnoredOpenChannels().includes(zeroTurnPrelockB), 'both 2026-12-19 zero-turn channels are allowlisted for local reconciliation only');
  assert.equal(canAutoReconcile(old, channels, now, 45 * 60_000, []).ok, false);
  assert.equal(canAutoReconcile(old, channels, now, 45 * 60_000, [legacyA, legacyB, approvedOpen, expiredOrphaned, expiredOrphanedPrelock500, expiredOrphanedPrelock500Next, expiredOrphanedPrelock500Latest, latestExpiredPrelock, zeroTurnPrelockA, zeroTurnPrelockB]).ok, true);
  assert.equal(canAutoReconcile(old, [...channels, { id: unknown, status: 'Open' }], now, 45 * 60_000, [legacyA, legacyB, approvedOpen, expiredOrphaned]).ok, false);
});

test('auto-reconcile clears only old stuck states with no open channel', () => {
  const now = 10_000_000_000;
  const old = { status: 'manual_reconcile_required', lastAttemptAt: now - 3_600_000 };
  const closed = [{ status: 'settled' }, { status: 'timedout' }];
  assert.equal(canAutoReconcile(old, closed, now).ok, true);
  assert.equal(canAutoReconcile({ ...old, status: 'running', lastAttemptAt: undefined, startedAt: now - 3_600_000 }, closed, now).ok, true);
  assert.equal(canAutoReconcile(old, [...closed, { status: 'open' }], now).ok, false);
  assert.equal(canAutoReconcile(old, [{ status: '' }], now).ok, false);
  assert.equal(canAutoReconcile({ status: 'manual_reconcile_required', lastAttemptAt: now - 1000 }, [{ id: '0xc8db15d4167d0fc4de9e66c4c314221a0d7841dc48afb56e43ac8e7e06c4db61', status: 'Open' }], now).reason, 'operator_approved_orphan_only');
  assert.equal(canAutoReconcile({ status: 'manual_reconcile_required', lastAttemptAt: now - 1000 }, [{ id: '0x' + 'a'.repeat(64), status: 'Open' }], now).reason, 'open_channel_present');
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

test('only treats a finalized cooperative closed channel with positive miner payment and work as settled', () => {
  const paid = { cooperative: true, txHash: `0x${'a'.repeat(64)}`, minerPaid: '100', aggregateGn: '1' };
  assert.equal(settlementIsConfirmed('Closed', paid), true);
  assert.equal(settlementIsConfirmed('Open', paid), false);
  assert.equal(settlementIsConfirmed('Closed', { ...paid, cooperative: false }), false);
  assert.equal(settlementIsConfirmed('Closed', { ...paid, txHash: 'pending' }), false);
  assert.equal(settlementIsConfirmed('Closed', { ...paid, minerPaid: '0' }), false);
  assert.equal(settlementIsConfirmed('Closed', { ...paid, aggregateGn: '0' }), false);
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
  assert.deepEqual(selected.map(x => x.offer.miner), ['unroutable', 'cheap', 'expensive']);
});

test('does not rank by reputation; cheaper valid offer wins and upheld fraud remains excluded', () => {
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
  assert.deepEqual(selected.map(x => x.offer.miner), ['cheap-but-unreliable', 'reliable']);
});

test('requires exact explicit escrow confirmation', () => {
  const cap = parseFlopAmount('0.01');
  assert.equal(requireEscrowConfirmation('0.01', cap), cap);
  for (const value of [undefined, '0.1', '0.010', '0.001']) {
    assert.throws(() => requireEscrowConfirmation(value, cap), /exact escrow/i);
  }
});


test('joins matching mailbox offers to endpoint ads even when cached readiness is stale', () => {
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
  assert.equal(joined.length, 2);
  assert.deepEqual(joined.map(item => item.offer.miner), ['ready', 'not-ready']);
  assert.equal(joined[0].endpoint, 'https://ready.example');
  assert.equal(joined[1].endpoint, 'https://not-ready.example');
  assert.equal(joined[0].recommendedEscrowFlop, '5.0');
  assert.equal(joined[0].onChainFacts.reliability.settledCount, 20);
});

test('endpoint recommendation is advisory; only signed and catalog minimum escrow is mandatory', async () => {
  const row = {
    offer: { miner: 'expensive', minEscrow: '3000000000000000000', maxDuration: '1200', expiry: '600100', maxTurns: 1024 },
    endpoint: 'https://expensive.example', model_slug: 'qwen/qwen3-4b', routable: true, capacity_fits: true,
    recommendedEscrowFlop: '15.47',
  };
  const { effectiveOfferEscrow } = await import('../direct-testnet-guard.mjs');
  assert.equal(effectiveOfferEscrow(row), 3_000_000_000_000_000_000n);
  assert.equal(selectRoutableOffers([row], 'qwen/qwen3-4b', 5_000_000_000_000_000_000n, 1200, 600000n).length, 1);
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


test('direct autopilot spends only inside escrow, fee, reserve and daily caps', async () => {
  const { evaluateDirectAutoRun } = await import('../direct-testnet-guard.mjs');
  const base = { freeBalance: 8_000_000_000_000_000_000n, escrow: 5_000_000_000_000_000_000n, openFee: 40_000_000_000_000_000n, maxOpenFee: 50_000_000_000_000_000n, reserve: 1_000_000_000_000_000_000n, dailySpent: 0n, dailyCap: 10_000_000_000_000_000_000n, now: 2_000_000 };
  assert.equal(evaluateDirectAutoRun(base).run, true);
  assert.equal(evaluateDirectAutoRun({ ...base, freeBalance: 5_000_000_000_000_000_000n }).reason, 'insufficient_balance');
  assert.equal(evaluateDirectAutoRun({ ...base, openFee: 60_000_000_000_000_000n }).reason, 'opening_fee_cap');
  assert.equal(evaluateDirectAutoRun({ ...base, dailySpent: 6_000_000_000_000_000_000n }).reason, 'daily_spend_cap');
  assert.equal(evaluateDirectAutoRun({ ...base, state: { status: 'running' } }).reason, 'operation_in_progress');
});


test('distinguishes a read-only preflight from sufficient balance for a paid session', async () => {
  const { hasSufficientSessionBalance } = await import('../direct-testnet-guard.mjs');
  const escrow = 5_000_000_000_000_000_000n;
  const fee = 50_000_000_000_000_000n;
  assert.equal(hasSufficientSessionBalance(5_050_000_000_000_000_000n, escrow, fee), true);
  assert.equal(hasSufficientSessionBalance(8_050_000_000_000_000_000n, escrow, fee), true);
  assert.equal(hasSufficientSessionBalance(5_049_999_999_999_999_999n, escrow, fee), false);
});

test('reports the complete balance requirement including the protected reserve', () => {
  const required = requiredSessionBalance(parseFlopAmount('81.237801360686861857'), parseFlopAmount('1.137539918179933591'));
  assert.equal(formatFlopAmount(required), '82.375341278866795448');
  assert.equal(hasSufficientSessionBalance(parseFlopAmount('82.358522971017934675'), parseFlopAmount('81.237801360686861857'), parseFlopAmount('1.137539918179933591')), false);
});


test('counts every finalized cooperative compute settlement against the daily spend cap', async () => {
  const { isSettledComputeReport } = await import('../direct-testnet-guard.mjs');
  assert.equal(isSettledComputeReport({ escrow_flop: '0.01', settlement: { cooperative: true, txHash: `0x${'a'.repeat(64)}`, minerPaid: '1', aggregateGn: '1' } }), true);
  assert.equal(isSettledComputeReport({ escrow_flop: '0.01', settlement: { cooperative: true, txHash: `0x${'a'.repeat(64)}`, minerPaid: '0', aggregateGn: '1' } }), false);
  assert.equal(isSettledComputeReport({ escrow_flop: '5', settlement: { cooperative: false, txHash: `0x${'a'.repeat(64)}` } }), false);
  assert.equal(isSettledComputeReport({ escrow_flop: '5', settlement: { cooperative: true, txHash: 'pending' } }), false);
});


test('does not impose a subjective reliability floor on autonomous routing', async () => {
  const { selectRoutableOffers } = await import('../direct-testnet-guard.mjs');
  const row = (miner, minEscrow) => ({ offer: { miner, minEscrow, maxDuration: '1200', expiry: '600001', maxTurns: 1024 }, endpoint: `https://${miner}.example`, model_slug: 'qwen/qwen3-4b', routable: true, capacity_fits: true, capacity_free_slots: 1 });
  const rows = [row('weak', '3100000000000000000'), row('strong', '5000000000000000000')];
  const reliability = new Map([
    ['weak', { settledCount: 117, timeoutCount: 153, offerOpenFailedCount: 51 }],
    ['strong', { settledCount: 174, timeoutCount: 30, offerOpenFailedCount: 11 }],
  ]);
  const selected = selectRoutableOffers(rows, 'qwen/qwen3-4b', 5_000_000_000_000_000_000n, 1200, 580000n, reliability, 0.55);
  assert.deepEqual(selected.map(x => x.offer.miner), ['weak', 'strong']);
});

test('uses only the signed offer minimum escrow for route eligibility', async () => {
  const { effectiveOfferEscrow, effectivePreflightEscrow } = await import('../direct-testnet-guard.mjs');
  assert.equal(effectiveOfferEscrow({ offer: { minEscrow: '3000000000000000000' }, minEscrowFlop: '4.5', recommendedEscrowFlop: '5' }), 3_000_000_000_000_000_000n);
  assert.equal(effectivePreflightEscrow({ min_escrow_flop: '3.1', endpoint_min_escrow_flop: '3.2', endpoint_recommended_escrow_flop: '3.5' }), 3_200_000_000_000_000_000n);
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

test('scores official explorer reliability fields; only upheld fraud is a hard exclusion', async () => {
  const { minerReliabilityScore } = await import('../direct-testnet-guard.mjs');
  const good = { settledCount: 180, timeoutCount: 30, voidedCount: 0, forceOpenExpiredCount: 0, offerOpenFailedCount: 11, disputesOpened: 0, fraudUpheld: 0, ghost: { issued: 100, completed: 100, expired: 0, incorrect: 0 } };
  assert.ok(minerReliabilityScore(good) > 0.55);
  assert.equal(minerReliabilityScore({ ...good, fraudUpheld: 1 }), -10);
  assert.ok(minerReliabilityScore({ ...good, disputesOpened: 1 }) > 0.55);
  assert.ok(minerReliabilityScore({ ...good, disputesOpened: 1 }) < minerReliabilityScore(good));
});


test('summarizes registered miners, paid activity, endpoint matches and model demand', async () => {
  const { summarizeMarket } = await import('../market-scan-guard.mjs');
  const nowMs = 2_000_000_000_000;
  const active = (address, lastJob) => ({
    address, isActive: true, blacklisted: false, availability: 'available',
    calibration: { phase: 'Active', leaseState: 'active' }, lastJob,
    declaredGpuInventory: { gpus: ['1× RTX 4090'] }, workerBuild: { version: '0.1.575' },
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
    minEscrow: parseFlopAmount('3.05'),
    openFee: parseFlopAmount('0.082'),
    reserve: parseFlopAmount('0.5'),
    dailySpent: parseFlopAmount('5.01'),
    dailyCap: parseFlopAmount('10'),
    maxEscrow: parseFlopAmount('5'),
  });
  assert.equal(formatFlopAmount(chosen), '3.078');
  assert.equal(formatFlopAmount((await import('../direct-testnet-guard.mjs')).feeVolatilityHeadroom(parseFlopAmount('0.082'))), '0.05');
  const clipped = maxAffordableEscrow({
    freeBalance: parseFlopAmount('3.71'), minEscrow: parseFlopAmount('3.05'),
    openFee: parseFlopAmount('0.082'), reserve: parseFlopAmount('0.5'),
    dailySpent: 0n, dailyCap: parseFlopAmount('10'), maxEscrow: parseFlopAmount('5'),
  });
  assert.equal(formatFlopAmount(clipped), '3.078', 'target is clipped below the balance ceiling while preserving reserve and fee headroom');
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
  assert.equal(nextFaucetClaimAction({ ...retry, lastAttemptAt: now - 5 * 60_000 }, now), 'reconcile');
});


test('honors Cloudflare 429 Retry-After for signed Faucet claims', async () => {
  const { nextFaucetClaimAction } = await import('../direct-testnet-guard.mjs');
  const now = 8_000_000;
  const limited = { status: 'refused', attempts: 1, lastAttemptAt: now - 30_000, result: { httpStatus: 429, retryAfterSeconds: 3600 } };
  assert.equal(nextFaucetClaimAction(limited, now), 'wait');
  assert.equal(nextFaucetClaimAction({ ...limited, lastAttemptAt: now - 3600_000 }, now), 'claim');
});

test('edge queue faucet_busy retries the same signed claim after Retry-After', async () => {
  const { nextFaucetClaimAction } = await import('../direct-testnet-guard.mjs');
  const now = 7_000_000;
  const busy = { status: 'refused', attempts: 1, nonce: '100', signature: '0xabc', lastAttemptAt: now - 30_000, result: { reason: 'faucet_busy', queue: 'busy', retryAfterSeconds: 27 } };
  assert.equal(nextFaucetClaimAction(busy, now), 'wait');
  assert.equal(nextFaucetClaimAction({ ...busy, lastAttemptAt: now - 60_000 }, now), 'reconcile');
});

test('faucet_busy without edge queue marker consumes nonce and requests a higher nonce', async () => {
  const { nextFaucetClaimAction } = await import('../direct-testnet-guard.mjs');
  const now = 7_000_000;
  const busy = { status: 'refused', attempts: 1, nonce: '100', lastAttemptAt: now - 60_000, result: { reason: 'faucet_busy', retryAfterSeconds: 27 } };
  assert.equal(nextFaucetClaimAction(busy, now), 'claim');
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
  const failed = { status: 'blocked', failureClass: 'rpc_unavailable', consecutiveRpcFailures: 1, lastAttemptAt: now - 30_000 };
  const waiting = directAutoProbeDecision(failed, now);
  assert.equal(waiting.run, false);
  assert.equal(waiting.reason, 'rpc_unavailable_backoff');
  assert.equal(waiting.retryAt, now + 30 * 1000);
  assert.equal(directAutoProbeDecision({ ...failed, lastAttemptAt: now - 60 * 1000 }, now).run, true);
  const repeated = directAutoProbeDecision({ ...failed, consecutiveRpcFailures: 4, lastAttemptAt: now - 2 * 60 * 1000 }, now);
  assert.equal(repeated.run, false);
  assert.equal(repeated.retryAt, now + 3 * 60 * 1000);
  assert.equal(directAutoProbeDecision({ ...failed, consecutiveRpcFailures: 4, lastAttemptAt: now - 5 * 60 * 1000 }, now).run, true);
});

test('blocks concurrent running operations but lets manual reconciliation reach the journal runner', async () => {
  const { directAutoProbeDecision } = await import('../direct-testnet-guard.mjs');
  for (const status of ['running', 'pending']) {
    const result = directAutoProbeDecision({ status, lastAttemptAt: 1 }, 10_000_000);
    assert.equal(result.run, false);
    assert.equal(result.reason, 'operation_in_progress');
  }
  const manual = directAutoProbeDecision({ status: 'manual_reconcile_required', lastAttemptAt: 1 }, 10_000_000);
  assert.equal(manual.run, true);
  assert.equal(manual.reason, 'journal_reconciliation_retry');
});

test('uses a bounded 2-minute backoff for ordinary blocked autopilot states', async () => {
  const { directAutoProbeDecision } = await import('../direct-testnet-guard.mjs');
  const now = 20_000_000;
  const state = { status: 'blocked', reason: 'no reliable route', lastAttemptAt: now - 60 * 1000 };
  const result = directAutoProbeDecision(state, now);
  assert.equal(result.run, false);
  assert.equal(result.reason, 'blocked_backoff');
  assert.equal(result.retryAt, now + 1 * 60 * 1000);
  assert.equal(directAutoProbeDecision({ ...state, lastAttemptAt: now - 5 * 60 * 1000 }, now).run, true);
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
    lastAttemptAt: now - 30 * 1000,
  };
  const result = directAutoProbeDecision(state, now);
  assert.equal(result.reason, 'blocked_backoff');
  assert.equal(result.retryAt, now + 30 * 1000);
});

test('caps repeated RPC backoff so the agent rechecks recovery within 5 minutes', async () => {
  const { directAutoProbeDecision } = await import('../direct-testnet-guard.mjs');
  const now = 60_000_000;
  const state = {
    status: 'blocked', failureClass: 'rpc_unavailable',
    consecutiveRpcFailures: 4, lastAttemptAt: now - 2 * 60 * 1000,
  };
  const result = directAutoProbeDecision(state, now);
  assert.equal(result.run, false);
  assert.equal(result.retryAt, now + 3 * 60 * 1000);
  assert.equal(directAutoProbeDecision({ ...state, lastAttemptAt: now - 5 * 60 * 1000 }, now).run, true);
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
  assert.equal(formatFlopAmount(actual), '3.052955237038944311');
  assert.equal(formatFlopAmount(policyCeiling), '2.994771945618745038');
  assert.ok(actual >= parseFlopAmount('3.05')); 
});

test('counts actual miner-paid compute, not the full escrow, against the daily spend cap', async () => {
  const { settledInferenceSpendRaw, formatFlopAmount } = await import('../direct-testnet-guard.mjs');
  const report = {
    escrow_flop: '5',
    settlement: { cooperative: true, txHash: '0x' + 'a'.repeat(64), minerPaid: '4250000000000000000', aggregateGn: '4346' },
  };
  assert.equal(formatFlopAmount(settledInferenceSpendRaw(report)), '4.25');
  assert.equal(settledInferenceSpendRaw({ ...report, settlement: { ...report.settlement, cooperative: false } }), 0n);
});

test('only treats a reconciled nonce collision as a safe dispatch failure', async () => {
  const { isVerifiedDispatchFailure } = await import('../direct-testnet-guard.mjs');
  assert.equal(isVerifiedDispatchFailure('SAFE_DISPATCH_FAILED: every failed open was finalized and no channel was created'), true);
  assert.equal(isVerifiedDispatchFailure('DISPATCH_FAILED: OfferNonceUsed without finalized evidence'), false);
  assert.equal(isVerifiedDispatchFailure('OfferNonceUsed'), false);
});

test('only treats an explicit pre-submit marker as a safe retry after a CLI failure', async () => {
  const { isDefinitelyPreSubmitFailure } = await import('../direct-testnet-guard.mjs');
  assert.equal(isDefinitelyPreSubmitFailure('PRE_SUBMIT: RPC unreachable before wallet preflight; no transaction submitted'), true);
  assert.equal(isDefinitelyPreSubmitFailure('{\"execution_error\":\"PRE_SUBMIT: signed min_escrow is unavailable\"}'), true, 'explicit pre-submit markers remain safe when nested in a JSON report');
  assert.equal(isDefinitelyPreSubmitFailure('{\"execution_error\":\"PRE_SUBMIT: computeChannel.OfferNonceUsed\"}'), false, 'a finalized dispatch failure is never reclassified as pre-submit');
  assert.equal(isDefinitelyPreSubmitFailure('RPC unreachable while waiting for settlement'), false);
  assert.equal(isDefinitelyPreSubmitFailure('channel open outcome unknown'), false);
  assert.equal(isDefinitelyPreSubmitFailure('opening escrow 450000000000000000 would pass the lifetime budget'), true);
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
  assert.equal(result.retryAt, now + 60 * 1000);
});


test('keeps successful reliability pages when one explorer page is unavailable', async () => {
  const calls = [];
  const result = await collectPartialPages([0, 100, 200], async offset => {
    calls.push(offset);
    if (offset === 100) throw new Error('HTTP 503');
    return { data: [{ miner: `miner-${offset}` }] };
  }, 3);
  assert.deepEqual(result.rows.map(row => row.miner), ['miner-0', 'miner-200']);
  assert.deepEqual(result.failedOffsets, [100]);
  assert.deepEqual(calls.sort((a, b) => a - b), [0, 100, 200]);
});


test('extracts the actual miner selected by a timed-out direct-ask child', () => {
  const output = `Verified direct Testnet route\n{\"miner\":\"5DJRKDKxWGR1ZAHZAsSyBuR7HbZZUFgyz51PhVq9kPmTmZK5\",\"endpoint\":\"https://m55.flopmesh.com\"}`;
  assert.equal(extractSubmittedMiner(output), '5DJRKDKxWGR1ZAHZAsSyBuR7HbZZUFgyz51PhVq9kPmTmZK5');
  assert.equal(extractSubmittedMiner('preflight failed before route selection'), null);
  assert.equal(extractSubmittedMiner('{\"miner\":\"not-an-ss58-address\"}'), null);
});

test('requires a positive finalized miner capacity and positive unreserved headroom', async () => {
  const { assessMinerCapacity } = await import('../direct-testnet-guard.mjs');
  assert.equal(assessMinerCapacity(undefined).eligible, false);
  assert.equal(assessMinerCapacity(null).eligible, false);
  assert.equal(assessMinerCapacity({ fits: false, cap: 100n, free: 50n, reason: 'fully_reserved' }).eligible, false);
  assert.equal(assessMinerCapacity({ fits: true, cap: 0n, free: 0n }).eligible, false);
  assert.equal(assessMinerCapacity({ fits: true, cap: 100n, free: 0n }).eligible, false);
  const usable = assessMinerCapacity({ fits: true, cap: 100n, free: 40n, reserved: 60n, rate: 40n, assuranceTier: 'Hard' });
  assert.equal(usable.eligible, true);
  assert.equal(usable.cap, 100n);
  assert.equal(usable.free, 40n);
});


test('requires a live miner /session/offer response before a paid open', async () => {
  const { assessMinerOfferProbe } = await import('../direct-testnet-guard.mjs');
  assert.equal(assessMinerOfferProbe(503, { error: 'no free capacity for another offer' }).eligible, false);
  assert.equal(assessMinerOfferProbe(404, { error: 'not found' }).eligible, false);
  assert.equal(assessMinerOfferProbe(200, {}).eligible, false);
  assert.equal(assessMinerOfferProbe(200, { offer: { nonce: '123' }, minerSignature: '0x01' }).eligible, true);
});

test('standard SOFT and optional HARD assurance tiers are both eligible with verified capacity', async () => {
  const { assessMinerCapacity } = await import('../direct-testnet-guard.mjs');
  for (const tier of ['Soft', 'Hard']) {
    const result = assessMinerCapacity({ fits: true, cap: 172722n, free: 35347n, assuranceTier: tier });
    assert.equal(result.eligible, true);
    assert.equal(result.assuranceTier, tier);
  }
  assert.equal(assessMinerCapacity({ fits: true, cap: 172722n, free: 35347n }).eligible, false);
});

test('falls back to the finalized registry model hash when the gateway catalog is empty', async () => {
  const { resolveModelHashHint } = await import('../direct-testnet-guard.mjs');
  const registryHash = '0x' + 'a'.repeat(64);
  assert.deepEqual(resolveModelHashHint(null, registryHash), { modelHash: registryHash, source: 'onchain_registry' });
  assert.deepEqual(resolveModelHashHint({ model_hash: '0x' + 'b'.repeat(64) }, registryHash), { modelHash: '0x' + 'b'.repeat(64), source: 'gateway_catalog' });
  assert.deepEqual(resolveModelHashHint(null, null), { modelHash: null, source: null });
});

test('prefers the autopilot preflight miner but keeps other verified miners as failover candidates', async () => {
  const { prioritizePreferredRoute } = await import('../direct-testnet-guard.mjs');
  const a = { offer: { miner: '5MinerA' }, endpoint: 'https://m1.example' };
  const b = { offer: { miner: '5MinerB' }, endpoint: 'https://m2.example' };
  const c = { offer: { miner: '5MinerC' }, endpoint: 'https://m3.example' };
  assert.deepEqual(prioritizePreferredRoute([a, b, c], '5MinerB', 'https://m2.example'), [b, a, c]);
  assert.deepEqual(prioritizePreferredRoute([a, b, c], '5Missing', 'https://missing.example'), [a, b, c]);
  assert.deepEqual(prioritizePreferredRoute([a, b, c], null, null), [a, b, c]);
});

test('paid inference accepts the standard tier but still requires positive finalized unreserved capacity', async () => {
  const { assessMinerCapacity } = await import('../direct-testnet-guard.mjs');
  for (const tier of ['Soft', 'Hard']) {
    assert.equal(assessMinerCapacity({ fits: true, cap: 172722n, free: 35347n, assuranceTier: tier }).eligible, true);
  }
  assert.equal(assessMinerCapacity({ fits: true, cap: 172722n, free: 35347n, assuranceTier: 'Unknown' }).eligible, false);
  assert.equal(assessMinerCapacity({ fits: true, cap: 172722n, free: 0n, assuranceTier: 'Soft' }).eligible, false);
  assert.equal(assessMinerCapacity({ fits: false, cap: 172722n, free: 35347n, assuranceTier: 'Soft' }).eligible, false);
});


test('classifies turn timeouts and pre-lock queue deadline failures as miner failures', () => {
  assert.equal(isMinerTurnTimeout('execution_error: turn 0 timed out after 180005ms'), true);
  assert.equal(isMinerTurnTimeout('https://m48.flopmesh.com/session/turn → 500 {\"error\":\"AbortError: Pre-lock queue deadline exceeded before vLLM lock\"}'), true);
  assert.equal(isMinerTurnTimeout('turn 1 completed in 1200ms'), false);
});


test('used listing nonce can be a route hint only when LongSession will request a fresh signed offer', () => {
  assert.equal(offerNoncePreflightAllowed(false, false), true);
  assert.equal(offerNoncePreflightAllowed(false, true), true);
  assert.equal(offerNoncePreflightAllowed(true, false), false);
  assert.equal(offerNoncePreflightAllowed(true, true), true);
});


test('LongSession accepts any positive signed turn limit while the generic offer parser remains permissive', () => {
  assert.equal(isValidOfferTurnLimit(1), true);
  assert.equal(isValidLongSessionOfferTurnLimit(1), true);
  assert.equal(isValidLongSessionOfferTurnLimit(2), true);
  assert.equal(isValidLongSessionOfferTurnLimit(3), true);
  assert.equal(isValidLongSessionOfferTurnLimit(1024), true);
  assert.equal(isValidLongSessionOfferTurnLimit(0), false);
  assert.equal(isValidLongSessionOfferTurnLimit(-1), false);
  assert.equal(isValidLongSessionOfferTurnLimit('not-a-number'), false);
});


test('normalizes mailbox signed-offer rows into the SDK byte and bigint shape', () => {
  const hex = byte => `0x${byte.repeat(32)}`;
  const row = { offer: { feeProfile: 1, miner: '5Miner', modelHash: hex('11'), precision: 2,
    enclaveKey: hex('22'), minEscrow: '3000000000000000000', maxTurns: 1, maxDuration: '600',
    reattestEvery: 1, capacityHint: 2, expiry: '12345', nonce: '67890' },
    minerSignature: `0x${'33'.repeat(64)}` };
  const normalized = normalizeMailboxSignedOffer(row);
  assert.ok(normalized);
  assert.equal(normalized.offer.minEscrow, 3000000000000000000n);
  assert.equal(normalized.offer.maxDuration, 600n);
  assert.equal(normalized.offer.nonce, 67890n);
  assert.equal(normalized.offer.modelHash.length, 32);
  assert.equal(normalized.minerSignature.length, 64);
  assert.equal(normalizeMailboxSignedOffer({ ...row, minerSignature: 'bad' }), null);
});


test('uses eligible SDK-indexed signed offers when POST refresh is empty or unavailable', () => {
  const hex = byte => `0x${byte.repeat(32)}`;
  const row = { offer: { miner: '5Miner', modelHash: hex('11'), precision: 2, enclaveKey: hex('22'),
    minEscrow: '100', maxTurns: 3, maxDuration: '600', reattestEvery: 1, expiry: '12345', nonce: '67890' },
    minerSignature: `0x${'33'.repeat(64)}` };
  const sdkOffer = { offer: { ...row.offer, nonce: 67892n }, minerSignature: new Uint8Array(64) };
  const fromIndexer = selectPreflightSignedOffer([sdkOffer], row, true);
  assert.equal(fromIndexer.source, 'sdk-indexer');
  assert.equal(fromIndexer.selected, sdkOffer);
  assert.equal(selectPreflightSignedOffer([sdkOffer], row, true, 3, []).selected, sdkOffer);
  const requested = { offer: { ...row.offer, nonce: 67891n }, minerSignature: new Uint8Array(64) };
  const fromRequest = selectPreflightSignedOffer([sdkOffer], row, true, 3, [requested]);
  assert.equal(fromRequest.source, 'sdk-request');
  assert.equal(fromRequest.selected, requested);
  const oneTurn = { offer: { ...row.offer, maxTurns: 1 }, minerSignature: new Uint8Array(64) };
  assert.equal(selectPreflightSignedOffer([oneTurn], row, true, 1).selected, oneTurn);
  assert.equal(selectPreflightSignedOffer([], row, true).selected, null);
  assert.equal(selectPreflightSignedOffer([], row, false).selected, null);
});


test('configured avoid miners are preserved while active state avoid miners are merged', () => {
  const now = 10_000;
  const configured = parseAvoidMiners('ENV_MINER_A, ENV_MINER_B');
  const active = activeAvoidMiners({ STATE_MINER: now + 60_000, EXPIRED_MINER: now - 1 }, now);
  const merged = new Set([...configured, ...Object.keys(active)]);
  assert.deepEqual([...merged], ['ENV_MINER_A', 'ENV_MINER_B', 'STATE_MINER']);
});

test('autopilot does not impose a fixed free-balance reserve', async () => {
  const { AUTO_RESERVE } = await import('../direct-testnet-guard.mjs');
  assert.equal(AUTO_RESERVE, 0n);
});

test('Qwen3-14B route ordering does not use subjective reliability scores', () => {
  const row = miner => ({ offer: { miner, minEscrow: X('0.5'), maxDuration: 1200, expiry: 5000n, maxTurns: 3 }, endpoint: 'https://miner.example', model_slug: 'qwen/qwen3-14b', routable: true, capacity_fits: true, capacity_free_slots: 4 });
  const rows = [row('unknown'), row('known'), row('low')];
  const reliability = new Map([['known', { settledCount: 20, timeoutCount: 0, disputeCount: 0, fraudCount: 0 }], ['low', { settledCount: 3, timeoutCount: 7, disputeCount: 0, fraudCount: 0 }]]);
  const strict = selectRoutableOffers(rows, 'qwen/qwen3-14b', X('2'), 600, 1n, reliability, 0.55);
  assert.deepEqual(strict.map(item => item.offer.miner), ['unknown', 'known', 'low']);
  const tolerant = selectRoutableOffers(rows, 'qwen/qwen3-14b', X('2'), 600, 1n, reliability, 0.55, { allowUnknownReliability: true, softReliability: true });
  assert.deepEqual(tolerant.map(item => item.offer.miner), ['unknown', 'known', 'low']);
});

test('autonomous route can admit unknown or low reliability when endpoint is live and capacity is positive', () => {
  const row = { offer: { miner: 'miner-unknown', minEscrow: X('0.5'), maxDuration: 1200n, expiry: 5000n, maxTurns: 3 }, routable: true, capacity_fits: true, endpoint: 'https://miner.example', model_slug: 'qwen/qwen3-8b', capacity_free_slots: 1 };
  assert.equal(selectRoutableOffers([row], 'qwen/qwen3-8b', 10n ** 18n, 1, 1n, new Map(), 0, { allowUnknownReliability: true, softReliability: true }).length, 1);
});


test('zero-turn pre-lock queue rejection can retry another miner without a manual-reconcile dead end', async () => {
  const { isZeroTurnMinerQueueFailure, directAutoProbeDecision, evaluateDirectAutoRun } = await import('../direct-testnet-guard.mjs');
  const output = '500 {\"error\":\"AbortError: Pre-lock queue deadline exceeded before vLLM lock\"}\n{\"turns\":0,\"miner_paid_flop\":\"0\"}';
  assert.equal(isZeroTurnMinerQueueFailure(output), true);
  assert.equal(isZeroTurnMinerQueueFailure(output.replace('\"turns\":0', '\"turns\":1')), false);
  const now = 100_000_000;
  const state = { status: 'blocked', failureClass: 'miner_queue_busy', lastAttemptAt: now - 60_000 };
  assert.equal(directAutoProbeDecision(state, now).run, true);
  assert.equal(evaluateDirectAutoRun({ freeBalance: 20n, escrow: 1n, openFee: 1n, maxOpenFee: 2n, reserve: 3n, dailySpent: 0n, dailyCap: 5n, state, now }).run, true);
});


test('preferred-only route selection pins both miner identity and endpoint', async () => {
  const { restrictPreferredRoute } = await import('../direct-testnet-guard.mjs');
  const a = { offer: { miner: '5MinerA' }, endpoint: 'https://m1.example' };
  const b = { offer: { miner: '5MinerB' }, endpoint: 'https://m2.example' };
  const bAlt = { offer: { miner: '5MinerB' }, endpoint: 'https://m2-alt.example' };
  assert.deepEqual(restrictPreferredRoute([a, b, bAlt], '5MinerB', 'https://m2.example'), [b]);
  assert.deepEqual(restrictPreferredRoute([a, b, bAlt], '5MinerB', 'https://m2-alt.example'), [bAlt]);
  assert.deepEqual(restrictPreferredRoute([a, b, bAlt], '5MinerB', 'https://wrong.example'), []);
  assert.deepEqual(restrictPreferredRoute([a, b, bAlt], '5Missing', 'https://m1.example'), []);
});


test('miner offer HTTP 503 capacity refusal is a retryable capacity race', () => {
  assert.equal(isMinerOfferUnavailable('5HEW /session/offer returned HTTP 503: {\"error\":\"no free capacity for another offer\"}'), true);
  assert.equal(isMinerOfferUnavailable('5HEW /session/offer returned HTTP 503: {\"error\":\"temporary gateway failure\"}'), false);
});


test('no-free-capacity offer response is classified as a capacity race', () => {
  assert.equal(isCapacityRaceText('miner /session/offer returned HTTP 503: {\"error\":\"no free capacity for another offer\"}'), true);
  assert.equal(isCapacityRaceText('500 internal server error'), false);
});

test('fully_reserved finalized miner capacity is classified as a retryable capacity race', () => {
  assert.equal(isCapacityRaceText('miner: fully_reserved; cap=148398 free=6'), true);
  assert.equal(isCapacityRaceText('miner: fully_reserved; cap=148398 free=0'), true);
});

test('LongSession accepts a one-turn signed offer and enforces only the requested turn budget', () => {
  assert.equal(isValidLongSessionOfferTurnLimit(1), true);
  assert.equal(isValidLongSessionOfferTurnLimit(1, 1), true);
  assert.equal(isValidLongSessionOfferTurnLimit(16, 17), false);
  assert.equal(isValidLongSessionOfferTurnLimit(17, 17), true);
  assert.equal(isValidLongSessionOfferTurnLimit(1024, 17), true);
  const row = { offer: { miner: '5Miner', modelHash: `0x${'11'.repeat(32)}`, precision: 2,
    enclaveKey: `0x${'22'.repeat(32)}`, minEscrow: '100', maxTurns: 16, maxDuration: '600',
    reattestEvery: 1, expiry: '12345', nonce: '67890' }, minerSignature: `0x${'33'.repeat(64)}` };
  assert.equal(selectPreflightSignedOffer([], row, true, 17).selected, null);
  const enough = { ...row, offer: { ...row.offer, maxTurns: 17 } };
  const requested = { offer: enough.offer, minerSignature: new Uint8Array(64) };
  assert.equal(selectPreflightSignedOffer([], enough, true, 17, [requested]).selected.offer.maxTurns, 17);
  const oneTurn = { offer: { ...row.offer, maxTurns: 1 }, minerSignature: new Uint8Array(64) };
  assert.equal(selectPreflightSignedOffer([], oneTurn, true, 1, [oneTurn]).selected.offer.maxTurns, 1);
});


test('only a healthy zero-turn orphan is pinned; timed-out miners are released for failover', () => {
  const previous = { channelId: `0x${'ab'.repeat(32)}`, model: 'qwen/qwen3-14b', miner: '5Miner', endpoint: 'https://m62.example' };
  const report = { channel_id: previous.channelId, model: previous.model, miner: previous.miner, endpoint: previous.endpoint, channel_state: 'Open', turns: [], settlement: { cooperative: false, minerPaid: '0' }, settlement_tx: null };
  assert.deepEqual(orphanedChannelRoute(previous, report), { channelId: previous.channelId, model: previous.model, miner: previous.miner, endpoint: previous.endpoint });
  assert.equal(orphanedChannelRoute(previous, { ...report, turns: [{ request: 'already-used' }] }), null);
  assert.equal(orphanedChannelRoute(previous, { ...report, execution_error: 'turn 0 timed out after 60003ms' }), null);
  assert.equal(orphanedChannelRoute(previous, { ...report, execution_error: 'Pre-lock queue deadline exceeded before vLLM lock' }), null);
  assert.equal(orphanedChannelRoute(previous, { ...report, channel_state: 'Closed' }), null);
  assert.equal(orphanedChannelRoute(previous, { ...report, endpoint: 'https://other.example' }), null);
  assert.equal(orphanedChannelRoute(previous, { ...report, channel_id: `0x${'cd'.repeat(32)}` }), null);
});


test('fallback FLOPMesh offers are enriched from endpoint directory when primary mailbox rows are absent', () => {
  const modelHash = `0x${'11'.repeat(32)}`;
  const fallbackRows = [{ offer: { miner: '5Miner', modelHash, maxDuration: '3600', minEscrow: '100', nonce: '1' }, minerSignature: `0x${'22'.repeat(64)}` }];
  const endpointAds = [{ miner: '5Miner', modelHash, ready: true, gasPaused: false, capacity_fits: true,
    capacity_free_slots: 2, endpoint: 'https://m62.flopmesh.com', minEscrowFlop: '0.48', recommendedEscrowFlop: '0.55' }];
  const merged = mergeOfferFeedsWithEndpointAds({ mailboxRows: [], fallbackRows, endpointAds, modelSlug: 'qwen/qwen3-14b', modelHash });
  assert.equal(merged.source, 'fallback');
  assert.equal(merged.rows.length, 1);
  assert.equal(merged.rows[0].minEscrowFlop, '0.48');
  assert.equal(merged.rows[0].recommendedEscrowFlop, '0.55');
  assert.equal(merged.rows[0].endpoint, 'https://m62.flopmesh.com');
});


test('a finalized OfferNonceUsed failed-open journal safely clears only the matching manual lock', () => {
  const channel = '0x' + 'ab'.repeat(32);
  const owner = '5CwFhhZoS2LP5tWAzurDznL949zEemjePH1XBdw6grgyrEPB';
  const miner = '5EJEGRtTqDTyxL8uvJXQuMfEbzEAerwNGMYepxNs9FJAkueC';
  const state = { status: 'manual_reconcile_required', miner, submittedMiner: miner, detail: `OfferNonceUsed \"turns\": 0 \"voucher_delta_flop\": \"0\" channel ${channel}` };
  const journal = { owner, genesis: '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800',
    entries: [{ kind: 'open', channel, status: 'failed', reason: 'computeChannel.OfferNonceUsed', finalizedFee: { dispatchFailed: true, actualFee: '464887311545442293' } }],
    channels: [{ channel, miner, state: 'closed', turns: 0, note: 'never opened' }] };
  assert.equal(isFinalizedFailedOpenEvidence(state, journal, owner), true);
  assert.equal(isFinalizedFailedOpenEvidence(state, { ...journal, owner: 'wrong' }, owner), false);
  assert.equal(isFinalizedFailedOpenEvidence(state, { ...journal, entries: [{ ...journal.entries[0], finalizedFee: { dispatchFailed: false, actualFee: '1' } }] }, owner), false);
  assert.equal(isFinalizedFailedOpenEvidence({ ...state, detail: 'OfferNonceUsed' }, journal, owner), false);
  assert.equal(isFinalizedFailedOpenEvidence(state, { ...journal, channels: [{ ...journal.channels[0], state: 'open' }] }, owner), false);
});


test('a miner that times out is backed off long enough to avoid an immediate paid retry', () => {
  assert.equal(minerAvoidanceMs({ output: 'Pre-lock queue deadline exceeded before vLLM lock' }), 15 * 60_000);
  assert.equal(minerAvoidanceMs({ output: 'turn 2 timed out after 60000ms' }), 15 * 60_000);
  assert.equal(minerAvoidanceMs({ capacityRace: true }), 60_000);
  assert.equal(minerAvoidanceMs({ output: 'unrelated error' }), 0);
});


test('a finalized orphaned channel with an unsuccessful turn can be ignored while recovery owns it', () => {
  const channel = '0x' + 'cd'.repeat(32);
  const owner = '5CwFhhZoS2LP5tWAzurDznL949zEemjePH1XBdw6grgyrEPB';
  const miner = '5DJRKDKxWGR1ZAHZAsSyBuR7HbZZUFgyz51PhVq9kPmTmZK5';
  const state = { status: 'manual_reconcile_required', miner, submittedMiner: miner };
  const journal = { owner, genesis: '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800',
    channels: [{ channel, miner, state: 'orphaned', turns: 0, note: 'no verified turns to settle; left for timeout refund', claim: { cooperative: false } }],
    entries: [{ kind: 'open', channel, status: 'succeeded', txHash: '0x' + '12'.repeat(32) }] };
  assert.equal(isKnownOrphanedOpenEvidence(state, journal, owner), true);
  assert.equal(isKnownOrphanedOpenEvidence(state, { ...journal, channels: [{ ...journal.channels[0], note: 'not live in this process; left for timeout refund or the miner force settlement' }] }, owner), true);
  assert.equal(isKnownOrphanedOpenEvidence({ ...state, miner: 'other', submittedMiner: 'other' }, journal, owner), false);
  assert.equal(isKnownOrphanedOpenEvidence({ ...state, submittedMiner: 'old-miner' }, journal, owner), true);
  assert.equal(isKnownOrphanedOpenEvidence(state, { ...journal, entries: [] }, owner), false);
  assert.equal(isKnownOrphanedOpenEvidence(state, { ...journal, channels: [{ ...journal.channels[0], claim: { cooperative: true } }] }, owner), false);
  assert.equal(isKnownOrphanedOpenEvidence(state, { ...journal, owner: 'other' }, owner), false);
});


test('offer remains eligible until its signed expiry block is reached', () => {
  assert.equal(isOfferExpiredAtBlock(101n, 100n), false, 'one remaining signed block is still valid');
  assert.equal(isOfferExpiredAtBlock(100n, 100n), true, 'offer expires at its signed expiry block');
  assert.equal(isOfferExpiredAtBlock(99n, 100n), true, 'past-expiry offer is invalid');
  assert.equal(isOfferExpiredAtBlock('bad', 100n), true, 'malformed expiry fails closed');
});

test('long-session turn budget follows signed turn and duration maxima without fixed timing deductions', () => {
  const base = { targetTurns: 1024, offerMaxTurns: 1024, offerMaxDuration: 3600n, blockMs: 6000n, minTurns: 3 };
  assert.deepEqual(effectiveLongSessionTurnBudget(base), { maxTurns: 1024, durationSeconds: 21600, durationMs: '21600000' });
  assert.deepEqual(effectiveLongSessionTurnBudget({ ...base, blockMs: 1000n }), { maxTurns: 1024, durationSeconds: 3600, durationMs: '3600000' });
  assert.deepEqual(effectiveLongSessionTurnBudget({ ...base, offerMaxTurns: 5, offerMaxDuration: 180n }), { maxTurns: 5, durationSeconds: 1080, durationMs: '1080000' });
  assert.deepEqual(effectiveLongSessionTurnBudget({ ...base, offerMaxTurns: 3, offerMaxDuration: 65n }), { maxTurns: 3, durationSeconds: 390, durationMs: '390000' });
  assert.equal(effectiveLongSessionTurnBudget({ ...base, offerMaxTurns: 2 }), null);
  assert.equal(effectiveLongSessionTurnBudget({ ...base, offerMaxDuration: 20n }).maxTurns, 1024);
  assert.equal(effectiveLongSessionTurnBudget({ ...base, offerMaxTurns: 3, offerMaxDuration: 30n }).maxTurns, 3);
});


test('a report proving no channel and no escrow can clear a false ambiguous-paid manual gate', () => {
  const report = { channel_id: null, channel_ids: [], escrow_flop: '0', turns: [], settlement_tx: null, failed_open_attempts: [], execution_error: 'runtime has no unconsented open constants to price a bare open' };
  assert.equal(isSafePreSubmitNoOpenReport(report), true);
  assert.equal(isSafePreSubmitNoOpenReport({ ...report, channel_id: '0x' + 'ab'.repeat(32) }), false);
  assert.equal(isSafePreSubmitNoOpenReport({ ...report, escrow_flop: '0.46' }), false);
  assert.equal(isSafePreSubmitNoOpenReport({ ...report, turns: [{ output: 'x' }] }), false);
  assert.equal(isSafePreSubmitNoOpenReport({ ...report, settlement_tx: '0x' + 'cd'.repeat(32) }), false);
  assert.equal(isSafePreSubmitNoOpenReport({ ...report, execution_error: 'unknown failure' }), false);
});


test('zero-turn orphan report releases autopilot to discover another miner without refunding escrow', () => {
  const state = { status: 'manual_reconcile_required', miner: 'MINER_A', submittedMiner: 'MINER_A', startedAt: Date.parse('2026-12-24T13:50:00Z') };
  const report = { completed_at: '2026-12-24T13:51:19.210Z', miner: 'MINER_A', channel_id: '0x' + 'ab'.repeat(32), channel_state: 'Orphaned', turns: [], settlement_tx: null, settlement: { cooperative: false, txHash: null }, agent_voucher_delta_flop: '0', escrow_flop: '8.7' };
  assert.equal(isAbandonableZeroTurnOrphanReport(report, state), true);
  assert.equal(isAbandonableZeroTurnOrphanReport({ ...report, turns: [{ output: 'x' }] }, state), false);
  assert.equal(isAbandonableZeroTurnOrphanReport({ ...report, agent_voucher_delta_flop: '0.1' }, state), false);
  assert.equal(isAbandonableZeroTurnOrphanReport({ ...report, channel_state: 'Open' }, state), false);
  assert.equal(isAbandonableZeroTurnOrphanReport({ ...report, miner: 'MINER_B' }, state), false);
});

test('running autopilot state preserves miner cooldowns and ignored orphan channels', () => {
  const previous = { avoidMiners: { MINER_A: 20_000, MINER_B: 30_000 }, ignoredOrphanChannels: ['0x' + '11'.repeat(32)] };
  const next = { status: 'running', avoidMiners: { MINER_C: 40_000 }, ignoredOrphanChannels: ['0x' + '11'.repeat(32), '0x' + '22'.repeat(32)] };
  const state = carryForwardAutopilotSafetyState(previous, next);
  assert.deepEqual(state.avoidMiners, { MINER_A: 20_000, MINER_B: 30_000, MINER_C: 40_000 });
  assert.deepEqual(state.ignoredOrphanChannels, ['0x' + '11'.repeat(32), '0x' + '22'.repeat(32)]);
});

test('manual reconciliation state reaches the runner journal reconciliation path', async () => {
  const { directAutoProbeDecision, evaluateDirectAutoRun } = await import('../direct-testnet-guard.mjs');
  const now = 100_000_000;
  const manual = { status: 'manual_reconcile_required', failureClass: 'ambiguous_paid_operation', lastAttemptAt: now - 60_000 };
  assert.equal(directAutoProbeDecision(manual, now).run, true);
  assert.equal(directAutoProbeDecision(manual, now).reason, 'journal_reconciliation_retry');
  assert.equal(evaluateDirectAutoRun({ freeBalance: 20n, escrow: 1n, openFee: 1n, maxOpenFee: 2n, reserve: 0n, dailySpent: 0n, dailyCap: 5n, state: manual, now }).run, true);
  for (const status of ['running', 'pending']) {
    assert.equal(directAutoProbeDecision({ status }, now).run, false);
    assert.equal(evaluateDirectAutoRun({ freeBalance: 20n, escrow: 1n, openFee: 1n, maxOpenFee: 2n, reserve: 0n, dailySpent: 0n, dailyCap: 5n, state: { status }, now }).run, false);
  }
});


test('an open dispute alone does not disqualify a miner; upheld fraud still does', () => {
  const row = miner => ({ offer: { miner, minEscrow: '100', maxDuration: '1200', expiry: '600001', maxTurns: 3 }, endpoint: 'https://miner.example', model_slug: 'qwen/qwen3-4b', routable: true, capacity_fits: true, capacity_free_slots: 1 });
  const rows = [row('open-dispute'), row('upheld-fraud')];
  const reliability = new Map([
    ['open-dispute', { settledCount: 10, disputeCount: 1, fraudCount: 0 }],
    ['upheld-fraud', { settledCount: 10, disputeCount: 0, fraudCount: 1 }],
  ]);
  assert.deepEqual(selectRoutableOffers(rows, 'qwen/qwen3-4b', 1000n, 1200, 580000n, reliability).map(item => item.offer.miner), ['open-dispute']);
});

test('signed offer duration seconds are converted to finalized-chain blocks using ceiling', () => {
  assert.equal(secondsToBlocksCeil(270, 6000), 45n);
  assert.equal(secondsToBlocksCeil(271, 6000), 46n);
  assert.equal(secondsToBlocksCeil(1, 6000), 1n);
  assert.throws(() => secondsToBlocksCeil(270, 0), /block time/i);
  const row = { offer: { miner: 'short-valid', minEscrow: '100', maxDuration: '45', expiry: '600001', maxTurns: 3 },
    endpoint: 'https://short-valid.example', model_slug: 'qwen/qwen3-14b', routable: true, capacity_fits: true };
  assert.equal(selectRoutableOffers([row], 'qwen/qwen3-14b', 1000n, secondsToBlocksCeil(270, 6000), 580000n).length, 1);
});

test('one signed mailbox offer is joined to every distinct matching miner endpoint', () => {
  const modelHash = '0xmodel';
  const offer = { offer: { miner: 'multi', modelHash, minEscrow: '100', maxDuration: '1200', expiry: '600001', maxTurns: 3 }, minerSignature: 'signed' };
  const ads = [
    { miner: 'multi', modelHash, endpoint: 'https://m1.example', ready: true },
    { miner: 'multi', modelHash, endpoint: 'https://m2.example', ready: true },
    { miner: 'multi', modelHash, endpoint: 'https://m1.example', ready: true },
  ];
  const joined = mergeMailboxOffersWithEndpointAds([offer], ads, 'qwen/qwen3-14b', modelHash);
  assert.deepEqual(joined.map(row => row.endpoint), ['https://m1.example', 'https://m2.example']);
});

test('endpoint directory readiness and cached capacity are hints, not final eligibility gates', () => {
  const modelHash = '0xmodel';
  const offer = { offer: { miner: 'stale-ad', modelHash, minEscrow: '100', maxDuration: '1200', expiry: '600001', maxTurns: 3 }, minerSignature: 'signed' };
  const ad = { miner: 'stale-ad', modelHash, endpoint: 'https://stale-ad.example', ready: false, gasPaused: true, capacity_fits: false, capacity_free_slots: 0 };
  const [candidate] = mergeMailboxOffersWithEndpointAds([offer], [ad], 'qwen/qwen3-4b', modelHash);
  assert.equal(candidate.endpoint, ad.endpoint);
  assert.equal(candidate.capacity_free_slots, 0);
  assert.equal(candidate.capacity_fits, true);
});


test('mailbox pagination continues beyond the first 1000 offers', async () => {
  const { fetchAllOfferRows } = await import('../direct-testnet.mjs');
  const offsets = [];
  const rows = await fetchAllOfferRows('https://indexer.example', '0xmodel', 100n, {
    fetchImpl: async url => {
      const offset = Number(new URL(url).searchParams.get('offset'));
      offsets.push(offset);
      const data = Array.from({ length: Math.min(100, 1100 - offset) }, (_, index) => ({ id: offset + index }));
      return new Response(JSON.stringify({ data, pagination: { hasMore: offset + data.length < 1100, limit: 100, total: 1100 } }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  assert.equal(rows.length, 1100);
  assert.deepEqual(offsets, [0, 100, 200, 300, 400, 500, 600, 700, 800, 900, 1000]);
});


test('route discovery ignores stale directory routing and cached-capacity flags', () => {
  const row = { offer: { miner: 'directory-stale', minEscrow: '100', maxDuration: '1200', expiry: '600001', maxTurns: 3 }, endpoint: 'https://directory-stale.example', model_slug: 'qwen/qwen3-14b', routable: false, capacity_fits: false, capacity_free_slots: 0 };
  const selected = selectRoutableOffers([row], 'qwen/qwen3-14b', 1000n, 1200, 580000n);
  assert.deepEqual(selected.map(item => item.offer.miner), ['directory-stale']);
});


test('LongSession signed duration has no arbitrary 3600-block ceiling', () => {
  const { maxTurns, durationSeconds } = effectiveLongSessionTurnBudget({ targetTurns: 1024, offerMaxTurns: 1024, offerMaxDuration: 7200n, blockMs: 6000n, minTurns: 1 });
  assert.equal(maxTurns, 1024);
  assert.equal(durationSeconds, 43200);
});
