// The run / test gutter (#9), wired: the ▶ (or ⌃R at the caret, ⌃⇧R for what
// failed) types the right command into one of the anchor's own shells, where
// it runs as an ordinary command block (#2) you can watch, rerun, copy or
// send on; when that block's OSC 133 D arrives, the result goes back into the
// gutter. JetBrains runs tests in a hidden runner; here the run is the
// terminal's, the app only types it and reads what came back — a viewer, not
// the owner.
//
// The pure halves: runnables.js (what runs, which runner, the command) and
// testResults.js (reading the result back). runGutterView.js draws. This
// file is the DOM, the terminal and the host:
//
//   detection    the project's files, read on the file's host through fs_list /
//                fs_read_text — the same commands the tree uses, so an SSH
//                workspace is detected on its server, never on this Mac
//   the shell    one of the workspace's shells (they all live on the anchor's
//                host): the one the file's last run used, else the focused
//                one, else any in the front tab, else any — but never one
//                that is running something, has a full-screen program up, or
//                has an agent's TUI in it. When every shell is busy a new tab
//                is opened for the run and a toast says so; nothing is ever
//                typed into a busy shell.
//   the result   blocks.js nextBlock, subscribed before the command is typed.
//                Runners that can write a report next to their usual output
//                (bun / vitest / pytest JUnit, jest --json) are asked to, into
//                /tmp on the run's host, and it is read back with fs_read_text:
//                under tmux (the persistent tier) a long run's rows may be gone
//                from xterm's buffer by the time D arrives, the file is whole.
//                The rows are the second source; with neither, the exit code.
//   the agent    "Ask agent to fix" types the test, its file:line and its
//                failure into the anchor's agent TUI through terminals.js's
//                sendToAgent — #2's "Send to agent" path: the paste gate
//                stands, nothing is re-cast to a broadcast, and ↩ is the
//                user's to press.
import { invoke } from "./tauri.js";
import { toast } from "./toast.js";
import { showMenu } from "./menu.js";
import { copyText } from "./clipboard.js";
import { activeConn, activePath, connLabel } from "./anchors.js";
import { sameHost, hostKey } from "./hostPaths.js";
import { editorContext, activeEditorView } from "./editor.js";
import { runShells, openRunShell, runCommandInShell, sendToAgent } from "./terminals.js";
import { nextBlock } from "./blocks.js";
import {
  detectRunner, buildRun, runnableAt, childrenOf, REPORTERS, RUNNER_LABEL, relPath,
} from "./runnables.js";
import {
  parseOutput, parseReport, combine, mergeResults, fixMessage, isRunCommand, watchTick,
} from "./testResults.js";
import { runEntry, updateRunEntry, runnablesIn, runPathOf, refreshRunGutter } from "./runGutterView.js";

/// How long a run may take before the gutter stops waiting for it. The
/// run itself carries on in its shell; only the ● gives up.
/// The hard cap; the watch (testResults.js watchTick) normally gives up far
/// sooner when the shell is back at its prompt with no result recognised.
const RUN_TIMEOUT_MS = 60 * 60_000;
/// How often the watch looks at the run's shell.
const WATCH_MS = 2000;
/// Project files change rarely; a run in a burst reuses what it found.
const CACHE_MS = 15_000;

// --- Detection, on the file's host -------------------------------------------

const dirCache = new Map(); // host|dir → { t, names }
const fileCache = new Map(); // host|path → { t, text }

function fsFor(conn) {
  const host = hostKey(conn ?? null);
  const fresh = (hit) => hit && Date.now() - hit.t < CACHE_MS;
  return {
    async list(dir) {
      const key = `${host}|${dir}`;
      const hit = dirCache.get(key);
      if (fresh(hit)) return hit.names;
      const res = await invoke("fs_list", { path: dir, conn: conn ?? null, includeIgnored: true }).catch(() => null);
      const names = res?.entries ? new Set(res.entries.map((e) => e.name)) : null;
      dirCache.set(key, { t: Date.now(), names });
      return names;
    },
    async read(path) {
      const key = `${host}|${path}`;
      const hit = fileCache.get(key);
      if (fresh(hit)) return hit.text;
      const text = await invoke("fs_read_text", { path, conn: conn ?? null }).catch(() => null);
      fileCache.set(key, { t: Date.now(), text: typeof text === "string" ? text : null });
      return typeof text === "string" ? text : null;
    },
  };
}

const detect = (path, conn, view, targets) =>
  detectRunner(path, {
    text: view.state.doc.sliceString(0, 4000), // the imports are at the top
    type: targets.some((t) => t.type === "main") ? "main" : null,
    top: activePath(),
    fs: fsFor(conn),
  });

const WHERE = {
  js: "bunfig.toml, vitest/jest config or package.json",
  rust: "a Cargo.toml with a [package]",
  go: "go.mod",
};

// --- What a request means ------------------------------------------------------

/// The buffer a request is about: `view` (the ⌃R / ▶ one) or the editor in
/// front, with its path and host. Null when it isn't a file the gutter reads.
function subject(view) {
  const v = view ?? activeEditorView();
  const path = v ? runPathOf(v.state) : null;
  if (!path) return null;
  const ctx = editorContext();
  // The editor's tab conn when this is the buffer in front, else the
  // workspace's (a background view is still one of the workspace's tabs).
  const conn = ctx?.path === path ? ctx.conn : activeConn();
  return { view: v, path, conn: conn ?? null, list: runnablesIn(v.state) };
}

const caretLine = (view) => view.state.doc.lineAt(view.state.selection.main.head).number;
const isTest = (r) => r.type === "test" || r.type === "suite";

/// The runnables a run covers: the targets and everything inside them, or
/// every test in the file when the targets are empty (the whole file).
function scopeOf(list, targets) {
  if (!targets.length) return new Set(list.filter(isTest).map((r) => r.id));
  const ids = new Set();
  for (const t of targets) {
    ids.add(t.id);
    for (const c of childrenOf(list, t)) ids.add(c.id);
  }
  return ids;
}

/// The failing tests a request points at: `r`'s own failure, the failures
/// under it, or — with no `r` — every failure in the file.
function failuresUnder(list, path, r) {
  const results = runEntry(path)?.results;
  if (!results) return [];
  const pool = r ? [r, ...childrenOf(list, r)] : list;
  return pool.filter((t) => t.type === "test" && results.get(t.id)?.status === "fail");
}

// --- The shell -------------------------------------------------------------------

const free = (s) => !s.running && !s.fullScreen && !s.agent && !s.linked;

/// The shell a run goes to, or null when every one is busy. Shells that
/// report blocks (shell integration) first: without it no result comes back.
function pickShell(path) {
  const shells = runShells().filter(free);
  shells.sort((a, b) => Number(b.integrated) - Number(a.integrated));
  const last = runEntry(path)?.last?.termId;
  return shells.find((s) => s.termId === last && s.integrated) ??
    shells.find((s) => s.focused) ?? shells.find((s) => s.activeTab) ?? shells[0] ?? null;
}

// --- Running ----------------------------------------------------------------------

const uniq = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/// Run `targets` (runnables of the subject's file; [] = the whole file).
/// The file is claimed (its `running`) before the first await, so a second
/// ⌃R pressed while detection or a new tab is still under way is refused
/// rather than typed twice; the claim is released on every way out.
async function run(sub, targets) {
  const { path, conn } = sub;
  if (runEntry(path)?.running) return toast("Already running — the ● clears when the terminal reports it finished", "info");
  if (!sameHost(conn, activeConn()))
    return toast(`No terminal on ${conn ? connLabel(conn) : "this Mac"} — switch to a workspace there first`, "err");
  const scope = scopeOf(sub.list, targets);
  updateRunEntry(path, (e) => ({ ...e, running: scope }));
  try {
    return await runClaimed(sub, targets, scope);
  } finally {
    // Still ours (no result stored, an early return, a throw): let it go.
    if (runEntry(path)?.running === scope) updateRunEntry(path, (e) => ({ ...e, running: null }));
  }
}

async function runClaimed(sub, targets, scope) {
  const { path, conn, view, list } = sub;
  const det = await detect(path, conn, view, targets);
  const kind = path.endsWith(".rs") ? "rust" : path.endsWith(".go") ? "go" : "js";
  if (!det) return toast(`No test runner found for this file — looked for ${WHERE[kind] ?? "the project's files"}`, "err");

  let shell = pickShell(path);
  let note = null;
  if (!shell) {
    const termId = await openRunShell();
    if (!termId) return toast("Every shell here is busy and there is no room for another — free one and run again", "err");
    shell = runShells().find((s) => s.termId === termId) ?? { termId, cwd: null, integrated: false, title: "a new tab" };
    note = `Every shell here was busy — running in a new tab (${shell.title})`;
    view.focus(); // a new shell takes the caret; the run was asked for from here
  }
  const rep = REPORTERS[det.runner];
  const built = buildRun(det, targets, {
    file: path, cwd: shell.cwd,
    reporter: rep ? `/tmp/term-hut-run-${uniq()}.${rep.ext}` : null,
  });
  if (!built) return toast("Nothing here that this runner can run", "info");

  if (note) toast(note, "info");
  else if (!shell.integrated) toast(`${shell.title} doesn't report command blocks (shell integration), so the result may not come back to the gutter`, "info");

  // Subscribe first, then type — blocks.js's contract. isRunCommand is
  // loose about what the rows add to the command (an RPROMPT, a prompt,
  // wrapping) and keyed on the run's own reporter path where it has one.
  const abort = new AbortController();
  const done = nextBlock(shell.termId, {
    match: (c) => isRunCommand(c, built),
    timeoutMs: RUN_TIMEOUT_MS,
    signal: abort.signal,
  });
  // The watch: a shell closed mid-run will never answer, and one back at
  // its prompt with nothing recognised won't either — stop the ● then
  // rather than pulse until RUN_TIMEOUT_MS.
  let ws = null;
  let stop = null;
  const watch = setInterval(() => {
    const r = watchTick(ws, runShells().find((s) => s.termId === shell.termId) ?? null);
    ws = r.state;
    if (r.stop) {
      stop = r.stop;
      abort.abort();
    }
  }, WATCH_MS);
  let block = null;
  try {
    await runCommandInShell(shell.termId, built.typed, { focus: false });
    block = await done;
  } finally {
    clearInterval(watch);
    abort.abort(); // a throw above leaves nextBlock subscribed: drop it
  }

  if (!block) {
    return toast(stop === "closed" ? "The run's shell closed before it finished — no result"
      : "The run's result never came back — the shell doesn't report command blocks, or the command wasn't recognised", "info");
  }
  let output = null;
  try {
    output = block.output();
  } catch {
    output = null;
  }
  const reportText = built.reporter
    ? await invoke("fs_read_text", { path: built.reporter.path, conn }).catch(() => null)
    : null;
  const results = combine(
    parseReport(det.runner, built.reporter?.format, typeof reportText === "string" ? reportText : ""),
    output ? parseOutput(det.runner, output) : [],
  );
  // The buffer may have changed during the run: map onto what it holds now.
  const front = activeEditorView();
  const now = front && runPathOf(front.state) === path ? runnablesIn(front.state) : list;
  const nowScope = new Set(now.filter((r) => scope.has(r.id)).map((r) => r.id));
  const merged = mergeResults({
    runnables: now, scope: nowScope, results, exit: block.exit, path,
    at: block.endedAt ?? Date.now(), durationMs: block.durationMs,
  });
  updateRunEntry(path, (e) => {
    const next = new Map(e.results);
    for (const id of nowScope) next.delete(id);
    for (const [id, v] of merged) next.set(id, v);
    return { results: next, running: null,
      last: { command: built.command, typed: built.typed, termId: shell.termId, det, exit: block.exit } };
  });
}

// --- The actions -------------------------------------------------------------------

/// ⌃R / a ▶ click: the runnable `id`, else the one at the caret, else the
/// whole file when it is a test file.
async function runAt(sub, id) {
  const r = id ? sub.list.find((x) => x.id === id) : runnableAt(sub.list, caretLine(sub.view));
  if (r) return run(sub, [r]);
  if (sub.list.some(isTest)) return run(sub, []);
  toast(sub.list.length ? "Nothing to run on this line — put the caret on a ▶" : "Nothing to run in this file", "info");
}

/// ⌃⇧R: the tests that failed in the file's last runs, and nothing else.
function rerunFailed(sub) {
  const failed = failuresUnder(sub.list, sub.path, null);
  if (!failed.length) return toast("Nothing failed in this file's last run", "info");
  return run(sub, failed);
}

/// The command for `r` (or the caret's runnable), as a person would type it.
async function commandFor(sub, r) {
  const targets = r ? [r] : [];
  const det = await detect(sub.path, sub.conn, sub.view, targets);
  return det ? { det, built: buildRun(det, targets, { file: sub.path, cwd: det.root }) } : { det: null, built: null };
}

async function copyCommand(sub, r) {
  const { built } = await commandFor(sub, r);
  if (!built) return toast("No test runner found for this file", "err");
  await copyText(built.command);
  toast(`Copied: ${built.command}`, "ok");
}

/// "Ask agent to fix": the first failing test at/under `r` (or the caret's,
/// or the file's first), with its failure, into the agent's TUI.
async function askAgent(sub, r) {
  const at = r ?? runnableAt(sub.list, caretLine(sub.view));
  const failed = failuresUnder(sub.list, sub.path, at);
  const t = failed[0] ?? failuresUnder(sub.list, sub.path, null)[0];
  if (!t) return toast("No failing test here — run it first (⌃R)", "info");
  const res = runEntry(sub.path).results.get(t.id);
  const last = runEntry(sub.path).last;
  const root = last?.det?.root ?? activePath();
  const text = fixMessage({
    name: t.chain.join(" > "),
    file: relPath(sub.path, root ?? ""),
    line: t.line + (res.failLine ?? 0),
    message: res.message || res.short,
    command: last?.command ?? "",
    exit: last?.exit ?? null,
  });
  await sendToAgent(text, last?.termId ?? null);
}

const clip = (s, n = 40) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/// The ▶'s menu (right-click): the actions, then what runs it and how.
async function openMenu(sub, id, x, y) {
  const r = sub.list.find((t) => t.id === id);
  if (!r) return;
  const { det, built } = await commandFor(sub, r);
  const anyFailed = failuresUnder(sub.list, sub.path, null).length > 0;
  const failedHere = failuresUnder(sub.list, sub.path, r).length > 0;
  const rows = [
    { label: `Run '${clip(r.name)}' (⌃R)`, run: () => run(sub, [r]) },
    { label: "Rerun failed only (⌃⇧R)", disabled: !anyFailed, run: () => rerunFailed(sub) },
    { label: "Ask agent to fix", disabled: !failedHere, run: () => askAgent(sub, r) },
    { label: "Copy command", disabled: !built, run: () => copyCommand(sub, r) },
  ];
  if (det) {
    rows.push("-");
    rows.push({ label: `${RUNNER_LABEL[det.runner] ?? det.runner} · detected from ${det.source}`, disabled: true, run: () => {} });
    if (built) rows.push({ label: `runs as: ${clip(built.command, 120)}`, disabled: true, run: () => {} });
  }
  showMenu(x, y, rows);
}

async function onRequest(e) {
  const { view = null, action, id = null, x = 0, y = 0 } = e.detail ?? {};
  const sub = subject(view);
  if (!sub) {
    if (action === "run" || action === "failed") toast("Nothing to run in this file", "info");
    else toast("Open a test file first", "info");
    return;
  }
  try {
    if (action === "run") await runAt(sub, id);
    else if (action === "failed") await rerunFailed(sub);
    else if (action === "menu") await openMenu(sub, id, x, y);
    else if (action === "ask") await askAgent(sub, id ? sub.list.find((t) => t.id === id) : null);
    else if (action === "copy") await copyCommand(sub, id ? sub.list.find((t) => t.id === id) : runnableAt(sub.list, caretLine(sub.view)));
  } catch (err) {
    console.error("run gutter", err);
    updateRunEntry(sub.path, (en) => ({ ...en, running: null }));
    toast(`The run failed to start: ${err?.message ?? err}`, "err");
  }
}

export function initRunGutter() {
  window.addEventListener("run-gutter", onRequest);
  // A result for the file in front redraws it now; one for a background
  // tab waits for that tab (runGutterView.js's catch-up).
  window.addEventListener("run-gutter-changed", (e) => {
    const v = activeEditorView();
    if (v && runPathOf(v.state) === e.detail?.path) refreshRunGutter(v);
  });
}
