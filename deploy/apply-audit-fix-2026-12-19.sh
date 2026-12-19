#!/usr/bin/env bash
# Apply the 2026-12-19 audit fix on the production host.
# Usage (as root, on the server):  bash deploy/apply-audit-fix-2026-12-19.sh
# Safe to re-run. Does NOT touch recover-channel.mjs, flop-recover.*, or the
# intentionally stopped low-value refund processes (per CHECKPOINT-2026-12-19 rules).
set -euo pipefail

BRANCH=fix/autopilot-timeout-and-fee-caps
GITWORK=/opt/flop-agent-gitwork
DROPIN_DIR=/etc/systemd/system/flop-agent-autopilot.service.d
HOST_CONF="$DROPIN_DIR/zzzz-reliable-agent.conf"

fail() { echo "APPLY FAILED: $*" >&2; exit 1; }
step() { echo -e "\n[$1] $2"; }

[[ $EUID -eq 0 ]] || fail "run as root"
[[ -d $GITWORK/.git ]] || fail "$GITWORK is not a git checkout"

step 1/7 "Fetching the fix branch into $GITWORK"
cd "$GITWORK"
git fetch origin "$BRANCH"
git checkout "$BRANCH"
git reset --hard "origin/$BRANCH"

step 2/7 "Running the test suite (must be 117/117)"
npm test --silent 2>&1 | tail -n 4

step 3/7 "Installing the corrected drop-ins"
install -m 0644 deploy/systemd/dropin/flop-agent-autopilot.service.d/route.conf     "$DROPIN_DIR/route.conf"
install -m 0644 deploy/systemd/dropin/flop-agent-autopilot.service.d/fee-window.conf "$DROPIN_DIR/fee-window.conf"

step 4/7 "De-duplicating $HOST_CONF (fee caps now owned by route.conf; timeout by fee-window.conf)"
if [[ -f $HOST_CONF ]]; then
  cp -a "$HOST_CONF" "${HOST_CONF}.pre-audit-$(date -u +%Y%m%dT%H%M%SZ)"
  sed -i -E '/^Environment=(FLOP_MAX_OPEN_FEE|FLOP_MAX_FEE_MULTIPLIER|FLOP_KEEPALIVE_MAX_OPEN_FEE|FLOP_KEEPALIVE_MAX_FEE_MULTIPLIER)=/d' "$HOST_CONF"
  # If the host conf pins a timeout, remove it so fee-window.conf governs (13200 s).
  sed -i -E '/^TimeoutStartSec=/d' "$HOST_CONF"
  echo "  host conf cleaned (backup kept next to it)"
else
  echo "  no host-local zzzz drop-in found; route.conf/fee-window.conf govern directly"
fi

step 5/7 "Reloading systemd and verifying the effective timeout"
systemctl daemon-reload
EFFECTIVE_TIMEOUT=$(systemctl show flop-agent-autopilot.service -p TimeoutStartSec --value)
echo "  effective TimeoutStartSec: $EFFECTIVE_TIMEOUT"
[[ ${EFFECTIVE_TIMEOUT%s} -gt 12000 ]] || fail "TimeoutStartSec did not take effect (still <= 12000 s)"
systemctl show flop-agent-autopilot.service -p Environment | tr ' ' '\n' | grep -E 'FLOP_MAX_OPEN_FEE|FLOP_MAX_FEE_MULTIPLIER|FLOP_KEEPALIVE_MAX_OPEN_FEE|FLOP_USE_LONG_SESSION|FLOP_DAILY_CAP' || true

step 6/7 "Restarting the autopilot timer (recover/watchdog/faucet timers untouched)"
systemctl restart flop-agent-autopilot.timer
systemctl is-active flop-agent-autopilot.timer flop-recover.timer flop-faucet.timer || true

step 7/7 "Kicking one autopilot pass (non-blocking; follow with journalctl)"
systemctl start --no-block flop-agent-autopilot.service

cat <<'EOF'

DONE. What happens next (no action needed):
  * flop-recover.timer will timeout-refund the leftover Open channels once their
    block-based SLA expires (fees are lost, escrow returns — the 3 FLOP reserve is safe).
  * flop-watchdog.timer releases any state frozen by a provably pre-submit failure.
  * The autopilot now survives fee spikes to 1.3 FLOP (cap 1.5/150x, keepalive 2.0/200x),
    uses LongSession for maximal verified G_n per channel, and cannot be killed by
    systemd before the SDK finishes its own settlement/refund path.

Verify earning (repeat daily):
  journalctl -u flop-agent-autopilot.service -n 50 --no-pager
  grep -o '"status":"settled_and_voucher_credited".*' or check /opt/flop-agent/reports/
EOF
