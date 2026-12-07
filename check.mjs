import { FlopClient } from '@flop-labs/client';

const client = new FlopClient({
  ...(process.env.FLOP_API_KEY ? { apiKey: process.env.FLOP_API_KEY } : {}),
});

try {
  const result = await client.listModels();
  const models = result?.data ?? [];
  console.log(JSON.stringify({
    status: 'connected',
    api: 'https://api.flop.network/v1',
    model_count: models.length,
    models: models.map(({ id, name, owned_by, context_length }) => ({ id, name, owned_by, context_length })),
    inference_test: process.env.FLOP_API_KEY ? 'not run by this preflight' : 'blocked: FLOP_API_KEY not configured',
  }, null, 2));
} catch (error) {
  console.error(JSON.stringify({ status: 'failed', name: error?.name, message: error?.message }, null, 2));
  process.exitCode = 1;
}
