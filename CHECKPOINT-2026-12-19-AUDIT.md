# FLOP Agent — External Audit Checkpoint (2026-12-19)

## Scope

Read-only audit of `https://github.com/rudimentall1/flop-agent` against the live Flop
Testnet documentation (docs.flop.network, flop.network/llms.txt, faucet.flop.network/limits)
and the repository's own checkpoint history. No production host was touched by this audit;
all changes land in this branch only.

## Verified findings (root causes of "agent does not run / no faucet / no vouchers")

1. **systemd vs in-code timeout mismatch (primary).** `direct-auto.mjs` keeps its child
   alive for `max(25 min, 10 × 1200 s SLA) + fee-window wait` (~207 min with a 420 s
   window) so the SDK can run its own on-chain timeout/refund path. The committed
   `fee-window.conf` still set `TimeoutStartSec=2400` (40 min): systemd killed the whole
   cgroup mid-session, leaving an Open compute channel (the 2026-12-18 incident), freezing
   the autopilot in `manual_reconcile_required`, stopping settled spend, which stalled the
   faucet rolling refill (`minimumRefillSpendFlop: 0.425`, `rolloverRequiresSpend: true`)
   and stopped voucher accrual.
2. **Drop-in override conflict.** Both `fee-window.conf` and `route.conf` set
   `FLOP_MAX_OPEN_FEE` / `FLOP_MAX_FEE_MULTIPLIER`. Alphabetical drop-in loading made
   `fee-window.conf` win (0.7 FLOP / 65x), silently reverting the intended 1.5 FLOP / 150x
   route policy. With observed fee spikes to ~1.3 FLOP the autopilot refused to open
   channels (or kept waiting) — the exact "commission spike blocks the agent" symptom.
3. **Dead keepalive branch.** `route.conf` also set
   `FLOP_KEEPALIVE_MAX_OPEN_FEE=1.0` (< regular 1.5), and `direct-auto.mjs` only raises
   caps when `KEEPALIVE_MAX_OPEN_FEE > MAX_OPEN_FEE` — so the keepalive path could never
   activate; a wallet stuck between grants with a high fee window could not unstick itself.
4. **Under-configured earning ceiling in the committed templates.** Daily cap 40 FLOP
   while the faucet supplies up to 100 FLOP per rolling 24 h; LongSession and the widened
   route candidate budget existed in production but not in the committed configs.

## Fixes on this branch

- `fee-window.conf`: `TimeoutStartSec=13200` (strictly above the child timeout), fee caps
  removed (ownership moved to `route.conf`), keepalive 2.0 FLOP / 200x (above regular),
  `FLOP_DAILY_CAP=105`, `FLOP_USE_LONG_SESSION=1`, `FLOP_ROUTE_MAX_CANDIDATES=120`,
  `FLOP_ROUTE_BUDGET_SECONDS=600`.
- `route.conf`: single source of truth for fee caps — 1.5 FLOP / 150x, covering observed
  ~1.3 FLOP spikes; keepalive lines removed.
- `test/deploy-config.test.mjs`: four regression tests pinning (a) systemd timeout >
  child timeout, (b) fee-cap ownership, (c) keepalive > regular caps, (d) daily cap ≥
  faucet ceiling. Full suite: 117/117 pass.
- `deploy/systemd/README.md`: documented the alignment and ownership rules.

## Production application checklist (host-local, not in this repo)

1. `cd /opt/flop-agent-gitwork && git fetch && git checkout fix/autopilot-timeout-and-fee-caps`
2. Copy the two drop-in files to `/etc/systemd/system/flop-agent-autopilot.service.d/`
   (or reconcile with the host-local `zzzz-reliable-agent.conf` — remove its duplicate
   fee-cap lines so `route.conf` governs).
3. `systemctl daemon-reload && systemctl restart flop-agent-autopilot.timer`
4. Reconcile any leftover Open channel via `flop-recover.timer` before expecting new runs.
5. Verify a settled session + positive Agent Voucher delta before counting any reward.

## Reminders preserved from previous checkpoints

- Do not commit wallet material, environment files, runtime reports/state, or host-local
  systemd configuration.
- Reward accounting counts only finalized cooperative settlements with an independently
  measured positive Agent Voucher delta.
- Keep the 3 FLOP reserve; no unverified recovery actions.
