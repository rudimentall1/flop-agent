import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { cryptoWaitReady, mnemonicValidate } from '@polkadot/util-crypto';
import { Keyring } from '@polkadot/keyring';

const expected = '5CwFhhZoS2LP5tWAzurDznL949zEemjePH1XBdw6grgyrEPB';

await cryptoWaitReady();

const rl = readline.createInterface({ input, output });
rl.stdoutMuted = true;
rl._writeToOutput = function () {
  if (!this.stdoutMuted) output.write.apply(output, arguments);
};

try {
  const mnemonic = (await rl.question('Enter wallet mnemonic (hidden): ')).trim();
  if (!mnemonicValidate(mnemonic)) {
    throw new Error('Mnemonic validation failed');
  }

  const keyring = new Keyring({ type: 'sr25519', ss58Format: 42 });
  const pair = keyring.addFromMnemonic(mnemonic);

  console.log('Derived address:', pair.address);
  console.log('Matches target:', pair.address === expected);

  if (pair.address !== expected) process.exitCode = 2;
} catch (e) {
  console.error('Verification failed:', e.message);
} finally {
  rl.close();
}
