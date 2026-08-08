// Pure logic for the Claude Code control protocol (CLI 2.1.223 — see
// docs/claude-2.1.223-protocol-notes.md §6 and §4). No DOM, no tauri: claude.js
// and running.js act on what these return, and ui/test/controlProto.test.js
// pins the contract.

/// Auto-answer for a CLI→client control_request the panel has no real UI for.
/// The CLI blocks a session forever on an unanswered control_request, so every
/// subtype gets a safe default; only can_use_tool (handled by permCard.js) is
/// not this module's business. Returns the inner response payload, or null for
/// a subtype we don't know — the caller answers those with an error envelope
/// rather than staying silent.
export function autoControlResponse(req) {
  switch (req?.subtype) {
    case "hook_callback":
      // term.hut mints no hookCallbackIds at initialize, so this should be
      // unreachable — but an empty-success hook output beats a stall.
      return {};
    case "mcp_message": {
      const msg = req.message ?? {};
      // Notifications carry no id and want only an ack; requests get a polite
      // JSON-RPC "method not found" until term.hut grows an MCP host UI.
      if (msg.id == null) return { mcp_response: { jsonrpc: "2.0", result: {}, id: 0 } };
      return {
        mcp_response: {
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: "term.hut cannot answer MCP client requests yet" },
        },
      };
    }
    case "elicitation":
      // The fallback for a request elicitCard.js refused to render (malformed
      // or unsupported requested_schema, unknown mode): the safe decline, with
      // the caller's "asked for input — declined" trace line.
      return { action: "decline" };
    case "request_user_dialog":
      // The fallback for a dialog_kind outside elicitProto.SUPPORTED_DIALOG_KINDS
      // (the set sendInitialize advertises) — unknown kinds MUST answer
      // cancelled, never stall.
      return { behavior: "cancelled" };
    case "oauth_token_refresh":
      return { accessToken: null };
    case "host_auth_token_refresh":
      return { authToken: null };
  }
  return null;
}

/// What the transcript should say when a control_request was answered by the
/// fallback above instead of a real card — a request the user never saw was
/// still refused on their behalf, and that must not be invisible. Returns
/// { kind, why } for the muted attributed card (claude.js), or null when the
/// auto-answer loses nothing worth reporting (hook acks, MCP notification
/// acks). Callers only ask on the fallback path, so a rendered elicitation or
/// dialog card never gets a notice.
export function declineNotice(req) {
  switch (req?.subtype) {
    case "hook_callback":
      return null; // empty-success hook output; nothing was refused
    case "mcp_message": {
      const msg = req.message ?? {};
      if (msg.id == null) return null; // notification ack; nothing was lost
      return {
        kind: `MCP request from ${req.server_name ?? "a server"}`,
        why: "declined automatically — term.hut cannot answer MCP client requests yet",
      };
    }
    case "elicitation":
      return {
        kind: `input request from ${req.mcp_server_name ?? "an MCP server"}`,
        why: `declined automatically — ${
          req.mode && req.mode !== "form" && req.mode !== "url"
            ? `unknown elicitation mode "${req.mode}"`
            : req.mode === "url"
              ? "a link term.hut can't show"
              : "a form term.hut can't collect"
        }`,
      };
    case "request_user_dialog":
      return {
        kind: `dialog request (${req.dialog_kind ?? "unknown kind"})`,
        why: "cancelled automatically — a dialog kind term.hut doesn't support",
      };
    case "oauth_token_refresh":
    case "host_auth_token_refresh":
      return {
        kind: req.subtype.replace(/_/g, " "),
        why: "answered without a token — term.hut holds none",
      };
  }
  return {
    kind: `control request (${req?.subtype ?? "unknown"})`,
    why: "unsupported — answered with an error so the session doesn't stall",
  };
}

// --- Client→CLI request/response correlation --------------------------------
// The panel sends control_requests of its own (rewind_files, and eventually
// get_context_usage & friends) and needs their control_responses back. One
// pending map per conversation, keyed by request_id; claude.js registers a
// request before writing it and routes every incoming control_response frame
// through settleControlResponse. (The initialize handshake keeps its bespoke
// initReqId path — its answer needs replay-side processing, not a promise.)

/// Register an in-flight client→CLI control_request.
export function addPendingControl(map, requestId, resolve, reject) {
  map.set(requestId, { resolve, reject });
}

/// Route a control_response frame to the request that asked for it. Success
/// resolves with the inner response payload; error rejects. Returns false for
/// a response nobody is waiting on (already settled, timed out, or not ours).
export function settleControlResponse(map, m) {
  const r = m?.response;
  const id = r?.request_id;
  if (!id) return false;
  const pending = map.get(id);
  if (!pending) return false;
  map.delete(id);
  if (r.subtype === "success") pending.resolve(r.response ?? {});
  else pending.reject(new Error(r.error ?? "control request failed"));
  return true;
}

/// Reject ONE pending request (delivery failure, timeout). Safe to call after
/// the response already settled it — a no-op then.
export function rejectPendingControl(map, requestId, reason) {
  const pending = map.get(requestId);
  if (!pending) return false;
  map.delete(requestId);
  pending.reject(new Error(String(reason)));
  return true;
}

/// Reject EVERY pending request — the session exited or was reset, so no
/// response is ever coming.
export function failPendingControls(map, reason) {
  for (const pending of map.values()) pending.reject(new Error(String(reason)));
  map.clear();
}

/// Registry key for a background task, namespaced so task ids can never
/// collide with tool_use ids in the shared running map (running.js).
export const taskKey = (id) => `task:${id}`;

// A status that means the task is no longer running. The wire names
// completed/failed/stopped; treat anything that isn't clearly live as done.
const taskLive = (status) => status == null || status === "running" || status === "pending";

// "Read · 12.3k tok" — the live-progress suffix for a task entry.
function taskDetail(m) {
  const bits = [];
  if (m.last_tool_name) bits.push(m.last_tool_name);
  const tok = m.usage?.total_tokens;
  if (tok) bits.push(`${tok >= 1000 ? (tok / 1000).toFixed(1) + "k" : tok} tok`);
  return bits.join(" · ");
}

function taskEntry(key, m, now) {
  return {
    id: key,
    name: m.subagent_type ?? m.workflow_name ?? m.forkedSkillName ?? m.task_type ?? "task",
    summary: m.description ?? "",
    detail: "",
    parentId: m.tool_use_id ?? null,
    start: now,
    kind: "bgtask",
    shellId: null,
  };
}

// A short summary rides in the transcript line itself. A full report — a
// background subagent's completion message is often multi-KB markdown with
// headings, lists and fences — cannot survive a plain-text one-liner: the
// line's textContent render collapses the newlines and shows the markup
// literally. Split it: `head` is the first line (clipped) for the status
// line, `body` is the whole payload for the caller to run through the
// markdown renderer. Single short lines keep body null and render as before.
const REPORT_INLINE_MAX = 200;
function splitReport(text) {
  const s = String(text ?? "");
  if (!s.includes("\n") && s.length <= REPORT_INLINE_MAX) return { head: s, body: null };
  const first = s.slice(0, s.indexOf("\n") < 0 ? s.length : s.indexOf("\n")).trim();
  return {
    head: first.length > REPORT_INLINE_MAX ? first.slice(0, REPORT_INLINE_MAX) + "…" : first,
    body: s,
  };
}

/// Reduce one background-task lifecycle event (system task_started /
/// task_progress / task_updated / task_notification / task_summary /
/// background_tasks_changed — notes §4) into `map`, the same running registry
/// that tracks tools and shells. Returns { changed, line }: `changed` says the
/// registry moved, `line` is a transcript directive ({ text, cls, body }) for
/// events that deserve a permanent trace — without it a background
/// /code-review looks like the turn simply ended. `body`, when set, is a full
/// markdown report that must render through the markdown renderer, not as the
/// line's plain text.
export function applyTaskEvent(map, m, now = Date.now()) {
  const key = taskKey(m.task_id ?? "");
  switch (m.subtype) {
    case "task_started":
      map.set(key, taskEntry(key, m, now));
      return { changed: true, line: null };
    case "task_progress": {
      // Progress for a task whose start we never saw (attached mid-flight)
      // still earns an entry — the popover should show it either way.
      const e = map.get(key) ?? map.set(key, taskEntry(key, m, now)).get(key);
      if (m.description) e.summary = m.description;
      e.detail = taskDetail(m);
      return { changed: true, line: null };
    }
    case "task_updated": {
      const e = map.get(key);
      const p = m.patch ?? {};
      if (e) {
        if (p.description) e.summary = p.description;
        if (p.error) e.detail = String(p.error);
      }
      // A terminal status retires the entry even if its notification is lost.
      if (p.status && !taskLive(p.status)) map.delete(key);
      return { changed: true, line: null };
    }
    case "task_notification": {
      const e = map.get(key);
      map.delete(key);
      const status = m.status ?? "completed";
      const what = m.summary || e?.summary || m.task_id || "background task";
      const { head, body } = splitReport(what);
      return {
        changed: true,
        line: {
          text: `background task ${status} — ${head}`,
          cls: status === "failed" ? "err-line" : "result-line",
          body,
        },
      };
    }
    case "task_summary": {
      if (!m.detail) return { changed: false, line: null };
      const { head, body } = splitReport(m.detail);
      return { changed: false, line: { text: head, cls: "sys-line", body } };
    }
    case "background_tasks_changed": {
      // Authoritative list: reconcile — drop task entries it no longer names,
      // adopt live ones we have never seen. Tools and shells are untouched.
      const seen = new Set();
      for (const t of m.tasks ?? []) {
        const id = t.task_id ?? t.id;
        if (id == null) continue;
        const k = taskKey(id);
        seen.add(k);
        if (!taskLive(t.status)) {
          map.delete(k);
        } else if (!map.has(k)) {
          map.set(k, taskEntry(k, t, now));
        }
      }
      for (const k of [...map.keys()]) {
        if (k.startsWith("task:") && !seen.has(k)) map.delete(k);
      }
      return { changed: true, line: null };
    }
  }
  return { changed: false, line: null };
}

/// True when version string `a` is older than `b` ("2.1.9" < "2.1.223").
export function versionOlder(a, b) {
  const pa = String(a).split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) < (pb[i] ?? 0);
  }
  return false;
}
