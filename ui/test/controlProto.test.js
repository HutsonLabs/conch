// Pins the control-protocol auto-answers and the background-task registry
// reduction (ui/src/controlProto.js) against the 2.1.223 wire contract
// (docs/claude-2.1.223-protocol-notes.md §4 and §6). The rule that matters
// most: every CLI→client control_request subtype yields an answer — an
// unanswered one stalls the session forever.
import { test, expect } from "bun:test";
import {
  autoControlResponse,
  declineNotice,
  applyTaskEvent,
  taskKey,
  versionOlder,
  addPendingControl,
  settleControlResponse,
  rejectPendingControl,
  failPendingControls,
} from "../src/controlProto.js";

// --- control_request auto-answers -------------------------------------------

test("hook_callback answers with an empty-success hook output", () => {
  // term.hut mints no hookCallbackIds, so this is unreachable in practice —
  // but the answer must exist, not stall.
  expect(autoControlResponse({ subtype: "hook_callback", callback_id: "cb1", input: {} })).toEqual({});
});

test("mcp_message notification (no id) gets the canned ack", () => {
  const r = autoControlResponse({
    subtype: "mcp_message",
    server_name: "s",
    message: { jsonrpc: "2.0", method: "notifications/progress" },
  });
  expect(r).toEqual({ mcp_response: { jsonrpc: "2.0", result: {}, id: 0 } });
});

test("mcp_message request (with id) is declined via a JSON-RPC error echoing the id", () => {
  const r = autoControlResponse({
    subtype: "mcp_message",
    server_name: "s",
    message: { jsonrpc: "2.0", id: 42, method: "sampling/createMessage" },
  });
  expect(r.mcp_response.id).toBe(42);
  expect(r.mcp_response.error.code).toBe(-32601);
  expect(r.mcp_response.result).toBeUndefined();
});

test("elicitation declines; request_user_dialog cancels; token refreshes answer null", () => {
  expect(autoControlResponse({ subtype: "elicitation", mcp_server_name: "s" }))
    .toEqual({ action: "decline" });
  expect(autoControlResponse({ subtype: "request_user_dialog", dialog_kind: "whatever" }))
    .toEqual({ behavior: "cancelled" });
  expect(autoControlResponse({ subtype: "oauth_token_refresh" })).toEqual({ accessToken: null });
  expect(autoControlResponse({ subtype: "host_auth_token_refresh" })).toEqual({ authToken: null });
});

test("unknown subtype returns null (caller sends an error envelope, not silence)", () => {
  expect(autoControlResponse({ subtype: "brand_new_thing" })).toBeNull();
  expect(autoControlResponse(undefined)).toBeNull();
});

// --- auto-decline transcript notices -----------------------------------------
// Every fallback answer that refuses something on the user's behalf must yield
// a { kind, why } for the muted card — an invisible refusal is the bug this
// pins against. Pure acks stay silent.

test("elicitation fallback notices name the server and the reason", () => {
  const form = declineNotice({ subtype: "elicitation", mcp_server_name: "linear", mode: "form" });
  expect(form.kind).toContain("linear");
  expect(form.why).toContain("declined");
  expect(form.why).toContain("form");
  // Unknown mode: the reason says which mode couldn't render.
  const odd = declineNotice({ subtype: "elicitation", mode: "hologram" });
  expect(odd.kind).toContain("an MCP server");
  expect(odd.why).toContain('"hologram"');
  // url mode that failed validation (bad url) is a link problem, not a form one.
  expect(declineNotice({ subtype: "elicitation", mode: "url" }).why).toContain("link");
});

test("request_user_dialog fallback notices name the kind", () => {
  const n = declineNotice({ subtype: "request_user_dialog", dialog_kind: "new_thing" });
  expect(n.kind).toContain("new_thing");
  expect(n.why).toContain("cancelled");
});

test("mcp_message requests notice; notifications (pure acks) stay silent", () => {
  const n = declineNotice({ subtype: "mcp_message", server_name: "s", message: { id: 7 } });
  expect(n.kind).toContain("s");
  expect(n.why).toContain("declined");
  expect(declineNotice({ subtype: "mcp_message", message: { method: "notifications/x" } })).toBeNull();
});

test("hook_callback acks stay silent; token refreshes and unknown subtypes notice", () => {
  expect(declineNotice({ subtype: "hook_callback" })).toBeNull();
  expect(declineNotice({ subtype: "oauth_token_refresh" }).why).toContain("token");
  const unknown = declineNotice({ subtype: "brand_new_thing" });
  expect(unknown.kind).toContain("brand_new_thing");
  expect(unknown.why).toContain("unsupported");
  expect(declineNotice(undefined).kind).toContain("unknown");
});

// --- background-task lifecycle ----------------------------------------------

const started = (id, extra = {}) => ({
  subtype: "task_started",
  task_id: id,
  tool_use_id: "tu_" + id,
  description: "review the diff",
  subagent_type: "code-review",
  task_type: "subagent",
  ...extra,
});

test("task_started registers a bgtask entry keyed apart from tool_use ids", () => {
  const map = new Map();
  const r = applyTaskEvent(map, started("t1"), 1000);
  expect(r.changed).toBe(true);
  expect(r.line).toBeNull();
  const e = map.get(taskKey("t1"));
  expect(e.kind).toBe("bgtask");
  expect(e.name).toBe("code-review");
  expect(e.summary).toBe("review the diff");
  expect(e.start).toBe(1000);
});

test("task_progress updates detail (last tool + tokens) and creates a missing entry", () => {
  const map = new Map();
  applyTaskEvent(map, started("t1"));
  applyTaskEvent(map, {
    subtype: "task_progress",
    task_id: "t1",
    description: "review the diff",
    last_tool_name: "Read",
    usage: { total_tokens: 12345, tool_uses: 4, duration_ms: 9000 },
  });
  expect(map.get(taskKey("t1")).detail).toBe("Read · 12.3k tok");

  // Attached mid-flight: progress for a task whose start we never saw.
  const cold = new Map();
  applyTaskEvent(cold, { subtype: "task_progress", task_id: "t9", subagent_type: "fork", description: "d" });
  expect(cold.get(taskKey("t9")).kind).toBe("bgtask");
});

test("task_notification retires the entry and yields a transcript line", () => {
  const map = new Map();
  applyTaskEvent(map, started("t1"));
  const ok = applyTaskEvent(map, {
    subtype: "task_notification",
    task_id: "t1",
    status: "completed",
    summary: "no blocking issues",
    output_file: "/tmp/x",
  });
  expect(map.size).toBe(0);
  expect(ok.line).toEqual({
    text: "background task completed — no blocking issues",
    cls: "result-line",
    body: null,
  });

  applyTaskEvent(map, started("t2"));
  const bad = applyTaskEvent(map, { subtype: "task_notification", task_id: "t2", status: "failed" });
  expect(bad.line.cls).toBe("err-line");
  expect(bad.line.text).toContain("failed");
});

// Regression for issue #12: a background subagent's completion summary is a
// full multi-KB markdown report. Jamming it into line.text rendered it as one
// run of unformatted free text (textContent + collapsed newlines). The split
// must hand the whole payload back as `body` — newlines intact — with only the
// first line on the status line.
test("task_notification with a full markdown report splits it into line.body, newlines intact", () => {
  const report =
    "I have enough to report.\n\n## Chat feature inventory\n\n" +
    "- streaming markdown\n- tool runs\n\n```js\nconst x = 1;\n```\n\n" +
    "## Findings\n\ntext\n".repeat(600); // well over 10KB
  expect(report.length).toBeGreaterThan(10_000);
  const map = new Map();
  applyTaskEvent(map, started("t1"));
  const r = applyTaskEvent(map, {
    subtype: "task_notification",
    task_id: "t1",
    status: "completed",
    summary: report,
  });
  expect(r.line.text).toBe("background task completed — I have enough to report.");
  expect(r.line.body).toBe(report); // byte-for-byte, every newline preserved
  expect(r.line.cls).toBe("result-line");

  // A long single line (no newlines) still moves to body rather than making a
  // multi-hundred-character status line.
  const longLine = "x".repeat(500);
  applyTaskEvent(map, started("t2"));
  const r2 = applyTaskEvent(map, {
    subtype: "task_notification", task_id: "t2", status: "completed", summary: longLine,
  });
  expect(r2.line.body).toBe(longLine);
  expect(r2.line.text.length).toBeLessThan(250);
});

test("task_updated patches, and a terminal status retires even without a notification", () => {
  const map = new Map();
  applyTaskEvent(map, started("t1"));
  applyTaskEvent(map, { subtype: "task_updated", task_id: "t1", patch: { description: "renamed" } });
  expect(map.get(taskKey("t1")).summary).toBe("renamed");
  applyTaskEvent(map, { subtype: "task_updated", task_id: "t1", patch: { status: "stopped" } });
  expect(map.size).toBe(0);
});

test("background_tasks_changed reconciles tasks but leaves tools and shells alone", () => {
  const map = new Map();
  map.set("toolu_1", { id: "toolu_1", kind: "tool" });
  map.set("toolu_2", { id: "toolu_2", kind: "shell" });
  applyTaskEvent(map, started("gone"));
  applyTaskEvent(map, {
    subtype: "background_tasks_changed",
    tasks: [{ task_id: "new", description: "d", status: "running" }],
  });
  expect(map.has(taskKey("gone"))).toBe(false);
  expect(map.has(taskKey("new"))).toBe(true);
  expect(map.has("toolu_1")).toBe(true);
  expect(map.has("toolu_2")).toBe(true);
});

test("task_summary renders its detail as a sys line, or nothing", () => {
  const map = new Map();
  expect(applyTaskEvent(map, { subtype: "task_summary", detail: "3 tasks finished" }).line)
    .toEqual({ text: "3 tasks finished", cls: "sys-line", body: null });
  expect(applyTaskEvent(map, { subtype: "task_summary", detail: null }).line).toBeNull();
  // A multiline summary gets the same head/body split as a notification.
  const multi = "digest first line\n\n## Details\n- a\n- b";
  const r = applyTaskEvent(map, { subtype: "task_summary", detail: multi });
  expect(r.line.text).toBe("digest first line");
  expect(r.line.body).toBe(multi);
});

test("unrelated system subtypes are inert", () => {
  const map = new Map();
  expect(applyTaskEvent(map, { subtype: "init" })).toEqual({ changed: false, line: null });
});

// --- CLI version comparison --------------------------------------------------

test("versionOlder compares numerically, not lexically", () => {
  expect(versionOlder("2.1.9", "2.1.223")).toBe(true);
  expect(versionOlder("2.1.223", "2.1.223")).toBe(false);
  expect(versionOlder("2.2.0", "2.1.223")).toBe(false);
  expect(versionOlder("2.1.224", "2.1.223")).toBe(false);
  expect(versionOlder("1.0.128", "2.1.223")).toBe(true);
});

// --- client→CLI request/response correlation ---------------------------------
// The panel's own control_requests (rewind_files, notes §5) register in a
// pending map keyed by request_id; every incoming control_response frame is
// offered to settleControlResponse.

const capture = () => {
  const out = { resolved: undefined, rejected: undefined };
  return {
    out,
    resolve: (v) => (out.resolved = v),
    reject: (e) => (out.rejected = e),
  };
};

test("a success response resolves the matching request with the inner payload", () => {
  const map = new Map();
  const p = capture();
  addPendingControl(map, "req_1", p.resolve, p.reject);
  const consumed = settleControlResponse(map, {
    type: "control_response",
    response: { subtype: "success", request_id: "req_1", response: { canRewind: true, insertions: 3 } },
  });
  expect(consumed).toBe(true);
  expect(p.out.resolved).toEqual({ canRewind: true, insertions: 3 });
  expect(map.size).toBe(0);
});

test("an error response rejects with the wire's error text", () => {
  const map = new Map();
  const p = capture();
  addPendingControl(map, "req_2", p.resolve, p.reject);
  settleControlResponse(map, {
    response: { subtype: "error", request_id: "req_2", error: "no checkpoint" },
  });
  expect(p.out.rejected?.message).toBe("no checkpoint");
});

test("responses nobody is waiting on are reported unconsumed, never a throw", () => {
  const map = new Map();
  expect(settleControlResponse(map, { response: { subtype: "success", request_id: "req_9" } })).toBe(false);
  expect(settleControlResponse(map, { response: {} })).toBe(false);
  expect(settleControlResponse(map, {})).toBe(false);
});

test("a success with no inner payload resolves to {} (rewind's real call carries none)", () => {
  const map = new Map();
  const p = capture();
  addPendingControl(map, "req_3", p.resolve, p.reject);
  settleControlResponse(map, { response: { subtype: "success", request_id: "req_3" } });
  expect(p.out.resolved).toEqual({});
});

test("rejectPendingControl (timeout / failed write) is a no-op once settled", () => {
  const map = new Map();
  const p = capture();
  addPendingControl(map, "req_4", p.resolve, p.reject);
  expect(rejectPendingControl(map, "req_4", "control request timed out")).toBe(true);
  expect(p.out.rejected?.message).toBe("control request timed out");
  // The late timer after a normal settle fizzles:
  expect(rejectPendingControl(map, "req_4", "again")).toBe(false);
});

test("failPendingControls rejects everything on session exit/reset", () => {
  const map = new Map();
  const a = capture();
  const b = capture();
  addPendingControl(map, "req_5", a.resolve, a.reject);
  addPendingControl(map, "req_6", b.resolve, b.reject);
  failPendingControls(map, "session exited");
  expect(a.out.rejected?.message).toBe("session exited");
  expect(b.out.rejected?.message).toBe("session exited");
  expect(map.size).toBe(0);
});
