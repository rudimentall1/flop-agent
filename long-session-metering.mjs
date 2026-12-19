import fs from 'node:fs';
import path from 'node:path';

const MODEL_CONFIGS = new Map([
  ['qwen/qwen3-14b', 'qwen3-14b.json'],
  ['qwen/qwen3-8b', 'qwen3-8b.json'],
  ['qwen/qwen3-4b', 'qwen3-4b.json'],
  ['qwen/qwen3-1.7b', 'qwen3-1.7b.json'],
]);

export function estimateWorstCaseTurnGn(arch, envelope, meteredReferenceGn, safetyFactor = 2n) {
  if (!Array.isArray(envelope?.messages) || envelope.messages.length === 0) {
    throw new Error('long-session turn requires non-empty text-only messages');
  }
  if (!Number.isSafeInteger(envelope.max_tokens) || envelope.max_tokens <= 0) {
    throw new Error('long-session max_tokens must be a positive safe integer');
  }
  if (typeof meteredReferenceGn !== 'function') throw new Error('meteredReferenceGn is required');
  if (typeof safetyFactor !== 'bigint' || safetyFactor < 1n) throw new Error('safetyFactor must be a positive bigint');

  const encoder = new TextEncoder();
  let promptBytes = 64;
  for (const message of envelope.messages) {
    if (!message || typeof message !== 'object' || message.role === 'developer') {
      throw new Error('long-session turns accept text-only messages without the developer role');
    }
    const content = message.content;
    if (typeof content === 'string') {
      promptBytes += encoder.encode(content).length;
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (!part || !['text', 'input_text'].includes(part.type) || typeof part.text !== 'string') {
          throw new Error('long-session turns are text-only; media content is not accepted');
        }
        promptBytes += encoder.encode(part.text).length;
      }
    } else {
      throw new Error('long-session turns are text-only; message content must be text');
    }
    // UTF-8 bytes bound common tokenizer output; this extra allowance covers role/template tokens.
    promptBytes += 64;
  }

  const measured = meteredReferenceGn(arch, BigInt(promptBytes), BigInt(envelope.max_tokens));
  if (typeof measured !== 'bigint' || measured <= 0n) throw new Error('model meter returned an invalid G_n bound');
  return measured * safetyFactor;
}

export async function loadVerifiedModelMeter({ model, modelHash, api, computeChannel, u8aToHex, configDir = '/opt/flop-agent/data/model-configs' }) {
  const filename = MODEL_CONFIGS.get(String(model).toLowerCase());
  if (!filename) throw new Error(`no pinned metering config for ${model}`);
  if (!api?.query?.modelRegistry?.modelArchHashes) throw new Error('on-chain model architecture hash storage is unavailable');
  const configPath = path.join(configDir, filename);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const parsed = computeChannel.parseModelConfig(config);
  const onChain = await api.query.modelRegistry.modelArchHashes(modelHash);
  if (!onChain?.isSome) throw new Error(`model ${model} has no finalized architecture hash`);
  const expectedHash = onChain.unwrap().toHex().toLowerCase();
  const actualHash = u8aToHex(computeChannel.archHash(parsed.arch)).toLowerCase();
  if (actualHash !== expectedHash) {
    throw new Error(`local metering config does not match the finalized model architecture hash for ${model}`);
  }
  return {
    arch: parsed.arch,
    archHash: actualHash,
    totalParams: parsed.totalParams,
    gnPerPromptToken: parsed.gnPerPromptToken,
    gnPerCompletionToken: parsed.gnPerCompletionToken,
  };
}

export function remainingSessionBudget(dailyCap, reportedMinerSpend, journalDebit) {
  for (const [name, value] of Object.entries({ dailyCap, reportedMinerSpend, journalDebit })) {
    if (typeof value !== 'bigint' || value < 0n) throw new Error(`${name} must be a non-negative bigint`);
  }
  const spendRemaining = dailyCap > reportedMinerSpend ? dailyCap - reportedMinerSpend : 0n;
  const journalRemaining = dailyCap > journalDebit ? dailyCap - journalDebit : 0n;
  return spendRemaining < journalRemaining ? spendRemaining : journalRemaining;
}


// The SDK subtracts its journal debit internally; pass it the absolute limit, not the pre-subtracted remainder.
export function budgetLimitForJournaledSdk(dailyCap, reportedMinerSpend, journalDebit) {
  return journalDebit + remainingSessionBudget(dailyCap, reportedMinerSpend, journalDebit);
}
