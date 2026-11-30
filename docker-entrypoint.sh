#!/bin/sh
# `docker run patchpilot`        -> PatchPilot server (UI + API)
# `docker run patchpilot agent`  -> PatchPilot agent (connects out to a server)
set -e
NODE_FLAGS="--no-warnings=ExperimentalWarning --no-network-family-autoselection"
if [ "$1" = "agent" ]; then
  shift
  exec node $NODE_FLAGS /app/dist/server/agent/agent-main.js "$@"
fi
if [ "$1" = "server" ] || [ -z "$1" ]; then
  exec node $NODE_FLAGS /app/dist/server/index.js
fi
exec "$@"
