# Claude Code 2.1.224 → 2.1.226 parity — protocol/UX notes

Extracted from `docs/anthropic.claude-code-2.1.225-darwin-arm64.vsix` and
`…-2.1.226-…vsix` (same layout: webview/index.js = wv, extension.js = ext,
resources/native-binary/claude = bin; each bundles its own CLI version — bin version
strings confirm 2.1.225 / 2.1.226). One combined file because **2.1.226 is a rebuild of
2.1.225**: wv differs by exactly 1 byte (the version digit), the bin delta is the embedded
build commit (`e140b32…` replacing `d4b76e8…`), build date, and minifier identifier churn —
zero new human-readable literals, and every protocol literal count is identical
(`can_use_tool` 65/65, `request_user_dialog` 78/78, `supportedDialogKinds` 13/13,
`crossSessionInbound` 25/25, `set_permission_mode` 33/33, `apply_flag_settings` 52/52).

Headline: **SAFE — both releases.** No control-protocol changes at all: the CLI→client
subtype set is byte-for-byte identical across 224/225/226, the dialog-kind registry is
unchanged (`refusal_fallback_prompt` / `fable_overage_consent_prompt` / `mcp_url_elicitation`,
same counts), ext still advertises exactly
`["refusal_fallback_prompt","fable_overage_consent_prompt"]`, and the stream-json framing
term.hut parses is untouched (`total_cost_usd` 26, `num_turns` 28, `--replay-user-messages`
11, custom-title 93 — identical counts 224 ↔ 226). The changelog's trust-prompt item is
TUI-only (§1). 2.1.226 is safe to pin as the verified build.

## 1. Workspace trust prompt in `claude agents` — cannot touch a term.hut agent

The new gate lives in one module (bin 2.1.225 @~269.33M): `ensureAgentsWorkspaceTrust` +
`agentsTrustDecision`. Decision: env `CI`/`IS_DEMO`/`CLAUBBIT` → `"skip"`;
`checkHasTrustDialogAccepted() && !DTt()` → `"trusted"`; else `"ask"`, which renders the ink
`TrustDialog` into the FleetView root and blocks until answered. (`DTt()` @~253.56M forces a
re-ask only when repo-controlled settings — project/local allow rules or
`permissions.additionalDirectories` — exist in a not-yet-trusted dir; always false when
sandboxed or cwd is $HOME.)

Why term.hut can't hit it, three independent ways:

- **It only runs in the `claude agents` command.** `agentsCommandHandler` (@~269.33M) calls
  `await m(f, h())` (`ensureAgentsWorkspaceTrust`) strictly inside `if(process.stdout.isTTY)`,
  right before mounting FleetView. Non-TTY `claude agents` errors out
  (`"requires an interactive terminal"`); `claude agents --json` prints and exits with no
  trust gate at all. term.hut never invokes `claude agents`.
- **Headless `-p` skips the trust dialog by design**, and did before 224 — the CLI's own
  `--print` help text: *"The workspace trust dialog is skipped when Claude is run in
  non-interactive mode (via -p, or when stdout is not a TTY, e.g. piped or redirected
  output)."* term.hut's spawn (`exec "$HUT_CLAUDE" "$@" >>"$AGDIR/out.ndjson"` behind a FIFO,
  `src-tauri/src/agents.rs` `spawn_script`) is never a TTY on either fd. A nohup'd
  FIFO-driven session cannot park on a prompt because no prompt path exists in this mode.
- **The hard trust exits didn't grow.** `"Workspace not trusted"` still occurs at exactly 7
  offsets in 224 and 225/226 alike — all in the pre-existing `claude rc` / Remote Control
  paths (`process.exit(1)` @~260.54M, bridge throw @~260.55M) plus the pre-existing
  `--worktree` spawn throw ("retry with `--worktree`"). term.hut passes none of these.

Untrusted-dir consequences in headless are the same as 224 (nothing new): hooks, statusLine,
fileSuggestion, plugin monitors skipped ("workspace trust not accepted"), repo-scoped allow
rules and `additionalDirectories` dropped with a stderr notice (lands in `err.log`,
harmless), apiKeyHelper/awsAuthRefresh gated. The binary documents the bypass itself
(@~253.56M): *"Run Claude Code interactively here once and accept the trust dialog, or set
`projects[<cwd>].hasTrustDialogAccepted: true` in ~/.claude.json"* — available to term.hut
if worktree agents ever need project-settings parity; not needed for boot.

Adjacent, also TUI-only: `ensureAgentsBypassConsent` (@~269.28M) renders
`BypassPermissionsModeDialog` when `claude agents` is launched with bypass and
`bypassPermissionsModeAccepted` isn't stored; and `refuseBypassUnderRoot` hard-exits bypass
under root/sudo (pre-existing message, now also wired into the agents command).

## 2. OAuth/401 — headless sessions get *more* robust

`pvS` (@~260.24M), the 401 recovery path, gained a guard: when `CLAUDE_CODE_OAUTH_TOKEN` is
user-supplied (no SDK `getOAuthToken` rotator, no `ANTHROPIC_UNIX_SOCKET`), a 401 now
**keeps the env token** — log: *"OAuth 401: keeping the user-supplied CLAUDE_CODE_OAUTH_TOKEN
instead of adopting the stored credential. Mint a fresh token with `claude setup-token` and
restart with it, or unset the variable and run /login."* (telemetry
`oauth_401_skipped_user_env_token`). Previously the stored login's short-lived token was
swapped in over the long-lived one, breaking headless sessions until restart. term.hut's
default inherit-auth path (keychain login, no env token) is unchanged — disk-recovery
(`tengu_oauth_401_recovered_from_disk`) still adopts a fresh valid token from
`~/.claude/credentials`. The macOS MCP-OAuth keychain-timeout 401-burst fix is behavioral
only. `CLAUDE_CODE_AUTH_FAIL_EXIT_MS` (default 600000) already existed in 224.

## 3. Gateway spend-limit warning — server-side, no new frame

The 429 is minted by the `claude gateway` server component (@~269.28M):
`{"type":"error","error":{"type":"billing_error","message":"spend limit reached (<period>;
resets <YYYY-MM-DD HH:MM> UTC)" [ + " — <operator blocked_message>" ]}}`, header
`x-should-retry: false`, telemetry `spend.blocked` cause `over_limit|store_error`. The
client-side usage warning reads new *response headers*
(`anthropic-ratelimit-unified-overage-{utilization,surpassed-threshold,period,status,reset,…}`
@~87.20M). Nothing new on the stream-json wire — in a gatewayed session the cap surfaces as
an ordinary API error inside the frames term.hut already renders. `src-tauri/src/usage.rs`
is unaffected: it hits `api.anthropic.com/api/oauth/usage` directly and parses
`utilization`/`resets_at`, none of which these releases touch.

## 4. Cross-session messaging — settlement fixes, still no wire surface

The changelog's "parked without a notice or expiry in headless sessions" fix is inside the
inbound gate (@~258.79M), not a new protocol surface:

- `fKp()` now arms a shutdown handler (`HEa`) whenever the mode-getter is wired or a message
  is held: at shutdown every still-held message is settled as `expired` (sender receipt)
  instead of vanishing; a `DEa` flag makes a *late* inbound during shutdown settle
  immediately ("shutdown: not parking a late peer message — settled as expired").
- `holdCause` gained provenance values `managed-setting|repo-setting|explicit-setting`
  (`Noi()`) when an explicit `crossSessionInbound` setting is what causes the hold.

Held-message approval remains TUI-only; the subtype set is unchanged, so a `-p` session
still exposes nothing to approve — the 224 notes' §3 analysis and term.hut's
`claudeCrossSessionInbound` spawn setting remain exactly right. Re-check next release.

SendMessage-to-Remote-Control-by-name ships via `sendMessagePins` (pins
`{name,id,ref}` persisted from ListAgents tool results; rows print as `name [ref]`) —
entirely inside the tool layer, no new dirs: `agent-registry.json`, `cc-socks`,
`CLAUDE_CODE_MESSAGING_SOCKET` counts identical 224 ↔ 225.

## 5. Misc (informational)

- Auto mode: a safety-filter refusal of the permission classifier is now exempt from the
  consecutive-block counter, but headless auto sessions gained an abort literal —
  *"Agent aborted: auto mode classifier request refused by the safety safeguard in headless
  mode"*. If a term.hut agent runs in auto mode this arrives as an error result frame; the
  panel's existing error rendering covers it.
- `settings defaultMode "bypassPermissions"` is now ignored *for VS Code-owned sessions*
  without the "Allow Dangerously Skip Permissions" IDE setting
  (`tengu_settings_bypass_unconsented_noninteractive_ignored`) — scoped to IDE-owned
  sessions, not term.hut's direct spawns.
- Bulk of 225's new literals are gateway plumbing (vendored protobuf/CEL, spend metering),
  device-bridge telemetry (`tengu_device_bridge_*`), and bridge REPL auth-revive telemetry —
  all inert for locally-spawned sessions.

## 6. Implications for term.hut

- **Pin 2.1.226 as the verified build.** No code changes required: spawn path, initialize,
  `SUPPORTED_DIALOG_KINDS`, `updatedInput.answers`, result-frame cost parsing, peer-message
  rendering, and `usage.rs` all keep working as-is.
- Optional, not urgent: pre-trust agent workdirs (including `.claude/worktrees` paths) by
  writing `projects[<cwd>].hasTrustDialogAccepted: true` into `~/.claude.json` at spawn if
  users ever report hooks/statusLine/additionalDirectories silently inert inside detached
  agents — that gating is pre-existing behavior, not a 225/226 regression.
