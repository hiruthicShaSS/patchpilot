#!/bin/sh
# `docker run patchpilot`        -> PatchPilot server (UI + API)
# `docker run patchpilot agent`  -> PatchPilot agent (connects out to a server)
# `docker exec patchpilot patchpilot cli accounts` -> admin commands
set -e
NODE_FLAGS="--no-warnings=ExperimentalWarning --no-network-family-autoselection"
if [ "$1" = "agent" ]; then
  shift
  exec node $NODE_FLAGS /app/bundle/agent.mjs "$@"
fi
if [ "$1" = "cli" ]; then
  shift
  exec node $NODE_FLAGS /app/bundle/cli.mjs "$@"
fi
if [ "$1" = "server" ] || [ -z "$1" ]; then
  exec node $NODE_FLAGS /app/bundle/server.mjs
fi
exec "$@"
