# Claude Code 2.1.226 → 2.1.228 parity — protocol/UX notes

Method change from the 223/224/226 notes: the protocol half is diffed from the **installed CLI
binaries** (`~/.local/share/claude/versions/{2.1.226,2.1.227,2.1.228}`) rather than from the
`.vsix`'s bundled copy — all three builds are already on disk, so the audit reads the exact
artifact term.hut spawns. The vsix is still pulled (`docs/anthropic.claude-code-2.1.228-darwin-
arm64.vsix`, gitignored like its predecessors) for §8: its webview is the reference *consumer* of
this protocol, and that's where a shipped feature is legible. 2.1.227 is folded in here — its
whole changelog is TUI/CI: `/tui` rewind, slash-menu colors, `claude-code-action` bash, a
feature-flag/expired-token fix, event-loop perf.

Caveat on the counts below: they come from literal/schema extraction over the binaries, which is
a consistent *sample* of each surface, not a proof of exhaustiveness — §8's `side_question` is a
control subtype that the schema-shaped extraction in §0 doesn't catch. Where a conclusion mattered
it was confirmed a second way (live `claude agents --json`, `--help`, the CLI's own source
literals).

Headline: **SAFE.** Nothing term.hut parses moved, and nothing needs fixing to keep working.
Two items are worth *doing* — one small chat-side gap the release widened (§1), one terminal-side
opportunity the release created (§2).

## 0. What was checked, and how it came back

| Surface | 2.1.226 | 2.1.228 |
| --- | --- | --- |
| control-protocol `subtype:_("…")` schema set | 91 | 91, **byte-identical** |
| dialog kinds (`refusal_fallback_prompt` / `fable_overage_consent_prompt` / `mcp_url_elicitation`) | 19 / 5 / 4 | 19 / 5 / 4 |
| `supportedDialogKinds` | 13 | 13 |
| `getInitializeState(){return{…}}` shape | `current_model`, `current_permission_mode` | same |
| `--help` flag set / subcommand set | — | **no additions, no removals** |
| hidden `--permission-prompt-tool` / `"stdio"` | 20 / 157 | 20 / 157 |
| `--replay-user-messages` | 11 | 11 |
| `custom-title` (the `/rename` record) | 26 | 26 |
| `total_cost_usd` | 26 | 26 |
| `crossSessionInbound` | 25 | 25 |
| `<cross-session-message from= from-name=>` wrapper + `</…>` sentinel | — | unchanged, same attribute precedence |
| `claude agents --json` | `[{pid,cwd,kind,startedAt,sessionId,name}]` | same (verified live, not just by literal) |
| settings schema keys | 280 | 282 (`ask_user`, `branch` — neither a user setting) |

So: `claude.rs` / `agents.rs` spawn args, `controlProto.js`, `elicitProto.js`'s
`SUPPORTED_DIALOG_KINDS`, `permCard.js`, `peerMsg.js`, `rewindProto.js`, the result-frame cost
parsing and `usage.rs` all keep working untouched. **No breaking change to address.**

## 1. New headless fatal-result frames — the panel drops their message

2.1.228 factors the fatal `result` frame into one helper (`vXh`, @stringsdump) and calls it from
**two new sites** that 226 didn't have:

- stdout write failure —
  `Could not write a message to the output stream (<err>); the session has ended.`
  (+ ` You can resume this conversation.` when resumable)
- an internal error inside `runHeadless` — `An internal error ended the session (<err>).`
  (new telemetry `tengu_headless_fatal_error` carrying `site`, `message_type`,
  `control_subtype`, `drained_message_count`, `outstanding_stdout_bytes`, `stdout_destroyed`;
  new guard literal `"runHeadless rejected during shutdown"`)

Both write to stdout — so both land in `out.ndjson` and reach the panel — then `exit(1)`. The
frame is:

```json
{"type":"result","subtype":"error_during_execution","is_error":true,"num_turns":0,
 "duration_ms":0,"total_cost_usd":0,"errors":["<the message>"], …}
```

Note what is **not** there: `result`. The `errors[]` array carried the text in 226 too, but only
from two rare paths (sandbox-unavailable, one shutdown path); 228 routes the common I/O and
internal-error failures through it as well.

term.hut's `result` handler (`ui/src/claude.js`) reads `m.result` and falls back to `m.subtype`,
so today these render as a bare `error_during_execution` err-line with the cause discarded —
and the first of the two is exactly what a full disk or a broken FIFO on a detached agent
produces, i.e. the case where the user most needs the sentence. The text does survive in the
agent's `err.log` (the CLI also writes `Error: …` to stderr), just not in the panel.

**Fixed.** `resultErrorText(m)` in `ui/src/resultErrors.js` picks whichever field the CLI used —
`result` when non-empty, else `errors[]` joined onto their own lines, else null so the caller
still falls through to the subtype — and `claude.js` feeds it to both `explainResultError()` and
the err-line. Pinned in `ui/test/resultErrors.test.js`.

## 2. Terminal-side: 2.1.228 added an XTVERSION probe, and term.hut doesn't answer it

Genuinely new in 228 (`xtversionName` 0 → 7 occurrences, `nativeCursorEnabled` 0 → 8): the CLI
now fingerprints its terminal at startup instead of trusting `TERM_PROGRAM`. The probe (`FEd`)
runs in order, and each step gates the next:

1. **XTVERSION** (`CSI > 0 q`). Reply → `XTVERSION: terminal identified as "<name>"`; silence →
   `XTVERSION: no reply (terminal ignored query)`. Under tmux the name is re-resolved via
   `tmux display-message -p '#{client_termtype}'`.
2. **DECRQM(2026)**, the synchronized-output query — *skipped entirely* when step 1 got no
   reply: `let r=!t||TERM_PROGRAM==="Apple_Terminal"`, logging
   `DECRQM(2026): skipped (no XTVERSION reply) → sync unsupported`.
3. **DECSTBM** (scroll-region rendering) reported as `enabled`/`gated`; behind
   `CLAUDE_CODE_DECSTBM` + the `tengu_marlin_porch` flag, and refused under tmux/zellij/screen.
4. `tengu_terminal_probe` telemetry: `xtversion` (or `no_reply`), `is_ssh`, `multiplexer`,
   `term_rows`/`term_cols`, `mouse_mode`, `dec2026_allowlist`, `renderer_entry_path`.

The identification then drives behavior: `kA()` — the "this is an xterm.js-family terminal"
predicate that turns on the wheel-flood mitigation and the VS Code-terminal compatibility path —
is `TERM_PROGRAM==="vscode" || xtversionName.startsWith("xterm.js")`. There is a matching
`startsWith("ghostty")` branch, and a new `nativeCursorEnabled` path
(`CLAUDE_CODE_NATIVE_CURSOR`, forced on by `CLAUDE_CODE_ACCESSIBILITY`).

Where term.hut lands today, against the vendored `@xterm/xterm` 6.0.0:

- **XTVERSION: not implemented by xterm.js** (no `XTVERSION`/`>|` in the bundle) → `no_reply`.
  `TERM_PROGRAM=term.hut` (`main.rs:312`) doesn't match either branch, so a `claude` running in a
  term.hut pane is treated as a generic unknown terminal and gets **none** of the xterm.js
  workarounds VS Code's terminal gets.
- **DEC 2026: xterm.js 6.0 supports it** — it tracks `decPrivateModes.synchronizedOutput` on
  set/reset and answers DECRQM with the `$y` report. But because step 2 is gated on step 1, the
  CLI never asks, and concludes `sync unsupported`. term.hut is paying for a capability it has.
- **OSC 11: xterm.js 6.0 does answer** (`registerOscHandler(11, setOrReportBgColor)`), so the
  `osc11Responsive` half of the probe is already fine.

**Fixed.** `ui/src/xtversion.js` builds the reply and `terminals.js` registers the CSI handler
(`{prefix:">", final:"q"}` — free, xterm.js only claims `>c`), writing
`ESC P > | xterm.js(6.0.0) ESC \` back up the PTY via `pty_write`. Ps values other than 0 return
false and fall through to xterm's own parsing rather than getting a wrong answer. The name is the
*emulator*, not term.hut: that's what a TUI adapts its rendering to, and Claude Code keys its
compatibility path off exactly the `xterm.js` prefix. `XTVERSION_NAME` has to be bumped by hand
when the bundle is re-vendored (the UMD build exports no version constant) — noted in
`ui/vendor/xterm/README.md`.

Worth doing on its own merits: XTVERSION is the standard identification query, and every other
TUI that asks was getting silence from us too.

To confirm it end-to-end (this can't be unit-tested — it needs a real PTY): run `claude --debug`
in a term.hut pane and look for `XTVERSION: terminal identified as "xterm.js(6.0.0)"` followed by
`DECRQM(2026): status=… → sync supported`. Before the change both lines read `no reply` /
`skipped (no XTVERSION reply) → sync unsupported`.

## 3. Terminal title spinner glyphs

The changelog's "reduce tab-bar jitter" item is a two-element array in the REPL module:
`["⠂","⠐"]` (⠂ ⠐, braille) → `["◐","◑"]` (◐ ◑). Cadence and format are
unchanged: the title is `` `${frame} ${title}` `` swapped every 960 ms while busy, with `✳`
(U+2733) as the idle prefix, and `/rename` still feeds it unless `terminalTitleFromRename:false`.

For term.hut this is behavior in a **terminal tab** (the chat panel never sees a title): every
960 ms `term.onTitleChange` → `setTitle` → `renderStrip()` for the focused pane. That was already
true in 226 — the new glyphs change what the label looks like, not how often it churns. If the
tab strip ever visibly jitters, stripping a leading spinner/idle glyph (`◐◑✳`, plus the old
braille pair for older CLIs) from the tab label is the fix; the CLI's own change is aimed at the
same symptom in other terminals.

## 4. Cross-session messaging — fixes below the wire, no new surface

- *"starting without an inbox in the first session after install or upgrade"* is fixed inside the
  uds-messaging layer (new `cross_session_inbox_auth` telemetry, `ENOINBOX` / `no_live_inbox` /
  `"no live inbox registered for the target pipe"`). It's a real gain for term.hut agents —
  a freshly spawned session right after a CLI upgrade is now reachable by peers — and it needs
  nothing from us.
- *"sender and body now display inline"* is **TUI rendering only**. The wire wrapper is
  identical: `<cross-session-message from="…" from-name="…">` … `</cross-session-message>`, and
  the CLI's own label precedence is still `from-name` → `from` → `"peer"` — which is exactly what
  `peerMsg.js:37` already implements. The Remote-Control-name-as-sender improvement just means
  `from-name` is populated more often; term.hut already prefers it.
- New inbound classification kind **`slack-ping`** (0 → 18 occurrences), alongside `peer`,
  `channel`, `observer`, `teammate-message`. It is a classifier value, not a wire tag — there is
  no `<slack-ping>` literal, and the wrapper-tag array
  (`bash-input`…`local-command-caveat`) is unchanged. Nothing to render.

## 5. New `compaction` content block — ignored safely

The bundled SDK gained a `compaction` content-block type and a `compaction_delta`
(`content_block_delta`), alongside `citations_delta`. In `stream.js`, `content_block_start`
creates a `liveBlocks` entry only for `text`/`thinking`/`tool_use`, and `content_block_delta`
returns early when there's no entry — so a compaction block streams past invisibly rather than
rendering as a stray element. `handleAssistant` matches block types explicitly, same result.
No change needed; noted so the next reader doesn't mistake it for a gap. The existing
`compact_boundary` divider is untouched.

## 6. Session cleanup vs. the project memory folder — term.hut is clear

The changelog fixes the CLI deleting *inside* `~/.claude/projects/<proj>/memory/` during session
cleanup. term.hut has its own deleters and they were checked, because this is the same directory
tree: `sessions_clear` (`main.rs:2320`) walks one level and removes only entries whose extension
is `jsonl`; the ssh arm globs `"$root"/*/*.jsonl`; `session_delete` targets `<id>.jsonl` behind
`check_session_id`. No recursion, no non-`.jsonl` deletion — the memory folder (`.md` files, one
level deeper) is out of reach in both arms. Nothing to change.

## 7. Misc (informational)

- Write tool: newer models may now overwrite an unread existing file (Edit's rule); older models
  still require the read. Tool-chip rendering is unaffected.
- Skills synced from claude.ai are sanitized/labeled and can no longer shadow local commands or
  MCP prompts, and don't run `!` commands or expand `@` files locally. No change to the
  `slash_commands` array in the `init` frame or to the `commands` list from `initialize`.
- Vertex AI credential failures now fail fast instead of retrying for minutes; the compaction
  progress UI gained the retry countdown and stall hint (TUI).
- *"Fixed interactive sessions that could stop redrawing entirely, while the process kept
  running, after a rare internal layout error"* — the TUI freeze. Relevant to term.hut only as a
  reason to recommend users update: it could strand a `claude` running in a terminal pane.

## 8. What the 2.1.228 vsix shows — side questions (`/btw`)

The extension is still the reference consumer of the same headless protocol, so its webview is
where a *usable* feature shows up first. 226 → 228: the webview grew ~93 KB, the extension ~260 KB,
and the contributed commands / keybindings / settings didn't change at all. The whole visible
delta is one feature.

New host↔webview message types (226 → 228): `side_question_response`, `search_result`, `session`,
`control_cancel_request` — and the new CSS class families are `.question`, `.answer`,
`.exchange`, `.thread`, `.pendingGlyph`, `.spark`, `.inputActions`. (Note `control_cancel_request`:
the extension is only now handling what the panel has handled since the 223 notes.)

**Side questions are a client→CLI `control_request` the panel could already send today** — the
subtype is in the CLI at 27 occurrences in *both* 2.1.226 and 2.1.228, so it needs nothing above
the floor term.hut already enforces. 228 is just when the extension shipped a UI for it.

Wire contract, from the CLI binary (authoritative) and `extension.js` (`askSideQuestion`):

```jsonc
// →  control_request
{"subtype":"side_question","question":"…",
 "history":[{"question":"…","response":"…","fallback_notice":"…"}]}   // history optional
// ←  control_response.response
{"response":"…"|null, "synthetic":false,
 "refusal_fallback":{"original_model":"…","fallback_model":"…","content":"…"}}
```

What the CLI does with it: a **one-off, tool-less** model call against the live conversation's
context. Its system reminder is explicit — *"no tools available — you cannot read files, run
commands, search, or take any actions… This is a one-off response — there will be no follow-up
turns… ONLY provide information based on what you already know from the conversation context"* —
and a model that reaches for a tool anyway gets converted to *"(The model tried to call a tool
instead of answering directly. Try rephrasing or ask in the main conversation.)"*. It does not
consume a turn, does not enter the transcript, and — the whole point — does not interrupt a
running turn. Refusals: `Side questions cannot use tools`, `Session is shutting down`,
`Side questions aren't available when viewing a session read-only`, `This remote connection
doesn't support side questions`. Cancellable (`tengu_sdk_side_question_cancelled`).

The thread is **client-side state**: the CLI keeps no memory between side questions, so follow-ups
work only because the client replays prior `{question, response, fallback_notice}` pairs in
`history`. The extension's UI is a small panel — header with a `✻` spark and a Clear button, a
scrolling thread of question/answer pairs, `✻ Answering…` while pending, a 2-row textarea
("Ask a side question", Enter or ⌃⏎ per the send preference, Escape to close), and five item
kinds: `answer` (with `⚠ <fallbackNotice>` above it when the model fell back), `synthetic`,
`no-answer`, `error`, `cancelled`. It supersedes an in-flight question per session and times out
at 300 s.

Why it fits term.hut specifically: the panel already owns the client→CLI half of the control
protocol (`controlProto.js`'s pending map, proven by `rewind_files`), so this is a send plus a
correlated response — no new transport, no new spawn flags, and it works on a detached agent over
the FIFO like everything else. And it's most valuable exactly where term.hut is strongest: a
long turn running in a background anchor, and a question you want answered *now* without
interrupting it. The CLI's own TUI entry point is `/btw <your question>`, which the composer's
slash popup could mirror.

**Implemented.** `sideQuestionProto.js` owns the wire shape and the thread rules (which exchanges
become history — only answered ones; a synthetic notice is not an answer), `sideQuestion.js` the
panel, and `claude.js` routes `/btw` and `/btw <question>` to it. Two deliberate departures from
the extension:

- **Closing doesn't withdraw.** Escape is a cheap keystroke and the answer is often seconds away,
  so a hidden panel keeps its question running and has the answer waiting when reopened.
  Withdrawing is reserved for the cases where the answer truly can't matter: superseded by a newer
  question, or cleared.
- **A withdrawal is a real cancel.** `control_cancel_request` — the same client→CLI frame the SDK
  writes when its caller aborts, which the CLI handles via `handleControlCancelRequest` — so a
  superseded question stops costing a model call instead of just being ignored on arrival.

Also: side threads are per-conversation and deliberately not persisted (the CLI holds no
side-question state either, and none of this reaches `out.ndjson`, so a re-attach has nothing to
replay), and a session reset clears them — those answers were about a context that no longer
exists, so replaying them as `history` would misinform the new session.

Smaller, unrelated: tool results can contain `search_result` content blocks (web-search
citations); the 228 extension flattens them to text with `source`/`title`, while `clip.js`'s
`toolResultParts` skipped any block that wasn't `text` or `image`, so such a result rendered
blank. Pre-existing, not a 228 change — **now flattened** the same way, headed with
`<title> — <source>` so a citation still says where it came from.

## 9. Implications for term.hut

- **Nothing is broken; no protocol work was required.** 2.1.228 is verified against the panel.
- **Leave `CLI_VERIFIED` at 2.1.226.** It is a hard floor that closes chat on older CLIs, and
  since 226 → 228 changed no surface the panel touches, raising it would lock out working
  installs for no protocol reason. This document is the record that 227/228 were audited.
- **Done (chat):** `result` frames that carry their message in `errors[]` now render it — §1.
- **Done (terminal):** the panes answer XTVERSION, which also re-opens the DEC 2026
  synchronized-output probe — §2. Needs the one manual check noted there.
- **Done (chat):** side questions / `/btw`, and `search_result` tool-result blocks — §8.
- Optional, unchanged from the 226 notes: pre-trusting agent workdirs in `~/.claude.json` if
  hooks/statusLine ever turn up inert inside detached agents.
