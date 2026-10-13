// Language-server requests and install hints for the editor pane.
//
// The table of servers, the install policy and the status chip's rules live
// in lspStatus.js (pure, tested); this file is the side that talks to the
// backend — resolving how to launch a file's server, issuing the requests,
// and painting the #editor-hint bar when nothing is installed.
//
// Where the server runs is where the file is. A remote (ssh) workspace's
// server runs on the host — lsp.rs starts it over the connection — so every
// request here carries the anchor's `conn`, the probes ask that host, and
// the launch key names it. Nothing else about a remote file is different.
//
// The hint bar's primary button is the one-click install (lspStatusUi.js
// runs the plan in a terminal and waits for the binary — asked for through
// an `lsp-install` window event, so the dependency runs one way); the
// snippet buttons beside it paste a command into the terminal for anyone who
// would rather read it first (no newline — the user presses Enter).
// Dismissals persist per server in ui state.
//
// Which file is in front is announced here too, as an `lsp-file` window
// event carrying the path (null when none): updateLspHint / hideLspHint are
// already the editor's calls on every open, switch and close, so the chip
// follows them without a line in editor.js.
import { invoke } from "./tauri.js";
import { copyText } from "./clipboard.js";
import { getUiState, saveUiState } from "./uistate.js";
import { getSetting } from "./settings.js";
import { activeTermId } from "./terminals.js";
import { activeConn } from "./anchors.js";
import {
  SERVERS, LANG_ID, extOf, serverForExt, launchFor, launchKey, createProbeCache,
  installOptions, installPlan, createOpenDocs,
} from "./lspStatus.js";
import { SESSION, hintFor, markHintShown } from "./lspAutoInstall.js";
import { edEl } from "./editorDom.js";

export { SERVERS };

/// Is each of `names` installed on `conn`'s host (null: here) — cached for
/// the run per host, since the answer only changes when the user installs
/// something (probeFresh is for then). One call answers the batch: nav_probe
/// here, lsp_install_probe on an ssh host's hut-server — the same
/// hut_core::toolpath search either way, the one the launch makes.
const probes = createProbeCache((names, conn) =>
  conn?.host
    ? invoke("lsp_install_probe", { names, conn })
    : invoke("nav_probe", { names }),
);
export const probe = (names, conn = null) => probes.probe(names, conn);

/// Ask the backend again and refresh the cache: the install poller's probe,
/// and what makes serverFor see a binary that has just landed.
export const probeFresh = (names, conn = null) => probes.probeFresh(names, conn);

const FAIL_COOLDOWN_MS = 5 * 60 * 1000;
const failedAt = new Map(); // launch key -> last failure time, to avoid a respawn per click

/// Lift the cooldown on a launch key — the user asked for a restart, and
/// requests should reach the new server rather than wait out the old
/// failure.
export function clearFailure(key) {
  failedAt.delete(key);
}

/// Resolve how to launch this file's server, or null when LSP is off,
/// nothing runnable is installed on the file's host, or the server recently
/// failed. The host is the active anchor's connection (null here, an ssh
/// descriptor there): the probes ask it, the key names it, and every request
/// carries it as `conn` so the backend runs the server where the file is.
async function serverFor(ext, root) {
  if (!getSetting("lspEnabled")) return null;
  const conn = activeConn();
  const s = serverForExt(ext);
  const langId = LANG_ID[ext];
  if (!s || !langId) return null;
  const [hasBin, hasBun] = await probe([s.bin, "bun"], conn);
  const cmd = launchFor(s, ext, { hasBin, hasBun });
  if (!cmd) return null;
  const key = launchKey(cmd, root, conn);
  if (Date.now() - (failedAt.get(key) ?? 0) < FAIL_COOLDOWN_MS) return null;
  return { cmd, langId, key, conn };
}

/// Every document a request synced to a language server, by the server it
/// went to: a request about a document opens it there (the backend syncs the
/// live buffer first), and only its tab closing closes it (lspClose).
const openDocs = createOpenDocs();

/// The editor closed the tab of `path` on `conn` (null: here): close the
/// document on every server a request opened it on. Nothing to wait for,
/// and nothing to report: a server that is gone has nothing open.
export function lspClose(path, conn = null) {
  for (const { root, cmd, conn: on } of openDocs.take(path, conn)) {
    invoke("lsp_close", { root, path, cmd, conn: on }).catch(() => {});
  }
}

/// One position-based request through the resolved server, or null when no
/// server can run or it errors. On error the launch key is put on cooldown —
/// a dead/missing/broken server (e.g. ts-ls in a workspace without
/// typescript) must not respawn per keystroke.
async function positionRequest(command, { root, path, ext, line, character, text }) {
  const s = await serverFor(ext, root);
  if (!s) return null;
  openDocs.note(path, { root, cmd: s.cmd, conn: s.conn });
  try {
    return await invoke(command, {
      root, path, langId: s.langId, cmd: s.cmd, line, character, text, conn: s.conn,
    });
  } catch {
    failedAt.set(s.key, Date.now());
    return null;
  }
}

/// Semantic go-to-definition through the user's language server, or null when
/// no server can run / it errors / it finds nothing — the caller then falls
/// back to the text-search tier. `line`/`character` are 0-based UTF-16 (LSP's
/// default); returned hits are { path, line, character } in the same units.
export async function lspDefinition(req) {
  const hits = await positionRequest("lsp_definition", req);
  return hits?.length ? hits : null;
}

/// textDocument/hover at a position — the raw LSP Hover result, or null.
export async function lspHover(req) {
  return (await positionRequest("lsp_hover", req)) ?? null;
}

/// textDocument/completion at a position — the raw CompletionItem[] /
/// CompletionList, or null. Graceful no-op without a server: the editor's
/// other completion sources carry on alone.
export async function lspCompletion(req) {
  return (await positionRequest("lsp_completion", req)) ?? null;
}

/// textDocument/references — every use of the symbol at the position,
/// declaration included, as [{ path, line, character, endLine, endCharacter }].
/// Null when no server can run: unlike definitions there is no text-search
/// tier behind this, so the caller has to say so rather than show an empty list.
export async function lspReferences(req) {
  return (await positionRequest("lsp_references", req)) ?? null;
}

/// textDocument/signatureHelp at a position — the raw SignatureHelp, or null.
export async function lspSignatureHelp(req) {
  return (await positionRequest("lsp_signature_help", req)) ?? null;
}

/// Requests that aren't position-based go through the same server resolution
/// and the same failure cooldown, but build their own argument object.
async function serverRequest(command, { root, ext }, args) {
  const s = await serverFor(ext, root);
  if (!s) return null;
  try {
    return await invoke(command, { root, cmd: s.cmd, conn: s.conn, ...args });
  } catch {
    failedAt.set(s.key, Date.now());
    return null;
  }
}

/// textDocument/codeAction over a range — raw (CodeAction | Command)[], or
/// null. `diagnostics` is the published subset overlapping the range, which is
/// what a server keys quick fixes off; without it you get refactors only.
export async function lspCodeActions({ root, path, ext, range, diagnostics, text }) {
  const s = await serverFor(ext, root);
  if (!s) return null;
  openDocs.note(path, { root, cmd: s.cmd, conn: s.conn });
  try {
    return await invoke("lsp_code_action", {
      root, path, langId: s.langId, cmd: s.cmd, text, conn: s.conn,
      startLine: range.start.line, startCharacter: range.start.character,
      endLine: range.end.line, endCharacter: range.end.character,
      diagnostics: diagnostics ?? [],
    });
  } catch {
    failedAt.set(s.key, Date.now());
    return null;
  }
}

/// codeAction/resolve — ask the server to fill in an action's deferred `edit`.
/// Returns the resolved action, or null when the server can't (the caller then
/// falls back to whatever the unresolved action already carried).
export async function lspResolveCodeAction(req, action) {
  return await serverRequest("lsp_code_action_resolve", req, { action });
}

/// workspace/executeCommand — runs a command-only code action. Its changes
/// arrive separately, as the server's workspace/applyEdit (forwarded to the
/// webview as an `lsp://apply-edit` event), not in this reply.
export async function lspExecuteCommand(req, command, args) {
  return await serverRequest("lsp_execute_command", req, {
    command, arguments: args ?? [],
  });
}

/// textDocument/prepareRename — asked before the prompt goes up, so the
/// prompt can prefill the current name and refuse positions the server won't
/// rename.
///
/// Three outcomes, and they are genuinely different: no server at all
/// (`server: false`), a server that answered (`ok: true`, `result` per the
/// spec), and a server that errored — which for this request almost always
/// means "not implemented" rather than "broken". Rename predates
/// prepareRename, so that last case must not disable rename, and must not put
/// the launch key on cooldown either: the server is alive and answering
/// everything else.
export async function lspPrepareRename({ root, path, ext, line, character, text }) {
  const s = await serverFor(ext, root);
  if (!s) return { server: false, ok: false, result: null };
  openDocs.note(path, { root, cmd: s.cmd, conn: s.conn });
  try {
    const result = await invoke("lsp_prepare_rename", {
      root, path, langId: s.langId, cmd: s.cmd, line, character, text, conn: s.conn,
    });
    return { server: true, ok: true, result };
  } catch {
    return { server: true, ok: false, result: null };
  }
}

/// textDocument/rename — the WorkspaceEdit renaming the symbol at a position,
/// or null when no server can run or it refuses. editor.js applies it through
/// applyWorkspaceEdit, the same path a code action's edit takes.
export async function lspRename({ root, path, ext, line, character, text }, newName) {
  const s = await serverFor(ext, root);
  if (!s) return null;
  openDocs.note(path, { root, cmd: s.cmd, conn: s.conn });
  try {
    return await invoke("lsp_rename", {
      root, path, langId: s.langId, cmd: s.cmd, line, character, newName, text, conn: s.conn,
    });
  } catch {
    failedAt.set(s.key, Date.now());
    return null;
  }
}

/// textDocument/formatting — TextEdit[] for the whole buffer, or null. The
/// indentation options are the editor's own settings, so a formatted file
/// matches what the user types by hand.
export async function lspFormatting({ root, path, ext, text, tabSize, insertSpaces }) {
  const s = await serverFor(ext, root);
  if (!s) return null;
  openDocs.note(path, { root, cmd: s.cmd, conn: s.conn });
  try {
    return await invoke("lsp_formatting", {
      root, path, langId: s.langId, cmd: s.cmd, text, conn: s.conn,
      tabSize: tabSize ?? 2, insertSpaces: insertSpaces !== false,
    });
  } catch {
    failedAt.set(s.key, Date.now());
    return null;
  }
}

// The current editor group's hint bar (editorDom.js): each panel showing
// files has its own.
const bar = () => edEl("editor-hint");

function hideBar() {
  if (bar()) bar().hidden = true;
}

const announceFile = (path) =>
  window.dispatchEvent(new CustomEvent("lsp-file", { detail: { path: path ?? null } }));

/// No buffer in front (a diff, a preview, the pane emptied): the bar goes,
/// and the chip hears there is no file.
export function hideLspHint() {
  hideBar();
  announceFile(null);
}

/// Called on every file open: show (or hide) the install hint for this file's
/// language. Fire-and-forget; probes are cached so repeat opens cost nothing.
/// `force` (the chip's "Show install command") shows it despite a dismissal,
/// and even when the server is installed.
export async function updateLspHint(path, { force = false } = {}) {
  announceFile(path);
  const el = bar();
  if (!el) return;
  if (!getSetting("lspEnabled")) return hideBar(); // nothing to install for
  const s = serverForExt(extOf(path));
  const dismissed = getUiState().lspHintDismissed || {};
  if (!s || (dismissed[s.id] && !force)) return hideBar();
  // The auto-installer (lspAutoInstallUi.js) owns a server it is handling:
  // the titlebar is the status, and a second surface asking for a click
  // would be the very "too many steps" it exists to remove. A server it
  // failed on gets the bar back once, with the reason.
  const auto = hintFor(getUiState().lspAutoInstall, s.id, SESSION);
  if (auto?.kind === "handling" && !force) return hideBar();

  // os:macos: whether the file's host is a Mac, which decides the Xcode
  // servers' route and whether Homebrew is worth suggesting at all.
  const [hasBin, hasBrew, hasBun, mac] = await probe([s.bin, "brew", "bun", "os:macos"], activeConn());
  if (hasBin && !force) return hideBar();
  const options = installOptions(s, { hasBrew, hasBun, mac });
  if (!options.length && !force) return hideBar(); // bunx runs it on demand
  const plan = installPlan(s, { hasBrew, hasBun, mac });

  // The file may have changed while probing; only paint if still relevant.
  if (!s.exts.includes(extOf(path))) return;

  el.replaceChildren();
  const text = document.createElement("span");
  text.className = "hint-text";
  const failed = auto?.kind === "failed" && !hasBin;
  text.textContent = hasBin
    ? `${s.name} is installed — this is how it got there`
    : failed
      ? `${s.name} couldn't be installed automatically${auto.detail ? `: ${auto.detail}` : ""}`
      : `${s.name} not installed — cmd-click falls back to text search`;
  if (failed) text.title = auto.detail ?? "";
  el.appendChild(text);
  if (failed) saveUiState({ lspAutoInstall: markHintShown(getUiState().lspAutoInstall, s.id) });
  if (plan.length && !hasBin) {
    // The primary: run the plan in a terminal and start the server when it
    // lands (lspStatusUi.js). The snippets stay for the read-it-first crowd.
    const b = document.createElement("button");
    b.className = "hint-cmd hint-primary";
    b.textContent = `Install ${s.name}`;
    b.title = "Runs the install in a terminal tab and starts the server when it's there";
    b.addEventListener("click", () => {
      window.dispatchEvent(new CustomEvent("lsp-install", { detail: { path, serverId: s.id } }));
    });
    el.appendChild(b);
  }
  for (const snip of options) {
    const b = document.createElement("button");
    b.className = "hint-cmd";
    b.textContent = snip.label ?? snip.cmd;
    b.title = "Paste into the terminal";
    b.addEventListener("click", () => pasteToTerminal(b, snip.cmd));
    el.appendChild(b);
  }
  const close = document.createElement("button");
  close.className = "pane-btn hint-close";
  close.textContent = "✕";
  close.title = "Don't suggest again";
  close.addEventListener("click", () => {
    saveUiState({ lspHintDismissed: { ...(getUiState().lspHintDismissed || {}), [s.id]: true } });
    hideBar();
  });
  el.appendChild(close);
  el.hidden = false;
}

/// The chip's "Show install command": the bar, dismissal or not.
export function showLspHint(path) {
  return updateLspHint(path, { force: true });
}

async function pasteToTerminal(btn, cmd) {
  try {
    // Into the tab that's in front — the one the user is about to look at.
    await invoke("pty_write", { termId: activeTermId(), data: cmd });
    window.dispatchEvent(new CustomEvent("show-panel", { detail: "terminal" }));
    const old = btn.textContent;
    btn.textContent = "pasted — press Enter";
    setTimeout(() => { btn.textContent = old; }, 3000);
  } catch {
    // no pty session — leave the snippet visible for manual copy
    copyText(cmd);
    btn.textContent = "copied to clipboard";
  }
}

// --- Symbol navigation (⌘⇧O, breadcrumbs) ----------------------------------
// One block at the end, so it merges cleanly beside the other LSP work
// landing in this file.

/// textDocument/documentSymbol — the file's outline as the server sent it
/// (DocumentSymbol[] or SymbolInformation[]; symbols.js normalizes both), or
/// null when no server can run or it errors. Takes the editor's doc context
/// ({ root, path, ext }, the same shape every wrapper above takes — root and
/// ext are how the server is resolved) plus the live text; without a server
/// the caller falls back to the syntax tree.
export async function lspDocumentSymbols({ root, path, ext, text }) {
  const s = await serverFor(ext, root);
  if (!s) return null;
  openDocs.note(path, { root, cmd: s.cmd, conn: s.conn });
  try {
    return await invoke("lsp_document_symbols", {
      root, path, langId: s.langId, cmd: s.cmd, text, conn: s.conn,
    });
  } catch {
    failedAt.set(s.key, Date.now());
    return null;
  }
}

// --- end symbol navigation --------------------------------------------------
