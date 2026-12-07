import { createInterface } from 'node:readline';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady } from '@polkadot/util-crypto';
import { u8aToHex } from '@polkadot/util';

const ADDRESS = '5CwFhhZoS2LP5tWAzurDznL949zEemjePH1XBdw6grgyrEPB';
const BASE = 'https://api.flop.network/v1';
const KEY_FILE = '/root/.flop/devnet-gateway-key';
const MIN_WAIT = 60 * 1000;
const MAX_WAIT = 60 * 1000;

function hiddenInput(prompt) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) return reject(new Error('TTY required'));
    process.stdout.write(prompt);
    let value = '';
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    function cleanup() {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
      process.stdout.write('\n');
    }

    function onData(ch) {
      if (ch === '\u0003') {
        cleanup();
        reject(new Error('Interrupted'));
      } else if (ch === '\r' || ch === '\n') {
        cleanup();
        resolve(value.trim());
      } else if (ch === '\u007f' || ch === '\b') {
        value = value.slice(0, -1);
      } else {
        value += ch;
      }
    }
    stdin.on('data', onData);
  });
}

async function request(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(20000)
  });
  const body = await response.json().catch(() => ({}));
  return { status: response.status, body };
}

async function attempt(pair) {
  const challengeUrl =
    `${BASE}/enroll/wallet/challenge?address=${encodeURIComponent(ADDRESS)}`;

  const challenge = await request(challengeUrl);
  if (challenge.status !== 200 || !challenge.body.message) {
    throw new Error(`Challenge HTTP ${challenge.status}: ${JSON.stringify(challenge.body)}`);
  }

  const message = challenge.body.message;
  const signature = u8aToHex(pair.sign(new TextEncoder().encode(message)));

  const result = await request(`${BASE}/enroll/wallet`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ address: ADDRESS, message, signature })
  });

  if (result.status === 200 || result.status === 201) {
    if (!result.body.key) throw new Error('Success response without key; manual inspection required');

    mkdirSync('/root/.flop', { recursive: true, mode: 0o700 });
    writeFileSync(KEY_FILE, result.body.key + '\n', { mode: 0o600, flag: 'wx' });

    console.log('\nSUCCESS: gateway key issued and saved.');
    console.log('Model:', result.body.model);
    console.log('Remaining quota:', result.body.remaining_quota);
    console.log('Expires:', new Date(result.body.expires_at).toISOString());
    console.log('Key file:', KEY_FILE);
    return 'success';
  }

  const code = result.body.error || 'unknown_error';
  console.log(`HTTP ${result.status}: ${code} — ${result.body.message || ''}`);

  if (
    code === 'wallet_enrollment_cap_reached' ||
    code === 'wallet_enrollment_unavailable' ||
    result.status === 429 ||
    result.status >= 500
  ) return 'cap';
  throw new Error(`Stopped on non-cap response: ${JSON.stringify(result.body)}`);
}

async function main() {
  if (existsSync(KEY_FILE)) {
    throw new Error(`Key file already exists: ${KEY_FILE}. Refusing to overwrite.`);
  }

  await cryptoWaitReady();

  const mnemonic = await hiddenInput('Existing wallet mnemonic (hidden): ');
  const keyring = new Keyring({ type: 'sr25519', ss58Format: 42 });
  const pair = keyring.addFromMnemonic(mnemonic);

  if (pair.address !== ADDRESS) {
    throw new Error(`Wallet mismatch. Derived address: ${pair.address}`);
  }

  console.log('Wallet match confirmed:', pair.address);
  console.log('Polling started. First attempt is immediate.');

  while (true) {
    try {
      const outcome = await attempt(pair);
      if (outcome === 'success') return;
    } catch (error) {
      const transient =
        error.name === 'TimeoutError' ||
        error.name === 'AbortError' ||
        /timeout|aborted|fetch failed|ECONNRESET|ECONNREFUSED|EAI_AGAIN|network/i.test(error.message);

      if (!transient) {
        console.error('STOP:', error.message);
        return;
      }

      console.log('TRANSIENT NETWORK ERROR:', error.message);
      console.log('Retrying after 60 seconds.');
    }

    const wait = MIN_WAIT + Math.floor(Math.random() * (MAX_WAIT - MIN_WAIT));
    console.log(`Cap still active. Next attempt in ${Math.round(wait / 60000)} minutes.`);
    await sleep(wait);
  }
}

main().catch(error => {
  console.error('FATAL:', error.message);
  process.exitCode = 1;
});
