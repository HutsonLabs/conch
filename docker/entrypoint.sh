#!/bin/bash
# Container entrypoint: map HUT_* env vars onto `th web` flags and run the
# server in the foreground as PID 1 (Docker is the daemon-izer; --daemon would
# fork-and-exit and kill the container).
set -euo pipefail

# GTK needs a display even though `th web` never opens a window.
#
# A restarted container keeps its /tmp, so the lock from the previous boot is
# still there and Xvfb refuses to start ("Server is already active for display
# 99") — which turns any single crash into a permanent restart loop. Nothing
# else can be holding :99 in here, so clear it unconditionally.
rm -f /tmp/.X99-lock /tmp/.X11-unix/X99

Xvfb :99 -screen 0 1280x800x24 -nolisten tcp &
XVFB_PID=$!
export DISPLAY=:99

# gtk_init aborts the process if it connects before the server is listening, so
# wait for the socket instead of racing it. Bail out early if Xvfb itself died
# rather than burning the full timeout on a corpse.
for _ in $(seq 1 100); do
  [[ -S /tmp/.X11-unix/X99 ]] && break
  kill -0 "$XVFB_PID" 2>/dev/null || { echo "entrypoint: Xvfb exited during startup" >&2; exit 1; }
  sleep 0.1
done
[[ -S /tmp/.X11-unix/X99 ]] || { echo "entrypoint: Xvfb did not come up within 10s" >&2; exit 1; }

BIN="$(command -v term.hut || command -v term-hut || command -v th || command -v hut)"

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
