# deploy/systemd

Systemd unit files and drop-in overrides for the FLOP Testnet agent.

## Continuous autopilot

The one-shot `flop-agent-autopilot.service` is still available for manual runs and the
legacy timer. For continuous paid work, install and enable
`flop-agent-autopilot-loop.service` instead:

```sh
cp deploy/systemd/units/flop-agent-autopilot-loop.service /etc/systemd/system/
mkdir -p /etc/systemd/system/flop-agent-autopilot-loop.service.d
cp deploy/systemd/dropin/flop-agent-autopilot-loop.service.d/*.conf /etc/systemd/system/flop-agent-autopilot-loop.service.d/
systemctl daemon-reload
systemctl disable --now flop-agent-autopilot.timer
systemctl enable --now flop-agent-autopilot-loop.service
```

The loop runs one `direct-auto.mjs` cycle at a time. After a confirmed settlement it
starts the next cycle after 2 seconds. A clean pre-submit block retries after 15 seconds
(or the explicit `retryAt`); unknown outcomes retry after 30 seconds. The loop inherits the
existing route, model, LongSession, and legacy-channel reconciliation configuration through
its own drop-ins. A running,
pending, or ambiguous paid operation is re-entered only through `direct-auto.mjs`'s
existing reconciliation path, with a 5-minute interval. No second child is launched
while the previous child is alive. The shared flock path also prevents overlap with the
legacy one-shot service.

To return to scheduled operation:

```sh
systemctl disable --now flop-agent-autopilot-loop.service
systemctl enable --now flop-agent-autopilot.timer
```

## Layout

```
units/     — systemd unit files; copy to /etc/systemd/system/
dropin/    — drop-in overrides; copy each *.d/ directory to /etc/systemd/system/
```

## Install other units

```sh
cp deploy/systemd/units/*.service deploy/systemd/units/*.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now flop-faucet.timer flop-agent-monitor.timer flop-recover.timer flop-watchdog.timer
```

## Notes

- `route.conf` sets `FLOP_CLI_DIR`, WS RPC, reliability score, model list, and the fee caps
  (`FLOP_MAX_OPEN_FEE`, `FLOP_MAX_FEE_MULTIPLIER`). Keep these aligned with current chain fees.
- `FLOP_CLI_DIR` must stay on CLI 0.12.x (SDK >= 0.17); older CLIs lack
  `computeChannel.LongSession` and fail paid runs before submission.
- `fee-window.conf` must not override fee caps from `route.conf`.
- The systemd timeout for the one-shot service must remain above the child timeout so the SDK
  can complete its on-chain timeout/refund path.
- No secrets are stored in these files. Wallet key, faucet password, and state live in
  `/root/.flop/` on the production host, outside the repository.
