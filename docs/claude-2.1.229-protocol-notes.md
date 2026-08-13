# Claude Code 2.1.228 → 2.1.229 parity — protocol/UX notes

Same method as the 228 notes: the protocol half is diffed from the **installed CLI binaries**
(`~/.local/share/claude/versions/{2.1.228,2.1.229}`), so the audit reads the exact artifact
term.hut spawns. Counts below come from literal/schema extraction over those binaries — a
consistent *sample* of each surface, not a proof of exhaustiveness — and every conclusion that
mattered was confirmed a second way (a live `claude agents --json`, the changelog, the repo's own
code).

Unlike 226→228, the vsix was **not** pulled this time. The two `[VSCode]` items in the changelog
(a resizable `/btw` panel, sidebar session groups) are self-describing, and neither implies a
protocol change — §8 of the 228 notes existed because a *new control subtype* was hiding behind
the extension's UI, and nothing here suggests that again.

Headline: **SAFE.** The control-protocol subtype set is byte-identical, nothing term.hut parses
moved, and no fix was required to keep working. Three of the release's fixes land on code paths
term.hut owns; all three were already safe here, and are recorded below because "we checked" is
the point of this document. One item was worth taking on its own merits (§4).

## 0. What was checked, and how it came back

| Surface | 2.1.228 | 2.1.229 |
| --- | --- | --- |
| control-protocol `subtype:X("…")` schema set | 91 | 91, **byte-identical** |
| dialog kinds (`refusal_fallback_prompt` / `fable_overage_consent_prompt` / `mcp_url_elicitation`) | 16 / 5 / 4 | 16 / 5 / 4 |
| `supportedDialogKinds` | 7 | 7 |
| `side_question` / `control_cancel_request` | 23 / 40 | 23 / 40 |
| `custom-title` (the `/rename` record) | 20 | 20 |
| `total_cost_usd` | 14 | 14 |
| `replay-user-messages` | 11 | 11 |
| `crossSessionInbound` / `cross-session-message` | 16 / 12 | 16 / 12 |
| `xtversionName` / `nativeCursorEnabled` | 2 / 3 | 2 / 3 |
| `slack-ping`, `compaction_delta`, `search_result` | 18 / 3 / 10 | 18 / 3 / 10 |
| `claude agents --json` | `[{pid,cwd,kind,startedAt,sessionId,name}]` | same (verified live) |
| `--permission-prompt-tool` literals | 13 unique | **17 unique** |

So `claude.rs` / `agents.rs` spawn args, `controlProto.js`, `elicitProto.js`, `permCard.js`,
`peerMsg.js`, `rewindProto.js`, `sideQuestionProto.js`, the result-frame cost parsing and
`usage.rs` all keep working untouched. **No breaking change to address.**

The one moved row is informational: 2.1.229 hoists the `--permission-prompt-tool` startup errors
into constants, adds a *"must be an MCP tool"* validation, and redacts the tool name in the
message. term.hut deliberately doesn't pass that flag (README: interactive approval rides the
control protocol instead), so nothing here reaches us.

**Leave `CLI_VERIFIED` at 2.1.226** (`ui/src/claude.js`). It is a hard floor that closes chat on
older CLIs, and 228 → 229 changed no surface the panel touches; raising it would lock out working
installs for no protocol reason. This document is the record that 229 was audited.

## 1. `ListAgents` gained `offline` / `cloud` — the CLI's JSON did not

The changelog's *"`ListAgents` now marks disconnected Remote Control sessions as `offline` and
labels your cloud sessions as `cloud`"* reads like it touches `agents.rs`, which shells out to
`claude agents --json`. It doesn't: `ListAgents` is the **model-facing tool**, a different surface
from the CLI subcommand.

Verified live against 2.1.229 rather than by literal count — the subcommand still returns exactly

```json
[{"pid":…,"cwd":"…","kind":"interactive","startedAt":…,"sessionId":"…","name":"…"}]
```

with the same six keys and the same `kind` vocabulary (`kind:"remote-control"` appears twice in
both binaries, unchanged). Nothing to do.

## 2. The whitespace-only 400 — term.hut can't produce one

*"Fixed SDK and `--input-format stream-json` sessions getting a 400 API error when a
whitespace-only message was submitted"* names term.hut's exact spawn mode, so it was traced end to
end. The panel is already safe on both paths that can send a turn:

- `send()` (`ui/src/claude.js`) trims the composer and returns early on `!text && !atts.length`,
  so whitespace alone never becomes a turn.
- `buildBlocks()` (`ui/src/attachKinds.js`) appends the text block only `...(text ? … : [])`, so an
  attachments-only message carries no empty text block either — which is the shape that actually
  provokes the 400.

No change. The CLI-side fix still matters to anyone driving a term.hut agent from outside the
panel, and it's one more reason to be on 229.

## 3. Non-string `glob` / `file_path` / `command` — one spot hardened

*"Fixed a crash to the error screen (including on `--resume` of the affected session) when a tool
call had a non-string `glob`, `file_path`, or `command` value."* A model can emit these, so the
panel's own rendering of the same fields was checked:

- `toolSummary()` wraps in `String(toolHint(inp) ?? "")` — safe.
- `editHint()` wraps in `String(s ?? "")` — safe.
- `stream.js` assigned `parsed.file_path` **raw** to `b.run.dataset.path`. `dataset` stringifies
  whatever it is given, so an object became the literal `"[object Object]"` and `claudeEdited()`
  went off to open a file by that name.

**Fixed**: that assignment is now guarded on `typeof parsed.file_path === "string"`. Not a crash
here — the editor-follow just failed — but it's the same class of bug the CLI fixed, on the same
inputs.

## 4. `/btw` grew a resizable panel in VS Code — and now here

The one item in the release aimed squarely at a feature term.hut shipped in the 228 parity pass:
*"[VSCode] Made the `/btw` side-question panel resizable by dragging its boundary."* The panel here
was a fixed 22 rem box, which means scrolling to read an answer that would have fit.

**Implemented.** The panel's top edge is now a grip (it grows upward, so that's the only edge that
can move), the height persists in `uiState.sideqHeight`, double-click restores the stylesheet's
default, and ↑/↓ resize it when the grip has focus so it isn't drag-only. The geometry —
direction, the floor, the ceiling, and re-clamping a remembered height into a window that has
since shrunk — is pure in `ui/src/panelResize.js` and pinned in `ui/test/panelResize.test.js`.

## 5. Better "prompt is too long" text — rendered, and sharpened underneath

*"Improved 'prompt is too long' errors to explain why automatic compaction could not recover."*
The improved sentence arrives as the `result` frame's text, which `resultErrorText()` already
renders verbatim — so the gain needed nothing from us.

What was missing is the case where it *doesn't* arrive: a bare `Prompt is too long` from a 400,
with no explanation attached. `explainResultError()` now rewrites that one into a sentence that
says what happened and what's left to do, keeping the `N tokens > M` counts when the error carries
them. Critically it **passes the CLI's own explanation through untouched** (detected by
`cannot be compacted`) — substituting a generic sentence for the better one would drop the only
part that says what to actually do.

## 6. Terminal-side: the 228 spinner note, now acted on

The 228 notes recorded the busy-spinner glyph change (`⠂ ⠐` → `◐ ◑`, `✳` idle) and flagged tab-label
churn as an optional fix. It's now done, because the churn is real: the title is
`` `${frame} ${title}` `` swapped **every 960 ms**, and each arrival ran `setTitle` → `renderStrip()`.

`ui/src/termTitle.js` strips a leading frame — all three generations, so an older CLI (still
supported at the 2.1.226 floor) is covered too — and `setTitle` now returns early when the cleaned
title is unchanged. Stripping alone wouldn't have fixed it; the early return is what stops the
twice-a-second re-render.

## 7. Rest of the changelog, and why it doesn't reach us

- **SSE keepalives on Vertex/Bedrock gateways, MCP OAuth using `127.0.0.1`, Vertex/Bedrock and
  OTel gateway fixes, self-hosted-runner and Windows fixes, plugin marketplace `command` sources,
  `CLAUDE_CODE_WORKFLOW_PREFIX_STAGGER_MS`** — no surface term.hut touches.
- **"Long responses partly disappearing while streaming and being printed twice"** and the narrow
  terminal `RangeError` are TUI rendering. They matter to term.hut only as reasons to recommend
  updating: both strand a `claude` running in a *terminal pane*, and the RangeError could also
  crash `--continue`/`--resume` at startup.
- **`/commit-push-pr` no longer auto-approving dangerous git/gh flags** is a behavior change in the
  CLI's own command; permission surfacing here is unaffected.
- **32 MB request limit now failing once with a clear message** instead of retrying compaction —
  arrives as ordinary `result` text (see §5).

## 8. Watch item: a redirectable artifact viewer (not in the changelog)

Undocumented, but new in the binary and worth tracking: `appifact` literals go **0 → 39** and
`CLAUDE_CODE_ARTIFACT_VIEWER_BASE_URL` **0 → 4**. The `Artifact` tool itself is not new (291
occurrences in 228, and `claude.ai/code/artifact` URLs in both), so what 229 adds is the machinery
to point the viewer somewhere else.

If that env var becomes supported, term.hut could aim it at its own webview and open an artifact
in an editor tab instead of handing it to a browser — the anchored-workspace argument applied to
generated pages. Too speculative to build against now; re-check it each release.

## 9. Implications for term.hut

- **Nothing is broken; no protocol work was required.** 2.1.229 is verified against the panel.
- **`CLI_VERIFIED` stays at 2.1.226** — §0.
- **Done (chat):** the resizable `/btw` panel (§4), and the bare prompt-too-long rewrite (§5).
- **Done (chat):** non-string `file_path` no longer misdirects editor-follow (§3).
- **Done (terminal):** spinner frames stripped from tab labels, and the 960 ms re-render stopped
  (§6).
- **Still outstanding from the 228 notes:** the XTVERSION end-to-end check. It needs a real PTY —
  run `claude --debug` in a term.hut pane and look for
  `XTVERSION: terminal identified as "xterm.js(6.0.0)"` followed by `DECRQM(2026): … → sync
  supported`. A drift guard now pins `XTVERSION_NAME` to the vendored bundle's version
  (`ui/test/xtversionDrift.test.js`), but no test can confirm the wire exchange.
