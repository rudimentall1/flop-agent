import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const DROPIN = join(HERE, '..', 'deploy', 'systemd', 'dropin', 'flop-agent-autopilot.service.d');
const UNITS = join(HERE, '..', 'deploy', 'systemd', 'units');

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

test('keepalive fee cap must exceed the regular cap or the keepalive branch can never activate', () => {
  const feeWindow = readConf('fee-window.conf');
  const route = readConf('route.conf');
  const keepaliveCap = Number(envValue(feeWindow, 'FLOP_KEEPALIVE_MAX_OPEN_FEE'));
  const regularCap = Number(envValue(route, 'FLOP_MAX_OPEN_FEE'));
  assert.ok(Number.isFinite(keepaliveCap) && keepaliveCap > 0, 'FLOP_KEEPALIVE_MAX_OPEN_FEE set');
  assert.ok(keepaliveCap > regularCap,
    `keepalive cap ${keepaliveCap} must exceed regular cap ${regularCap}`);
});

test('daily cap must cover the faucet 100 FLOP rolling ceiling so grants are never stranded', () => {
  const feeWindow = readConf('fee-window.conf');
  const dailyCap = Number(envValue(feeWindow, 'FLOP_DAILY_CAP'));
  const escrowCap = Number(envValue(feeWindow, 'FLOP_AUTO_MAX_ESCROW'));
  assert.ok(Number.isFinite(dailyCap) && dailyCap >= 100,
    `FLOP_DAILY_CAP ${dailyCap} must cover the faucet agent ceiling of 100 FLOP / rolling 24 h`);
  assert.ok(Number.isFinite(escrowCap) && escrowCap <= dailyCap, 'escrow cap fits inside the daily cap');
});

// SDK >= 0.17 (first line exposing computeChannel.LongSession) ships in CLI >= 0.12.x.
function cliMajorMinor(dir) {
  const match = String(dir ?? '').match(/flop-cli\/(\d+)\.(\d+)/);
  return match ? [Number(match[1]), Number(match[2])] : null;
}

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
