// Detached agents: the frontend half of docs/detached-agents.md.
//
// A conversation is no longer "a child process we own" but "an attachment to an
// agent directory on a host". This module mints agent ids, reads the host's
// agent list (the source of truth — any device that can reach the host sees the
// same one), and renders the agents section of the sessions drawer.
import { invoke } from "./tauri.js";
import { div, el, mkBtn, sectionHeader, timeAgo, tildify } from "./dom.js";
import { asButton } from "./a11y.js";
import { externalStateMeta } from "./sessionsList.js";

// Agent ids are minted here, not by the CLI: we need a handle before the CLI
// has reported a session_id. The shape is validated again in Rust before it
// ever reaches a shell.
export function mintAgentId() {
  return "ag_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

/// Every agent on a host, newest activity first. Entries look like
/// { id, live, pid, bytes, mtime, meta: { cwd, label, session_id, … } }.
export function listAgents(conn) {
  return invoke("agents_list", { conn: conn ?? null }).catch(() => []);
}

/// Append a patch to an agent's meta (session id, title, …). Fire-and-forget:
/// meta is a convenience for the agents view, never load-bearing.
export function patchAgentMeta(agentId, patch, conn) {
  if (!agentId) return;
  invoke("agent_meta_patch", { agentId, patch, conn: conn ?? null }).catch(() => {});
}

export function stopAgent(anchorId, agentId, conn) {
  return invoke("agent_stop", { anchorId, agentId, conn: conn ?? null });
}

export function forgetAgent(agentId, conn) {
  return invoke("agent_forget", { agentId, conn: conn ?? null });
}

/// Kill a list of agents in one round trip, keeping their directories (so their
/// recorded output stays re-attachable). Ids rather than "everything" so a bulk
/// action can only ever touch the agents the drawer was actually showing.
export function stopAllAgents(agentIds, conn) {
  return invoke("agents_stop_all", { agentIds, conn: conn ?? null });
}

/// Kill a list of agents and delete their directories.
export function clearAllAgents(agentIds, conn) {
  return invoke("agents_clear_all", { agentIds, conn: conn ?? null });
}

// --- Agents section of the sessions drawer ---------------------------------

const bytesLabel = (n) =>
  n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;

/// Render the host's agents into `host`. `attached` is the agent id the current
/// conversation is bound to (highlighted). Callbacks drive the panel. Pass
/// `agents` to render a pre-fetched (possibly filtered) list — the drawer's
/// filter does — in which case the bulk actions only reach the agents shown.
export async function renderAgents(
  host,
  { agents, conn, attached, onAttach, onStop, onForget, onStopAll, onClearAll }
) {
  if (!agents) agents = await listAgents(conn);
  if (!agents.length) return false;

  const live = agents.filter((a) => a.live).map((a) => a.id);
  const acts = [];
  if (live.length) {
    acts.push({
      label: `stop all (${live.length})`,
      title: "Kill every running agent, keeping their recorded output",
      onClick: () => onStopAll?.(live),
    });
  }
  acts.push({
    label: `clear all (${agents.length})`,
    title: "Kill every agent and delete every agent directory",
    danger: true,
    onClick: () => onClearAll?.(agents.map((a) => a.id)),
  });
  host.appendChild(
    sectionHeader(
      conn ? "agents on this host — click to attach" : "agents — click to attach",
      acts
    )
  );
  for (const a of agents) {
    const item = div("agent-item" + (a.id === attached ? " attached" : ""));
    item.appendChild(el("span", "abadge" + (a.live ? " abadge-working" : "")));

    const body = div("abody");
    const label = a.meta?.label || tildify(a.meta?.cwd ?? "") || a.id;
    body.appendChild(div("stitle", label));
    const bits = [
      a.live ? `live · pid ${a.pid}` : "stopped",
      timeAgo(Date.now() / 1000 - a.mtime),
      bytesLabel(a.bytes),
    ];
    if (a.id === attached) bits.unshift("attached here");
    body.appendChild(div("smeta", bits.join(" · ")));
    item.appendChild(body);

    // Stop is only meaningful while it's running; forget is the tidy-up for
    // the rest. Both stopPropagation so they don't also attach.
    if (a.live) {
      const stop = mkBtn("stop", "agent-act", (e) => {
        e.stopPropagation();
        onStop?.(a);
      });
      stop.title = "Kill this agent's process";
      item.appendChild(stop);
    } else {
      const forget = mkBtn("×", "agent-act", (e) => {
        e.stopPropagation();
        onForget?.(a);
      });
      forget.title = "Delete this agent's directory";
      item.appendChild(forget);
    }

    item.addEventListener("click", () => onAttach?.(a));
    // The row is a button around its own action buttons; the label names what
    // activating it does, since the visible text is a path plus live/stopped.
    asButton(item, { label: `Attach to agent ${label}` });
    host.appendChild(item);
  }
  return true;
}

/// Read-only rows for running claude sessions term.hut did not spawn (the
/// CLI's agents registry, pre-filtered by sessionsList.externalSessions).
/// Visibility only — no attach, no kill: term.hut is a viewer of these, not
/// their owner. An empty list renders nothing, so a registry Err upstream
/// (older CLI) simply means the group is absent.
export function renderExternalSessions(host, entries) {
  if (!entries.length) return;
  const head = sectionHeader("other sessions on this host");
  head.title = "Running claude sessions started outside term.hut (Claude CLI 2.1.224+)";
  host.appendChild(head);
  for (const s of entries) {
    const item = div("agent-item external");
    // 2.1.237 registries say whether the session is mid-turn; older ones
    // don't, and get the pre-status rendering (externalStateMeta).
    const st = externalStateMeta(s);
    item.appendChild(el("span", `abadge ${st.cls}`));
    const body = div("abody");
    body.appendChild(div("stitle ext-name", s.name || s.sessionId || String(s.pid ?? "?")));
    const bits = [st.word, tildify(s.cwd ?? "")];
    if (s.startedAt) bits.push(timeAgo((Date.now() - s.startedAt) / 1000));
    body.appendChild(div("smeta", bits.filter(Boolean).join(" · ")));
    item.appendChild(body);
    item.appendChild(el("span", "ext-pill", s.kind === "background" ? "background" : "external"));
    host.appendChild(item);
  }
}
