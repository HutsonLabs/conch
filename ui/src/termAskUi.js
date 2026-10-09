// ⌘I in the terminal: describe it in plain words, get one shell command back,
// typed into the input line and not run. The popover half; termAsk.js owns
// the prompt, the reading of the answer and the destructive check.
//
// Why ⌘I and not Cursor's ⌘K: ⌘K already clears the terminal (keys.js), the
// convention every Mac terminal shares, and taking it would cost the reflex
// more people have. ⌘I is VS Code's terminal inline chat on the Mac (⌃I
// elsewhere), and was free everywhere in the app.
//
// The flow, anchored just under the shell's cursor row:
//
//   type a request, ↩       asks the user's own `claude` (complete.rs, the
//                           ghost-text backend) with the anchor's cwd, its
//                           host's OS and shell (host_facts — the *remote's*
//                           uname on an SSH anchor), and the last few blocks
//   ↩ on an empty field     Insert: type the command into the shell's input
//                           line through the paste gate (terminals.js
//                           typeIntoShell). Never a ↩ after it.
//   type a follow-up, ↩     Refine: re-ask with the conversation so far
//   ⌥↩                      Dry run, when the command is destructive: show
//                           the safe variant (the model's <dryrun>, or a
//                           re-ask for one); ⌥↩ again goes back
//   ⌘↩                      Insert, even with a follow-up half typed
//   Esc                     close, and kill a request in flight
//
// One popover at a time, for one shell: an answer that arrives after it was
// closed or re-asked is dropped by request id, as ghost text drops one for a
// caret that moved.
import { invoke } from "./tauri.js";
import { div, el, mkBtn, tildify } from "./dom.js";
import { announce } from "./a11y.js";
import { askTarget, typeIntoShell, focusTerminal } from "./terminals.js";
import { connKey } from "./anchors.js";
import { connLabel } from "./hostPaths.js";
import {
  MAX_BLOCKS, buildAskPrompt, parseAnswer, detectDestructive, contextChip, DRY_RUN_FOLLOW_UP,
} from "./termAsk.js";

/// A command and its explanation is more to write than ghost text's eight
/// lines, and the user is watching a spinner they asked for. Held under
/// complete.rs's MAX_TIMEOUT_MS.
export const TIMEOUT_MS = 45_000;

/// The host's facts barely change; ask each host once per run. connKey →
/// Promise<{ os, distro, shell }>. A failed ask (the link was down, the
/// probe timed out) answers this request with empty facts but isn't kept —
/// the next ⌘I asks again rather than going without for the rest of the run.
const facts = new Map();
function hostFacts(conn) {
  const key = conn ? connKey(conn) : "local";
  if (!facts.has(key)) {
    const p = invoke("host_facts", { conn }).catch(() => {
      if (facts.get(key) === p) facts.delete(key);
      return { os: "", distro: "", shell: "" };
    });
    facts.set(key, p);
  }
  return facts.get(key);
}

let seq = 0;
let open = null; // the live popover's handle, or null

/// ⌘I: open the popover over the focused shell, or — when it is already up —
/// put the caret back in its field (⌘I again is how to start a Refine after
/// clicking into the answer).
export function openTermAsk() {
  const t = askTarget({ blocks: MAX_BLOCKS });
  if (open && open.host === t?.host) {
    open.focus();
    return;
  }
  // Left behind on a shell that is no longer the focused one (a tab or split
  // switch by key, which no click announced): it describes the wrong shell.
  open?.close({ refocus: false });
  if (!t) return;
  // A full-screen program (vim, htop, Claude's TUI) owns the line, and the
  // command would be typed into it; a running command would get it as input.
  if (t.fullScreen || t.running) {
    announce("⌘I writes a shell command — it needs the shell at a prompt");
    flashRefusal(t.host, t.fullScreen ? "A program is running full-screen" : "A command is still running");
    return;
  }
  open = mount(t);
}

/// A one-line note where the popover would have been, gone on its own.
function flashRefusal(host, text) {
  const note = div("term-ask term-ask-note", `${text} — ⌘I needs a shell prompt`);
  host.appendChild(note);
  place(note, host, null);
  setTimeout(() => note.remove(), 2200);
}

/// Float `pop` in `host` (the split's box) just under the cursor's row, or
/// above it when there's no room below.
function place(pop, host, term) {
  const pad = 8;
  const hostBox = host.getBoundingClientRect();
  let rowTop = 0;
  let rowH = 0;
  const screen = term?.element?.querySelector(".xterm-screen");
  if (screen && term.rows) {
    const box = screen.getBoundingClientRect();
    rowH = box.height / term.rows;
    rowTop = box.top - hostBox.top + term.buffer.active.cursorY * rowH;
  }
  pop.style.left = `${pad}px`;
  pop.style.maxWidth = `${Math.max(200, hostBox.width - pad * 2)}px`;
  const h = pop.offsetHeight;
  const below = rowTop + rowH + 4;
  const top = below + h <= hostBox.height - pad ? below : Math.max(pad, rowTop - h - 4);
  pop.style.top = `${top}px`;
}

function mount(t) {
  const pop = div("term-ask");
  pop.setAttribute("role", "dialog");
  pop.setAttribute("aria-label", "Describe a command for claude to write");

  const row = div("ta-in");
  const input = el("input", "ta-input");
  input.type = "text";
  input.spellcheck = false;
  input.autocomplete = "off";
  input.placeholder = "Describe the command you want…";
  input.setAttribute("aria-label", "What should the command do?");
  const chip = el("span", "ta-chip", t.conn ? connLabel(t.conn) : "");
  row.append(el("span", "ta-spark", "✦"), input, chip);

  const out = div("ta-out");
  out.hidden = true;
  const cmd = el("pre", "ta-cmd");
  const explain = div("ta-explain");
  const risk = div("ta-risk");
  risk.hidden = true;
  out.append(cmd, explain, risk);

  const foot = div("ta-foot");
  const status = el("span", "ta-status", "↩ to ask · Esc to close");
  status.setAttribute("aria-live", "polite");
  const btnDry = mkBtn("", "ta-btn", () => dryRun());
  const btnAsk = mkBtn("", "ta-btn", () => submit());
  const btnInsert = mkBtn("", "ta-btn pri", () => insert());
  const label = (b, text, key) => b.replaceChildren(text, " ", el("kbd", null, key));
  label(btnDry, "Dry run", "⌥↩");
  label(btnInsert, "Insert", "↩");
  const btns = el("span", "ta-btns");
  btns.append(btnDry, btnAsk, btnInsert);
  foot.append(status, btns);

  pop.append(row, out, foot);
  t.host.appendChild(pop);

  // What the model was told, and what it said back.
  let env = { os: "", distro: "", shell: "", cwd: t.cwd ?? "" };
  const turns = []; // [{ request, command }] — the conversation, for a Refine
  let answer = null; // { command, explain, dryRun, reasons }
  let showingDry = false;
  let inflight = null; // request id while one runs
  let closed = false;

  hostFacts(t.conn).then((f) => {
    env = { ...env, ...f };
    if (!closed) chip.textContent = [t.conn ? connLabel(t.conn) : "", contextChip({ ...env, cwd: shortCwd(env.cwd, t.conn) })]
      .filter(Boolean).join(" · ");
  });

  /// The footer's status. An error wraps rather than ending in an ellipsis:
  /// the reason (the CLI's stderr tail) is the one part worth reading.
  function say(text, error = false) {
    status.textContent = text;
    status.classList.toggle("err", error);
    status.title = error ? text : "";
  }

  /// The command on screen: the real one, or its dry run.
  const shown = () => (answer ? (showingDry && answer.dryRun ? answer.dryRun : answer.command) : "");

  function paint() {
    const busy = inflight != null;
    const has = !!answer?.command;
    const typed = input.value.trim() !== "";
    out.hidden = !answer;
    if (answer) {
      cmd.textContent = shown() || "—";
      cmd.classList.toggle("dry", showingDry);
      explain.textContent = showingDry
        ? "Dry run: changes nothing, shows what the command would touch."
        : answer.explain || (has ? "" : "claude didn't write a command for that.");
      const reasons = showingDry ? [] : answer.reasons;
      risk.hidden = !reasons.length;
      risk.textContent = reasons.length
        ? `⚠ ${reasons.join(", ")}. ${answer.dryRun ? "Dry run (⌥↩) shows what it would touch first." : "Dry run (⌥↩) asks for a safe variant first."}`
        : "";
    }
    // ↩ means Ask before an answer, Refine with a follow-up typed, Insert on
    // an empty field once there is something to insert.
    btnAsk.hidden = has && !typed;
    label(btnAsk, answer ? "Refine" : "Ask", "↩");
    btnInsert.hidden = !has;
    btnInsert.disabled = busy;
    btnDry.hidden = !(has && (answer.reasons.length || showingDry));
    btnDry.disabled = busy;
    btnAsk.disabled = busy || !typed;
    label(btnDry, showingDry ? "Real command" : "Dry run", "⌥↩");
    input.placeholder = answer ? "Refine — e.g. “only under logs/”, or ↩ to insert" : "Describe the command you want…";
    pop.classList.toggle("busy", busy);
    place(pop, t.host, t.term);
  }

  async function ask(request) {
    if (closed) return;
    const id = ++seq;
    if (inflight != null) invoke("claude_complete_cancel", { id: inflight }).catch(() => {});
    inflight = id;
    say("Asking claude…");
    paint();
    const env2 = await hostFacts(t.conn);
    env = { ...env, ...env2 };
    const prompt = buildAskPrompt({
      request,
      remote: t.conn ? connLabel(t.conn) : null,
      os: env.os, distro: env.distro, shell: env.shell, cwd: env.cwd,
      blocks: t.blocks, turns,
    });
    const started = performance.now();
    let raw;
    try {
      raw = await invoke("claude_complete", { id, prompt, timeoutMs: TIMEOUT_MS });
    } catch (e) {
      if (inflight !== id || closed) return; // superseded or closed: ours to drop
      inflight = null;
      const msg = String(e);
      say(
        msg === "claude-missing" ? "Needs the claude CLI on your PATH (it brings its own login)"
          : msg === "timeout" ? "claude took too long — ↩ to try again"
            : msg === "cancelled" ? "Cancelled"
              : `claude failed: ${msg}`,
        msg !== "cancelled",
      );
      paint();
      return;
    }
    if (inflight !== id || closed) return;
    inflight = null;
    const parsed = parseAnswer(raw);
    if (!parsed) {
      say("claude answered nothing — ↩ to try again");
      paint();
      return;
    }
    answer = { ...parsed, reasons: detectDestructive(parsed.command) };
    showingDry = false;
    if (parsed.command) turns.push({ request, command: parsed.command });
    say(`claude · via your CLI · ${((performance.now() - started) / 1000).toFixed(1)}s`);
    input.value = "";
    paint();
    input.focus();
    announce(parsed.command ? `Suggested: ${parsed.command}` : parsed.explain || "No command");
  }

  function submit() {
    const request = input.value.trim();
    if (request && inflight == null) ask(request);
  }

  async function insert() {
    const text = shown();
    if (!text || inflight != null) return;
    close({ refocus: false });
    // The gate may stop a multi-line command for its preview; either way the
    // caret ends up back in the shell.
    const ok = await typeIntoShell(t.termId, text);
    if (!ok) focusTerminal();
  }

  function dryRun() {
    if (!answer?.command || inflight != null) return;
    if (showingDry || answer.dryRun) {
      showingDry = !showingDry;
      paint();
      return;
    }
    if (answer.reasons.length) ask(DRY_RUN_FOLLOW_UP);
  }

  function close({ refocus = true } = {}) {
    if (closed) return;
    closed = true;
    if (inflight != null) invoke("claude_complete_cancel", { id: inflight }).catch(() => {});
    inflight = null;
    document.removeEventListener("mousedown", onOutside, true);
    pop.remove();
    if (open?.pop === pop) open = null;
    if (refocus) focusTerminal();
  }

  input.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      if (e.altKey) dryRun();
      else if (e.metaKey || (!input.value.trim() && answer?.command)) insert();
      else submit();
    }
  });
  input.addEventListener("input", () => paint());
  // Escape from a button too: focus can sit on one after a click.
  pop.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    close();
  });
  // A click anywhere else — the terminal, another pane — is moving on.
  const onOutside = (e) => { if (!pop.contains(e.target)) close({ refocus: false }); };
  document.addEventListener("mousedown", onOutside, true);

  paint();
  input.focus();
  return { pop, host: t.host, focus: () => input.focus(), close };
}

/// The cwd as the chip shows it: ~ for a local home, the path as-is on a
/// remote (its home is not this Mac's /Users/…).
const shortCwd = (cwd, conn) => (conn ? cwd : tildify(cwd));
