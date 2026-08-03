# serve-web — `hut web`

Serve the same `ui/` the WKWebView runs to any browser, from the same binary,
against the same backend state. The shape is deliberately VS Code's
`code serve-web` minus the version-launcher layer it needs and we don't:
one HTTP server for static assets, one WebSocket per client carrying a
framed invoke/event protocol, a bearer token delivered once via `?tkn=`
then held in a cookie.

## CLI

The app binary doubles as the CLI. `hut` is a symlink installed by
`hut install-cli` (default `/usr/local/bin/hut`). Finder launches with
unrecognized argv fall through to the GUI.

    hut web [flags]           start serving (see --help for the full set)
    hut web status [--json]   interface IPs, port, token URL, client count
    hut web stop              SIGTERM the serving pid
    hut web token [--regenerate]
    hut web install-login     LaunchAgent (RunAtLoad + KeepAlive), flags pass through
    hut web uninstall-login

Defaults: `--host 0.0.0.0 --port 6767` (port taken → random open port; the
real port is in `hut web status` and in the startup log), token auth on.
`--no-token` disables auth outright — advanced feature, no nagging.
`--tls-cert/--tls-key` serve HTTPS directly; otherwise TLS is a reverse
proxy's job (`--base-path`, `--socket-path` exist for exactly that).
`--daemon` respawns detached; `--log-file` redirects stdio.

Runtime files live in `~/.term.hut/web/`: `token` (0600), `state.json`
(pid/port/etc — what `status` and the GUI indicator read; removed on exit).

## Process model / shared state

One process owns everything. `hut web` runs the normal Tauri app with no
window (Accessory activation policy — no dock icon). tauri-plugin-single-
instance forwards a second launch's argv into the running instance:

- plain launch while a server runs → a window opens *in the server process*;
  GUI and browsers are peers over the same PTYs/SSH/agents.
- `hut web` while the GUI runs → the server starts in the GUI process.

Closing the last window while serving prevents exit (RunEvent::ExitRequested
+ prevent_exit) and drops back to Accessory.

## Wire protocol

`GET /ws` upgrade, then JSON text frames:

    → {"type":"hello","client":"<uuid per page load>"}
    → {"id":1,"type":"invoke","cmd":"pty_spawn","args":{"termId":"tk3x9a-1",…}}
    ← {"id":1,"ok":7}   |   {"id":1,"err":"…"}
    ← {"type":"event","event":"pty://output/tk3x9a-1","payload":{…}}
    → {"type":"ping"}  ← {"type":"pong"}

`ui/src/tauri.js` is the seam: with `window.__TAURI__` it re-exports the
native invoke/listen; without it, the same exports ride this socket.
Binary results (fs_read_bytes) come back as `{"$bin":"<base64>"}` and are
resolved to an ArrayBuffer to match the webview contract.

Events are broadcast to every client (tokio broadcast; a lagging client
drops frames rather than stalling the PTY reader). Every former `app.emit`
call site now goes through `web::emit_all`, which keeps webview delivery
identical and adds the fanout.

## Terminal ownership

Frontends mint terminal ids from a per-page counter, and the webview's boot
calls `reap_orphans` (drain everything). With several clients that needed
ownership:

- browser pages prefix ids with a per-load boot id (`t<boot>-<n>`), so two
  clients can't collide;
- `pty_spawn` over the bridge records clientId → term ids; a WS drop starts
  a 60 s grace timer (reconnect with the same clientId cancels it), after
  which that client's shells are hung up;
- `reap_orphans` skips web-owned sessions, and is a no-op when invoked from
  a browser client.

Agents are unaffected: they're detached processes by design and re-attach
with replay (docs/detached-agents.md).

## Auth

VS Code's model: a persisted random token, required as `?tkn=` or cookie on
every HTTP request and the WS upgrade. First page load with `?tkn=` sets
the cookie (HttpOnly, SameSite=Lax, 7 d) and redirects to a clean URL.
`--token/--token-file/--no-token` override. No users, no rate limiting —
this is a bearer secret for a single-user tool; remote exposure beyond the
LAN belongs behind SSH or a TLS proxy.

## term.hut.workspace

One portable JSON file (`version`, `name`, `rev`, `origin`, plus opaque
sections: folders, layout, ssh, prefs, sync). Loaded via `--workspace`,
watched on disk, mutated through `workspace_update`.

Sync, when enabled (`--sync`, or implied by `--workspace`; `--no-sync`
wins): mDNS advertise + browse `_termhut._tcp` with the workspace name, a
peer WebSocket on `--sync-port` (default 6768) exchanging whole docs,
last-writer-wins per top-level key by `rev` (ties: origin name ordering).
Another instance subscribes with `workspace_subscribe(name)` — two-way from
then on. Frontend surface: `workspace://changed`, `workspace://peers`
events; `workspace_load/update/peers/subscribe` commands.

## Degrades in a browser

- native drag-drop from Finder, dock badge: no-ops.
- notifications: web Notification API.
- folder picker: path prompt.
- user fonts: served at `/userfont/<path>` (same `is_indexed` gate as the
  `userfont://` scheme).

## Known follow-ups

- ~~Output replay on reconnect~~ done: web-owned terminals keep a 1 MiB
  server-side output ring (`web/replay.rs`); output frames carry a byte-offset
  `seq`, and after a WS reopen (or a server `resync` frame when the broadcast
  ring laps a slow pump) the page pulls the gap via `pty_replay` — or resets
  and repaints from the buffered tail when the gap outran the ring.
- Per-connection event routing (today: broadcast to all clients).
- Settings UI for workspace subscribe / serve status beyond the commands.
