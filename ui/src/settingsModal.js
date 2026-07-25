// The settings modal — the gear beside the notification bell, cmd+, and the
// term.hut ▸ Settings… menu item all land here.
//
// The form is generated from the SECTIONS schema below rather than hand-built
// markup, so adding a preference is one entry here plus its default in
// settings.js. Every control writes through setSettings on input, which
// applies live — hence Done rather than Save, and a Reset that repaints the
// open form from the shipped defaults.
import { div, el, mkBtn } from "./dom.js";
import {
  DEFAULTS,
  settings,
  setSettings,
  resetSettings,
  fontAvailable,
  monoFontMissing,
  MONO_FAMILY,
  MONO_INSTALL_HINT,
} from "./settings.js";
import { MODELS } from "./claude.js";

// The model list itself comes from the composer's chip, so the two pickers
// can't drift; only the spelled-out labels live here. "" = let the CLI decide.
const MODEL_LABELS = {
  "": "default",
  "opus[1m]": "opus (1M context)",
  "sonnet[1m]": "sonnet (1M context)",
};
const modelOptions = () => MODELS.map((m) => [m, MODEL_LABELS[m] ?? m]);

// The permission modes are authored once, in the composer's hidden <select>;
// read them from there so the two pickers can never drift apart.
function permModes() {
  const sel = document.getElementById("perm-mode");
  const opts = sel ? [...sel.options].map((o) => [o.value, o.textContent]) : [];
  return opts.length ? opts : [["default", "ask"]];
}

const SECTIONS = [
  {
    title: "Appearance",
    fields: [
      { key: "fontMono", type: "text", label: "Font family",
        placeholder: "Maple Mono NF (default)",
        hint: "Shared by the terminal, the editor and every mono readout." },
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
      { key: "termScrollback", type: "number", label: "Scrollback", min: 100, max: 200000,
        step: 100, unit: "lines" },
    ],
  },
  {
    title: "Claude",
    fields: [
      { key: "claudeModel", type: "select", label: "Model",
        options: modelOptions,
        hint: "Used for new conversations; a workspace that remembers its own model keeps it." },
      { key: "claudePermMode", type: "select", label: "Permissions", options: permModes },
      { key: "claudeNotify", type: "toggle", label: "System notifications",
        hint: "The titlebar bell still collects everything either way." },
    ],
  },
  {
    title: "Editor & LSP",
    fields: [
      { key: "editorTabSize", type: "number", label: "Indent width", min: 1, max: 8, unit: "spaces" },
      { key: "editorWrap", type: "toggle", label: "Word wrap" },
      { key: "editorFollow", type: "toggle", label: "Follow Claude's edits",
        hint: "Open whatever file the active conversation just edited." },
      { key: "lspEnabled", type: "toggle", label: "Use language servers",
        hint: "Off falls cmd+click back to the text-search tier." },
    ],
  },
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
    this.panel.focus();
  }

  build() {
    this.body.replaceChildren();
    for (const section of SECTIONS) {
      this.body.appendChild(div("settings-section", section.title));
      for (const f of section.fields) this.body.appendChild(this.row(f));
    }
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
    if (f.hint) {
      const wrap = div("settings-field");
      wrap.append(row, div("settings-hint", f.hint));
      return wrap;
    }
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
    this.overlay.remove();
    openModal = null;
  }
}

// A field whose default is missing from DEFAULTS would render as `undefined`
// and persist that; catch it at load rather than in the UI.
for (const s of SECTIONS) {
  for (const f of s.fields) {
    if (!(f.key in DEFAULTS)) console.warn(`settings: no default for "${f.key}"`);
  }
}
