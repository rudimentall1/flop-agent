# deploy/systemd

Systemd unit files and drop-in overrides for the FLOP Testnet agent.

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

# 3. Reload and enable
systemctl daemon-reload
systemctl enable --now flop-agent-autopilot.timer flop-faucet.timer flop-agent-monitor.timer
```

## Rollback drop-ins only

```sh
rm -rf /etc/systemd/system/flop-agent-autopilot.service.d \
       /etc/systemd/system/flop-agent-autopilot.timer.d
systemctl daemon-reload
```

## Notes

- `route.conf` sets `FLOP_CLI_DIR`, WS RPC, reliability score, model list, and fee caps
  for runtime 1014049. Remove or update it when the chain runtime changes.
- `fee-window.conf` enables block-by-block fee watching; `TimeoutStartSec=2400` gives the
  service up to 40 minutes to find a cheap window before systemd kills it.
- The timer `frequency.conf` override runs the autopilot every 5 minutes (base unit: 15 min).
- No secrets are stored in these files. Wallet key, faucet password, and state live in
  `/root/.flop/` on the production host, outside the repository.
