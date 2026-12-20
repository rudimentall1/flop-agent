import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const DROPIN = join(HERE, '..', 'deploy', 'systemd', 'dropin', 'flop-agent-autopilot.service.d');
const UNITS = join(HERE, '..', 'deploy', 'systemd', 'units');
const DIRECT_AUTO = readFileSync(join(HERE, '..', 'direct-auto.mjs'), 'utf8');
const DIRECT_TESTNET = readFileSync(join(HERE, '..', 'direct-testnet.mjs'), 'utf8');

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

test('fee caps live only in route.conf; fee-window.conf must not override them', () => {
  const feeWindow = readConf('fee-window.conf');
  for (const key of ['FLOP_MAX_OPEN_FEE', 'FLOP_MAX_FEE_MULTIPLIER']) {
    assert.equal(envValue(feeWindow, key), null,
      `fee-window.conf must not set ${key} (systemd drop-ins load alphabetically and would override route.conf)`);
  }
  const route = readConf('route.conf');
  assert.ok(envValue(route, 'FLOP_MAX_OPEN_FEE') !== null, 'route.conf sets FLOP_MAX_OPEN_FEE');
  assert.ok(envValue(route, 'FLOP_MAX_FEE_MULTIPLIER') !== null, 'route.conf sets FLOP_MAX_FEE_MULTIPLIER');
});

test('expensive Faucet keepalive fee escalation is disabled for paid compute', () => {
  const feeWindow = readConf('fee-window.conf');
  assert.equal(envValue(feeWindow, 'FLOP_KEEPALIVE_MAX_OPEN_FEE'), null,
    'paid inference must not raise its opening-fee cap merely to trigger a refill');
  assert.equal(envValue(feeWindow, 'FLOP_KEEPALIVE_MAX_FEE_MULTIPLIER'), null);
});

test('daily spend and escrow caps remain a bounded pilot budget independent of Faucet grant ceiling', () => {
  const feeWindow = readConf('fee-window.conf');
  const dailyCap = Number(envValue(feeWindow, 'FLOP_DAILY_CAP'));
  const escrowCap = Number(envValue(feeWindow, 'FLOP_AUTO_MAX_ESCROW'));
  assert.ok(Number.isFinite(dailyCap) && dailyCap > 0 && dailyCap <= 40,
    `FLOP_DAILY_CAP ${dailyCap} must remain at or below the 40 FLOP LongSession daily ceiling`);
  assert.ok(Number.isFinite(escrowCap) && escrowCap > 0 && escrowCap <= 20,
    `FLOP_AUTO_MAX_ESCROW ${escrowCap} must remain at or below the 20 FLOP per-session ceiling`);
  assert.ok(escrowCap <= dailyCap, 'one session escrow cap fits inside the daily pilot budget');
  assert.equal(envValue(feeWindow, 'FLOP_AUTO_RESERVE'), '3', 'protected 3 FLOP operating reserve remains enabled');
});

test('opening fee limits stay economical relative to a low-escrow pilot session', () => {
  const route = readConf('route.conf');
  assert.ok(Number(envValue(route, 'FLOP_MAX_OPEN_FEE')) <= 1.5);
  assert.ok(Number(envValue(route, 'FLOP_MAX_FEE_MULTIPLIER')) <= 150);
  assert.equal(envValue(route, 'FLOP_AUTO_MODELS'), 'qwen/qwen3-14b');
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

test('autopilot runs the bounded 17-turn growing-context LongSession and keeps miner failover enabled', () => {
  const feeWindow = readConf('fee-window.conf');
  assert.equal(envValue(feeWindow, 'FLOP_USE_LONG_SESSION'), '1');
  assert.equal(envValue(feeWindow, 'FLOP_LONG_SESSION_MAX_TURNS'), '17');
  assert.equal(envValue(feeWindow, 'FLOP_LONG_SESSION_MAX_TOKENS'), '512');
  assert.equal(envValue(feeWindow, 'FLOP_LONG_SESSION_TURN_TIMEOUT_SECONDS'), '60');
  assert.ok(17 * 60 <= 1020, 'signed offer window covers all 17 turns at the configured 60-second timeout');
  assert.match(DIRECT_TESTNET, /LONG_SESSION_MAX_TURNS \* LONG_SESSION_TURN_TIMEOUT_SECONDS > 1020/);
  assert.match(DIRECT_TESTNET, /FLOP_USE_LONG_SESSION === '1' \? 1020 : MAX_DURATION_SECONDS/);
  assert.match(DIRECT_TESTNET, /FLOP_USE_LONG_SESSION === '1' \? 1020 : MAX_DURATION_SECONDS/,
    'preflight requires a 1020-second signed-offer window for the 17-turn execution budget');
  assert.match(DIRECT_TESTNET, /maxDurationSeconds: requiredOfferDurationSeconds/,
    'SDK offer filtering must use the same LongSession minimum duration');
  assert.match(DIRECT_TESTNET, /new URL\('\/api\/endpoint-ads', ENDPOINT_DIRECTORY\)/,
    'endpoint directory must be queried even when the primary mailbox is unavailable');
  assert.match(DIRECT_TESTNET, /mergeOfferFeedsWithEndpointAds\(\{ fallbackRows, endpointAds, modelSlug: model, modelHash: modelHashHint \}\)/,
    'fallback FLOPMesh offers must be enriched with catalog escrow and live endpoint data');
  assert.match(DIRECT_TESTNET, /const LONG_SESSION_MAX_LOCK_SECONDS = 3600/ ,
    'LongSession accepts the currently advertised 3600-block signed offer ceiling');
  assert.match(DIRECT_TESTNET, /offer\.maxDuration <= maxLongSessionDurationBlocks/,
    'preflight must reject signed offers longer than the 3600-second maximum lock');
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

test('paid preflight test escrow cap matches the direct and autopilot session caps', () => {
  const feeWindow = readConf('fee-window.conf');
  const testEscrow = Number(envValue(feeWindow, 'FLOP_MAX_TEST_ESCROW_FLOP'));
  const directEscrow = Number(envValue(feeWindow, 'FLOP_MAX_ESCROW'));
  const autoEscrow = Number(envValue(feeWindow, 'FLOP_AUTO_MAX_ESCROW'));
  assert.ok(Number.isFinite(testEscrow) && testEscrow > 0, 'FLOP_MAX_TEST_ESCROW_FLOP must be configured');
  assert.equal(testEscrow, directEscrow, 'one-test paid preflight cap must match the direct escrow cap');
  assert.equal(testEscrow, autoEscrow, 'one-test paid preflight cap must match the autopilot escrow cap');
});