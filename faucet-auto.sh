#!/usr/bin/env bash
set -Eeuo pipefail
cd /opt/flop-agent
exec /usr/bin/node /opt/flop-agent/faucet-agent-claim.mjs --auto
