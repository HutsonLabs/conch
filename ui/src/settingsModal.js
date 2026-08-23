// The settings modal — the gear beside the notification bell, cmd+, and the
// term.hut ▸ Settings… menu item all land here.
//
// The form is generated from the SECTIONS schema below rather than hand-built
// markup, so adding a preference is one entry here plus its default in
// settings.js. Every control writes through setSettings on input, which
// applies live — hence Done rather than Save, and a Reset that repaints the
// open form from the shipped defaults.
import { div, el, mkBtn, timeAgo } from "./dom.js";
import { asDialog } from "./a11y.js";
import {
  DEFAULTS,
  settings,
  setSettings,
  resetSettings,
  fontAvailable,
  MONO_FAMILY,
  UI_FAMILY,
  MONO_INSTALL_HINT,
} from "./settings.js";
import { userFamilies } from "./fontloader.js";
import { runInNewTab } from "./terminals.js";
import { MODELS } from "./claude.js";
import { invoke } from "./tauri.js";
import { BUILTIN_THEMES } from "./themes.js";
import { peerBadge, ensurePeerStyles } from "./peerPair.js";
import { confirmDialog, toast } from "./toast.js";
import { unbindAnchorPeer } from "./anchors.js";

// Fallback only — the real hint comes from zmx_probe, so Rust owns the one
// string a user might paste. Used when the probe itself fails to answer.
const ZMX_HINT = "brew install neurosnap/tap/zmx";

// "3m ago" for a peer we can't see right now. The backend timestamps are
// tolerated in either unit and as an ISO string, because a wrong-by-1000
// reading here ("2d ago" for something last seen a minute back) reads as the
// pairing having gone stale, which is exactly the wrong impression.
function lastSeenLabel(lastSeen) {
  if (lastSeen == null) return "";
  const ms = typeof lastSeen === "number"
    ? (lastSeen > 1e11 ? lastSeen : lastSeen * 1000)
    : Date.parse(lastSeen);
  if (!Number.isFinite(ms)) return "";
  return timeAgo(Math.max(0, (Date.now() - ms) / 1000));
}

// The model list itself comes from the composer's chip, so the two pickers
// can't drift; only the spelled-out labels live here. "" = let the CLI decide.
const MODEL_LABELS = {
  "": "default",
  "opus[1m]": "opus (1M context)",
  "sonnet[1m]": "sonnet (1M context)",
};
const modelOptions = () => MODELS.map((m) => [m, MODEL_LABELS[m] ?? m]);

// Nothing is bundled, so a font field can name a family the machine doesn't
// have — say so rather than silently rendering the fallback. Blank means "use
// the default stack", which only needs a word when the preferred default (Maple
// Mono NF) is itself missing: then it's an install hint, not a mistake.
//
// The check can't be fontAvailable() alone: a user-installed family only becomes
// measurable once fontloader.js has injected it, which is a round trip behind the
// keystroke that named it. The Rust-side index is the authority, so ask it and
// keep fontAvailable() for the system families it deliberately omits. Primed at
// import so the answer is already in hand by the time the modal opens.
let installed = null; // Set of lowercased family names, or null until loaded
userFamilies().then((list) => {
  installed = new Set(list.map((n) => n.toLowerCase()));
  openModal?.refreshWarnings();
});

const isInstalled = (name) => installed?.has(name.toLowerCase()) || fontAvailable(name);

// Until the list lands, say nothing rather than flash a wrong warning.
const missingFont = (value) => {
  const name = value.trim();
  if (!name || installed === null) return null;
  return isInstalled(name) ? null : `"${name}" isn't installed — using the fallback.`;
};
const monoWarn = (value) => {
  if (value.trim() || installed === null) return missingFont(value);
  return isInstalled(MONO_FAMILY)
    ? null
    : `${MONO_FAMILY} isn't installed. Get it with \`${MONO_INSTALL_HINT}\`, or name a family you have.`;
};

// The permission modes are authored once, in the composer's hidden <select>;
// read them from there so the two pickers can never drift apart.
function permModes() {
  const sel = document.getElementById("perm-mode");
  const opts = sel ? [...sel.options].map((o) => [o.value, o.textContent]) : [];
  return opts.length ? opts : [["default", "ask"]];
}

// The shipped themes, in registry order — this dropdown is the only thing in
// the app that changes its colors.
const themeOptions = () => BUILTIN_THEMES.map((t) => [t.id, t.name]);

const SECTIONS = [
  {
    title: "Appearance",
    fields: [
      { key: "theme", type: "select", label: "Theme", options: themeOptions(),
        hint: "Terminal, editor and chat all follow it — live." },
      { key: "fontUi", type: "text", label: "Interface font",
        placeholder: `${UI_FAMILY} (default)`,
        hint: "The app's own chrome: labels, buttons, the composer. Any installed family.",
        warn: missingFont },
      { key: "fontMono", type: "text", label: "Mono font",
        placeholder: `${MONO_FAMILY} (default)`,
        hint: "Shared by the terminal, the editor and every mono readout.",
        warn: monoWarn },
      { key: "uiScale", type: "number", label: "UI scale", min: 50, max: 200, step: 10,
        unit: "%", hint: "The whole app — ⌘+ / ⌘− / ⌘0 adjust it too." },
      { key: "termFontSize", type: "number", label: "Terminal size", min: 8, max: 32, unit: "px" },
      { key: "editorFontSize", type: "number", label: "Editor size", min: 8, max: 32, unit: "px" },
    ],
  },
  {
    title: "Terminal",
    fields: [
      { key: "termCursorStyle", type: "select", label: "Cursor",
        options: [["block", "block"], ["bar", "bar"], ["underline", "underline"]] },
      { key: "termCursorBlink", type: "toggle", label: "Blink cursor" },
      { key: "termCopyOnSelect", type: "toggle", label: "Copy on select",
        hint: "Selecting text in the terminal copies it to the clipboard." },
      { key: "termScrollback", type: "number", label: "Scrollback", min: 100, max: 200000,
        step: 100, unit: "lines" },
      { key: "termRetainAnchors", type: "number", label: "Parked workspaces", min: 0, max: 8,
        unit: "anchors",
        hint: "Shells (and scrollback) kept alive for workspaces you switch away from; the oldest beyond this is hung up." },
      { key: "zmx", type: "zmx", label: "Persistent shells",
        hint: "Without it, a restart replays saved scrollback into a fresh shell — history, but not your running jobs." },
    ],
  },
  {
    title: "Claude",
    fields: [
      { key: "claudeModel", type: "select", label: "Model",
        options: modelOptions,
        hint: "Used for new conversations; a workspace that remembers its own model keeps it." },
      { key: "claudePermMode", type: "select", label: "Permissions", options: permModes,
        hint: "Used for new conversations; a workspace that remembers its own mode keeps it." },
      { key: "claudeLegacyPanel", type: "toggle", label: "Legacy chat panel",
        hint: "The built-in chat panel, replaced by running claude itself in a terminal tab " +
          "(a fleet card's ↗ opens one on an agent). Off, it leaves the panel rotation; " +
          "your conversations stay on disk either way." },
      { key: "claudeNotify", type: "toggle", label: "System notifications",
        hint: "The titlebar bell still collects everything either way." },
      { key: "claudeShowCost", type: "toggle", label: "Show per-turn cost",
        hint: "Appends the API cost to each turn's result line. /cost still works regardless." },
      { key: "claudeCrossSessionInbound", type: "select", label: "Peer messages",
        options: [
          ["", "mode parity (CLI default)"],
          ["accept", "accept"],
          ["hold", "hold for approval"],
          ["refuse", "refuse"],
        ],
        hint: "Messages other Claude sessions send this one. Held messages can only be " +
          "approved in a terminal-run claude — in an agent here they expire unseen, so " +
          "pick accept or refuse if peers should reach your sessions." },
    ],
  },
  {
    title: "Editor & LSP",
    fields: [
      { key: "editorTabSize", type: "number", label: "Indent width", min: 1, max: 8, unit: "spaces" },
      { key: "editorWrap", type: "toggle", label: "Word wrap" },
      { key: "editorFollow", type: "toggle", label: "Follow Claude's edits",
        hint: "Open whatever file the active conversation just edited." },
      { key: "editorSticky", type: "toggle", label: "Sticky scroll",
        hint: "Pin the enclosing function and block headers above the code." },
      { key: "editorOpenExternal", type: "select", label: "Files the editor can't show",
        options: [
          ["ask", "ask before opening elsewhere"],
          ["always", "open in the default app"],
          ["never", "keep them here"],
        ],
        hint: "PDFs and binaries. Images, audio, video and notebooks always preview " +
          "in the pane; anything with no viewer falls back to a hex dump. Remote and " +
          "browser sessions have no desktop app to hand off to, so they preview either way." },
      { key: "lspEnabled", type: "toggle", label: "Use language servers",
        hint: "Off falls cmd+click back to the text-search tier." },
      { key: "lspSignatureHelp", type: "toggle", label: "Signature help",
        hint: "Show a call's parameters while typing its arguments." },
    ],
  },
  {
    title: "Housekeeping",
    fields: [
      { key: "hkAutoClean", type: "toggle", label: "Auto-clean safe leftovers",
        hint: "Removes agent worktrees and branches that are clean AND fully merged " +
          "once they've sat for the days below. Anything with uncommitted changes " +
          "only ever rings the bell — it is never auto-removed." },
      { key: "hkAutoCleanDays", type: "number", label: "After", min: 1, max: 90,
        unit: "days" },
    ],
  },
  {
    title: "Paired workstations",
    fields: [
      { key: "peers", type: "peers", label: "Paired",
        hint: "Machines whose device key this Mac has pinned, and which have pinned " +
          "this one back. Pairing happens from a workspace's connection dialog; " +
          "unpairing here drops the key on this side." },
    ],
  },
  {
    title: "hut CLI",
    fields: [
      { key: "cliLink", type: "cli", label: "Shell command",
        hint: "Links hut into /usr/local/bin so any shell can drive the app." },
    ],
  },
  // GUI only: a browser page served by `hut web` can't swap the .app, and the
  // app-menu entry point this mirrors doesn't exist there either. __TAURI__ is
  // already settled at import time (withGlobalTauri injects before scripts).
  ...(window.__TAURI__
    ? [{
        title: "Updates",
        fields: [{ key: "updates", type: "updates", label: "Version" }],
      }]
    : []),
];

let openModal = null;

/// Open the settings modal, or focus the one already up (cmd+, twice, or the
/// gear while the menu item was used — only ever one).
export function openSettings() {
  if (openModal) return openModal.panel.focus();
  openModal = new SettingsModal();
  openModal.open();
}

export function isSettingsOpen() {
  return !!openModal;
}

class SettingsModal {
  open() {
    this.overlay = div("modal-overlay");
    this.panel = div("modal settings-modal");
    this.panel.tabIndex = -1;
    this.overlay.appendChild(this.panel);

    this.panel.appendChild(el("h2", "modal-title", "Settings"));
    this.body = div("settings-body");
    this.panel.appendChild(this.body);
    this.build();

    const actions = div("modal-actions");
    actions.append(
      mkBtn("Reset to defaults", "modal-btn", () => {
        resetSettings();
        this.build(); // repaint every control from the restored values
      }),
      mkBtn("Done", "modal-btn primary", () => this.close()),
    );
    this.panel.appendChild(actions);

    // Escape closes; so does a click on the backdrop, never inside the panel.
    this.onKey = (e) => {
      if (document.querySelector(".confirm-overlay")) return; // a dialog on top owns the keys
      if (e.key === "Escape") {
        e.stopPropagation();
        this.close();
      }
    };
    this.overlay.addEventListener("mousedown", (e) => {
      if (e.target === this.overlay) this.close();
    });
    document.addEventListener("keydown", this.onKey, true);

    document.body.appendChild(this.overlay);
    this.releaseDialog = asDialog(this.overlay, this.panel);
    this.panel.focus();
  }

  build() {
    this.body.replaceChildren();
    this.warnPainters = [];
    for (const section of SECTIONS) {
      this.body.appendChild(div("settings-section", section.title));
      for (const f of section.fields)
        this.body.appendChild(
          f.type === "cli" ? this.cliRow(f)
          : f.type === "zmx" ? this.zmxRow(f)
          : f.type === "updates" ? this.updatesRow(f)
          : f.type === "peers" ? this.peersRow(f)
          : this.row(f));
    }
  }

  /// Re-run the live warnings without touching the controls, for when the answer
  /// arrives after the form was built (the installed-font list) or a font the
  /// user just named finishes loading. Rebuilding would steal focus mid-typing.
  refreshWarnings() {
    for (const paint of this.warnPainters ?? []) paint();
  }

  row(f) {
    const row = div("settings-row");
    const label = el("label", "settings-label", f.label);
    const control = this[f.type](f);
    // A control may be wrapped (the number field carries its unit); the label
    // has to point at the focusable element inside, not the wrapper.
    const focusable = control.matches("input, select") ? control : control.querySelector("input, select");
    focusable.id = `set-${f.key}`;
    label.htmlFor = focusable.id;
    row.append(label, control);
    if (!f.hint && !f.warn) return row;
    const wrap = div("settings-field");
    wrap.append(row);
    if (f.hint) wrap.append(div("settings-hint", f.hint));
    // A warning is live: it re-runs on every keystroke, so naming a font you
    // don't have says so as you type, and clears the moment you fix it.
    if (f.warn) {
      const warn = div("settings-warn");
      const paint = () => {
        const msg = f.warn(focusable.value);
        warn.textContent = msg ?? "";
        warn.hidden = !msg;
      };
      paint();
      focusable.addEventListener("input", paint);
      this.warnPainters.push(paint);
      wrap.append(warn);
    }
    return wrap;
  }

  /// The one row that is not a stored setting: the /usr/local/bin/hut symlink.
  /// Fresh Macs have no writable /usr/local/bin, so the boot-time auto-link
  /// (cli.rs ensure_cli_symlink) silently can't act there — this button is the
  /// loud path, and may put up macOS's admin prompt via the backend.
  cliRow(f) {
    const wrap = div("settings-field");
    const row = div("settings-row");
    const label = el("label", "settings-label", f.label);
    const holder = div("settings-cli");
    const btn = mkBtn("Install", "modal-btn", () => install());
    btn.id = `set-${f.key}`;
    label.htmlFor = btn.id;
    holder.appendChild(btn);
    row.append(label, holder);
    const status = div("settings-hint");
    wrap.append(row, status);

    const paint = (s, err) => {
      status.className = err ? "settings-warn" : "settings-hint";
      btn.textContent = "Install";
      btn.disabled = true;
      if (err) {
        status.textContent = err;
        btn.textContent = "Retry";
        btn.disabled = false;
      } else if (!s) {
        status.textContent = f.hint;
      } else if (!s.can_install) {
        status.textContent = "Dev build — only the installed app links the CLI.";
      } else if (s.state === "installed") {
        btn.textContent = "Installed";
        status.textContent = `hut is linked at ${s.path}.`;
      } else if (s.state === "stale") {
        btn.textContent = "Repoint";
        btn.disabled = false;
        status.textContent = `${s.path} points at an old install — repoint it here.`;
      } else if (s.state === "foreign") {
        status.className = "settings-warn";
        status.textContent = `${s.path} exists but isn't term.hut's — move it aside first.`;
      } else {
        btn.disabled = false;
        status.textContent = f.hint;
      }
    };
    const refresh = () =>
      invoke("cli_status").then((s) => paint(s)).catch((e) => paint(null, String(e)));
    const install = async () => {
      btn.disabled = true;
      try {
        await invoke("cli_install");
        await refresh();
      } catch (e) {
        paint(null, String(e));
      }
    };
    paint(null);
    refresh();
    return wrap;
  }

  /// Persistent shells: is zmx installed, and a button to install it.
  ///
  /// zmx is NOT bundled — it was once, and was removed as bloat (see
  /// docs/anchored-workspaces.md). So the app has to be honest about a
  /// capability it may or may not have: this row is the only place that says
  /// out loud whether your shells will survive a restart, and the fallback
  /// (Tier 1 scrollback replay) is described rather than left to be
  /// discovered.
  ///
  /// The install runs `brew install neurosnap/tap/zmx` in a NEW terminal tab
  /// rather than as a hidden child process. A package manager should be
  /// watchable, answerable and interruptible, and this app happens to have a
  /// terminal — hiding a brew install behind a spinner in a modal would be
  /// strictly worse than showing it. The modal closes so you can see it.
  zmxRow(f) {
    const wrap = div("settings-field");
    const row = div("settings-row");
    const label = el("label", "settings-label", f.label);
    const holder = div("settings-cli");
    const btn = mkBtn("Install", "modal-btn", () => install());
    btn.id = `set-${f.key}`;
    label.htmlFor = btn.id;
    holder.appendChild(btn);
    row.append(label, holder);
    const status = div("settings-hint");
    wrap.append(row, status);

    const paint = (info) => {
      if (!info) {
        status.className = "settings-hint";
        status.textContent = "Checking…";
        btn.disabled = true;
        return;
      }
      if (info.available) {
        btn.textContent = "Installed";
        btn.disabled = true;
        status.className = "settings-hint";
        status.textContent =
          `zmx ${info.version} — shells, and the jobs in them, survive quitting term.hut. ` +
          `New panes attach to their own session; closing a pane ends it.`;
        return;
      }
      // Absent is not an error state — the app works, one rung lower — so
      // this is a hint, not a warning.
      btn.textContent = "Install";
      btn.disabled = false;
      status.className = "settings-hint";
      status.textContent = `zmx isn't installed. ${f.hint} Installs with \`${info.install_hint}\`.`;
    };

    const refresh = () =>
      invoke("zmx_probe").then(paint).catch(() => paint({ available: false, install_hint: ZMX_HINT }));
    const install = async () => {
      btn.disabled = true;
      const info = await invoke("zmx_probe").catch(() => null);
      // Closed first: the install is about to appear in a terminal tab, and
      // leaving a modal over it would hide the very thing worth watching.
      this.close();
      window.dispatchEvent(new CustomEvent("show-panel", { detail: "terminal" }));
      await runInNewTab(info?.install_hint ?? ZMX_HINT);
    };
    paint(null);
    refresh();
    return wrap;
  }

  /// Also not a stored setting: the running version plus the explicit update
  /// check, mirroring the term.hut ▸ Check for Updates… menu item for anyone
  /// who looks in settings first. The check itself lives in Rust
  /// (spawn_manual_update_check) and answers every outcome with a native
  /// dialog, so this row only fires it and comes right back.
  updatesRow(f) {
    const wrap = div("settings-field");
    const row = div("settings-row");
    const label = el("label", "settings-label", f.label);
    const holder = div("settings-cli");
    const btn = mkBtn("Check for Updates…", "modal-btn", () => invoke("update_check"));
    btn.id = `set-${f.key}`;
    label.htmlFor = btn.id;
    holder.appendChild(btn);
    row.append(label, holder);
    const status = div("settings-hint");
    wrap.append(row, status);
    window.__TAURI__.app.getVersion().then((v) => {
      status.textContent = `term.hut ${v}`;
    });
    return wrap;
  }

  /// The paired workstations, one row each. Not a stored setting either — the
  /// pairing store lives in the daemon, and this is a view of it plus the one
  /// destructive action it offers.
  ///
  /// There is deliberately no "Pair…" button here. Pairing requires a live SSH
  /// connection to a specific workspace (docs/plans/peer-pairing.md, "Trust
  /// model"), and settings has no workspace in hand — a button here could only
  /// lead to a picker in front of a gate. The entry point stays where the
  /// connection is actually proven: the workspace's connection dialog.
  peersRow(f) {
    ensurePeerStyles();
    const wrap = div("settings-field");
    const list = div("peer-list");
    const status = div("settings-hint", f.hint);
    wrap.append(list, status);

    const paint = (list_, err) => {
      list.replaceChildren();
      if (err) {
        status.className = "settings-warn";
        status.textContent = err;
        return;
      }
      status.className = "settings-hint";
      status.textContent = f.hint;
      if (!list_?.length) {
        list.appendChild(div("peer-empty", "No paired workstations yet."));
        return;
      }
      for (const p of list_) list.appendChild(this.peerRow(p, refresh));
    };
    const refresh = () =>
      invoke("peer_list")
        .then((l) => paint(l))
        .catch((e) => paint(null, `Paired workstations couldn't be read: ${e}`));
    paint([]);
    refresh();
    return wrap;
  }

  peerRow(p, refresh) {
    const row = div("peer-row");
    const name = el("span", "peer-name", p.displayName || p.fingerprint || p.id);
    // The fingerprint is the identity that was actually verified during
    // pairing, so it stays reachable — in the tooltip, where it doesn't
    // compete with the name for a row this narrow.
    name.title =
      `Device fingerprint: ${p.fingerprint ?? "unknown"}` +
      // pairedAt is Unix *seconds* (what store.rs persists); Date wants ms.
      (p.pairedAt ? `\nPaired ${new Date(p.pairedAt * 1000).toLocaleString()}` : "");
    row.appendChild(name);

    // Degraded outranks offline in the badge: it's the state that has a fix,
    // and the tooltip is where that fix is spelled out.
    const badge = peerBadge(p);
    const dot = el("span", badge.cls, badge.label);
    dot.title = badge.title;
    row.appendChild(dot);

    row.appendChild(el("span", "peer-when", p.online ? "now" : lastSeenLabel(p.lastSeen)));

    row.appendChild(
      mkBtn("Unpair", "modal-btn", async () => {
        const ok = await confirmDialog({
          title: `Unpair ${p.displayName || p.fingerprint || "this workstation"}?`,
          body:
            "The pinned key is dropped on this side. Workspaces on that machine " +
            "keep working over SSH, and pairing again means comparing six words again.",
          confirmLabel: "Unpair",
          danger: true,
        });
        if (!ok) return;
        try {
          await invoke("peer_unpair", { id: p.id });
        } catch (e) {
          return toast(`Couldn't unpair: ${e}`, "err");
        }
        unbindAnchorPeer(p.id);
        refresh();
      }),
    );
    return row;
  }

  // --- One builder per control type. Each writes through on input. ---

  text(f) {
    const input = el("input", "settings-input");
    input.type = "text";
    input.spellcheck = false;
    input.autocapitalize = "off";
    input.placeholder = f.placeholder ?? "";
    input.value = settings()[f.key];
    input.addEventListener("input", () => setSettings({ [f.key]: input.value }));
    return input;
  }

  number(f) {
    const wrap = div("settings-number");
    const input = el("input", "settings-input");
    input.type = "number";
    if (f.min != null) input.min = f.min;
    if (f.max != null) input.max = f.max;
    input.step = f.step ?? 1;
    input.value = settings()[f.key];
    // Clamp on change rather than input, so typing "1" on the way to "120"
    // isn't snapped up to the minimum mid-keystroke.
    const commit = () => {
      const n = Number(input.value);
      if (!Number.isFinite(n)) return;
      const clamped = Math.min(f.max ?? Infinity, Math.max(f.min ?? -Infinity, Math.round(n)));
      input.value = clamped;
      setSettings({ [f.key]: clamped });
    };
    input.addEventListener("change", commit);
    input.addEventListener("blur", commit);
    wrap.append(input);
    if (f.unit) wrap.append(el("span", "settings-unit", f.unit));
    return wrap;
  }

  select(f) {
    const sel = el("select", "settings-input");
    const options = typeof f.options === "function" ? f.options() : f.options;
    for (const [value, label] of options) {
      const o = el("option", null, label);
      o.value = value;
      sel.appendChild(o);
    }
    sel.value = settings()[f.key];
    // A stored value no longer on the list (a model that went away) would
    // leave the select blank — show the first option instead of nothing.
    if (sel.selectedIndex < 0) sel.selectedIndex = 0;
    sel.addEventListener("change", () => setSettings({ [f.key]: sel.value }));
    return sel;
  }

  toggle(f) {
    const wrap = div("settings-check");
    const input = el("input");
    input.type = "checkbox";
    input.checked = !!settings()[f.key];
    input.addEventListener("change", () => setSettings({ [f.key]: input.checked }));
    wrap.appendChild(input);
    return wrap;
  }

  close() {
    document.removeEventListener("keydown", this.onKey, true);
    this.releaseDialog?.();
    this.overlay.remove();
    openModal = null;
  }
}

// A field whose default is missing from DEFAULTS would render as `undefined`
// and persist that; catch it at load rather than in the UI. The cli, zmx,
// updates and peers rows are exempt — none is a stored value itself; each
// reports on something outside the app and acts on it.
for (const s of SECTIONS) {
  for (const f of s.fields) {
    if (!["cli", "zmx", "updates", "peers"].includes(f.type) && !(f.key in DEFAULTS)) {
      console.warn(`settings: no default for "${f.key}"`);
    }
  }
}
