#!/bin/bash
# Container entrypoint: map HUT_* env vars onto `hut web` flags and run the
# server in the foreground as PID 1 (Docker is the daemon-izer; --daemon would
# fork-and-exit and kill the container).
set -euo pipefail

# GTK needs a display even though `hut web` never opens a window.
Xvfb :99 -screen 0 1280x800x24 -nolisten tcp &
export DISPLAY=:99

BIN="$(command -v term.hut || command -v term-hut || command -v hut)"

ARGS=(web --host "${HUT_HOST:-0.0.0.0}" --port "${HUT_PORT:-6767}")

# Auth: explicit token, token file, or none; default is a minted token
# persisted in ~/.term.hut/web/token (printed in the startup log).
[[ -n "${HUT_TOKEN:-}"      ]] && ARGS+=(--token "$HUT_TOKEN")
[[ -n "${HUT_TOKEN_FILE:-}" ]] && ARGS+=(--token-file "$HUT_TOKEN_FILE")
[[ -n "${HUT_NO_TOKEN:-}"   ]] && ARGS+=(--no-token)

[[ -n "${HUT_BASE_PATH:-}"      ]] && ARGS+=(--base-path "$HUT_BASE_PATH")
[[ -n "${HUT_NAME:-}"           ]] && ARGS+=(--name "$HUT_NAME")
[[ -n "${HUT_DEFAULT_FOLDER:-}" ]] && ARGS+=(--default-folder "$HUT_DEFAULT_FOLDER")

# Workspace + subnet sync (sync needs mDNS: use network_mode host, bridge
# networking swallows the multicast).
[[ -n "${HUT_WORKSPACE:-}" ]] && ARGS+=(--workspace "$HUT_WORKSPACE")
[[ -n "${HUT_SYNC:-}"      ]] && ARGS+=(--sync)
[[ -n "${HUT_NO_SYNC:-}"   ]] && ARGS+=(--no-sync)
[[ -n "${HUT_SYNC_PORT:-}" ]] && ARGS+=(--sync-port "$HUT_SYNC_PORT")

[[ -n "${HUT_LOG_LEVEL:-}" ]] && ARGS+=(--log-level "$HUT_LOG_LEVEL")

exec "$BIN" "${ARGS[@]}"
