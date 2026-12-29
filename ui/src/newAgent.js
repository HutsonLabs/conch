// The new-agent dialog (E10; mockup docs/mockups/agentic-os/08-new-agent.html).
//
// Four questions — where, what, called what, run how — then launch. The dialog
// prints the exact command it will run, one of two:
//
//   in a tab   on the active project's host, now: `cd … && claude … "$(cat
//              <prompt file>)"`, typed into a terminal tab of its own, so the
//              Claude side panel follows the agent and its prompts are answered
//              there
//   detached   on another host (a tab opens only on the active project's), or
//              on a schedule: `conch agent run …`, the E1 CLI entrypoint
//
// The printed string and the launch are assembled by ONE function
// (`assembleCommand`): the preview renders its output and the launch runs the
// very same string — a divergence between what is shown and what runs is
// structurally impossible. The backend seam (src-tauri/src/new_agent.rs)
// writes the prompt file either way, and executes the detached line.
//
// Opened by claiming the cancelable `new-agent-open` CustomEvent (keys.js
// dispatches it from ⌘⇧N, which is also a ⌘⇧P command; the detail may carry
// {cwd, host, conn} to prefill the workspace). A detached agent lands in
// ~/.term-hut/agents on its host, where ⌘⇧Y review finds it; closing this
// window — or the whole app — touches neither kind.
//
// Styles ride along in an injected module stylesheet (the agentContextCard.js
// precedent), and the module is wired by one `initNewAgent()` call from
// main.js.
import { invoke } from "./tauri.js";
import { div, el, tildify } from "./dom.js";
import { toast } from "./toast.js";
import { asDialog } from "./a11y.js";
import { showMenuBelow } from "./menu.js";
import { copyText } from "./clipboard.js";
import { allAnchors, activeAnchor } from "./anchors.js";
import { getSetting, setSettings } from "./settings.js";
import { shq } from "./shq.js";
import { offerTrust } from "./claudeTrust.js";
import { sameHost } from "./hostPaths.js";
import { hasLocalMachine, isPhone } from "./platform.js";
import { agentCommand } from "./agentModel.js";

// The data leg, seamed: bun's suite shares one module
// registry, so tests inject their own invoke instead of fighting over the
// tauri.js stub.
let call = (cmd, args) => invoke(cmd, args);
export function _setInvokeForTest(fn) {
  call = fn;
}

// The terminal's leg, loaded on use (the terminal graph is the app's largest)
// and seamed for the same reason.
let term = {
  full: async () => (await import("./terminals.js")).shellRoom().full,
  run: async (line) => (await import("./terminals.js")).runInNewTab(line),
};
export function _setTerminalForTest(t) {
  term = t;
}

// --- vocabularies -------------------------------------------------------------
// The CLI's own spellings for the three knobs `conch agent run` forwards. Kept
// as plain lists here — this module is the app's only authority on them now,
// and a `conch agent run --help` drift shows up as a test change, not a silent
// mis-spelled flag.

/// "" = let the CLI decide.
export const MODELS = ["", "opus", "opus[1m]", "sonnet", "sonnet[1m]", "haiku", "fable"];
export const MODEL_LABELS = {
  "": "default",
  "opus[1m]": "opus (1M context)",
  "sonnet[1m]": "sonnet (1M context)",
};
/// --effort, low to high; "medium" is the default.
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
/// --permission-mode: [value, label] pairs, least to most permissive.
export const PERM_MODES = [
  ["default", "ask"],
  ["acceptEdits", "accept edits"],
  ["plan", "plan"],
  ["auto", "auto"],
  ["dontAsk", "don't ask"],
  ["bypassPermissions", "bypass permissions"],
];

// --- exact copy (mockup 08-new-agent.html) ------------------------------------

export const TITLE = "new agent";
export const LABEL_HINT = "— suggested from the prompt";
export const RUNWITH_NOTE = "acceptEdits, so no permission prompt stalls it while you're away";
export const WHEN_NOTE = "a schedule is just cron on the host calling the same command";
export const FOOT_NOTE = "the dialog is sugar over the CLI — the agent outlives this window";
export const FOOT_NOTE_TAB = "it runs in a new terminal tab, with the Claude side panel beside it";
export const CANCEL_LABEL = "cancel";
export const LAUNCH_LABEL = "launch agent ↵";
export const LOCAL_HOST_TAG = "this mac";
// The schedule expansion has no mockup frame; its copy is honest about what
// term.hut will and won't do (writing the user's crontab is out of scope).
export const CRON_LAUNCH_LABEL = "copy cron line ↵";
export const CRON_NOTE =
  "Conch won't edit your crontab — copy the line and add it with crontab -e on the host";
export const CRON_DEFAULT = "0 3 * * *";
export const PROMPT_PLACEHOLDER = "what should the agent do?";

// --- the single source of the command -----------------------------------------

/// Where opening prompts live on the target host (new_agent.rs writes there).
export const PROMPT_DIR = "~/.term-hut/prompts";

/// Shell-quote one token for the printed line (shq.js, shared with a Claude
/// branch's command line). Re-exported: the tests and new_agent.rs's
/// validator are written against this module's spelling.
export { shq };

/// `<label-slug>` for the prompt-file name: lowercase, [a-z0-9-] only.
export function labelSlug(label) {
  const s = String(label ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return s || "agent";
}

/// THE one assembly. Everything the dialog prints, copies into a cron line, or
/// executes comes out of this function. `f.tab` picks the terminal tab's line
/// (`f.claude`: the program, already quoted; `claude` when unset) over the
/// detached one:
///   argv — the raw tokens (`conch agent run --cwd … --prompt-file …`, or
///          `cd … && claude … "$(cat …)"`)
///   text — the printed command line, argv shell-quoted and joined
///   segs — [{text, bold}] per token, bold on the field-bound values
///   promptPath — `~/.term-hut/prompts/<label-slug>.md`
/// Flag semantics mirror agents.rs spawn_args: an empty model means "whatever
/// the CLI would pick" and is omitted; an empty label is omitted; permission
/// mode and effort always print so the preview never hides a choice.
export function assembleCommand(f = {}) {
  const label = String(f.label ?? "").trim();
  const promptPath = `${PROMPT_DIR}/${labelSlug(label)}.md`;
  const fixed = (v) => ({ v: String(v), bold: false });
  const bound = (v) => ({ v: String(v), bold: true });
  // Shell syntax, not a word: printed as it is.
  const syntax = (v, bold = false) => ({ v, bold, raw: true });
  const cwd = bound(String(f.cwd ?? "").trim() || "~");
  const toks = f.tab
    ? [fixed("cd"), cwd, syntax("&&"), syntax(f.claude || "claude")]
    : [fixed("conch"), fixed("agent"), fixed("run"), fixed("--cwd"), cwd];
  if (label && !f.tab) toks.push(fixed("--label"), bound(label));
  toks.push(fixed("--permission-mode"), bound(f.permissionMode || "default"));
  if (f.model) toks.push(fixed("--model"), bound(f.model));
  toks.push(fixed("--effort"), bound(f.effort || "medium"));
  // `--`: a prompt that opens with a dash (a bulleted list) isn't a flag.
  // promptPath needs no quoting: a slug under PROMPT_DIR.
  if (f.tab) toks.push(fixed("--"), syntax(`"$(cat ${promptPath})"`, true));
  else toks.push(fixed("--prompt-file"), bound(promptPath));
  const argv = toks.map((t) => t.v);
  const segs = toks.map((t) => ({ text: t.raw ? t.v : shq(t.v), bold: t.bold }));
  const text = segs.map((s) => s.text).join(" ");
  return { argv, segs, text, promptPath };
}

/// Five whitespace-separated cron fields (m h dom mon dow).
export function cronExprOk(expr) {
  return /^\s*\S+\s+\S+\s+\S+\s+\S+\s+\S+\s*$/.test(String(expr ?? ""));
}

/// The crontab line: the schedule, then the exact same command string.
export function cronLine(expr, commandText) {
  return `${String(expr ?? "").trim()} ${commandText}`;
}

// --- label suggestion ---------------------------------------------------------

const STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "of", "to", "in", "on", "for", "with", "that",
  "this", "these", "those", "it", "its", "is", "are", "be", "was", "were",
  "then", "than", "into", "from", "at", "by", "as", "we", "i", "you", "our",
  "their", "them", "up", "out", "all", "so", "do", "does", "please", "can",
  "should", "will", "would", "make", "sure", "any", "each", "when", "what",
  "how", "if", "not", "no", "new",
]);

/// A two-word handle pulled from the prompt: the first two plain words (3+
/// letters, no stopwords), falling back to whatever non-stopwords exist.
/// Deterministic and dumb on purpose — it's a suggestion the field keeps
/// editable, not a summary.
export function suggestLabel(prompt) {
  const words = String(prompt ?? "")
    .toLowerCase()
    .split(/[^a-z0-9]+/i)
    .filter(Boolean);
  const plain = words.filter((w) => /^[a-z]{3,}$/.test(w) && !STOPWORDS.has(w));
  const pool = plain.length ? plain : words.filter((w) => !STOPWORDS.has(w));
  return pool.slice(0, 2).join(" ");
}

// --- icons (safe static markup, the dom.js CHECK_SVG precedent) ---------------

const SVG2 =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
  'stroke-linecap="round" stroke-linejoin="round">';
const CHEV_SVG = SVG2 + '<path d="M6 9l6 6l6 -6"/></svg>';
const REMOTE_SVG =
  SVG2 +
  '<path d="M12 12m-1 0a1 1 0 1 0 2 0a1 1 0 1 0 -2 0"/>' +
  '<path d="M16.24 7.76a6 6 0 0 1 0 8.49"/><path d="M7.76 16.25a6 6 0 0 1 0 -8.49"/></svg>';
const EFFORT_SVG =
  SVG2 + '<path d="M3.34 19a10 10 0 1 1 17.32 0"/><path d="M12 13l4 -4"/></svg>';
const PERM_SVG =
  SVG2 +
  '<path d="M4 20h4l10.5 -10.5a2.828 2.828 0 1 0 -4 -4l-10.5 10.5v4"/>' +
  '<path d="M13.5 6.5l4 4"/></svg>';
const HEAD_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1" ' +
  'stroke-linecap="round" stroke-linejoin="round" stroke-miterlimit="10">' +
  '<path d="M8.4 21H4.6A1.6 1.6 0 0 1 3 19.4v-3.8A1.6 1.6 0 0 1 4.6 14h3.8a1.6 1.6 0 0 1 ' +
  "1.6 1.6v3.8A1.6 1.6 0 0 1 8.4 21m11 0h-3.8a1.6 1.6 0 0 1-1.6-1.6v-3.8a1.6 1.6 0 0 1 " +
  "1.6-1.6h3.8a1.6 1.6 0 0 1 1.6 1.6v3.8a1.6 1.6 0 0 1-1.6 1.6m-11-11H4.6A1.6 1.6 0 0 1 " +
  "3 8.4V4.6A1.6 1.6 0 0 1 4.6 3h3.8A1.6 1.6 0 0 1 10 4.6v3.8A1.6 1.6 0 0 1 8.4 " +
  "10m8.43-2.684l.476 1.908c.05.202.337.202.388 0l.477-1.908a.2.2 0 0 1 " +
  ".145-.145l1.908-.477c.202-.05.202-.338 0-.388l-1.908-.477a.2.2 0 0 1-.145-.145l-.477" +
  "-1.908c-.05-.202-.337-.202-.388 0l-.477 1.908a.2.2 0 0 1-.145.145l-1.908.477c-.202." +
  '05-.202.338 0 .388l1.908.477a.2.2 0 0 1 .145.145"/></svg>';

// --- module state -------------------------------------------------------------

let wired = false;
let dlg = null; // the open dialog instance, if any

export function _resetForTest() {
  dlg?.close();
  dlg = null;
}

/// Claim the `new-agent-open` contract. Idempotent; called once from main.js.
/// The event is cancelable and preventDefault() marks it handled, so a
/// dispatcher can tell whether the dialog answered.
export function initNewAgent() {
  if (wired) return;
  wired = true;
  window.addEventListener("new-agent-open", (e) => {
    e.preventDefault();
    openNewAgentDialog(e.detail ?? {});
  });
}

/// A recent workspace pill's identity: one host+path shows up once.
const recentKey = (conn, path) =>
  `${conn ? `${conn.user ?? ""}@${conn.host}` : "local"}|${path}`;

/// The host tag a conn wears: `this mac`, or `remote <host>`.
function tagForConn(conn) {
  return conn ? `remote ${conn.host}` : LOCAL_HOST_TAG;
}

/// The hosts the dialog offers: this machine, then every host an open
/// workspace lives on, once each.
function knownHosts() {
  const out = [{ tag: LOCAL_HOST_TAG, conn: null }];
  const seen = new Set();
  for (const a of allAnchors()) {
    const c = a.connection;
    if (!c?.host) continue;
    const key = `${c.user ?? ""}@${c.host}:${c.port ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ tag: tagForConn(c), conn: c });
  }
  return out;
}

// --- the dialog ---------------------------------------------------------------

export function openNewAgentDialog(detail = {}) {
  dlg?.close();
  dlg = new NewAgentDialog(detail);
  dlg.open();
  return dlg;
}

class NewAgentDialog {
  constructor(detail) {
    this.detail = detail ?? {};
    this.closed = false;
    this.busy = false;
    this.labelTouched = false;
    this.when = "now"; // "now" | "schedule"
    // No workspace in the event: the active project's folder (buildWorkspace),
    // so its host too.
    const given = this.detail.cwd || this.detail.host || this.detail.conn;
    const conn = this.detail.conn ?? (given ? null : activeAnchor()?.connection ?? null);
    this.host = { tag: this.detail.host ?? tagForConn(conn), conn };
    this.claude = null; // this machine's claude, for the tab's line
    // Where the three pickers start: whatever the last launch chose, or the
    // shipped defaults on the first one (acceptEdits, as the mockup's note
    // argues — no permission prompt may stall an agent you have walked away
    // from).
    // The dialog is the only reader AND the only writer of these three keys;
    // there is no settings pane for them, because the honest default for a
    // per-launch choice is the choice you made last time.
    this.model = getSetting("agentModel");
    this.effort = getSetting("agentEffort");
    this.perm = getSetting("agentPermMode");
  }

  open() {
    ensureStyles();
    this.overlay = div("modal-overlay nag-overlay");
    this.panel = div("nag");
    this.overlay.appendChild(this.panel);

    // head
    const head = div("nag-head");
    const icon = el("span", "nag-ic");
    icon.innerHTML = HEAD_SVG;
    head.appendChild(icon);
    head.appendChild(el("span", "t", TITLE));
    const x = el("button", "x", "esc ✕");
    x.setAttribute("title", "Close (esc)");
    x.addEventListener("click", () => this.close());
    head.appendChild(x);
    this.panel.appendChild(head);

    // body
    const body = div("nag-body");
    body.appendChild(this.buildWorkspace());
    body.appendChild(this.buildPrompt());
    body.appendChild(this.buildLabel());
    body.appendChild(this.buildRunWith());
    body.appendChild(this.buildWhen());
    this.panel.appendChild(body);

    // the command this dialog is sugar over
    this.cmdEl = div("nag-cmd");
    this.panel.appendChild(this.cmdEl);

    // foot
    const foot = div("nag-foot");
    this.footEl = el("span", null, FOOT_NOTE);
    foot.appendChild(this.footEl);
    const btns = el("span", "btns");
    const cancel = el("button", "nag-cancel", CANCEL_LABEL);
    cancel.addEventListener("click", () => this.close());
    this.launchBtn = el("button", "nag-launch", LAUNCH_LABEL);
    this.launchBtn.addEventListener("click", () => this.submit());
    btns.append(cancel, this.launchBtn);
    foot.appendChild(btns);
    this.panel.appendChild(foot);

    // keyboard: esc closes; ↵ submits from anywhere but the prompt textarea
    // (which needs ⌘↵/^↵ — plain Enter types a newline there) and buttons
    // (which keep their native Enter activation).
    this.onKey = (e) => {
      // The trust question is up over the dialog (submit): its keys are its own.
      if (this.trusting) return;
      if (e.key === "Escape") {
        e.stopPropagation();
        this.close();
        return;
      }
      if (e.key !== "Enter") return;
      const t = e.target;
      const inPrompt = t === this.promptEl;
      if (inPrompt && !(e.metaKey || e.ctrlKey)) return;
      if (!inPrompt && t?.tagName === "BUTTON") return;
      e.preventDefault();
      e.stopPropagation();
      this.submit();
    };
    document.addEventListener("keydown", this.onKey, true);
    this.overlay.addEventListener("mousedown", (e) => {
      if (e.target === this.overlay) this.close();
    });

    document.body.appendChild(this.overlay);
    this.releaseDialog = asDialog(this.overlay, this.panel, { label: TITLE });
    this.paint();
    this.promptEl.focus();
    // The login PATH's claude (agentTab.js): a tab's shell on this machine
    // may not have it on its own. Printed once known, and awaited by submit.
    this.claudeReady = hasLocalMachine
      ? Promise.resolve(call("claude_path")).catch(() => null).then((bin) => {
        this.claude = agentCommand(typeof bin === "string" ? bin : null);
        if (!this.closed) this.paint();
      })
      : Promise.resolve();
  }

  /// Whether this launch runs in a terminal tab: now, on the active project's
  /// host, the only one a tab opens on. The phone's launches stay detached.
  inTab() {
    return this.when === "now" && !isPhone && (hasLocalMachine || !!this.host.conn) &&
      sameHost(this.host.conn, activeAnchor()?.connection ?? null);
  }

  // --- fields ---

  buildWorkspace() {
    const fld = div("fld");
    fld.appendChild(el("span", "fl", "project"));
    const row = div("wsrow");
    this.hostBtn = el("button", "host-sel");
    this.hostBtn.addEventListener("click", (e) => this.hostMenu(e));
    row.appendChild(this.hostBtn);
    this.pathEl = document.createElement("input");
    this.pathEl.className = "wpath";
    this.pathEl.type = "text";
    this.pathEl.spellcheck = false;
    this.pathEl.setAttribute("aria-label", "Working directory");
    this.pathEl.value = this.detail.cwd
      ? tildify(this.detail.cwd)
      : tildify(activeAnchor()?.path ?? "") || "~";
    this.pathEl.addEventListener("input", () => this.paint());
    row.appendChild(this.pathEl);
    fld.appendChild(row);
    this.recentEl = div("recent");
    fld.appendChild(this.recentEl);
    this.renderRecent();
    return fld;
  }

  buildPrompt() {
    const fld = div("fld");
    fld.appendChild(el("span", "fl", "prompt"));
    this.promptEl = document.createElement("textarea");
    this.promptEl.className = "nag-prompt";
    this.promptEl.rows = 3;
    this.promptEl.spellcheck = false;
    this.promptEl.setAttribute("placeholder", PROMPT_PLACEHOLDER);
    this.promptEl.setAttribute("aria-label", "Opening prompt");
    this.promptEl.addEventListener("input", () => {
      if (!this.labelTouched) this.labelEl.value = suggestLabel(this.promptEl.value);
      this.paint();
    });
    fld.appendChild(this.promptEl);
    return fld;
  }

  buildLabel() {
    const fld = div("fld");
    fld.appendChild(el("span", "fl", "label"));
    const row = div("nag-inp");
    this.labelEl = document.createElement("input");
    this.labelEl.className = "nag-label";
    this.labelEl.type = "text";
    this.labelEl.spellcheck = false;
    this.labelEl.setAttribute("aria-label", "Agent label");
    this.labelEl.addEventListener("input", () => {
      // A keystroke in the field is the user taking it over; the suggestion
      // stops tracking the prompt and the hint comes down.
      this.labelTouched = true;
      this.hintEl.hidden = true;
      this.paint();
    });
    this.hintEl = el("span", "dim", LABEL_HINT);
    row.append(this.labelEl, this.hintEl);
    fld.appendChild(row);
    return fld;
  }

  buildRunWith() {
    const fld = div("fld");
    fld.appendChild(el("span", "fl", "run with"));
    const row = div("optrow");
    this.modelBtn = el("button", "opt opt-model");
    this.modelBtn.addEventListener("click", (e) =>
      showMenuBelow(e, this.modelBtn, MODELS.map((m) => ({
        label: (m === this.model ? "✓ " : "  ") + (MODEL_LABELS[m] ?? m),
        run: () => {
          this.model = m;
          this.paintChips();
          this.paint();
        },
      }))),
    );
    this.effortBtn = el("button", "opt opt-effort");
    this.effortBtn.addEventListener("click", (e) =>
      showMenuBelow(e, this.effortBtn, EFFORTS.map((v) => ({
        label: (v === this.effort ? "✓ " : "  ") + v,
        run: () => {
          this.effort = v;
          this.paintChips();
          this.paint();
        },
      }))),
    );
    this.permBtn = el("button", "opt opt-perm");
    this.permBtn.addEventListener("click", (e) =>
      showMenuBelow(e, this.permBtn, PERM_MODES.map(([v, lab]) => ({
        label: (v === this.perm ? "✓ " : "  ") + lab,
        run: () => {
          this.perm = v;
          this.paintChips();
          this.paint();
        },
      }))),
    );
    this.runNoteEl = el("span", "optnote", RUNWITH_NOTE);
    row.append(this.modelBtn, this.effortBtn, this.permBtn, this.runNoteEl);
    fld.appendChild(row);
    this.paintChips();
    return fld;
  }

  buildWhen() {
    const fld = div("fld");
    fld.appendChild(el("span", "fl", "when"));
    const row = div("optrow");
    this.nowChip = el("button", "fchip active", "now");
    this.nowChip.addEventListener("click", () => this.setWhen("now"));
    this.schedChip = el("button", "fchip", "on a schedule…");
    this.schedChip.addEventListener("click", () => this.setWhen("schedule"));
    row.append(this.nowChip, this.schedChip, el("span", "optnote", WHEN_NOTE));
    fld.appendChild(row);
    // The schedule expansion (no mockup frame): the cron five, plus honesty
    // about who writes the crontab.
    this.cronRow = div("nag-cron");
    this.cronEl = document.createElement("input");
    this.cronEl.className = "cron-inp";
    this.cronEl.type = "text";
    this.cronEl.spellcheck = false;
    this.cronEl.value = CRON_DEFAULT;
    this.cronEl.setAttribute("aria-label", "Cron schedule (m h dom mon dow)");
    this.cronEl.addEventListener("input", () => this.paint());
    this.cronRow.appendChild(this.cronEl);
    this.cronRow.appendChild(el("span", "optnote", CRON_NOTE));
    this.cronRow.hidden = true;
    fld.appendChild(this.cronRow);
    return fld;
  }

  setWhen(v) {
    this.when = v;
    this.nowChip.classList.toggle("active", v === "now");
    this.schedChip.classList.toggle("active", v === "schedule");
    this.cronRow.hidden = v !== "schedule";
    this.launchBtn.textContent = v === "schedule" ? CRON_LAUNCH_LABEL : LAUNCH_LABEL;
    this.paint();
  }

  // --- data ---

  /// The `recent` pills: the anchored workspaces, which are what the user
  /// deliberately pinned.
  recentEntries() {
    const seen = new Set();
    const out = [];
    const push = (path, conn) => {
      if (!path) return;
      const key = recentKey(conn, path);
      if (seen.has(key) || out.length >= 6) return;
      seen.add(key);
      out.push({ path, conn: conn ?? null });
    };
    for (const a of allAnchors()) push(a.path, a.connection ?? null);
    return out;
  }

  renderRecent() {
    if (!this.recentEl) return;
    const entries = this.recentEntries();
    this.recentEl.replaceChildren();
    if (!entries.length) {
      this.recentEl.hidden = true;
      return;
    }
    this.recentEl.hidden = false;
    this.recentEl.appendChild(el("span", "rl", "recent"));
    for (const r of entries) {
      const b = el("button", "rc");
      if (r.conn) {
        const rmt = el("span", "rmt");
        rmt.innerHTML = REMOTE_SVG;
        b.appendChild(rmt);
        b.append(`${r.conn.host} ${tildify(r.path)}`);
      } else {
        b.append(tildify(r.path));
      }
      b.addEventListener("click", () => {
        this.pathEl.value = tildify(r.path);
        this.setHost({ tag: tagForConn(r.conn), conn: r.conn });
      });
      this.recentEl.appendChild(b);
    }
  }

  hostMenu(ev) {
    const hosts = knownHosts();
    showMenuBelow(ev, this.hostBtn, hosts.map((h) => ({
      label: (h.tag === this.host.tag ? "✓ " : "  ") + h.tag,
      run: () => this.setHost({ tag: h.tag, conn: h.conn ?? null }),
    })));
  }

  setHost(h) {
    this.host = { tag: h.tag ?? LOCAL_HOST_TAG, conn: h.conn ?? null };
    this.paintChips();
    this.paint();
  }

  // --- painting ---

  paintChips() {
    if (this.hostBtn) {
      this.hostBtn.textContent = this.host.tag;
      const c = el("span", "chev");
      c.innerHTML = CHEV_SVG;
      this.hostBtn.appendChild(c);
    }
    const chip = (btn, iconSvg, text, modelChip) => {
      if (!btn) return;
      btn.textContent = "";
      if (iconSvg) {
        const i = el("span", "oic");
        i.innerHTML = iconSvg;
        btn.appendChild(i);
      }
      if (modelChip) btn.appendChild(el("span", "model-chip", text));
      else btn.append(text);
      const c = el("span", "chev");
      c.innerHTML = CHEV_SVG;
      btn.appendChild(c);
    };
    chip(this.modelBtn, null, this.model || "default", true);
    chip(this.effortBtn, EFFORT_SVG, this.effort);
    chip(this.permBtn, PERM_SVG, this.perm);
    // The note argues for one specific mode; it only shows while that mode is
    // the choice, so the row never carries a claim that isn't true.
    if (this.runNoteEl) this.runNoteEl.hidden = this.perm !== "acceptEdits";
  }

  fields() {
    return {
      cwd: this.pathEl?.value ?? "~",
      label: this.labelEl?.value ?? "",
      permissionMode: this.perm,
      model: this.model,
      effort: this.effort,
      tab: this.inTab(),
      claude: this.host.conn ? null : this.claude,
    };
  }

  /// Repaint the printed command from the current fields — the same
  /// assembleCommand output submit() executes.
  paint() {
    if (!this.cmdEl) return;
    const f = this.fields();
    const { segs, text } = assembleCommand(f);
    if (this.footEl) this.footEl.textContent = f.tab ? FOOT_NOTE_TAB : FOOT_NOTE;
    this.cmdEl.replaceChildren();
    if (this.when === "schedule") {
      this.cmdEl.appendChild(el("b", null, "cron"));
      this.cmdEl.append("  " + (this.cronEl?.value ?? "").trim() + " ");
    } else {
      this.cmdEl.appendChild(el("b", null, "runs"));
      this.cmdEl.append("  ");
    }
    segs.forEach((s, i) => {
      if (i > 0) this.cmdEl.append(" ");
      if (s.bold) this.cmdEl.appendChild(el("b", null, s.text));
      else this.cmdEl.append(s.text);
    });
    this._lastText = text;
  }

  // --- launch ---

  async submit() {
    if (this.busy || this.closed) return;
    const prompt = this.promptEl.value;
    if (!prompt.trim()) {
      // cli.rs's own words for the same refusal.
      toast("the prompt is empty — the agent would sit idle forever", "err");
      this.promptEl.focus();
      return;
    }
    // Remember the three chips for the next dialog. Done before the launch can
    // fail: the picks are yours either way, and a rejected command is exactly
    // when you least want to set them again.
    setSettings({
      agentModel: this.model,
      agentEffort: this.effort,
      agentPermMode: this.perm,
    });
    const schedule = this.when === "schedule";
    if (schedule && !cronExprOk(this.cronEl.value)) {
      toast("the schedule needs 5 cron fields (m h dom mon dow)", "err");
      this.cronEl.focus();
      return;
    }
    this.busy = true;
    this.launchBtn.disabled = true;
    if (this.inTab()) return this.launchInTab(prompt);
    const { text, promptPath } = assembleCommand(this.fields());
    // The one place Claude trust matters (claudeTrust.js): this agent runs
    // headless, so an untrusted folder's hooks and settings would silently
    // not apply. Asked once per folder, before the launch it affects.
    this.trusting = true;
    try {
      await this.offerTrust(this.fields().cwd, this.host.conn ?? null);
    } finally {
      this.trusting = false;
    }
    if (this.closed) return;
    try {
      const r = await call("new_agent_launch", {
        command: text,
        prompt,
        promptPath,
        writeOnly: schedule,
        conn: this.host.conn ?? null,
      });
      if (schedule) {
        // The prompt file is on the host; the crontab stays the user's.
        await copyText(cronLine(this.cronEl.value, text));
        toast(`prompt written to ${promptPath} — cron line copied for ${this.host.tag}`, "ok");
      } else {
        const id = r?.agentId ?? "agent";
        toast(`${id} · spawned on ${this.host.tag} — ⌘⇧Y in its project reviews what it changes`, "ok");
        // Auto-land and the phone's pills go by the shared agent read
        // (agentStore.js): read now, not at the next pass.
        window.dispatchEvent(new CustomEvent("sessions-refresh"));
      }
      this.close();
    } catch (e) {
      toast(String(e), "err");
      this.busy = false;
      this.launchBtn.disabled = false;
    }
  }

  /// Write the prompt file, then type the printed line into a new tab. Claude
  /// Code asks about an untrusted folder itself there, so no offerTrust.
  async launchInTab(prompt) {
    try {
      if (await term.full()) throw "no free shell for the agent — close a tab first";
      await this.claudeReady;
      if (this.closed) return;
      const fields = this.fields();
      const { text, promptPath } = assembleCommand(fields);
      await call("new_agent_launch", {
        // writeOnly runs nothing; the backend still checks that the command is
        // the detached form for this prompt file.
        command: assembleCommand({ ...fields, tab: false }).text,
        prompt,
        promptPath,
        writeOnly: true,
        conn: this.host.conn ?? null,
      });
      // First, so the dialog's focus restore can't take the tab's.
      this.close();
      await term.run(text);
    } catch (e) {
      toast(String(e), "err");
      this.busy = false;
      this.launchBtn.disabled = false;
    }
  }

  /// Offer Claude trust for the launch's folder on this machine. The dialog's
  /// path may be `~`-relative; the backend resolves it (resolve_local_dir).
  /// A server's folder is its own conch-server's to trust (the project menu's
  /// row): the local check can't read that host's ~/.claude.json.
  async offerTrust(cwd, conn) {
    if (conn || !cwd) return;
    const path = await Promise.resolve(call("resolve_local_dir", { path: cwd })).catch(() => null);
    if (typeof path !== "string" || !path) return;
    await offerTrust(path, null, { ask: call });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    document.removeEventListener("keydown", this.onKey, true);
    this.releaseDialog?.();
    this.overlay?.remove();
    if (dlg === this) dlg = null;
  }
}

// --- presentation -------------------------------------------------------------
// The dialog ships its own stylesheet (the agentContextCard.js precedent),
// expressed in the existing theme tokens. Values are the mockup's, re-homed onto the app's .modal-overlay
// backdrop instead of the mockup's absolutely-positioned panel.

function ensureStyles() {
  if (document.getElementById?.("new-agent-style")) return;
  const s = document.createElement("style");
  s.id = "new-agent-style";
  s.textContent = CSS;
  document.head.appendChild(s);
}

const CSS = `
.nag-overlay{align-items:flex-start;padding-top:6vh}
.nag{width:33rem;max-width:92%;max-height:88%;display:flex;flex-direction:column;
  background:var(--bg-alt);border:1px solid var(--border);border-radius:0.75rem;
  box-shadow:0 0.75rem 2rem color-mix(in srgb,var(--glass-shade) 50%,transparent);overflow:hidden}
html:not(.mobile):not([data-glass="solid"]) .nag{background:var(--glass-menu-bg);
  -webkit-backdrop-filter:var(--glass-filter-menu);backdrop-filter:var(--glass-filter-menu)}
.nag:focus{outline:none}
.nag-head{flex:none;display:flex;align-items:center;gap:0.5rem;
  padding:0.625rem 0.875rem;border-bottom:1px solid var(--border)}
.nag-head .nag-ic svg{width:0.9375rem;height:0.9375rem;color:var(--subtext);display:block}
.nag-head .t{font-size:0.8125rem;font-weight:600;color:var(--text)}
.nag-head .x{margin-left:auto;color:var(--subtext);font-size:0.8125rem}
.nag-head .x:hover{color:var(--text)}
.nag-body{flex:1;min-height:0;overflow-y:auto;padding:0.75rem 0.875rem 0.25rem;
  display:flex;flex-direction:column;gap:0.75rem}
.nag .fld{display:flex;flex-direction:column;gap:0.3125rem}
.nag .fl{font-size:0.625rem;letter-spacing:0.04em;text-transform:uppercase;
  color:var(--ctp-overlay2)}
.nag .wsrow{display:flex;align-items:center;gap:0.5rem;
  background:var(--surface);border:1px solid var(--border);border-radius:0.4375rem;
  padding:0.3125rem 0.5625rem}
.nag .host-sel{display:inline-flex;align-items:center;gap:0.25rem;flex:none;
  background:var(--bg-alt);border:1px solid var(--border);border-radius:0.3125rem;
  padding:0.125rem 0.4375rem;font-size:0.6875rem;color:var(--text-alt)}
.nag .host-sel svg{width:0.625rem;height:0.625rem}
.nag .wpath{flex:1;min-width:0;background:transparent;border:none;outline:none;
  font-family:var(--font-mono);font-size:0.75rem;color:var(--text)}
.nag .recent{display:flex;align-items:center;gap:0.375rem;flex-wrap:wrap}
.nag .recent .rl{font-size:0.625rem;color:var(--ctp-overlay1)}
.nag .rc{display:inline-flex;align-items:center;gap:0.3125rem;
  border:1px solid var(--border);border-radius:999px;padding:0.0625rem 0.5625rem;
  font-family:var(--font-mono);font-size:0.65rem;color:var(--subtext);background:transparent}
.nag .rc:hover{color:var(--text);background:var(--surface)}
.nag .rc .rmt svg{width:0.625rem;height:0.625rem;display:block}
.nag .nag-prompt{background:var(--surface);border:1px solid var(--border);
  border-radius:0.625rem;padding:0.5625rem 0.625rem;
  font:0.8125rem var(--font-ui);color:var(--text);line-height:1.5;min-height:3.75rem;
  resize:vertical;outline:none;width:100%;box-sizing:border-box}
.nag .nag-inp{display:flex;align-items:baseline;gap:0.375rem;
  background:var(--surface);border:1px solid var(--border);border-radius:0.4375rem;
  padding:0.3125rem 0.5625rem;font-size:0.75rem;color:var(--text)}
.nag .nag-inp .nag-label{flex:0 1 auto;min-width:6rem;background:transparent;border:none;
  outline:none;font-size:0.75rem;color:var(--text)}
.nag .nag-inp .dim{font-size:0.625rem;color:var(--ctp-overlay1);white-space:nowrap}
.nag .optrow{display:flex;align-items:center;gap:0.4375rem;flex-wrap:wrap}
.nag .opt{display:inline-flex;align-items:center;gap:0.3125rem;
  background:var(--surface);border:1px solid var(--border);border-radius:0.4375rem;
  padding:0.25rem 0.5625rem;font-family:var(--font-mono);font-size:0.65rem;
  color:var(--subtext)}
.nag .opt:hover{color:var(--text);border-color:var(--border-strong)}
.nag .opt .model-chip{padding:0;background:transparent}
.nag .opt .oic svg{width:0.75rem;height:0.75rem;display:block}
.nag .opt .chev svg{width:0.625rem;height:0.625rem;color:var(--ctp-overlay1);display:block}
.nag .host-sel .chev svg{width:0.625rem;height:0.625rem;display:block}
.nag .optnote{font-size:0.625rem;color:var(--ctp-overlay1)}
.nag .fchip{border:1px solid var(--border);border-radius:999px;background:transparent;
  padding:0.125rem 0.625rem;font-size:0.6875rem;color:var(--subtext);white-space:nowrap}
.nag .fchip.active{background:color-mix(in srgb,var(--accent) 18%,transparent);
  border-color:color-mix(in srgb,var(--accent) 45%,var(--border));color:var(--text)}
.nag .nag-cron{display:flex;align-items:center;gap:0.4375rem;flex-wrap:wrap;
  margin-top:0.125rem}
.nag .cron-inp{background:var(--surface);border:1px solid var(--border);
  border-radius:0.4375rem;padding:0.25rem 0.5625rem;outline:none;
  font-family:var(--font-mono);font-size:0.6875rem;color:var(--text);width:8.5rem}
.nag-cmd{flex:none;margin:0.375rem 0.875rem 0;padding:0.4375rem 0.5625rem;
  background:var(--bg-alt-2);border:1px solid var(--border);border-radius:0.4375rem;
  font-family:var(--font-mono);font-size:0.625rem;line-height:1.6;
  color:var(--ctp-overlay1);white-space:pre-wrap;word-break:break-all}
.nag-cmd b{color:var(--subtext);font-weight:500}
.nag-foot{flex:none;display:flex;align-items:center;gap:0.75rem;
  padding:0.625rem 0.875rem;font-size:0.625rem;color:var(--ctp-overlay1)}
.nag-foot .btns{margin-left:auto;display:flex;align-items:center;gap:0.5rem}
.nag-cancel{border:1px solid var(--border);border-radius:0.4375rem;background:transparent;
  padding:0.25rem 0.6875rem;font-size:0.6875rem;color:var(--text-alt)}
.nag-cancel:hover{background:var(--surface);color:var(--text)}
.nag-launch{background:var(--accent);color:var(--bg);font-weight:600;border:none;
  border-radius:0.4375rem;padding:0.3125rem 0.875rem;font-size:0.75rem}
.nag-launch[disabled]{opacity:0.6}
`;
