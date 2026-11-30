#!/usr/bin/env bash
# Install and start the dev-server subscription agent workers:
# 1. dev-server-fast (priority <= 30): interactive chat/Ask/reports, meeting
#    prep, digests, briefings, and fresh capture.
# 2. dev-server-failover (priority >= 31): stands by while the Mac mini is
#    checking in, and takes over background work if the Mac is silent.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UNIT_DIR="${HOME}/.config/systemd/user"
FAST_UNIT="mclellan-hub-fast-worker.service"
FAILOVER_UNIT="mclellan-hub-failover-worker.service"
NODE_BIN="$(command -v node)"
MAX_PRIORITY="${SUBSCRIPTION_AGENT_MAX_PRIORITY:-30}"
IDLE_MS="${SUBSCRIPTION_AGENT_IDLE_MS:-5000}"
FAILOVER_MIN_PRIORITY="${SUBSCRIPTION_AGENT_FAILOVER_MIN_PRIORITY:-31}"
FAILOVER_AFTER_SEC="${SUBSCRIPTION_AGENT_FAILOVER_AFTER_SEC:-180}"
FAILOVER_IDLE_MS="${SUBSCRIPTION_AGENT_FAILOVER_IDLE_MS:-30000}"

if [[ ! -f "${ROOT}/.env" ]]; then
  echo "Error: ${ROOT}/.env not found (needs HUB_URL and SUBSCRIPTION_AGENT_WORKER_SECRET)." >&2
  exit 1
fi

mkdir -p "${UNIT_DIR}"
cat > "${UNIT_DIR}/${FAST_UNIT}" <<EOF
[Unit]
Description=McLellan Hub fast-lane subscription AI worker (priority <= ${MAX_PRIORITY})
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${ROOT}
Environment=HOME=${HOME}
Environment=PATH=${HOME}/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
Environment=SUBSCRIPTION_AGENT_WORKER_ID=dev-server-fast
Environment=SUBSCRIPTION_AGENT_MAX_PRIORITY=${MAX_PRIORITY}
Environment=SUBSCRIPTION_AGENT_IDLE_MS=${IDLE_MS}
ExecStart=${NODE_BIN} ${ROOT}/scripts/subscription-agent-worker.js
Restart=on-failure
RestartSec=10
UMask=0077

[Install]
WantedBy=default.target
EOF

cat > "${UNIT_DIR}/${FAILOVER_UNIT}" <<EOF
[Unit]
Description=McLellan Hub failover background AI worker (priority >= ${FAILOVER_MIN_PRIORITY}, Mac silent >= ${FAILOVER_AFTER_SEC}s)
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${ROOT}
Environment=HOME=${HOME}
Environment=PATH=${HOME}/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
Environment=SUBSCRIPTION_AGENT_WORKER_ID=dev-server-failover
Environment=SUBSCRIPTION_AGENT_MIN_PRIORITY=${FAILOVER_MIN_PRIORITY}
Environment=SUBSCRIPTION_AGENT_FAILOVER_AFTER_SEC=${FAILOVER_AFTER_SEC}
Environment=SUBSCRIPTION_AGENT_IDLE_MS=${FAILOVER_IDLE_MS}
ExecStart=${NODE_BIN} ${ROOT}/scripts/subscription-agent-worker.js
Restart=on-failure
RestartSec=10
UMask=0077

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user enable "${FAST_UNIT}" "${FAILOVER_UNIT}"
systemctl --user restart "${FAST_UNIT}" "${FAILOVER_UNIT}"
systemctl --user --no-pager status "${FAST_UNIT}" "${FAILOVER_UNIT}"
