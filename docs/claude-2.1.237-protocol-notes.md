# Claude Code 2.1.233 → 2.1.237 parity — protocol/UX notes

Same method as the earlier notes (2.1.223–2.1.232, deleted from the tree in
`e4df9d8` "clean up" — recover any of them with
`git show e4df9d8^:docs/claude-<ver>-protocol-notes.md`): the protocol half is
diffed from the **installed CLI binaries** (`~/.local/share/claude/versions/
{2.1.233,2.1.234,2.1.237}`; 2.1.232 had already been evicted, so the 2.1.232
notes' recorded counts stand in for it — 2.1.233's sets match them), so the
audit reads the exact artifact term.hut spawns. 2.1.235 and 2.1.236 never
reached this machine's version store; their changes are covered by the
changelog review in §6 and the 2.1.237 binary they roll up into. The vsix was
pulled for both ends (`docs/anthropic.claude-code-2.1.232-darwin-arm64.vsix`
scratch copy, `docs/anthropic.claude-code-2.1.237-darwin-arm64.vsix` kept,
gitignored like its predecessors) because the extension is the reference
consumer of this protocol — see §5.

Counts below come from literal/schema extraction over those binaries — a
consistent *sample* of each surface, not a proof of exhaustiveness. The
conclusions that changed behaviour here were each confirmed a second way, by
running the CLI (§3, §4).

Headline: **SAFE.** One new control-protocol subtype and a handful of new
stream discriminants, all off term.hut's paths; the CLI's flag and subcommand
surface is byte-identical (`--help`, both builds, run not extracted); nothing
term.hut parses moved. **One behavioural break to remediate** — 2.1.233
withdrew the todo/task tools from the newest models (§2) — and one surface
*grew* in term.hut's favour: the agents registry now reports per-session
status (§3).

## 0. What was checked, and how it came back

| Surface | 2.1.233 | 2.1.237 |
| --- | --- | --- |
| control-protocol `subtype:X("…")` schema set | 91 | **92** — `+register_device_hooks` (§1) |
| stream-message `type:X("…")` discriminant set (unique) | 99 | **105** — `+session_notice`, `+error/mcp_tool_use/redacted_thinking/server_tool_use/thinking` (§1) |
| `--help` subcommand set / option set | — | **identical, both** (run, not extracted) |
| dialog kinds registry | cost_threshold / fable_overage_consent_prompt / mcp_url_elicitation / resume_return (+refusal_fallback_prompt) | **`+ide_onboarding`** — fails closed here, kinds are opt-in via `supportedDialogKinds` |
| `supportedDialogKinds` | 13 | 16 — new references, no new obligation |
| `side_question` / `cross-session-message` | 26 / 15 | 27 / 15 |
| `crossSessionInbound` | 39 | 44 — settings/UI plumbing, enum unchanged |
| `dialogExpiry` / `control_cancel_request` | 16 / 53 | 16 / 53 |
| `isHumanTypedPrompt` / `peer_mentions` / `workflow_keyword_request` | 4 / 2 / 12 | 4 / 2 / 12 — the 2.1.232 `origin` fix keeps paying |
| `forwardSubagentText` / `replay-user-messages` | 26 / 11 | 26 / 11 |
| `xtversionName` / `nativeCursorEnabled` | 6 / 7 | 6 / 7 |
| `raw_max_tokens` / `over_limit` | 8 / 7 | 8 / 8 |
| `/context` legend format (`tokens (` sites) | 72 | 72 — and now moot here, §4 |
| `appifact` / `CLAUDE_CODE_ARTIFACT_VIEWER_BASE_URL` (watch item) | 63 / 4 | 63 / 4 — **still parked** |
| `notify_when_idle` | 0 | 58 — model-facing SendMessage option, no panel surface |
| `ANTHROPIC_DEFAULT_MODEL` | 0 | 15 — env for new-session default; term.hut passes `--model` explicitly |
| `CLAUDE_CODE_ENABLE_TODO_TOOLS` | 3 | 3 — §2 |
| `claude agents --json` | six keys | **grew: optional `status`/`state`/`id`** (§3, verified live) |
| vsix control-protocol subtypes (ext + webview) | 42 (2.1.232) | 42, **byte-identical** |
| vsix contributed commands / settings / keybindings | — | **no additions, no removals** |
| vsix `@path#L42-51` mention + outbound-link conventions (handoff.js) | — | unchanged |

So `claude.rs` / `agents.rs` spawn args, `controlProto.js`, `elicitProto.js`,
`permCard.js`, `peerMsg.js`, `rewindProto.js`, `sideQuestionProto.js`,
`stream.js`, `termTitle.js`, the result-frame cost parsing and `usage.rs` all
keep working untouched. The panel's exact spawn vector was run against
2.1.237 end to end (initialize → turn → `get_context_usage` → result): clean
`result: success`.

**`CLI_VERIFIED` stays at 2.1.226** (`ui/src/claude.js`) — the hard floor
gains nothing from this range. **`CLI_BASELINE` moves 2.1.223 → 2.1.233**:
that release is where the todo-tools withdrawal (§2) and the registry status
line (§3) start, so it is the level the panel now leans on.

## 1. The new wire literals, and why none of them reach us

- **`register_device_hooks`** (control subtype, 2.1.234→237): `@internal`,
  a device-client (IDE/Desktop) registering hook inventories with the CLI's
  worker — answered with `registered`/`unregistered`. term.hut never sends
  it; nothing obliges a stream-json client to. PRODUCT.md principle 4 says
  decline the undocumented surface, and this one is *marked* internal.
- **`session_notice`** (stream discriminant, 2.1.233→234): the binary's own
  guard logs "`session_notice` on a non-RemoteIO transport — dropping without
  ack". It exists for Remote Control transports; a stdio `-p` session's
  `out.ndjson` never carries one. If one ever leaks, `processMessage` ignores
  unknown types by design.
- **`thinking` / `redacted_thinking` / `mcp_tool_use` / `server_tool_use` /
  `error`** (2.1.234→237): schema formalisation of API content-block types
  (the `server_tool_use` neighbourhood is usage accounting —
  `web_search_requests`). `stream.js` renders text/thinking/tool_use blocks
  and skips block types it doesn't know; a server-tool block would fold into
  the turn without rendering, which is the right failure shape until one is
  actually observed in a `-p` stream.
- **`ide_onboarding`** (dialog kind): the extension's onboarding flow. Kinds
  are opt-in (`supportedDialogKinds` in the initialize frame) and the CLI
  fails closed for undeclared ones — no change to `elicitProto.js`.

## 2. 2.1.233 withdrew todo/task tools from the newest models — remediated

From the 2.1.233 changelog: *"Todo/task-tracking tools (TaskCreate/Get/
Update/List, TodoWrite) are no longer available on Opus 4.8, Sonnet 5,
Fable 5, Mythos 5, and newer models; set `CLAUDE_CODE_ENABLE_TODO_TOOLS=1`
to bring them back."*

term.hut renders TodoWrite twice — the inline live checklist
(`stream.js renderTodos`) and the docked strip (`todoStrip.js`) — and both
would have silently gone dark for any agent on a current-generation model,
which is most of them. The env variable is the CLI's own opt-back-in, a no-op
on older CLIs and on models that kept the tools, so `spawn_script`
(`agents.rs`) now exports it unconditionally; pinned by
`spawn_script_reenables_todo_tools`.

## 3. The agents registry grew status — adopted (fleet)

`claude agents --json` rows (verified live against 2.1.237) now carry, on top
of the six keys recorded in the 2.1.226/2.1.232 notes:

```json
{ "pid": …, "cwd": "…", "kind": "interactive" | "background",
  "startedAt": …, "sessionId": "…", "name": "…",
  "status": "busy",          // optional; absent between turns on some rows
  "state": "working",        // optional refinement, background jobs
  "id": "5090d2f6" }         // optional short job id, background jobs
```

(The registry files themselves — `~/.claude/sessions/<pid>.json` — carry more:
`version`, `peerFeatures: ["notify_idle"]`, `messagingSocketPath`. The CLI
chooses what `--json` exposes; term.hut reads only the command's output.)

Adopted in two places, both tolerant of pre-status registries
(`externalStateMeta`, `sessionsList.js` — absent fields reproduce the old
green-dot rendering exactly):

- the sessions drawer's "other sessions on this host" rows now badge
  busy/idle, name the state, and pill background jobs as `background`;
- the fleet dashboard grew a read-only "outside term.hut" strip below the
  cards (`dashboard.js`, `EXTERNAL_MS` cadence — the registry boots the CLI,
  so it must not ride the 4s `fleet_list` tick), local host only: registry
  rows carry no host tag.

## 4. `/context` now reads the structured payload — adopted (chat)

The 2.1.232 notes proposed reading the context card off `get_context_usage`
instead of scraping the rendered `/context` legend. Probed live against
2.1.237 through the panel's exact spawn vector; the response is:

```
categories[]      { name, tokens (raw count), color, isDeferred? }
totalTokens, maxTokens, rawMaxTokens, percentage, autocompactSource
gridRows          the TUI's glyph grid (ignored here)
overLimit         only when over: { tokensOver, kind: "hard_limit" | "compaction_window" }
```

The composer now intercepts a bare `/context` and sends the control request
on the same channel side questions ride (so it answers mid-turn), rendering
through the same `renderContextCard` the text path uses
(`contextFromUsage`, `contextCard.js`). Any failure — older CLI, dead agent,
unusable payload — falls through to the old send-the-slash-command path
unchanged. The card gains what the legend never carried: `rawMaxTokens` as
the honest denominator, and the hard-limit / compaction-window distinction
rendered as different messages (`.ctx-over`).

Note the response spells fields camelCase (`rawMaxTokens`, `tokensOver`);
the snake_case spellings in the binary's schema table are the *schema* names.
`contextFromUsage` accepts both for `tokensOver`.

## 5. What the 2.1.237 vsix shows — and one parity item, taken

Contributed commands, settings and keybindings: identical to 2.1.232. Control
subtypes: the same 42, byte-identical. The `@path#L42-51` mention syntax and
outbound-link convention `handoff.js` reverse-engineered are unchanged.

The webview's delta is the 2.1.236 screen-reader pass: a polite live region
announcing replies, permission requests, errors and status changes, plus
per-turn heading navigation (`screenReaderTurnHeading`). term.hut already had
the status line as a live region (`asStatus`) and toasts announcing; what it
lacked was taken:

- every transcript turn now carries a zero-size `role="heading"` rotor stop
  (`ensureTurnHeading`, `a11y.js` — aria-label only, because the transcript's
  textContent is load-bearing for echo matching);
- the watched conversation announces turn end ("Claude replied"/"Claude
  errored", `claude.js` result case) and incoming permission requests name
  their tool (`permCard.js`), gated on the log being mounted so background
  sessions keep speaking through their toasts instead.

## 6. Rest of the changelog, and why it doesn't reach us

- **2.1.234's user-turn markdown, session-title style, `/config`/`/permissions`
  mid-turn, fullscreen fixes** — interactive-TUI behaviour. (term.hut renders
  its own composer turns; adopting markdown there is a product choice, not a
  parity obligation — left alone.)
- **`notify_when_idle` (2.1.236)** — an option on the model-facing
  cross-session `SendMessage` tool; no client surface.
- **`ANTHROPIC_DEFAULT_MODEL` (2.1.236)** — term.hut passes `--model`
  explicitly per spawn (or omits it for the CLI default), which already wins.
- **"Concise" output style (2.1.237)** — a `/config` pick that persists in the
  CLI's own settings; the initialize response has carried
  `output_style`/`available_output_styles` since before this range, and term.hut
  deliberately doesn't duplicate the CLI's settings surfaces.
- **Remote Control, self-hosted runners, sandbox wildcard deny rules, GitLab
  badges, spellcheck, fullscreen renderer, Bedrock/Vertex auto-mode** — no
  surface term.hut touches.
- **`SendMessage` burst/oversize refusals (2.1.235/236)** — peer messages
  arrive on the recipient's socket as before; `peerMsg.js` parsing unchanged
  (literal counts flat).
- **Watch item, still parked:** `appifact` /
  `CLAUDE_CODE_ARTIFACT_VIEWER_BASE_URL` unchanged at 63 / 4. Re-check next
  release.

## 7. Probes recorded honestly

- **Peer `@`-mentions still do not resolve in a headless `-p` session** on
  2.1.237 — same result as the 2.1.232 probe, this time with live named
  sessions on the host to resolve against. The composer typeahead idea stays
  blocked on demonstrating resolution end to end; the `origin:{kind:"human"}`
  half remains in place and proven (the `ultracode` keyword works).
- `get_context_usage` was probed once idle; the mid-turn claim rests on it
  sharing the side-question channel, which is exercised mid-turn daily. If a
  busy CLI ever defers it past the 6s timeout, the fallback is the old text
  path, not a broken card.

## 8. Implications for term.hut

- **Remediated:** todo/task tools re-enabled per spawn (§2).
- **Adopted (fleet):** registry status/state/kind in the drawer and the new
  dashboard strip (§3).
- **Adopted (chat):** structured `/context` card with over-limit messaging
  (§4); screen-reader turn navigation and announcements (§5).
- **Pins:** `CLI_VERIFIED` 2.1.226 (unchanged), `CLI_BASELINE` → 2.1.233.
- **Proposed, not built:** `dialogExpiry` exposure next to the
  `crossSessionInbound` picker (unchanged since the 2.1.232 notes proposed
  it; the enum and `--settings` mechanism are still identical, so it keeps).
  Markdown rendering of the user's own bubbles (2.1.234 parity, a product
  choice). Peer `@`-mentions stay blocked (§7).
