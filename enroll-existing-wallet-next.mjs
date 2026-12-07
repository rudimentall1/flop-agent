import fs from 'node:fs';
import { stdin, stdout } from 'node:process';
import { cryptoWaitReady, mnemonicValidate } from '@polkadot/util-crypto';
import { Keyring } from '@polkadot/keyring';
import { u8aToHex } from '@polkadot/util';

const address = '5CwFhhZoS2LP5tWAzurDznL949zEemjePH1XBdw6grgyrEPB';
const base = 'https://api.flop.network/v1';
const keyFile = '/root/.flop/devnet-gateway-key.next';

function hiddenInput(prompt) {
  return new Promise((resolve, reject) => {
    if (!stdin.isTTY || !stdin.setRawMode) {
      reject(new Error('Run directly in an interactive terminal.'));
      return;
    }

    stdout.write(prompt);
    let value = '';
    stdin.setEncoding('utf8');
    stdin.setRawMode(true);
    stdin.resume();

    const cleanup = () => {
      stdin.removeListener('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      stdout.write('\n');
    };

    const onData = chunk => {
      for (const c of chunk) {
        if (c === '\u0003') {
          cleanup();
          reject(new Error('Cancelled.'));
          return;
        }
        if (c === '\r' || c === '\n') {
          cleanup();
          resolve(value.trim());
          return;
        }
        if (c === '\u007f' || c === '\b') {
          value = value.slice(0, -1);
        } else {
          value += c;
        }
      }
    };

    stdin.on('data', onData);
  });
}

async function main() {
  if (fs.existsSync(keyFile)) {
    throw new Error('Gateway key file already exists. Refusing to overwrite.');
  }

  await cryptoWaitReady();

  const mnemonic = await hiddenInput('Mnemonic (input hidden): ');
  if (!mnemonicValidate(mnemonic)) {
    throw new Error('Invalid mnemonic.');
  }

  const keyring = new Keyring({ type: 'sr25519', ss58Format: 42 });
  const pair = keyring.addFromMnemonic(mnemonic);

  if (pair.address !== address) {
    throw new Error('Mnemonic does not match the target address.');
  }

  console.log('Wallet match: confirmed.');

  const challengeResponse = await fetch(
    `${base}/enroll/wallet/challenge?address=${encodeURIComponent(address)}`
  );
  const challenge = await challengeResponse.json();

  if (!challengeResponse.ok || !challenge.message || !challenge.expires_at) {
    throw new Error(`Challenge failed (${challengeResponse.status}): ${JSON.stringify(challenge)}`);
  }

  if (Date.now() >= challenge.expires_at) {
    throw new Error('Challenge already expired. Run again for a fresh one.');
  }

  const signature = u8aToHex(pair.sign(new TextEncoder().encode(challenge.message)));

  const enrollmentResponse = await fetch(`${base}/enroll/wallet`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      address,
      message: challenge.message,
      signature
    })
  });

  const result = await enrollmentResponse.json();

  if (!enrollmentResponse.ok || !result.key) {
    throw new Error(`Enrollment failed (${enrollmentResponse.status}): ${JSON.stringify(result)}`);
  }

  fs.mkdirSync('/root/.flop', { recursive: true, mode: 0o700 });
  fs.chmodSync('/root/.flop', 0o700);
  fs.writeFileSync(keyFile, result.key, { flag: 'wx', mode: 0o600 });
  fs.chmodSync(keyFile, 0o600);

  console.log('Enrollment: SUCCESS');
  console.log('Address:', address);
  console.log('Model:', result.model);
  console.log('Remaining quota:', result.remaining_quota);
  console.log('Expires at:', new Date(result.expires_at).toISOString());
  console.log('Gateway key saved: /root/.flop/devnet-gateway-key');
  console.log('Key permissions: 600');
  console.log('Secret values were not displayed.');
}

main().catch(error => {
  console.error('STOP:', error.message);
  process.exitCode = 1;
});
