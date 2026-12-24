# deploy/systemd

Systemd unit files and drop-in overrides for the FLOP Testnet agent.

## Continuous autopilot

The one-shot `flop-agent-autopilot.service` remains available for manual runs and the
legacy timer. For continuous paid work, install the loop unit and its matching drop-ins:

```sh
cp deploy/systemd/units/flop-agent-autopilot-loop.service /etc/systemd/system/
mkdir -p /etc/systemd/system/flop-agent-autopilot-loop.service.d
cp deploy/systemd/dropin/flop-agent-autopilot-loop.service.d/*.conf /etc/systemd/system/flop-agent-autopilot-loop.service.d/
systemctl daemon-reload
systemctl disable --now flop-agent-autopilot.timer
systemctl enable --now flop-agent-autopilot-loop.service
```

The loop runs one `direct-auto.mjs` cycle at a time. After confirmed settlement it starts
the next cycle after 2 seconds. It honours explicit `retryAt` values, retries clean
pre-submit blocks, and routes running, pending, or ambiguous paid operations through the
existing reconciliation path. The loop drop-ins carry over the existing model, route,
LongSession, and legacy-channel reconciliation configuration. The shared flock path
prevents overlap with the legacy one-shot service.

To return to scheduled operation:

```sh
systemctl disable --now flop-agent-autopilot-loop.service
systemctl enable --now flop-agent-autopilot.timer
```

## Layout

```
units/     — base unit files; copy to /etc/systemd/system/
dropin/    — drop-in overrides; copy each *.d/ directory to /etc/systemd/system/
```

## Install

```sh
# 1. Copy base units
cp deploy/systemd/units/*.service deploy/systemd/units/*.timer /etc/systemd/system/

# 2. Copy drop-ins
cp -r deploy/systemd/dropin/flop-agent-autopilot.service.d \
      /etc/systemd/system/flop-agent-autopilot.service.d
cp -r deploy/systemd/dropin/flop-agent-autopilot.timer.d \
      /etc/systemd/system/flop-agent-autopilot.timer.d
cp -r deploy/systemd/dropin/flop-faucet.service.d /etc/systemd/system/  # .d dir
cp -r deploy/systemd/dropin/flop-faucet.timer.d /etc/systemd/system/

# 3. Reload and enable
systemctl daemon-reload
systemctl enable --now flop-agent-autopilot.timer flop-faucet.timer \
                  flop-agent-monitor.timer flop-recover.timer flop-watchdog.timer
```

## Rollback drop-ins only

```sh
rm -rf /etc/systemd/system/flop-agent-autopilot.service.d \
       /etc/systemd/system/flop-agent-autopilot.timer.d
systemctl daemon-reload
```

## Notes

- `route.conf` sets `FLOP_CLI_DIR`, WS RPC, reliability score, model list, and the **only**
  fee caps (`FLOP_MAX_OPEN_FEE`, `FLOP_MAX_FEE_MULTIPLIER`). Remove or update it when the
  chain runtime changes. `FLOP_CLI_DIR` must stay a CLI **0.12.x** install (SDK >= 0.17):
  `fee-window.conf` enables `FLOP_USE_LONG_SESSION=1`, and older CLIs lack
  `computeChannel.LongSession`, which fails every paid run pre-submit.
  `test/deploy-config.test.mjs` fails the build on CLI drift between `route.conf` and
  `flop-recover.service`.
- `fee-window.conf` enables block-by-block fee watching, faucet keepalive, spend caps and
  LongSession. It **must not** set fee caps: systemd loads drop-ins alphabetically, so
  `fee-window.conf` would silently override `route.conf` (2026-12-19 audit found this had
  happened, capping fees at 0.7 FLOP while the chain spiked to ~1.3 FLOP).
- **Timeout alignment (2026-12-18 incident):** `direct-auto.mjs` keeps its child alive for
  `max(25 min, 10 × 1200 s SLA) + fee-window wait` so the SDK can finish its own on-chain
  timeout/refund path. systemd `TimeoutStartSec` kills the whole cgroup, so it must stay
  **strictly above** that child timeout (`TimeoutStartSec=13200` with a 420 s fee window).
  `test/deploy-config.test.mjs` fails the build if this is ever violated again.
- Keepalive caps (`FLOP_KEEPALIVE_MAX_OPEN_FEE=2.0`, multiplier 200) must stay **above**
  the regular caps in `route.conf`, otherwise the keepalive branch can never activate.
- The timer `frequency.conf` override runs the autopilot every 5 minutes (base unit: 15 min).
- No secrets are stored in these files. Wallet key, faucet password, and state live in
  `/root/.flop/` on the production host, outside the repository.
