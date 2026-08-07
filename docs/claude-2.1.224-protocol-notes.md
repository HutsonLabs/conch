# Claude Code 2.1.223 → 2.1.224 parity — protocol/UX notes

Extracted from `docs/anthropic.claude-code-2.1.224-darwin-arm64.vsix` (same layout as the
2.1.223 notes: webview/index.js = wv, extension.js = ext, resources/native-binary/claude = bin).
Headline: **wv is byte-identical to 2.1.223 except the version string** — every real change is in
the binary (and ext shrank ~125 KB). The control protocol itself is unchanged: no new
CLI→client subtypes, no new dialog kinds, `supportedDialogKinds` still
`["refusal_fallback_prompt","fable_overage_consent_prompt"]` in the official extension.
Everything term.hut answers today keeps working as-is.

## 1. Cross-session messaging (SendMessage / ListAgents) — UDS, not the control channel

Each session binds a unix socket at `$XDG_RUNTIME_DIR/cc-socks/<pid>.sock` (fallback
`/tmp/cc-socks-<uid>/<pid>.sock` when the path would exceed the 103-byte sun_path budget;
Termux uses `$PREFIX/tmp`). Overridable with `--messaging-socket-path`; exported to children as
`CLAUDE_CODE_MESSAGING_SOCKET`. Dir is chmod 0700, socket 0600; the listener `unref()`s so it
never keeps the process alive. (bin: `startUdsMessaging` @~258.87M.)

Wire = NDJSON over the socket, two frame types:

- `{"type":"user","message":{"role":"user","content":"<string>"},"uuid"?,"priority"?:"next"|"now"|"later",
  "from"?,"msg_id"?,"session_id"?,"file_attachments"?}` — content must be a non-empty string.
  `session_id` present and ≠ the session's own id → dropped with a warning. Routed into the input
  queue as `isMeta:true, skipSlashCommands:true` with `origin:{kind:"peer", from, verifiedPeerPid?,
  selfSent?, msg_id?, fromMode?}`. The binary itself logs the injection recipe:
  `echo '{"type":"user","message":{"role":"user","content":"hello"}}' | socat - UNIX-CONNECT:<sock>`.
- `{"type":"control","action":"rename","name":...}` and
  `{"type":"control","action":"peer_message_status","status":"held"|"denied"|"expired"|"delivered",
  "reason","from","orig_msg_id"?}` — the receipt a *sender* gets back about a held message.
  Receipts are only sent to reply addresses of the form `uds:<path>` inside the same
  `cc-socks` dir (`.sock` suffix enforced) — an address outside the namespace is skipped.

Peer identity: SO_PEERCRED via `Bun.ant.getPeerUid/getPeerPid`. A connecting uid ≠ the session's
uid is rejected. The peer pid, when resolvable, becomes `verifiedPeerPid`; `selfSent` is set when
the peer pid's ancestor chain contains this process (same-session round trip). Lines over 1 MiB
without a newline drop the connection.

Discovery lives outside the socket: `~/.claude/agent-registry.json` and `~/.claude/mailbox/`
(both newly added to the `.git/info/exclude` runtime-file list, alongside pre-existing
`scheduled_tasks.*`, `routines/.state/`, `worktrees/`, `checkpoints/`). Cross-machine reach goes
through Remote Control, gated by the (pre-existing) `isolatePeerMachines` setting.

## 2. The inbound gate (`crossSessionInbound`) — bin @~256.69M

Policy resolution: first explicit value in `policySettings → flagSettings → userSettings` wins;
`localSettings`/`projectSettings` are then consulted but can only *strengthen*
(accept=0 < hold=1 < refuse=2) — a repo can force hold/refuse but never force accept.

No explicit setting → mode parity. Local class = `"bypass"` when mode is `bypassPermissions`
(or `plan` with bypass available), else `"prompting"`:

| sender asserts | local class | verdict (holdCause) |
| --- | --- | --- |
| — (selfSent) | any | accept |
| same class | any | accept |
| other class | any | hold (`mode-mismatch`) |
| no mode | bypass | hold (`no-mode-asserted`) |
| no mode | prompting | accept |
| unreadable local mode | — | hold (`mode-unknown`, fail-closed) |

Held messages sit in an in-memory buffer capped at 100 (oldest evicted as `expired`). The buffer
re-evaluates on `mode-changed`: newly-accepted ones release to the queue (`delivered` receipts),
and if policy became refuse everything drops with `denied` receipts. Approve/deny resolution
(`Kei`) releases or drops a single message and fires the matching receipt. `refuse` drops
inbound messages before queueing (sender gets nothing queued; UDS path logs
"dropped before attachment materialization"). Coordinator-relayed messages
(task-notification subkind `peer-send-message`) bypass mode parity and are gated only by an
explicit setting.

## 3. Held-message approval is TUI-only — nothing reaches a stream-json client

The approval card (bin @~263.38M) is an ink component: title **"Held message from another
session"**, body "Another Claude session sent a message: from `<addr>` [verified pid N]
(peer claims name: X)", the holdCause explained, the preview («…»), and two options —
`approve` "Deliver this message to Claude" / `deny` "Deny — drop it and tell the sender it was
declined" (cancel = cancelled). Payload shape `{fromAddress, verifiedPeerPid?, claimedName?,
holdCause, preview}`, answer `{behavior:"approve"|"deny"|"cancelled"}`.

It is **not** a `request_user_dialog` kind: the kind registry is unchanged (still exactly
`refusal_fallback_prompt` / `fable_overage_consent_prompt` / `mcp_url_elicitation`), and no new
control_request or system subtype exists for it (the only new subtype literals in the binary are
`end_session` and `init_milestone`, both self-hosted-runner frames, §6). So in a `-p`
stream-json session — every term.hut agent — a held message has **no wire surface at all**: it
parks until `dialogExpiry` resolves it to `expired` (dropped, sender notified).

`dialogExpiry` (settings enum `60s|5m|10m|never`, default 5m; env override
`CLAUDE_CODE_USER_DIALOG_TIMEOUT_MS`; read from trusted sources only) now governs both parked
remote dialogs and held cross-session messages.

Guardrail worth knowing: the automode policy prompt (bin @~252.4M) rules that a message framed as
"Another Claude session sent a message" / wrapped in `<cross-session-message>` is **never user
intent** — it cannot authorize blocked actions, and relaying a permission-denied action from a
peer session is called out as "cross-session permission laundering" and blocked.

## 4. Settings schema additions (full text in claude-code-settings.schema.json diff)

- `crossSessionInbound`: `accept|hold|refuse` (§2).
- `dialogExpiry`: `60s|5m|10m|never` (§3).
- Sandbox credential masking grew: `extract` (regex, group-1 spans → sentinels) now also on env
  vars, not just files; `decode:"jwt"` (verify-then-replace with a structurally valid fake JWT;
  mutually exclusive with `extract`); `maskClaims` (mask named payload claims, keep the rest
  parseable); `awsPairs` (map masked env vars to AWS credential trios for SigV4 re-signing at the
  proxy) and `sigv4` policies (`streaming|presigned|sigv4a`, each `deny` (default) or
  `passthrough`). `awsPairs`/`sigv4` are honored only from user/managed/`--settings` — project
  settings are ignored. All of it needs `network.tlsTerminate`.
- Plugin `archive` source: `{source:"archive", url:"https://…zip", sha256?}`. sha256 verifies
  every download and doubles as the version identity when nothing declares a version. SSRF guard
  in ext: loopback/link-local/metadata hosts rejected. A single wrapping directory in the zip is
  stripped. Unrecognized sources now keep an `error` field explaining why.

## 5. `~/.claude/projects` naming — long paths get a hash suffix

`zE(cwd)` (bin @~245.13M): sanitize `[^a-zA-Z0-9]→-`; if the result exceeds the cap, the dir is
`sanitized.slice(0,cap) + "-" + base36(|hash(cwd)|)` — so two long paths sharing a 200-char
sanitized prefix no longer collide. Resolution also has a fallback that scans a candidate dir's
`.jsonl` heads for a matching `cwd` (and honors a `relocated`/`relocatedCwd` record in the tail).
term.hut is immune on both ends: `sessions_list` / `session_transcript` glob
`~/.claude/projects/*/` rather than recomputing the mapping, and old sessions stay where they
were written.

## 6. Self-hosted runner frames (informational)

`claude self-hosted-runner` (Team/Enterprise) turns a machine into a target for web/mobile/
desktop sessions. Two new wire literals exist only inside its runner↔child plumbing:

- runner→child `control_request` `{subtype:"end_session", reason:"session_not_found"}` — sent
  when the server says the session is gone.
- `{type:"system", subtype:"init_milestone", message}` — env-bootstrap progress frames, next to
  `env_manager_log` records.

Neither appears in a locally-spawned session, so term.hut's `autoControlResponse` fallback never
sees them; listed here so a future grep doesn't mistake them for chat-panel work.

## 7. Extension deltas (ext only; wv byte-identical)

- Remote Control state gained `bridgeEpoch`; a `bridge_state` of `failed` now flips status to
  `disconnected` only when the epoch matches (stale failures from a prior bridge are ignored),
  and the `"Bridge error"` badge is gone.
- Everything else in ext is bundled-schema churn (§4) plus a new sessionStore v5 keyed-backend
  resume path.

## 8. Implications for term.hut (implemented)

- **Detached agents are now reachable peers — rendered as such.** Anything on the host (same
  uid) can inject user turns into a term.hut agent via its `cc-socks` socket. Delivered turns
  appear in `out.ndjson` as user records whose text opens with the `<cross-session-message>`
  wrapper. `ui/src/peerMsg.js` parses the wrapper with the CLI's own TUI regexes (from /
  from-name attrs, tag stripping) and the panel renders an attributed peer card in all three
  paths — live (where the echo previously rendered nothing: no composer bubble exists for a turn
  nobody typed here), attach replay, and resumed transcripts. Peer turns stay out of prompt
  history and rewind targets. The replay busy heuristic needed no change: a delivered peer
  message starts a real turn (busy is true), and a held one never reaches `out.ndjson` at all.
- **A held message can never be approved on our wire**, so the app doesn't pretend otherwise:
  Settings → Claude → "Peer messages" (`claudeCrossSessionInbound`) rides every `agent_spawn` as
  `--settings '{"crossSessionInbound":…}'` — flagSettings outrank mode parity, so `accept` and
  `refuse` both eliminate the silent hold-and-expire. Default stays "" (CLI mode parity).
  Re-check for a stream-json approval surface next release.
- **Nothing to change in the chat panel.** No new subtypes, kinds, or init fields to answer;
  `SUPPORTED_DIALOG_KINDS` stays as-is.
