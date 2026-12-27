import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const DROPIN = join(HERE, '..', 'deploy', 'systemd', 'dropin', 'flop-agent-autopilot.service.d');
const UNITS = join(HERE, '..', 'deploy', 'systemd', 'units');
const DIRECT_AUTO = readFileSync(join(HERE, '..', 'direct-auto.mjs'), 'utf8');
const AGENT = readFileSync(join(HERE, '..', 'agent.mjs'), 'utf8');
const LEGACY_FEE_WINDOW = readFileSync(join(HERE, '..', 'deploy', 'systemd', 'dropin', 'fee-window.conf'), 'utf8');
const LOOP_FEE_WINDOW = readFileSync(join(HERE, '..', 'deploy', 'systemd', 'dropin', 'flop-agent-autopilot-loop.service.d', 'fee-window.conf'), 'utf8');
const DIRECT_TESTNET = readFileSync(join(HERE, '..', 'direct-testnet.mjs'), 'utf8');
const LONG_SESSION_RUNNER = readFileSync(join(HERE, '..', 'long-session-runner.mjs'), 'utf8');
const PAID_GUARD = readFileSync(join(HERE, '..', 'paid-preflight-guard.mjs'), 'utf8');

function readConf(name) {
  return readFileSync(join(DROPIN, name), 'utf8');
}

function envValue(conf, key) {
  const match = conf.match(new RegExp(`^Environment=${key}=(.+)$`, 'm'));
  return match ? match[1].trim() : null;
}

function timeoutStartSec(conf) {
  const match = conf.match(/^TimeoutStartSec=(\d+)\s*$/m);
  return match ? Number(match[1]) : null;
}

// Mirrors direct-auto.mjs TIMEOUT_MS: max(25 min, 10x the 1200 s SLA) + fee-window wait.
function directAutoChildTimeoutSeconds({ feeWindowWaitSeconds = 0 } = {}) {
  const sessionWallTimeoutMultiplier = 10;
  const base = Math.max(25 * 60, 1200 * sessionWallTimeoutMultiplier); // 1200 s
  return base + feeWindowWaitSeconds;
}

test('systemd TimeoutStartSec must exceed the direct-auto child timeout (2026-12-18 open-channel incident)', () => {
  const feeWindow = readConf('fee-window.conf');
  const waitSeconds = Number(envValue(feeWindow, 'FLOP_FEE_WINDOW_WAIT_SECONDS') ?? '0');
  const childTimeout = directAutoChildTimeoutSeconds({ feeWindowWaitSeconds: waitSeconds });
  const systemdTimeout = timeoutStartSec(feeWindow);
  assert.ok(systemdTimeout !== null, 'fee-window.conf must set TimeoutStartSec');
  assert.ok(Number.isFinite(childTimeout) && childTimeout > 0, 'child timeout must be computable');
  // systemd kills the whole cgroup at TimeoutStartSec; it must stay strictly above the
  // direct-auto child timeout or an Open compute channel is left behind mid-session.
  assert.ok(systemdTimeout > childTimeout + 300,
    `TimeoutStartSec ${systemdTimeout}s must exceed child timeout ${childTimeout}s by at least 5 min`);
});

test('paid compute has no arbitrary fixed budget or fee caps', () => {
  const feeWindow = readConf('fee-window.conf');
  const route = readConf('route.conf');
  for (const key of ['FLOP_MAX_OPEN_FEE', 'FLOP_MAX_FEE_MULTIPLIER', 'FLOP_DAILY_CAP', 'FLOP_AUTO_MAX_ESCROW', 'FLOP_MAX_ESCROW', 'FLOP_MAX_TEST_ESCROW_FLOP', 'FLOP_AUTO_RESERVE']) {
    assert.equal(envValue(feeWindow, key), null, `${key} must not impose a fixed paid-compute cap`);
    assert.equal(envValue(route, key), null, `${key} must not impose a fixed paid-compute cap`);
  }
  assert.equal(envValue(feeWindow, 'FLOP_FEE_WINDOW_WAIT_SECONDS'), '0');
  assert.equal(envValue(route, 'FLOP_MIN_RELIABILITY_SCORE'), '0');
});

test('expensive Faucet keepalive fee escalation is disabled for paid compute', () => {
  const feeWindow = readConf('fee-window.conf');
  assert.equal(envValue(feeWindow, 'FLOP_KEEPALIVE_MAX_OPEN_FEE'), null,
    'paid inference must not raise its opening-fee cap merely to trigger a refill');
  assert.equal(envValue(feeWindow, 'FLOP_KEEPALIVE_MAX_FEE_MULTIPLIER'), null);
});

test('autopilot uses wallet balance and signed-offer minimum instead of arbitrary daily/escrow caps', () => {
  assert.match(DIRECT_AUTO, /const GENESIS = process.env.FLOP_TESTNET_GENESIS/);
  const feeWindow = readConf('fee-window.conf');
  const route = readConf('route.conf');
  assert.equal(envValue(feeWindow, 'FLOP_DAILY_CAP'), null);
  assert.equal(envValue(feeWindow, 'FLOP_AUTO_MAX_ESCROW'), null);
  assert.equal(envValue(feeWindow, 'FLOP_AUTO_RESERVE'), null);
  assert.match(DIRECT_AUTO, /FLOP_AUTO_MAX_ESCROW \?\? '340282366920938463463\.374607431768211455'/);
  assert.match(DIRECT_AUTO, /const RESERVE = parseFlopAmount\(process\.env\.FLOP_AUTO_RESERVE \?\? '0'\)/);
  assert.match(DIRECT_AUTO, /const escrow = minimumEscrow/);
  assert.equal(envValue(route, 'FLOP_TESTNET_READ_RPC'), 'https://testnet.flop.network');
  assert.equal(envValue(route, 'FLOP_TESTNET_WRITE_RPC'), 'wss://flop-testnet-rpc.publicnode.com');
  assert.equal(envValue(route, 'FLOP_TESTNET_WRITE_RPC_FALLBACKS'), 'wss://flop-testnet-rpc.rubynodes.io/');
  assert.equal(envValue(route, 'FLOP_AUTO_MODELS'), 'qwen/qwen3-14b');
});

test('opening fee and multiplier are bounded by actual free balance, not fixed 1.5 FLOP or 150x caps', () => {
  const route = readConf('route.conf');
  assert.equal(envValue(route, 'FLOP_MAX_OPEN_FEE'), null);
  assert.equal(envValue(route, 'FLOP_MAX_FEE_MULTIPLIER'), null);
  assert.match(DIRECT_TESTNET, /FLOP_MAX_FEE_MULTIPLIER \?\? '340282366920938463463\.374607431768211455'/);
  assert.match(PAID_GUARD, /FLOP_MIN_FREE_BUFFER_FLOP \?\? '0'/);
  assert.match(PAID_GUARD, /remaining free balance .* settlement fee reserve/);
});

// SDK >= 0.17 (first line exposing computeChannel.LongSession) ships in CLI >= 0.12.x.
function cliMajorMinor(dir) {
  const match = String(dir ?? '').match(/flop-cli\/(\d+)\.(\d+)/);
  return match ? [Number(match[1]), Number(match[2])] : null;
}

test('direct-auto allows the full configured route-search budget plus startup margin', () => {
  assert.match(DIRECT_AUTO, /const ROUTE_PROBE_TIMEOUT_MS = Math.max\(120_000, \(Number\(process\.env\.FLOP_ROUTE_BUDGET_SECONDS \?\? '120'\) \+ 30\) \* 1000\)/);
  assert.match(DIRECT_AUTO, /runNode\(\['agent\.mjs', 'direct-status', model\], ROUTE_PROBE_TIMEOUT_MS, routeEnv\)/);
  assert.match(DIRECT_AUTO, /FLOP_PREFERRED_MINER_ONLY: recoveryRoute \? '1' : '0'/);
  assert.match(DIRECT_AUTO, /FLOP_RECOVER_ORPHAN_CHANNEL_ID: recoveryRoute\?\.channelId \?\? ''/);
  assert.match(DIRECT_AUTO, /previousOrphanedRoute\(previous\)/);
  assert.match(DIRECT_AUTO, /recoveryRoute \? \{ channelId: recoveryRoute\.channelId, report: previous\.report, recoveryRoute: true \} : \{\}/);
  assert.match(DIRECT_AUTO, /formatFlopAmount\(affordableCap\)\], ROUTE_PROBE_TIMEOUT_MS, recoveryRoute \?/);
});

test('autopilot uses the protocol turn ceiling and lets the signed SLA determine LongSession length', () => {
  const feeWindow = readConf('fee-window.conf');
  const route = readConf('route.conf');
  assert.equal(envValue(feeWindow, 'FLOP_USE_LONG_SESSION'), '1');
  assert.equal(envValue(feeWindow, 'FLOP_LONG_SESSION_MAX_TURNS'), '1024');
  assert.equal(envValue(LEGACY_FEE_WINDOW, 'FLOP_LONG_SESSION_MAX_TURNS'), '1024');
  assert.equal(envValue(LOOP_FEE_WINDOW, 'FLOP_LONG_SESSION_MAX_TURNS'), null,
    'active autopilot loop must not impose a local turn cap; the signed miner SLA determines session length');
  assert.equal(envValue(LOOP_FEE_WINDOW, 'FLOP_LONG_SESSION_MAX_TOKENS'), '1024');
  assert.equal(envValue(feeWindow, 'FLOP_LONG_SESSION_MAX_TOKENS'), '512');
  assert.equal(envValue(feeWindow, 'FLOP_LONG_SESSION_TURN_TIMEOUT_SECONDS'), '90');
  assert.equal(envValue(LEGACY_FEE_WINDOW, 'FLOP_LONG_SESSION_TURN_TIMEOUT_SECONDS'), '90', 'legacy deployment copy must not restore the old 80-second abort');
  assert.equal(envValue(feeWindow, 'FLOP_LONG_SESSION_SETTLEMENT_BUFFER_SECONDS'), '120');
  assert.equal(envValue(feeWindow, 'FLOP_FEE_WINDOW_WAIT_SECONDS'), '0');
  assert.equal(envValue(route, 'FLOP_AUTO_MODELS'), 'qwen/qwen3-14b');
  assert.equal(envValue(feeWindow, 'FLOP_ROUTE_MAX_CANDIDATES'), '500');
  assert.equal(envValue(feeWindow, 'FLOP_ROUTE_BUDGET_SECONDS'), '600', 'give the only currently verified model enough time to search the live signed-offer pool');
  assert.doesNotMatch(LONG_SESSION_RUNNER, /LONG_SESSION_MAX_LOCK_BLOCKS|windowSeconds > maxLockSeconds/,
    'signed SLA duration must not be constrained by a local 3600-block ceiling');
  assert.match(DIRECT_TESTNET, /LONG_SESSION_MAX_TURNS > 1024/);
  assert.match(LONG_SESSION_RUNNER, /maxTurns > 1024/);
  assert.match(DIRECT_TESTNET, /const MIN_LONG_SESSION_TURNS = process\.env\.FLOP_USE_LONG_SESSION === '1' \? 13 : 1/);
  assert.match(DIRECT_TESTNET, /const requiredOfferDurationSeconds = MAX_DURATION_SECONDS/);
  assert.match(DIRECT_TESTNET, /effectiveLongSessionTurnBudget/);
  assert.match(DIRECT_TESTNET, /maxTurns: state.effectiveMaxTurns \?\? LONG_SESSION_MAX_TURNS/);
  assert.match(DIRECT_TESTNET, /agent_voucher_instrument: 'Agent'/);
  assert.match(DIRECT_TESTNET, /miner_voucher_instruments_not_included: \['MinerInferenceFee', 'MinerBlockReward'\]/);
  const longSession = readFileSync(join(HERE, '..', 'long-session-runner.mjs'), 'utf8');
  assert.match(longSession, /agent_voucher_instrument: 'Agent'/);
  assert.match(longSession, /miner_voucher_instruments_not_included: \['MinerInferenceFee', 'MinerBlockReward'\]/);
  assert.match(DIRECT_TESTNET, /const MAX_DURATION_SECONDS = 600/);
  assert.match(DIRECT_TESTNET, /maxDurationSeconds: requiredOfferDurationSeconds/,
    'SDK offer filtering must use the same LongSession minimum duration');
  assert.match(DIRECT_TESTNET, /new URL\('\/api\/endpoint-ads', ENDPOINT_DIRECTORY\)/,
    'endpoint directory must be queried even when the primary mailbox is unavailable');
  assert.match(DIRECT_TESTNET, /mergeOfferFeedsWithEndpointAds\(\{ fallbackRows, endpointAds, modelSlug: model, modelHash: modelHashHint \}\)/,
    'fallback FLOPMesh offers must be enriched with catalog escrow and live endpoint data');
  assert.doesNotMatch(DIRECT_TESTNET, /LONG_SESSION_MAX_LOCK_BLOCKS|maxLongSessionDurationBlocks/,
    'preflight must accept any signed duration that covers the requested execution');
  assert.match(DIRECT_AUTO, /FLOP_PREFERRED_MINER_ONLY: recoveryRoute \? '1' : '0'/,
    'preflight miner is preferred but other verified miners must remain eligible');
});

test('LongSession (fee-window.conf) requires a CLI pin >= 0.12 in route.conf', () => {
  const feeWindow = readConf('fee-window.conf');
  const route = readConf('route.conf');
  if (envValue(feeWindow, 'FLOP_USE_LONG_SESSION') !== '1') return;
  const version = cliMajorMinor(envValue(route, 'FLOP_CLI_DIR'));
  assert.ok(version !== null, 'route.conf must pin FLOP_CLI_DIR');
  assert.ok(version[0] > 0 || version[1] >= 12,
    `FLOP_CLI_DIR ${envValue(route, 'FLOP_CLI_DIR')} predates computeChannel.LongSession (SDK >= 0.17, CLI >= 0.12)`);
});

test('every unit and drop-in pins the same FLOP_CLI_DIR as route.conf (no cross-module CLI drift)', () => {
  const route = readConf('route.conf');
  const canonical = envValue(route, 'FLOP_CLI_DIR');
  assert.ok(canonical !== null, 'route.conf pins FLOP_CLI_DIR');
  const recoverService = readFileSync(join(UNITS, 'flop-recover.service'), 'utf8');
  const match = recoverService.match(/^Environment=FLOP_CLI_DIR=(.+)$/m);
  assert.ok(match, 'flop-recover.service pins FLOP_CLI_DIR');
  assert.equal(match[1].trim(), canonical,
    `flop-recover.service uses ${match[1].trim()} while route.conf uses ${canonical}; ` +
    'recovery must run the same CLI as the autopilot or escrow refunds fail on live runtimes');
});

test('paid preflight escrow ceiling uses the protocol balance type, not a 20-FLOP pilot cap', () => {
  assert.match(DIRECT_TESTNET, /FLOP_MAX_ESCROW \?\? '340282366920938463463\.374607431768211455'/);
  assert.match(DIRECT_AUTO, /FLOP_AUTO_MAX_ESCROW \?\? '340282366920938463463\.374607431768211455'/);
  assert.match(PAID_GUARD, /FLOP_MAX_TEST_ESCROW_FLOP \?\? '340282366920938463463\.374607431768211455'/);
});


test('autopilot lock contention is a clean skipped run, not a failed service', () => {
  const lock = readConf('runtime-and-lock.conf');
  assert.match(lock, /^SuccessExitStatus=75$/m);
  assert.match(lock, /flock -n -E 75 \/run\/lock\/flop-agent-autopilot\.lock/);
});

test('urgent channel recovery may pay up to the configured 1.5 FLOP timeout fee', () => {
  const recoveryDropin = readFileSync(join(HERE, '..', 'deploy', 'systemd', 'dropin', 'flop-recover.service.d', 'fee-cap.conf'), 'utf8');
  const recoveryUnit = readFileSync(join(UNITS, 'flop-recover.service'), 'utf8');
  assert.equal(envValue(recoveryDropin, 'FLOP_RECOVER_MAX_FEE'), '1.5');
  assert.match(recoveryUnit, /FLOP_RECOVER_MAX_FEE=1\.5/);
  assert.match(recoveryUnit, /flock -n -E 75/);
});

test('direct-status paid preflight passes the reconciled catalog minimum under the expected field name', () => {
  assert.match(DIRECT_TESTNET, /escrow:\s*resolvePreflightGuardEscrow\(\{\s*requiredMinEscrow:\s*state\.requiredMinEscrow\s*\}\),\s*catalogMinEscrowFlop:\s*state\.catalogMinEscrowFlop,\s*signedMinEscrow:\s*state\.signedMinEscrow/);
});


test('direct-status always exits after read-only preflight, including preflight errors', () => {
  assert.match(AGENT, /if \(command === 'direct-status'\) \{[\s\S]*?try \{[\s\S]*?runDirectTestnetCli\(\['preflight'[\s\S]*?catch \(error\)[\s\S]*?process\.exitCode = 1;[\s\S]*?process\.stdout\.write\('', resolve\)[\s\S]*?process\.exit\(process\.exitCode \?\? 0\);/);
});


test('read-only preflight balance telemetry uses the signed minimum, not the unbounded search ceiling', () => {
  assert.match(DIRECT_TESTNET, /const balanceCheckEscrow = readOnly \? escrowFloor\.requiredRaw : escrowCap/);
  assert.match(DIRECT_TESTNET, /hasSufficientSessionBalance\(free, balanceCheckEscrow, balanceFee\)/);
});


test('autopilot running transition preserves prior safety state instead of dropping cooldowns', () => {
  assert.match(DIRECT_AUTO, /carryForwardAutopilotSafetyState\(previous, \{/);
});


test('LongSession preflight fetches an SDK-consumable signed offer before opening', () => {
  assert.match(DIRECT_TESTNET, /sdk_request_offer_start/);
  assert.match(DIRECT_TESTNET, /const longSessionRuntime = await createLongSessionRuntime\(\{/);
  assert.match(DIRECT_TESTNET, /requestedOffers = await longSessionRuntime\.requestOffer\(\)/);
  assert.match(DIRECT_TESTNET, /no fresh SDK-signed offer.*refusing a bare open/);
});


test('LongSession open is pinned to the exact fresh POST /session/offer payload', () => {
  assert.match(LONG_SESSION_RUNNER, /state\.selectedOfferSource === 'sdk-request'/);
  assert.match(LONG_SESSION_RUNNER, /runtime\.offers = async \(\) => \[\]/);
  assert.match(LONG_SESSION_RUNNER, /runtime\.requestOffer = async \(\) => \[state\.selectedOffer\]/);
});
