// The unattended-agents surface (E7, mockup 04-unattended.html): notification
// rows for agents nobody is watching, fed by the backend's announce://event
// stream (src-tauri/src/announce.rs). A cron-started run announces itself
// when its dir appears; any unwatched run reports when it finishes — badge,
// bold headline, detail line, mono provenance line, and an `attach →` that
// joins the agent from the popover.
//
// Standalone like agentCard.js: everything renders from the plain event
// payload, only dom.js is imported, so the module runs under bun's document
// stub (ui/test/notify.test.js). notify.js owns the wiring — the event
// subscription, the OS banner, the bell entry, the injected styles — through
// handleAnnounce's deps seam.
//
// The event payload (announce.rs, camelCase on the wire):
//   { kind: "appeared", agentId, label, cwd, startedBy, startedAt }
//   { kind: "finished", agentId, label, cwd, startedBy, startedAt,
//     finishedAt, summary, isError, filesRead, durationSecs, costUsd,
//     numTurns }
import { div, el, tildify, timeAgo } from "./dom.js";

/// Provenance vocabulary: cron names itself; anything a person started reads
/// as the mockup's "this shell".
export function sourceLabel(startedBy) {
  return startedBy === "cron" ? "started by cron" : "this shell";
}

/// Run length the way the mockup writes it: `38s`, `22m`, `1h 12m`.
export function fmtDur(secs) {
  if (secs == null || !Number.isFinite(secs)) return "";
  if (secs < 60) return `${Math.max(0, Math.round(secs))}s`;
  if (secs < 3600) return `${Math.round(secs / 60)}m`;
  const h = Math.floor(secs / 3600);
  const m = Math.round((secs % 3600) / 60);
  return m ? `${h}h ${m}m` : `${h}h`;
}

/// `$1.84`. Unknown cost is simply absent, never `$0.00`.
export function fmtCost(usd) {
  if (usd == null || !Number.isFinite(usd)) return "";
  return `$${usd.toFixed(2)}`;
}

/// Local wall clock, mockup style: `6:12 am` — no leading zero, lowercase.
export function fmtClock(unixSecs) {
  const d = new Date(unixSecs * 1000);
  const ampm = d.getHours() < 12 ? "am" : "pm";
  const h = d.getHours() % 12 || 12;
  return `${h}:${String(d.getMinutes()).padStart(2, "0")} ${ampm}`;
}

/// Bold headline: `nightly triage finished` / `fixtures is working`.
export function unattendedHeadline(evt) {
  const label = evt.label || evt.agentId || "agent";
  return evt.kind === "finished" ? `${label} finished` : `${label} is working`;
}

/// Detail line: the run's own closing summary plus the files-read count
/// (`3 findings, diff in the inbox · 41 files read`); an agent that just
/// appeared has no summary yet, so its detail is where it's working.
export function unattendedDetail(evt) {
  if (evt.kind === "finished") {
    const files = evt.filesRead ? `${evt.filesRead} files read` : "";
    return [evt.summary, files].filter(Boolean).join(" · ");
  }
  return tildify(evt.cwd ?? "");
}

/// Mono provenance line: `6:12 am · started by cron · 22m · $1.84` for a
/// finish, `spawned 2m ago · this shell` for an appearance. Parts the event
/// doesn't carry are absent, never zeroes.
export function provenanceLine(evt, nowSecs = Date.now() / 1000) {
  if (evt.kind === "finished") {
    return [
      evt.finishedAt ? fmtClock(evt.finishedAt) : "",
      sourceLabel(evt.startedBy),
      fmtDur(evt.durationSecs),
      fmtCost(evt.costUsd),
    ]
      .filter(Boolean)
      .join(" · ");
  }
  const ago = evt.startedAt ? timeAgo(Math.max(0, nowSecs - evt.startedAt)) : "now";
  return `spawned ${ago} · ${sourceLabel(evt.startedBy)}`;
}

/// The row's badge: done (or error) for a finish, working for an appearance —
/// the agent-pill vocabulary, one dot.
export function unattendedBadge(evt) {
  if (evt.kind === "finished") return evt.isError ? "abadge-error" : "abadge-done";
  return "abadge-working";
}

/// Fan the attach out: the caller's hook first, then a window CustomEvent for
/// the panel that owns conversations (claude.js attaches and shows the chat).
function dispatchAttach(evt, opts = {}) {
  opts.onAttach?.(evt);
  window.dispatchEvent(
    new CustomEvent("unattended-attach", {
      detail: { agentId: evt.agentId, cwd: evt.cwd ?? null },
    })
  );
}

/// One notification row (mockup 04-unattended): badge · headline / detail /
/// mono provenance · `attach →`. titlebar.js mounts it in the bell menu and
/// adds the dismiss/click chrome. `opts.now` (unix secs) pins the relative
/// time for tests; `opts.onAttach` observes the attach.
export function renderUnattendedRow(evt, opts = {}) {
  const row = div("bell-item unattended");
  row.appendChild(el("span", "abadge " + unattendedBadge(evt)));
  const text = div("btext");
  text.appendChild(el("span", "nhead", unattendedHeadline(evt)));
  const detail = unattendedDetail(evt);
  if (detail) text.appendChild(el("span", "ndetail", detail));
  text.appendChild(el("span", "nprov", provenanceLine(evt, opts.now)));
  row.appendChild(text);
  const go = el("button", "ngo", "attach →");
  go.setAttribute("aria-label", `Attach to ${evt.label || evt.agentId}`);
  go.addEventListener("click", (e) => {
    e.stopPropagation?.();
    dispatchAttach(evt, opts);
  });
  row.appendChild(go);
  return row;
}

/// The popover's closing line, exact copy from the mockup — acceptEdits as a
/// chip, "waiting on you" accented.
export function renderUnattendedFooter() {
  const foot = div("bell-foot");
  foot.append("Unattended agents run ");
  foot.appendChild(el("span", "chip", "acceptEdits"));
  foot.append(" so no permission prompt stalls them overnight. One that stalls anyway shows as ");
  foot.appendChild(el("span", "accent", "waiting on you"));
  foot.append(" in ⌘⇧A.");
  return foot;
}

/// Did this GUI spawn/attach the agent itself? Its conversations know their
/// agent ids (conv.agentId); those completions already notify through the
/// chat path, and a second banner for the same run would be noise.
export function isOwnAgent(agentId, convList) {
  for (const c of convList) if (c.agentId === agentId) return true;
  return false;
}

/// One announce://event in. `deps.isOwn(agentId)` says whether this GUI
/// already owns the agent; `deps.notify(title, body, onClick, row)` posts the
/// banner + bell entry (notify.js binds osNotify + notifyBell). Both the bell
/// entry's click and the row's own `attach →` dispatch the attach. Returns
/// whether the event was surfaced.
export function handleAnnounce(evt, deps) {
  if (!evt || (evt.kind !== "appeared" && evt.kind !== "finished")) return false;
  if (deps.isOwn?.(evt.agentId)) return false;
  deps.notify(
    unattendedHeadline(evt),
    unattendedDetail(evt),
    () => dispatchAttach(evt),
    () => renderUnattendedRow(evt)
  );
  return true;
}

// The rows' and footer's CSS, injected by notify.js (index.html's popover
// chrome predates these rows). Tokens only.
export const UNATTENDED_CSS = `
  .bell-item.unattended { align-items: flex-start; }
  .bell-item.unattended .abadge { width: 0.4375rem; height: 0.4375rem;
    border-radius: 50%; flex: none; margin-top: 0.3125rem; }
  .bell-item.unattended .abadge-done { background: var(--green); }
  .bell-item.unattended .abadge-working { background: var(--green);
    box-shadow: 0 0 0.375rem var(--green); }
  .bell-item.unattended .abadge-error { background: var(--red); }
  .bell-item.unattended .nhead { display: block; font-weight: 600;
    font-size: 0.75rem; color: var(--text); }
  .bell-item.unattended .ndetail { display: block; font-size: 0.625rem;
    color: var(--subtext); white-space: normal; }
  .bell-item.unattended .nprov { display: block; font-family: var(--font-mono);
    font-size: 0.625rem; color: var(--subtext); }
  .bell-item.unattended .ngo { flex: none; align-self: center;
    font-size: 0.6875rem; color: var(--accent); background: none; border: 0;
    padding: 0; cursor: pointer; }
  .bell-foot { padding: 0.5rem 0.625rem; border-top: 1px solid var(--border);
    font-size: 0.625rem; color: var(--subtext); line-height: 1.5; }
  .bell-foot .chip { font-family: var(--font-mono); background: var(--surface);
    border-radius: 0.25rem; padding: 0 0.25rem; }
  .bell-foot .accent { color: var(--accent); }
`;
