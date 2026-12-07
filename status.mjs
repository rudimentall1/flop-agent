import fs from 'node:fs';
import path from 'node:path';

const BASE = 'https://api.flop.network';
const KEY_FILE = '/root/.flop/devnet-gateway-key';
const TIMEOUT_MS = 15000;

async function getJson(url, headers = {}) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const body = await response.json().catch(() => null);
  return { status: response.status, body };
}

function safeScope(scope) {
  if (!scope || typeof scope !== 'object') return null;
  return {
    models: Array.isArray(scope.models) ? scope.models.map(m =>
      typeof m === 'string' ? m : (m.requested_slug ?? m.model ?? m.id ?? 'unidentified')
    ) : undefined,
    max_spend: scope.max_spend,
    rate_limit: scope.rate_limit,
    uses: scope.uses,
  };
}

async function main() {
  const report = { checked_at: new Date().toISOString(), network: 'FLOP Devnet', checks: {} };

  try {
    const health = await getJson(`${BASE}/health`);
    report.checks.gateway_health = {
      http: health.status,
      status: health.body?.status ?? health.body?.ok ?? 'unknown',
      connected: health.body?.connected ?? null,
      network_status: health.body?.network?.status ?? null,
      dependencies: health.body?.dependencies ?? null,
    };
  } catch (error) {
    report.checks.gateway_health = { error: error.message };
  }

  try {
    const models = await getJson(`${BASE}/v1/models`);
    report.checks.live_models = {
      http: models.status,
      total_count: models.body?.total_count ?? models.body?.data?.length ?? null,
      models: Array.isArray(models.body?.data) ? models.body.data.map(m => ({
        id: m.id,
        name: m.name,
        context_length: m.context_length,
        supported_parameters: m.supported_parameters,
        model_hash: m['x-flop']?.model_hash ?? null,
      })) : [],
    };
  } catch (error) {
    report.checks.live_models = { error: error.message };
  }

  if (!fs.existsSync(KEY_FILE)) {
    report.checks.credential = { status: 'missing', path: KEY_FILE };
  } else {
    const stat = fs.statSync(KEY_FILE);
    const mode = stat.mode & 0o777;
    const key = fs.readFileSync(KEY_FILE, 'utf8').trim();
    report.checks.credential_file = {
      status: key.startsWith('flop_') ? 'present' : 'unexpected_format',
      permissions: mode.toString(8).padStart(3, '0'),
      permissions_secure: mode === 0o600,
      length_valid: key.length >= 20,
    };

    if (key.startsWith('flop_') && mode === 0o600) {
      const auth = { Authorization: `Bearer ${key}` };
      try {
        const me = await getJson(`${BASE}/v1/keys/me`, auth);
        const b = me.body ?? {};
        report.checks.credential = {
          http: me.status,
          state: me.status === 200 ? 'active' :
            me.status === 401 ? 'invalid_expired_or_revoked' :
            me.status === 403 ? 'forbidden' : 'unverified',
          credential: b.credential,
          remaining_quota: b.remaining_quota,
          expires_at: b.expires_at,
          model_allowlist: Array.isArray(b.model_allowlist) ? b.model_allowlist : [],
          scope: safeScope(b.scope),
          error: me.status >= 400 ? (b.error ?? b.message ?? null) : undefined,
        };
      } catch (error) {
        report.checks.credential = { state: 'network_error', error: error.message };
      }

      try {
        const receipts = await getJson(`${BASE}/v1/keys/me/receipts`, auth);
        const rows = Array.isArray(receipts.body?.data) ? receipts.body.data : [];
        report.checks.recent_receipts = {
          http: receipts.status,
          count: rows.length,
          items: rows.slice(0, 10).map(r => ({
            request_id: r.request_id,
            model: r.model,
            state: r.state,
            reserved_spend: r.reserved_spend,
            settled_spend: r.settled_spend,
            channel_id: r.channel_id,
            response_status: r.response_status,
          })),
        };
      } catch (error) {
        report.checks.recent_receipts = { error: error.message };
      }
    } else {
      report.checks.credential = { state: 'not_checked', reason: 'credential format or file permissions failed' };
    }
  }

  const dir = '/opt/flop-agent/reports';
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filename = path.join(dir, `status-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(filename, JSON.stringify(report, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  console.log(JSON.stringify(report, null, 2));
  console.log(`Report saved: ${filename}`);

  const healthOk = report.checks.gateway_health?.http === 200;
  const keyOk = report.checks.credential?.http === 200;
  if (!healthOk || !keyOk) process.exitCode = 1;
}

main().catch(error => {
  console.error('FLOP status failed:', error.message);
  process.exitCode = 1;
});
