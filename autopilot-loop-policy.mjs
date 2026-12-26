const SUCCESS_DELAY_MS = 2_000;
const CLEAN_RETRY_MS = 15_000;
const UNKNOWN_RETRY_MS = 30_000;
const RECONCILE_RETRY_MS = CLEAN_RETRY_MS;

export function nextAutopilotDelayMs(state, now = Date.now()) {
  const status = String(state?.status ?? '').toLowerCase();

  if (status === 'success' || status === 'settled_and_voucher_credited') {
    return SUCCESS_DELAY_MS;
  }

  if (status === 'manual_reconcile_required' || status === 'running' || status === 'pending') {
    return RECONCILE_RETRY_MS;
  }

  if (status === 'blocked' || status === 'waiting') {
    if (state?.retryAt) {
      const retryAt = Date.parse(state.retryAt);
      if (Number.isFinite(retryAt)) {
        const remaining = retryAt - now;
        return remaining > 0 ? remaining : CLEAN_RETRY_MS;
      }
    }
    return CLEAN_RETRY_MS;
  }

  return UNKNOWN_RETRY_MS;
}
