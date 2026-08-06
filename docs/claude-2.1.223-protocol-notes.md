# Claude Code 2.1.216 → 2.1.223 parity — protocol/UX notes

Extracted from `docs/anthropic.claude-code-2.1.223-darwin-arm64.vsix` (webview/index.js = wv,
extension.js = ext, resources/native-binary/claude = bin; zod protocol table at bin ~@261.75–261.88M).

## 1. Focus view (2.1.221)

Global boolean toggle (not per-message). Extension: setting `claudeCode.focusView`, command
"Toggle Focus view", ctrl+alt+f; chat command-menu entry `toggle-focus-view` / "Focus view" /
"Show only your prompts and Claude's responses". On toggle the backend is told via control_request
`{subtype:"apply_flag_settings", settings:{viewMode: enabled ? "focus" : null}}` (also sent at launch).

Fold construction (wv @4533593): message list rebuilt per turn into `{kind:"message"}|{kind:"fold"}`.
Turn boundary = real user message (type user, non-synthetic, no parentToolUseId, not ideDiagnostics).
Kept visible: user message, meta/compact/refusal messages, final assistant text message (last with
non-empty text, pending tools settled). Everything else → one fold:
`{key, messages:[{idx,msg}], toolCallCount, errorCount, hiddenRenderableCount, pendingToolName, inProgress, firstIdx}`.

Collapsed row text: `"${n} tool call(s)"` (+ `· ${errorCount} failed`) or `"${n} hidden step(s)"` (min 1).
Live: `"Running ${prettyToolName}…"` / `"Waiting for permission…"` as pulsing label.
Row: `div.focusFoldRow.timelineMessage.{dotProgress|dotFailure|dotSuccess}`, role=button, aria-expanded,
chevron; expansion is ephemeral per-fold state; fold auto-expands when a permission request targets a
message inside it (except AskUserQuestion). Dots: success #74c991, failure #c74e39, progress 1s blink;
running label 1.6s pulse; timeline 30px pad, 7px dot, 1px rail at 12px. (House style: use hsl equivalents.)

## 2. Plan approval (ExitPlanMode)

Arrives as normal `can_use_tool` with `tool_name:"ExitPlanMode"`, `input:{plan:"<markdown>"}`
(occasionally `planFilePath`). Header "Accept this plan?". Render input.plan as markdown.
Buttons:
1. "Yes, and auto-accept" — send separate control_request `{subtype:"set_permission_mode", mode:"acceptEdits"}`,
   then respond `{behavior:"allow", updatedInput:<input>, updatedPermissions:[]}`.
2. "Yes, and manually approve edits" — send `{subtype:"set_permission_mode", mode:"default"}`, respond
   `{behavior:"allow", updatedInput:<input>, updatedPermissions:[{type:"setMode", mode:"default", destination:"session"}]}`.
3. "No, keep planning" — `{behavior:"deny", message, interrupt}`; interrupt=true when no typed feedback;
   default message "User chose to stay in plan mode and continue planning", else standard rejection prefix + feedback.

Response envelope always:
`{"type":"control_response","response":{"subtype":"success","request_id":"<id>","response":{...behavior, "toolUseID":"<tool_use_id>"}}}`.

updatedPermissions shapes: `{type:"addRules", rules:[{toolName, ruleContent?}], behavior, destination}`,
`{type:"addDirectories", directories, destination}`, `{type:"setMode", mode, destination}`;
destination ∈ localSettings|userSettings|projectSettings|session|cliArg.

## 3. Nested subagent forwarding (2.1.219)

Requires `--forward-subagent-text` at spawn (or `forwardSubagentText:true` in initialize). Without it,
depth-2+ subagent text is NOT forwarded. No new chain field: every forwarded message carries
`parent_tool_use_id` = the immediate spawning Task tool_use id, plus `subagent_type` and
`task_description`. Reconstruct the chain by mapping tool_use ids already rendered (depth-2 messages
point at a Task tool_use that appeared inside forwarded depth-1 content). Forwarded user frames also
carry `isSynthetic` and `tool_use_result`.

## 4. Background task lifecycle events (all `{type:"system"}`, with uuid + session_id)

- `{subtype:"task_started", task_id, tool_use_id, description, subagent_type?, task_type, workflow_name?, prompt?, skip_transcript?}`
- `{subtype:"task_progress", task_id, tool_use_id, description, subagent_type, usage:{total_tokens,tool_uses,duration_ms}, last_tool_name, summary, workflow_progress}`
- `{subtype:"task_updated", task_id, patch:{status?, description?, end_time?, total_paused_ms?, error?, is_backgrounded?}}`
- `{subtype:"task_notification", task_id, tool_use_id?, status:"completed"|"failed"|"stopped", output_file, summary, usage?, skip_transcript?}`
- `{subtype:"task_summary", detail: string|null}`
- `{subtype:"background_tasks_changed", tasks:[...]}`

context:fork skills surface as tasks with `forkedSkillName`. Client→CLI:
`{subtype:"background_tasks", tool_use_id?}` and `{subtype:"stop_task", ...}`.

## 5. Checkpoints / rewind — wire-supported

Client→CLI control_request:
`{"subtype":"rewind_files","user_message_id":"<user message uuid>","dry_run":bool}`
→ `{"canRewind":bool, "error"?, "filesChanged"?:[...], "insertions"?, "deletions"?, "skippedLinks"?}`.
UX: hover a user message → "Rewind code" / "Fork and rewind"; dry_run first to preview
("N lines removed, M added across K files"; warning: does not affect files edited manually or via bash),
then real call. Conversation truncation on fork is client-side (new forked session).

## 6. Control protocol, 2.1.223

Envelopes: `control_request` / `control_response` (success|error) / `control_cancel_request`
(`{request_id}` — abort, send no response after) / `{"type":"keep_alive"}`.
`initialize` success may carry `pending_permission_requests` / `pending_user_dialog_requests`
(arrays of full control_request frames — replay them on attach).

CLI→client subtypes (exactly 7 — answer ALL or the session stalls):
- `can_use_tool` — extra fields since 2.1.216: `matched_ask_rule?`, `requires_user_interaction?`,
  `title?`, `display_name?`, `description?`, `agent_id?`, `classifier_approvable?`, `suppress_always_allow_rule?`.
- `hook_callback` — `{callback_id, input, tool_use_id?}` → hook output object (callback_id minted by client at initialize).
- `mcp_message` — `{server_name, message:<JSON-RPC>}` → `{mcp_response:<JSON-RPC>}`;
  for notifications reply `{"mcp_response":{"jsonrpc":"2.0","result":{},"id":0}}` immediately.
- `elicitation` — `{mcp_server_name, message, mode?:"form"|"url", url?, elicitation_id?, requested_schema?, ...}`
  → `{action:"accept"|"decline"|"cancel", content?}`; safe default decline.
- `request_user_dialog` (new) — `{dialog_kind, payload, tool_use_id?}` → `{behavior:"completed"|"cancelled", result?}`;
  unknown kinds MUST answer `{"behavior":"cancelled"}`; CLI only sends kinds listed in initialize `supportedDialogKinds`.
- `oauth_token_refresh` → `{accessToken: string|null}`
- `host_auth_token_refresh` → `{authToken: string|null}`

Client→CLI additions since 2.1.216 (likely): `request_user_dialog` support advertisement
(`supportedDialogKinds`), `interrupt.cancel_queued` (`{reason?, cancel_queued?}` → `{still_queued, cancelled?}`),
`apply_flag_settings`, `rewind_files`, `get_plan`, `get_workspace_diff`, `set_mcp_permission_mode_override`,
`message_rated`, `set_model {model|null, system_prompt?}`, `set_max_thinking_tokens`, `set_cwd`,
`get_context_usage`, `get_session_cost`, `list_models`, `rename_session`, `file_suggestions`.
Init response `capabilities` includes `interrupt_receipt_v1`, `interrupt_cancel_queued_v1`, `msg_lifecycle_v1`.

## 7. init `mcp_server_errors`

`"mcp_server_errors": [{"name","type","message"}]` — omitted when empty; `type` ∈
`unknown_type|url_missing_type|invalid_config|reserved_name` (open set). Failed entries are absent
from `mcp_servers[]`. Other 2.1.223 init fields: `agents[]`, `skills[]`, `plugins[]`, `plugin_errors[]?`,
`plugin_warnings[]?`, `capabilities[]?`, `memory_paths?`, `fast_mode_state`, `uuid`.

## 8. Misc webview deltas

- Composer command menu: effort-level entry (low/medium/high + gated ultracode), fast-mode toggle (Opus only).
- "Waiting for permission…" hint above composer while a prompt is suppressed.
- Assistant messages may carry `supersedes:[uuids]`, `aborted:true`, `is_virtual`, `tool_use_meta`, `request_id`.
- System `{subtype:"model_refusal_fallback", retracted_message_uuids}` — retract already-rendered messages.
- MCP status glyphs: connected ✓, failed ✗, needs-auth ⚠, pending ◐, disabled ○.
