# FLOP Agent — Production Checkpoint (2026-12-19)

## Scope and safety
- Production runtime: `/opt/flop-agent`; Git working copy: `/opt/flop-agent-gitwork`.
- Keep all work isolated to this project. Do not disturb other nodes, bots, scripts, or services.
- Do not restart the four intentionally stopped continuous low-value refund processes. Do not modify `recover-channel.mjs` or the recovery service/timer without a separate explicit request.
- Preserve the 3 FLOP reserve. No refund transactions or unverified recovery actions.

## Code and verification
- Synced the current production source into the Git working copy, including direct autopilot, testnet guards, LongSession runner/metering, adaptive temperature, miner pool/preflight, and associated tests.
- Production verification on 2026-12-19: `npm test` **111 passed, 0 failed**; `node --check` passed for the six runtime/test modules checked during the deployment pass.
- Latest autopilot service configuration is recorded in `/etc/systemd/system/flop-agent-autopilot.service.d/zzzz-reliable-agent.conf` (host-local, intentionally not committed): open-fee cap 1.5 FLOP, fee multiplier cap 150, reserve 3 FLOP, max escrow 100 FLOP, daily cap 300 FLOP, LongSession enabled, route candidate cap 120.

## Timer/service state at last production inspection (2026-12-19)
- `flop-agent-autopilot.timer`: active.
- `flop-faucet.timer`: active.
- `flop-recover.timer`: active; left unchanged.
- `flop-agent-autopilot.service`: running/activating from 07:00:09 UTC at the last state read; a `direct-ask` child was executing Qwen3-14B against miner `5EeojAPLT8CkFTq66EBEuUUwtW7MDT9hFLSzx1kC6aC9Tgtp` at `https://m48.flopmesh.com`.
- Selected escrow: 81.216466684532843892 FLOP; estimated open fee: 1.092056286485090783 FLOP; pre-run free balance: 85.358522971017934675 FLOP.
- At the last read, `sessionId` and `openTx` were not yet recorded. No settlement receipt or positive Agent Voucher delta had been verified. This is an in-progress attempt, **not an earning result**. Recheck runtime state before taking further action.

## Reward accounting
- Count rewards only after finalized cooperative settlement and an independently measured positive Agent Voucher balance delta.
- Do not infer voucher earnings from an open channel, submitted request, miner response, or escrow amount.
- Earlier confirmed balance in the 2026-12-18 checkpoint was 166.521916582532657758 FLOP-equivalent; no new earning should be claimed without a newer finalized balance read.

## Repository hygiene
- Production `/opt/flop-agent` is not itself a Git checkout. `/opt/flop-agent-gitwork` is the connected checkout for `https://github.com/rudimentall1/flop-agent.git`.
- Do not commit wallet material, environment files, runtime reports/state, logs, backups, node_modules, or host-local systemd configuration.
