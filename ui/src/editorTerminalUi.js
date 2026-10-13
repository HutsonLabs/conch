// The editor→terminal bridge, wired. termLinks.js opens a path from shell
// output in the editor; this is the way back: ⌃⏎ runs the editor's
// selection (or its caret line) in the terminal, ⌘⇧C puts a shell in the
// file's directory, the path-bar menu can also type the file's path onto the
// shell's input line, and from the terminal ⌘⇧E reveals the shell's cwd in
// the file tree. The rules (what to send, how to frame it, how to quote, which
// shell may have it) are editorTerminal.js, pure and tested; this file is only
// the DOM and the PTY.
//
// One window listener in the capture phase, registered after keys.js's so the
// global table has first refusal: none of these chords is in it (it takes
// just two ⌃ chords, ⌃⇥ and ⌃−, and the shifted ⌘ keys it doesn't own fall
// through its shiftKey bail). The chords are guarded on where the caret is —
// ⌃⏎ and ⌘⇧C mean nothing outside the editor, ⌘⇧E nothing outside the
// terminal — so they never shadow a program that wants them, and a modal
// overlay stands them down the way it does the global layer.
//
// ⌃⏎ rather than ⌘⇧⏎ for "run": editorKeymap.js gives ⌘⇧⏎ to VS Code's
// open-line-above, and a capture listener here would have shadowed it
// silently. ⌃⏎ is the notebook / JetBrains "run this" reflex, and nothing in
// the editor's keymaps (CodeMirror's defaults, the presets, editorKeymap.js)
// binds it.
//
// Bytes go to the PTY the way lsp.js's snippet buttons send theirs — a direct
// pty_write — rather than through the paste gate. The gate's subject is text
// the user has NOT read (a clipboard filled by a web page); this is text on
// screen in the editor that the user just selected and asked to run. The
// framing the gate would have relied on (bracketed paste, keyed to the pane's
// own DECSET 2004 bit) is applied here by wrapForShell, so a multi-line run
// still arrives as one block. The `cd` goes through runCommandInShell: it is
// one line, and that path already does the focus dance.
//
// Hosts: every live shell belongs to the active workspace, so they all sit on
// its host. A file on another host (an editor tab that outlived a workspace
// switch, a scratch file pinned local under a remote anchor) gets no shell
// rather than the wrong one — terminalForFile's rule — and "reveal" can only
// open a new tab when the file's host IS the workspace's.
import { invoke } from "./tauri.js";
import { toast } from "./toast.js";
import { activeConn, connLabel } from "./anchors.js";
import { sameHost } from "./hostPaths.js";
import { editorContext, addPathMenuRows } from "./editor.js";
import {
  activeShells, focusShell, runCommandInShell, runInNewTab, activeOsc7, activeTermId,
} from "./terminals.js";
import { revealFile, setFilesSidebar, treeRootPath } from "./tree.js";
import {
  textToRun, wrapForShell, shellQuote, cdCommand, dirOf, pathForTerminal, terminalForFile,
} from "./editorTerminal.js";

const showTerminal = () =>
  window.dispatchEvent(new CustomEvent("show-panel", { detail: "terminal" }));

const hostName = (conn) => (conn ? connLabel(conn) : "this Mac");

/// The one message for "the file's host has no shell in this workspace".
function noShellFor(conn) {
  toast(`No terminal on ${hostName(conn)} — switch to a workspace there first`, "err");
}

/// The shell's cwd: its own OSC 7 report, else the lsof probe that works for
/// local shells (termLinks.js's fallback), else null — pathForTerminal then
/// spells the path absolute, which is always right.
async function cwdOf(shell) {
  if (shell.cwd) return shell.cwd;
  try {
    const [cwd] = await invoke("session_info", { termId: shell.termId });
    return cwd || null;
  } catch {
    return null;
  }
}

/// The editor's selection — every range, in document order, joined by
/// newlines — and the line under the caret, for textToRun's choice.
function selectionAndLine(view) {
  const { state } = view;
  const sel = state.selection.ranges
    .filter((r) => !r.empty)
    .map((r) => state.sliceDoc(r.from, r.to))
    .join("\n");
  const line = state.doc.lineAt(state.selection.main.head).text;
  return [sel, line];
}

/// ⌃⏎ — run the selection (or the caret line) in the file's shell.
async function runSelection() {
  const ctx = editorContext();
  if (!ctx?.view) return toast("Nothing to run — open a text file first", "info");
  const text = textToRun(...selectionAndLine(ctx.view));
  if (!text) return toast("Nothing to run — select some text or put the caret on a line", "info");
  const shell = terminalForFile(ctx.conn, activeShells());
  if (!shell) return noShellFor(ctx.conn);
  showTerminal();
  focusShell(shell.termId);
  const data = wrapForShell(text, { bracketed: shell.bracketed });
  await invoke("pty_write", { termId: shell.termId, data }).catch(() => {});
}

/// ⌘⇧C — `cd` a shell on the file's host to the file's directory. With no
/// shell there: a new tab, when the workspace can give one on that host.
async function revealInTerminal() {
  const ctx = editorContext();
  if (!ctx) return toast("No file open to reveal", "info");
  const cmd = cdCommand(dirOf(ctx.path));
  const shell = terminalForFile(ctx.conn, activeShells());
  if (shell) {
    showTerminal();
    await runCommandInShell(shell.termId, cmd);
    return;
  }
  if (sameHost(ctx.conn, activeConn())) await runInNewTab(cmd);
  else noShellFor(ctx.conn);
}

/// Path-bar menu — type the file's path onto the shell's line, no Enter, the
/// way lsp.js's snippet buttons do: the user finishes the command.
async function pastePath() {
  const ctx = editorContext();
  if (!ctx) return;
  const shell = terminalForFile(ctx.conn, activeShells());
  if (!shell) return noShellFor(ctx.conn);
  const data = shellQuote(pathForTerminal(ctx.path, await cwdOf(shell)));
  showTerminal();
  focusShell(shell.termId);
  await invoke("pty_write", { termId: shell.termId, data }).catch(() => {});
}

/// ⌘⇧E — with the terminal focused, show the shell's cwd in the file tree.
async function revealCwdInTree() {
  const shell = { termId: activeTermId(), cwd: activeOsc7()?.path ?? null };
  const cwd = shell.termId ? await cwdOf(shell) : null;
  if (!cwd) return toast("The shell hasn't said where it is yet — shell integration reports it", "info");
  setFilesSidebar(true);
  // The root itself has no row above it to highlight; showing the tree is
  // the whole answer there.
  if (cwd === treeRootPath()) return;
  if (!(await revealFile(cwd))) toast(`${cwd} is outside the workspace tree`, "info");
}

/// The rows the editor's path-bar menu shows after its copy entries.
function editorTerminalMenu() {
  return [
    { label: "Run selection in terminal (⌃⏎)", run: () => runSelection() },
    { label: "Reveal in terminal (⌘⇧C)", run: () => revealInTerminal() },
    { label: "Paste path into terminal", run: () => pastePath() },
  ];
}

// By closest() rather than id: every panel showing files has its own editor
// group, ids and all (editor.js), and getElementById finds only the first.
const inPane = (id) => !!document.activeElement?.closest?.(id === "editor-pane" ? "#editor-pane, .ed-group" : `#${id}`);

function onKey(e) {
  if (e.altKey || document.querySelector(".modal-overlay")) return;
  const ctrlOnly = e.ctrlKey && !e.metaKey && !e.shiftKey;
  const cmdShift = e.metaKey && e.shiftKey && !e.ctrlKey;
  let action = null;
  if (ctrlOnly && e.key === "Enter" && inPane("editor-pane")) action = runSelection;
  else if (cmdShift && e.key === "C" && inPane("editor-pane")) action = revealInTerminal;
  else if (cmdShift && e.key === "E" && inPane("terminal-pane")) action = revealCwdInTree;
  if (!action) return;
  e.preventDefault();
  e.stopPropagation();
  action();
}

/// Call after initKeys: capture-phase listeners fire in registration order,
/// and the global table should see every chord first.
export function initEditorTerminal() {
  window.addEventListener("keydown", onKey, true);
  addPathMenuRows(editorTerminalMenu);
}
