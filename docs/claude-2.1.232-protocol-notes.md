# Claude Code 2.1.229 → 2.1.232 parity — protocol/UX notes

Same method as the 228/229 notes: the protocol half is diffed from the **installed CLI binaries**
(`~/.local/share/claude/versions/{2.1.229,2.1.231,2.1.232}`), so the audit reads the exact artifact
term.hut spawns. 2.1.230 has no changelog entry and never reached this channel; 2.1.231 is a
one-line MCP-OAuth fix and is folded in here. The vsix **was** pulled this time (`docs/anthropic.claude-code-2.1.232-darwin-arm64.vsix`,
gitignored like its predecessors) because 2.1.232 is a large release and the extension is the
reference *consumer* of this protocol — see §6.

Counts below come from literal/schema extraction over those binaries — a consistent *sample* of
each surface, not a proof of exhaustiveness. The two conclusions that changed behaviour here were
confirmed a second way, by running the CLI (§2, §3).

Headline: **SAFE.** The control-protocol subtype set and the whole stream-message discriminant set
are byte-identical, the CLI's flag and subcommand surface is identical, and nothing term.hut parses
moved. **No breaking change to address.** Two items were worth taking on their own merits, and one
of them (§2) is the most valuable thing in this release for term.hut: the panel has been sending
turns the CLI files as *unclassified* rather than *human*, which silently disables two
prompt-expansion features — including the one 2.1.232 just added.

## 0. What was checked, and how it came back

| Surface | 2.1.229 | 2.1.232 |
| --- | --- | --- |
| control-protocol `subtype:X("…")` schema set | 91 | 91, **byte-identical** |
| stream-message `type:X("…")` discriminants | 214 | 214, **byte-identical** |
| `--help` subcommand set / option set | — | **identical, both** (run, not extracted) |
| dialog kinds (`refusal_fallback_prompt` / `fable_overage_consent_prompt` / `mcp_url_elicitation`) | 16 / 5 / 4 | 16 / 5 / 4 |
| `supportedDialogKinds` | 7 | 7 |
| `control_cancel_request` | 40 | 40 |
| `side_question` | 23 | 22 — **minifier only** (12 / 12 identical normalized contexts) |
| `crossSessionInbound` / `cross-session-message` | 16 / 12 | **22** / 12 — §5 |
| `custom-title` (the `/rename` record) | 20 | 20 |
| `total_cost_usd` / `replay-user-messages` | 14 / 11 | 14 / 11 |
| `xtversionName` / `nativeCursorEnabled` | 2 / 3 | 2 / 3 |
| `slack-ping`, `compaction_delta`, `search_result` | 18 / 3 / 10 | 18 / 3 / 10 |
| terminal-title spinner glyphs (`◐` / `◑` / `✳`) | 20 / 2 / 6 | 20 / 2 / 6 |
| `/context` legend format (`tokens (` sites) | 73 | 73 |
| `appifact` / `CLAUDE_CODE_ARTIFACT_VIEWER_BASE_URL` | 39 / 4 | 39 / 4 (§7) |
| `claude agents --json` | `[{pid,cwd,kind,startedAt,sessionId,name}]` | same (verified live) |
| `raw_max_tokens` / `tokens_over` / `over_limit` | 0 / 0 / 4 | **5 / 3 / 7** — §4 |
| vsix control-protocol subtypes (ext + webview) | 42 (2.1.228) | 42, **identical** |
| vsix contributed commands / settings | — | **no additions, no removals** |

So `claude.rs` / `agents.rs` spawn args, `controlProto.js`, `elicitProto.js`, `permCard.js`,
`peerMsg.js`, `rewindProto.js`, `sideQuestionProto.js`, `stream.js`, `termTitle.js`,
`contextCard.js`, the result-frame cost parsing and `usage.rs` all keep working untouched.

**Leave `CLI_VERIFIED` at 2.1.226** (`ui/src/claude.js`). It is a hard floor that closes chat on
older CLIs; 229 → 232 changed no surface the panel touches, and raising it would lock out working
installs for no protocol reason. This document is the record that 232 was audited.

## 1. Correction to the 229 notes: term.hut *does* pass `--permission-prompt-tool`

The 229 notes dismissed that release's new *"must be an MCP tool"* validation with "term.hut
deliberately doesn't pass that flag." That is wrong about the code — `agents.rs` pushes
`--permission-prompt-tool stdio` on every spawn, and has since the panel existed. The conclusion
still held, for a different reason, and it is worth writing down so it isn't re-derived under
pressure later:

```js
function UCg(e,t,r,n){if(e==="stdio")return t.createCanUseTool(n);if(!e)return async(i,s,a,…
```

`stdio` is a sentinel that short-circuits **before** the MCP-tool lookup, so neither the new
validation nor its "not found / must be an MCP tool" errors can reach a term.hut spawn. Verified by
running the panel's exact arg vector against 2.1.232 (`-p --input-format stream-json
--output-format stream-json --include-partial-messages --verbose --forward-subagent-text
--replay-user-messages --permission-mode default --permission-prompt-tool stdio`): clean
`result: success`.

## 2. Turns were unclassified, not human — and 2.1.232 widened what that costs

The stream-json user frame has a documented, client-settable `origin` field:

```js
qEc=…H0("kind",[ve({kind:At("human")}),ve({kind:At("channel"),server:F()}),ve({kind:At("peer"),…
L4u(e,t){if(t)return;return typeof e==="object"&&e!==null&&"kind"in e&&e.kind==="human"?{kind:"human"}:void 0}
```

`human` is the only variant a client may assert (the rest are server-attested), and the CLI reads
it off the incoming frame as `L4u(kt.origin,!1)`. term.hut never set it, so every composer turn was
filed as **unclassified**. Two of the CLI's prompt-expansion passes are gated on
`isHumanTypedPrompt`, which is `origin?.kind === "human"` — *not* the looser "absent counts as
human" test used elsewhere:

- **`workflow_keyword_request`** — the `ultracode` keyword. Typing it in term.hut did nothing at
  all; typing it in a terminal pane worked. Same CLI, same account.
- **`peer_mentions`** — new in 2.1.232, the `@session-name` mention that resolves to a live Claude
  session for `SendMessage`.

Nothing else distinguishes `{kind:"human"}` from absent: `HZ` and `dce` already treat absent as
human, and the one test that *does* differ (`TLs`, "unclassified") is only consulted for `isMeta`
messages, which this path never sends.

**Fixed** in `agents.rs`: `agent_send` now emits `"origin":{"kind":"human"}`. Verified end to end
rather than by reading — the same prompt through the same spawn, with and without the field:

```
with    -> 'YES'      # "does a system-reminder in this turn mention ultracode being on?"
without -> 'NO'
```

The replay echo carries `origin` back on `--replay-user-messages`, which the panel ignores as an
unknown key. All four `agent_send` call sites (queue flush, composer send, run-in-background,
`/rename`) carry composer-typed text, so a single origin at the Rust layer is the right altitude.

Caveat recorded honestly: **peer `@`-mentions did not resolve in a probe**, with or without the
field. Their expansion sits behind a server rollout flag (`ag()` →
`tengu_harbor_kite`, forceable with `CLAUDE_CODE_HARBOR_KITE`), and forcing the flag on in a `-p`
session still produced no resolution — a headless session may have no peer directory to resolve
against. The `origin` field is *necessary* for that path; it is not on its own *sufficient*, and
that half is still unproven here. The `ultracode` half is proven.

## 3. What 2.1.232 changes about session names — display only

*"Interactive sessions on one machine now keep unique names"* reads like it touches `agents.rs`,
which shells out to `claude agents --json`. It doesn't change the shape: verified live against
2.1.232, still exactly

```json
[{"pid":…,"cwd":"…","kind":"interactive","startedAt":…,"sessionId":"…","name":"…"}]
```

with the same six keys. term.hut renders `name` and keys nothing on it (`agents.js`
`renderExternalSessions`, and `externalSessions()` matches on session id and pid), so pre-232
duplicate names — there are live ones on this machine right now — were never a correctness problem
here and the new uniqueness isn't either.

## 4. New in the context payload: `raw_max_tokens` and `over_limit`

The `get_context_usage` control response grew three fields:

```
raw_max_tokens   the window usage is measured against (autocompact window, not always the model's limit)
percentage       rounded total_tokens / raw_max_tokens, 0-100+
over_limit       {tokens_over, kind: "hard_limit" | "compaction_window"}  — present only when over
```

`kind` is the interesting one: `hard_limit` means the API will refuse past this point,
`compaction_window` means it's a compaction-policy boundary that may or may not coincide with the
model's real limit.

term.hut's `contextCard.js` doesn't see any of this — it **parses the rendered `/context` text**
with two regexes over the legend. That text format is unchanged (73 sites, both builds), so nothing
broke. It is, however, the reason the new fields are invisible here. See §8.

## 5. `crossSessionInbound` grew a `/config` row, not a new wire

The 16 → 22 jump is UI and settings plumbing, not protocol: 2.1.232 adds `/config` rows for
**"Messages from your other sessions"** (`accept` / `hold` / `refuse`) and **"Dialog expiry"**, plus
the precedence prose that comes with them (a repo may only tighten; managed settings win).

term.hut already passes `crossSessionInbound` through `--settings` as `flagSettings`
(`agents.rs`), with the same three values, and the enum is unchanged. Inline `--settings` JSON was
smoke-tested against 2.1.232 and still parses.

`dialogExpiry` is not new either (`"60s" | "5m" | "10m" | "never"`, default `5m`), but it is worth
naming because it is the deadline **on term.hut's own answers**: it is how long a permission or
user dialog forwarded to a remote client stays parked before resolving to its safe no-action
default, and how long a held peer message waits. When it fires, the request arrives back as a
`control_cancel_request`, which `cancelControl()` already renders as `— cancelled` with the card's
controls dead. Nothing to fix; see §8 for the case for exposing it.

## 6. What the 2.1.232 vsix shows — and one thing it shows term.hut was missing

The extension consumes the **same 42 control-protocol subtypes** as 2.1.228 and contributes no new
commands or settings. Its diff is three things: session groups in the sidebar
(`get_session_groups` / `update_session_groups`, a webview↔extension RPC with no CLI surface), the
GitLab secret-redaction patterns, and an "auto mode is now the default" dismissible notice.

The fourth thing is a parity item. The `/btw` resize handle term.hut copied in the 229 pass now
reads:

```jsx
role:"separator", tabIndex:0, "aria-orientation":…, "aria-label":"Resize side question panel",
"aria-valuemin":s, "aria-valuenow":a?.size, "aria-valuemax":a?.max
```

term.hut's grip had the role, the label (same wording, independently), the orientation and the
arrow keys — but **no value**. A focusable `role="separator"` is a window splitter, and a splitter
with no `aria-valuenow` is a slider a screen reader can't read out: the arrow keys move it and
nothing says where it landed.

**Fixed.** `announceHeight()` in `ui/src/sideQuestion.js` sets `aria-valuenow`/`-valuemin` on every
height change — drag, keyboard, restore-on-open, and double-click reset — and sets `aria-valuemax`
only when the room above the composer was actually measurable, because `clampPanelHeight` applies
no ceiling when it wasn't and advertising one the clamp won't enforce would be a lie. That bound is
now `panelCeiling()` in `panelResize.js`, shared with the clamp so the two cannot drift, and pinned
in `ui/test/panelResize.test.js`.

## 7. Rest of the changelog, and why it doesn't reach us

- **Subagent forking on by default, background-by-default agent spawns, the updated agent panel,
  `/code-review` at high+ running in the background** — all interactive-TUI behaviour. term.hut
  spawns `-p`, and depth-2+ activity already rides `--forward-subagent-text`.
- **Remote Control** (six fixes), **self-hosted runners**, **Bedrock/Vertex/gateway**, **mTLS
  rotation**, **PowerShell and Git-Bash permission bypasses**, **Windows paths**, **GitLab
  marketplaces and `glab` sandboxing**, **plugin marketplace races**, **Cowork memory imports** —
  no surface term.hut touches.
- **Nested git repos no longer inherit trust from a parent** — checked, because `claude.rs` writes
  `hasTrustDialogAccepted`. The trust walk now stops at the repository root instead of climbing
  past it; term.hut grants at the *exact* project path, which the CLI checks first, before any
  walk. Unaffected.
- **Bash input redirections (`< file`) now permission-checked** — more `can_use_tool` requests of
  the shape the panel already renders, not a new shape.
- **`raw_max_tokens` aside**, the 32 MB and "prompt is too long" paths still arrive as ordinary
  `result` text, which `explainResultError()` handles (229 notes §5).
- **Watch item, still open:** `appifact` / `CLAUDE_CODE_ARTIFACT_VIEWER_BASE_URL` are **unchanged**
  at 39 / 4 — the redirectable artifact viewer flagged in the 229 notes §8 did not move this
  release. `artifact-sandbox` and `artifact-components` are new literals but sit on the claude.ai
  side. Re-check next release.

## 8. Implications for term.hut

- **Nothing is broken; no protocol work was required.** 2.1.232 is verified against the panel.
- **`CLI_VERIFIED` stays at 2.1.226** — §0.
- **Done (chat):** turns now carry `origin:{kind:"human"}`, which turns the `ultracode` keyword on
  and is the precondition for peer `@`-mentions (§2).
- **Done (chat):** the side-question grip reports its value to assistive tech (§6).
- **Corrected:** the 229 notes' claim about `--permission-prompt-tool` (§1).
- **Proposed, not built** — in the order I'd take them:
  1. **Peer `@`-mentions in the composer typeahead.** The `@` popup already does files; the drawer
     already lists *other sessions on this host* read-only, from the same registry. Offering those
     names in the popup turns a viewer into an addressable one, and §2 removed the blocker. Gate on
     the rollout flag being live — verify resolution actually fires before shipping UI for it.
  2. **Read the context card off `get_context_usage` instead of scraping `/context` text.** It is a
     control request term.hut already has the channel for; it would end the regex dependence on a
     rendered legend and bring `over_limit.kind` — "you are past the model's hard limit" vs "past a
     compaction boundary" are different messages to show a user (§4).
  3. **Expose `dialogExpiry` next to the existing `crossSessionInbound` picker.** Same `--settings`
     mechanism, same trusted-source rule, four values. It is the deadline on the user's own
     permission answers in a detached agent; `never` is a defensible choice for a panel that keeps
     the card on screen indefinitely, and today it is unreachable from term.hut (§5).
- **Still outstanding from the 228 notes:** the XTVERSION end-to-end check. It needs a real PTY —
  run `claude --debug` in a term.hut pane and look for
  `XTVERSION: terminal identified as "xterm.js(6.0.0)"` followed by `DECRQM(2026): … → sync
  supported`. The drift guard (`ui/test/xtversionDrift.test.js`) still pins the name to the
  vendored bundle, but no test can confirm the wire exchange.
