// The agent context card ("What this agent knows"): a popover listing
// everything the anchored session's Claude Code CLI will read — memory, the
// CLAUDE.md chain, skills, hooks, MCP servers — as rows that open the real
// file in the editor pane on ↵. Backed by the `agent_context` command
// (src-tauri/src/agent_context.rs), which returns paths on the anchor's host:
// a local anchor's rows open local files, an ssh anchor's open remote ones.
// Nothing here is a copy, and the card keeps no state of its own — every open
// re-enumerates.
//
// NOT ui/src/contextCard.js — that renders the CLI's /context token
// breakdown; this card is about the files behind the session.
//
// Split the way the tested modules are: the model builder, path display,
// selection movement, and action orchestration are pure (pinned by
// ui/test/agentContextCard.test.js); the popover shell at the bottom is the
// only part that touches the live app (tauri invoke, editor, keyboard).
import { div, el, tildify } from "./dom.js";

// --- Pure model --------------------------------------------------------------

/// Shorten a path for a row: repo files relative to the anchor, home files
/// under "~" (whatever "home" means on the anchor host — derived from the
/// payload, never from this machine), anything else verbatim.
export function displayPath(path, { cwd, home } = {}) {
  if (!path) return "";
  if (cwd && path.startsWith(cwd + "/")) return path.slice(cwd.length + 1);
  if (home && path.startsWith(home + "/")) return "~" + path.slice(home.length);
  if (home && path === home) return "~";
  return path;
}

/// The anchor host's home dir, recovered from the memory-dir path the backend
/// derived from it — the payload carries no separate home field, and using
/// this machine's home would mislabel every row of an ssh anchor.
export function homeFrom(ctx) {
  const dir = ctx?.memory?.dir ?? "";
  const i = dir.indexOf("/.claude/projects/");
  return i > 0 ? dir.slice(0, i) : null;
}

/// The card as data: header, sections of rows, footer. A row is
/// `{ f, d, tag?, go?, note?, empty?, action? }` — `action` is
/// `{ type: "open"|"create", path }` and marks the row activatable (↵/click);
/// `note` rows are the mono path detail line under memory; `empty` rows are
/// the dashed states. Exact copy required by the spec lives here, nowhere
/// else.
export function buildContextModel(ctx, { cwdLabel, branch } = {}) {
  const cwd = ctx?.cwd ?? "";
  const home = homeFrom(ctx);
  const dp = (p) => displayPath(p, { cwd, home });
  const sections = [];

  // memory: the entry count + first-entry hook, then the dir the CLI reads.
  const mem = ctx?.memory ?? {};
  const memRows = [];
  if (mem.file) {
    const n = mem.entries ?? 0;
    const count = `${n} ${n === 1 ? "entry" : "entries"}`;
    memRows.push({
      f: "MEMORY.md",
      d: mem.first ? `${count} — ${mem.first}` : count,
      go: "↵ open",
      action: { type: "open", path: mem.file },
    });
  } else {
    memRows.push({ empty: "no memory for this project yet" });
  }
  if (mem.dir) memRows.push({ note: mem.dir });
  sections.push({ name: "memory", rows: memRows });

  // claude.md: the chain that exists, and the exact empty state whose ↵
  // creates the repo file at the anchor.
  const cmRows = [];
  const files = ctx?.claudeMd?.files ?? [];
  for (const f of files) {
    cmRows.push({
      f: dp(f.path),
      d: `${f.scope} — ${f.lines} ${f.lines === 1 ? "line" : "lines"}`,
      go: "↵ open",
      action: { type: "open", path: f.path },
    });
  }
  if (!files.some((f) => f.scope === "project") && ctx?.claudeMd?.repoPath) {
    cmRows.push({
      empty: "no CLAUDE.md in this repo — ↵ creates one at the project root",
      action: { type: "create", path: ctx.claudeMd.repoPath },
    });
  }
  sections.push({ name: "claude.md", rows: cmRows });

  // skills: name + description, with the source worn as a tag. The row still
  // opens the SKILL.md — every row is a file.
  const skillRows = (ctx?.skills ?? []).map((s) => ({
    f: s.name,
    d: s.description ?? "",
    tag: s.source,
    action: { type: "open", path: s.path },
  }));
  if (!skillRows.length) skillRows.push({ empty: "none available to this session" });
  sections.push({ name: "skills", rows: skillRows });

  // hooks: event + matcher, attributed to the settings file that defines it.
  const hookRows = (ctx?.hooks ?? []).map((h) => ({
    f: h.event,
    d: h.matcher ? `${h.matcher} — ${dp(h.file)}` : dp(h.file),
    go: "↵ open",
    action: { type: "open", path: h.file },
  }));
  if (!hookRows.length) hookRows.push({ empty: "none configured for this project" });
  sections.push({ name: "hooks", rows: hookRows });

  // mcp servers, with the spec's exact empty state.
  const mcpRows = (ctx?.mcpServers ?? []).map((m) => ({
    f: m.name,
    d: dp(m.file),
    go: "↵ open",
    action: { type: "open", path: m.file },
  }));
  if (!mcpRows.length) mcpRows.push({ empty: "none configured for this project" });
  sections.push({ name: "mcp servers", rows: mcpRows });

  return {
    title: "What this agent knows",
    subtitle: branch ? `${cwdLabel ?? cwd} · ${branch}` : (cwdLabel ?? cwd),
    sections,
    footer:
      "Every row is a file on this host — local project, local file; remote " +
      "project, remote file. Nothing here is a copy.",
  };
}

/// The rows ↵ can land on, in visual order — activatable rows only (the
/// claude.md create-empty-state included; notes and plain empties excluded).
export function actionableRows(model) {
  return model.sections.flatMap((s) => s.rows.filter((r) => r.action));
}

/// Keyboard highlight movement: clamped at the list's ends, same contract as
/// the sessions drawer.
export function moveSel(idx, delta, count) {
  if (!count) return -1;
  return Math.max(0, Math.min(count - 1, idx + delta));
}

/// Run a row's action: `create` writes the (empty) file on the anchor host
/// first, then both kinds open the real file in the editor pane and bring it
/// forward. Deps are injected — invoke/openInEditor/conn come from the live
/// app in the popover below, from fakes in the tests.
export async function performAction(action, { invoke, openInEditor, conn, showPanel }) {
  if (!action?.path) return;
  if (action.type === "create") {
    await invoke("fs_create", { path: action.path, isDir: false, conn: conn ?? null });
  }
  await openInEditor(action.path);
  showPanel?.("editor");
}

// --- Rendering ---------------------------------------------------------------

/// Build the popover's DOM from a model. `onAction(row)` fires on row click;
/// returns { root, rowEls } with rowEls parallel to actionableRows(model) so
/// the keyboard highlight can address them.
export function renderAgentContextCard(model, onAction) {
  const root = div("pop agent-ctx");
  const head = div("pop-head");
  head.appendChild(el("span", "t", model.title));
  head.appendChild(el("span", "s", model.subtitle));
  root.appendChild(head);

  const body = div("agent-ctx-body");
  const rowEls = [];
  for (const section of model.sections) {
    body.appendChild(div("pop-sect", section.name));
    for (const row of section.rows) {
      if (row.note != null) {
        const r = div("pop-row note");
        r.appendChild(el("span", "d mono", row.note));
        body.appendChild(r);
        continue;
      }
      if (row.empty != null && !row.action) {
        body.appendChild(div("pop-row empty", row.empty));
        continue;
      }
      const cls = row.empty != null ? "pop-row empty" : "pop-row";
      const r = div(cls, row.empty ?? undefined);
      if (row.f != null) r.appendChild(el("span", "f", row.f));
      if (row.d != null) r.appendChild(el("span", "d", row.d));
      if (row.tag) r.appendChild(el("span", `src-tag src-${row.tag}`, row.tag));
      if (row.go) r.appendChild(el("span", "go", row.go));
      r.addEventListener("click", () => onAction?.(row));
      body.appendChild(r);
      rowEls.push({ el: r, cls, row });
    }
  }
  root.appendChild(body);
  root.appendChild(div("pop-foot", model.footer));
  return { root, rowEls };
}

/// Paint the keyboard highlight: the selected row wears `.sel` (the same
/// class hover shares in the styles), everything else its base class.
export function applySel(rowEls, idx) {
  rowEls.forEach((r, i) => {
    r.el.className = i === idx ? r.cls + " sel" : r.cls;
  });
}

// --- Popover shell (live app only) -------------------------------------------

// index.html is coordinator-owned, so the card's styles ride along here —
// the mockup's .pop family (docs/mockups/agentic-os/02-context.html),
// scoped under .agent-ctx.
const CSS = `
.pop.agent-ctx{position:fixed;top:calc(var(--titlebar-h) + 0.625rem);right:0.625rem;
  width:25rem;max-width:calc(100vw - 1.25rem);
  max-height:calc(100vh - var(--titlebar-h) - 1.25rem);
  display:flex;flex-direction:column;z-index:90;outline:none;
  background:var(--bg-alt);border:1px solid var(--border);
  border-radius:0.75rem;overflow:hidden;box-shadow:0 0.75rem 2rem color-mix(in srgb,var(--glass-shade) 50%,transparent)}
html:not(.mobile):not([data-glass="solid"]) .pop.agent-ctx{background:var(--glass-menu-bg);
  -webkit-backdrop-filter:var(--glass-filter-menu);backdrop-filter:var(--glass-filter-menu)}
.agent-ctx .pop-head{display:flex;align-items:baseline;gap:0.5rem;
  padding:0.625rem 0.875rem;border-bottom:1px solid var(--border)}
.agent-ctx .pop-head .t{font-weight:600;font-size:0.75rem;color:var(--text)}
.agent-ctx .pop-head .s{font-size:0.625rem;color:var(--subtext);font-family:var(--font-mono);
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.agent-ctx-body{overflow-y:auto;padding-bottom:0.25rem}
.agent-ctx .pop-sect{display:flex;align-items:center;gap:0.375rem;
  padding:0.4375rem 0.875rem 0.125rem;font-size:0.625rem;letter-spacing:0.04em;
  text-transform:uppercase;color:var(--ctp-overlay2)}
.agent-ctx .pop-row{display:flex;align-items:baseline;gap:0.5rem;
  padding:0.3125rem 0.625rem;margin:0 0.25rem;border-radius:0.375rem;font-size:0.75rem}
.agent-ctx .pop-row:not(.note):hover,.agent-ctx .pop-row.sel{background:var(--surface)}
.agent-ctx .pop-row .f{flex:none;font-size:0.75rem;color:var(--text);
  white-space:nowrap;font-family:var(--font-mono)}
.agent-ctx .pop-row .d{flex:1;min-width:0;font-size:0.625rem;color:var(--subtext);
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.agent-ctx .pop-row .d.mono{font-family:var(--font-mono)}
.agent-ctx .pop-row.note{padding-top:0}
.agent-ctx .pop-row .go{flex:none;font-size:0.625rem;color:var(--subtext)}
.agent-ctx .pop-row:hover .go,.agent-ctx .pop-row.sel .go{color:var(--text)}
.agent-ctx .pop-row.empty{margin:0.125rem 0.875rem 0.375rem;padding:0.375rem 0.625rem;
  border:1px dashed var(--border);border-radius:0.5rem;color:var(--subtext);
  font-size:0.6875rem;display:block}
.agent-ctx .pop-foot{padding:0.4375rem 0.875rem 0.625rem;border-top:1px solid var(--border);
  font-size:0.6875rem;line-height:1.45;color:var(--subtext)}
.agent-ctx .src-tag{flex:none;align-self:center;padding:1px 0.4375rem;border-radius:999px;
  font-size:0.625rem;line-height:1.5}
.agent-ctx .src-project{background:color-mix(in srgb,var(--green) 15%,transparent);color:var(--green)}
.agent-ctx .src-user{background:color-mix(in srgb,var(--blue) 15%,transparent);color:var(--blue)}
.agent-ctx .src-plugin{background:color-mix(in srgb,var(--accent) 18%,transparent);color:var(--text)}
`;

function ensureStyles() {
  if (document.getElementById("agent-ctx-style")) return;
  const s = document.createElement("style");
  s.id = "agent-ctx-style";
  s.textContent = CSS;
  document.head.appendChild(s);
}

let openCard = null; // { root, teardown } while the popover is up

export function closeAgentContextCard() {
  if (!openCard) return;
  openCard.teardown();
  openCard = null;
}

/// Open the card for the active anchor: enumerate over the anchor's own
/// connection (conn null ⇒ local), fetch the branch for the subtitle, render.
/// Reopening while open just closes (the toggle the agent pill wants).
export async function toggleAgentContextCard() {
  if (openCard) {
    closeAgentContextCard();
    return;
  }
  const { activeAnchor } = await import("./anchors.js");
  const anchor = activeAnchor();
  if (!anchor?.path) return;
  const conn = anchor.connection ?? null;
  const { invoke } = await import("./tauri.js");

  let ctx, git;
  try {
    [ctx, git] = await Promise.all([
      invoke("agent_context", { cwd: anchor.path, conn }),
      invoke("git_status", { path: anchor.path, conn }).catch(() => null),
    ]);
  } catch (e) {
    const { toast } = await import("./toast.js");
    toast(`context card: ${e}`, "error");
    return;
  }

  const model = buildContextModel(ctx, {
    cwdLabel: conn ? anchor.path : tildify(anchor.path),
    branch: git?.branch ?? null,
  });

  ensureStyles();
  let sel = 0;
  const activate = async (row) => {
    closeAgentContextCard();
    try {
      const { openInEditor } = await import("./editor.js");
      await performAction(row.action, {
        invoke,
        openInEditor,
        conn,
        showPanel: (p) =>
          window.dispatchEvent(new CustomEvent("show-panel", { detail: p })),
      });
    } catch (e) {
      const { toast } = await import("./toast.js");
      toast(`context card: ${e}`, "error");
    }
  };
  const { root, rowEls } = renderAgentContextCard(model, activate);
  root.tabIndex = -1;
  applySel(rowEls, sel);

  const onKey = (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      closeAgentContextCard();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      sel = moveSel(sel, e.key === "ArrowDown" ? 1 : -1, rowEls.length);
      applySel(rowEls, sel);
      rowEls[sel]?.el.scrollIntoView?.({ block: "nearest" });
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (rowEls[sel]) activate(rowEls[sel].row);
    }
  };
  // Any interaction outside the card dismisses it, like the app's other
  // popovers.
  const onDown = (e) => {
    if (!root.contains(e.target)) closeAgentContextCard();
  };
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("mousedown", onDown, true);

  document.body.appendChild(root);
  root.focus();
  openCard = {
    root,
    teardown() {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("mousedown", onDown, true);
      root.remove();
    },
  };
}
