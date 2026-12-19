# FLOP Agent — Repair Checkpoint (2026-12-19)

## Production configuration repaired

The live autopilot drop-ins were reconciled after finding host-local overrides that silently defeated the repository policy. Effective settings after `systemctl daemon-reload`:

- Regular opening fee: 1.5 FLOP / multiplier 150 (single source: `route.conf`).
- Faucet keepalive: 2.0 FLOP / multiplier 200.
- Direct and autopilot escrow cap: 20 FLOP.
- Paid preflight one-test escrow cap: 20 FLOP.
- Rolling daily spend cap: 105 FLOP.
- Protected operating reserve: 3 FLOP.
- LongSession enabled; 120 route candidates configured.
- Effective `TimeoutStartSec`: 4 hours, above the direct-auto child timeout.
- Broad route mode preserved (`FLOP_MIN_RELIABILITY_SCORE=0`) while the reliability API is returning HTTP 503.

Removed conflicting host-local overrides that had set the regular opening fee to 25 FLOP, fee multiplier to 1,000,000,000, escrow limits to 100 FLOP and daily cap to 300 FLOP. Backups of all four edited drop-ins are saved alongside the originals with `.pre-budget-fix-20261219T103708Z` suffix.

## Test and repository state

- Production `/opt/flop-agent`: `node --check` passed for the core runtime modules; `npm test` 122/122 passed.
- Repository `/opt/flop-agent-gitwork`: the four CLI 0.12.3 pin commits were fast-forwarded to GitHub `main` (then at `621ad0e`).
- `test/deploy-config.test.mjs` now also checks that the paid-preflight one-test escrow cap equals both direct and autopilot escrow caps.
- The two previously missing tests and the deployment templates required by `deploy-config.test.mjs` are now present in production.

## Remaining blocker — expired channel, not a service outage

The autopilot state remains `manual_reconcile_required`. The unresolved channel is:

`0x774b185f5ede7146f06abcf534898064e8876a5be32ed4773f9b5cfd18931f08`

- Miner: `5EeojAPLT8CkFTq66EBEuUUwtW7MDT9hFLSzx1kC6aC9Tgtp`
- Endpoint: `https://m48.flopmesh.com`
- Model: `qwen/qwen3-14b`
- Result: zero turns, zero miner payment, zero Agent Voucher delta; `/session/turn` returned HTTP 500 `Pre-lock queue deadline exceeded before vLLM lock`.
- Latest observed recovery fee: approximately 1.35 FLOP. Recovery policy allowed 0.17 FLOP at the last check (25% of 0.68 FLOP escrow); after the two-hour expiry-age threshold its cap becomes 0.34 FLOP (50%). Both are below the observed fee.

The recovery timer remains active and will retry according to its existing policy. Do not claim the channel is closed or the agent is fully resumed until the explorer confirms closure and the autopilot state is reconciled. The current fail-closed state is intentionally retained until that happens.

## Safety boundaries preserved

- `recover-channel.mjs` unchanged (SHA-256: `d841c031aabcd3ee55c24916759afad4dbd6768ec0e95d4635cde89badd8a98d`).
- No edits to `flop-recover.service` or `flop-recover.timer`; no manual refund transaction.
- All five timers remain active: recover, faucet, watchdog, autopilot and monitor.
- No changes to unrelated services, nodes or bots. No additional inference transaction was launched during this repair.
