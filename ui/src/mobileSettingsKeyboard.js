// Settings › Keyboard (design/iphone/session.html M; Q29: Settings' row is
// "Keyboard"): everything about sending keys in one place. The key row (its
// editor, mobileKeyEditor.js, the same sheet ⋯ › Customize keys opens), then
// the D-pad: a live preview of its side and size on the terminal's own
// background, one switch worded as what it does, the hand, the size, and the
// fade and the repeat, each with its timing in words. Every control writes
// settings.js's keys (`mobile.dpad`, `.hand`, `.size`, `.fade`, `.repeat`),
// which the pad on the session screen follows live (mobileDpad.js).
//
// A size picked here is recorded as picked (`mobile.dpad.sizeChosen`), so
// Medium chosen at an accessibility text size stays Medium; left alone, the
// pad starts at Large there (session M note 3; dpadSize below).
//
// The model (keyboardPage, dpadSize) is pure; the DOM under it reuses
// Settings' rows (ui/mobile/settings.css) and draws its switches, segments
// and preview in ui/mobile/dpad.css. No haptics (Q31). Nothing here
// approves, stops or deletes an agent.
import { el } from "./dom.js";
import { getSetting, setSettings, onSettingsChange } from "./settings.js";
import { storeSet } from "./mobileStore.js";
import { kitIcon } from "./mobileIcons.js";
import { normalizeRow } from "./keyRow.js";
import { DPAD_SIZES, REPEAT, FADE, defaultSize } from "./dpad.js";

const SIZE_NAMES = { small: "Small", medium: "Medium", large: "Large" };
/// The preview's pad at Medium (session M draws 112pt with a 46pt Enter);
/// the other sizes scale from it, so the preview shows the difference.
const PREVIEW = { size: 112, ok: 46 };

/// The pad's size now. A size the person picked is kept as picked (Medium at
/// an accessibility text size stays Medium); left at the default it is
/// Large at the accessibility sizes, else Medium. A stored size other than
/// Medium was picked whether or not the flag says so (an older setting).
export function dpadSize({ size = "medium", chosen = false, ax = false } = {}) {
  const s = size in DPAD_SIZES ? size : "medium";
  return chosen || s !== "medium" ? s : defaultSize({ ax });
}

const secs = (ms) => `${ms / 1000} s`;

/// The page: `{ title, sections }`, each section `{ id, title, rows, foot? }`.
/// `keys` is how many keys the terminal's row has; the rest are the
/// settings as read (and `ax`, whether the text is at an accessibility size).
export function keyboardPage({ keys = 0, on = false, hand = "right", size = "medium", chosen = false, ax = false, fade = true, repeat = true } = {}) {
  const now = dpadSize({ size, chosen, ax });
  const pt = DPAD_SIZES[now];
  const perSecond = Math.round(1000 / REPEAT.interval);
  return {
    title: "Keyboard",
    sections: [
      {
        id: "keyRow",
        title: "Key row",
        rows: [{ id: "keys", kind: "push", title: "Customize keys", icon: "keyboard", tile: "teal", value: `${keys} key${keys === 1 ? "" : "s"}` }],
      },
      {
        id: "dpad",
        title: "D-pad",
        preview: {
          side: hand === "left" ? "left" : "right",
          size: Math.round((PREVIEW.size * pt) / DPAD_SIZES.medium),
          ok: Math.round((PREVIEW.ok * pt) / DPAD_SIZES.medium),
        },
        rows: [
          { id: "dpad", kind: "switch", title: "Show D-pad when the keyboard is closed", icon: "dpad", tile: "mauve", on: !!on },
          {
            id: "hand", kind: "seg", title: "Hand",
            options: [
              { value: "left", text: "Left", label: "Left", on: hand === "left" },
              { value: "right", text: "Right", label: "Right", on: hand !== "left" },
            ],
          },
          {
            id: "size", kind: "seg", title: "Size", meta: `${pt} pt`,
            options: Object.entries(DPAD_SIZES).map(([k, v]) => ({ value: k, text: SIZE_NAMES[k][0], label: `${SIZE_NAMES[k]}, ${v} points`, on: k === now })),
          },
          { id: "fade", kind: "switch", title: "Fade when idle", meta: `To ${Math.round(FADE.opacity * 100)}% after ${FADE.afterMs / 1000} seconds`, on: fade !== false },
          { id: "repeat", kind: "switch", title: "Repeat when held", meta: `After ${secs(REPEAT.delay)}, ${perSecond} a second`, on: repeat !== false },
        ],
        // No haptics (Q31): the mockup's second sentence, on System Haptics, is left out.
        foot: "The pad hides while the keyboard is open, since the key row has the arrows.",
      },
    ],
  };
}

/// The settings a control writes: `{ patch }` for settings.js, plus
/// `resetSpot` when the hand moves the pad to its side.
export function keyboardChange(id, value) {
  switch (id) {
    case "dpad":
      return { patch: { "mobile.dpad": !!value } };
    case "hand":
      // Left or Right picks the side it starts on: a spot dragged to before
      // gives way, so the pad goes to the new hand's side.
      return { patch: { "mobile.dpad.hand": value === "left" ? "left" : "right" }, resetSpot: true };
    case "size":
      return { patch: { "mobile.dpad.size": value in DPAD_SIZES ? value : "medium", "mobile.dpad.sizeChosen": true } };
    case "fade":
      return { patch: { "mobile.dpad.fade": !!value } };
    case "repeat":
      return { patch: { "mobile.dpad.repeat": !!value } };
    default:
      return { patch: {} };
  }
}

// --- the DOM ---------------------------------------------------------------------

const axNow = () => typeof document !== "undefined" && document.documentElement.hasAttribute("data-ax");

function modelNow() {
  return keyboardPage({
    keys: normalizeRow("terminal", getSetting("mobile.keyRow.terminal")).length,
    on: !!getSetting("mobile.dpad"),
    hand: getSetting("mobile.dpad.hand") ?? "right",
    size: getSetting("mobile.dpad.size") ?? "medium",
    chosen: !!getSetting("mobile.dpad.sizeChosen"),
    ax: axNow(),
    fade: getSetting("mobile.dpad.fade") !== false,
    repeat: getSetting("mobile.dpad.repeat") !== false,
  });
}

function apply(id, value) {
  const { patch, resetSpot } = keyboardChange(id, value);
  if (resetSpot) storeSet("dpadSpot", { portrait: null, landscape: null });
  setSettings(patch);
}

const tile = (name, color) => {
  const t = el("span", `m-stile c-${color}`);
  t.setAttribute("aria-hidden", "true");
  t.innerHTML = kitIcon(name);
  return t;
};
const icon = (name, cls) => {
  const s = el("span", `m-si ${cls}`);
  s.setAttribute("aria-hidden", "true");
  s.innerHTML = kitIcon(name);
  return s;
};

function bodyOf(r) {
  const body = el("span", "m-srow-body");
  body.append(el("span", `m-srow-title${r.kind === "switch" && r.icon ? " wrap" : ""}`, r.title));
  if (r.meta) body.append(el("span", "m-srow-meta", r.meta));
  return body;
}
function leadOf(r) {
  if (!r.icon) return null;
  const l = el("span", "m-srow-lead");
  l.append(tile(r.icon, r.tile));
  return l;
}

/// Customize keys: the key row editor, on the terminal's row.
function pushRow(r) {
  const b = el("button", "m-srow m-kb-row");
  b.type = "button";
  b.dataset.row = r.id;
  b.setAttribute("aria-label", `${r.title}, ${r.value}`);
  const trail = el("span", "m-srow-trail");
  trail.append(el("span", "m-sval", r.value), icon("chevron-right", "m-chev"));
  b.append(leadOf(r), bodyOf(r), trail);
  b.addEventListener("click", async () => (await import("./mobileKeyEditor.js")).openKeyEditor("terminal"));
  return b;
}

/// A switch row: the whole row is the switch (its target), read as one.
function switchRow(r) {
  const b = el("button", "m-srow m-kb-row");
  b.type = "button";
  b.dataset.row = r.id;
  b.setAttribute("role", "switch");
  b.setAttribute("aria-checked", String(r.on));
  b.setAttribute("aria-label", r.title);
  if (r.meta) b.setAttribute("aria-description", r.meta);
  const trail = el("span", "m-srow-trail");
  const sw = el("span", `m-kswitch${r.on ? " on" : ""}`);
  sw.setAttribute("aria-hidden", "true");
  trail.append(sw);
  for (const n of [leadOf(r), bodyOf(r), trail]) if (n) b.append(n);
  b.addEventListener("click", () => apply(r.id, !r.on));
  return b;
}

/// A row with a small segmented control: one radio per choice.
function segRow(r) {
  const row = el("div", "m-srow static m-kb-row");
  row.dataset.row = r.id;
  const trail = el("span", "m-srow-trail");
  const seg = el("span", "m-kseg");
  seg.setAttribute("role", "radiogroup");
  seg.setAttribute("aria-label", r.title);
  for (const o of r.options) {
    const b = el("button", null, o.text);
    b.type = "button";
    b.dataset.value = o.value;
    b.setAttribute("role", "radio");
    b.setAttribute("aria-checked", String(o.on));
    if (o.label !== o.text) b.setAttribute("aria-label", o.label);
    b.addEventListener("click", () => apply(r.id, o.value));
    seg.append(b);
  }
  // Arrows move between the choices, as a radio group's do.
  seg.addEventListener("keydown", (e) => {
    const d = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const i = r.options.findIndex((o) => o.on);
    const next = r.options[Math.max(0, Math.min(r.options.length - 1, i + d))];
    if (next) apply(r.id, next.value);
  });
  trail.append(seg);
  row.append(bodyOf(r), trail);
  return row;
}

/// The preview: Claude's choice on the terminal's background, the pad on
/// the hand's side at its size. Pictures only (VoiceOver skips it).
function previewEl(p) {
  const box = el("div", "m-kprev");
  box.setAttribute("aria-hidden", "true");
  box.dataset.side = p.side;
  const term = el("div", "m-kprev-term");
  const l1 = el("div");
  l1.append(el("span", "d", "claude"), "  Do you want to make this edit?");
  term.append(l1, el("div", "sel", " ❯ 1. Yes"), el("div", null, "   2. Yes, allow all edits"), el("div", null, "   3. No, and tell Claude what to do"));
  const pad = el("div", "m-kprev-pad");
  pad.style.setProperty("--dp", `${p.size}px`);
  pad.style.setProperty("--dp-ok", `${p.ok}px`);
  const face = el("div", "m-dpad-face");
  for (const k of ["up", "left", "right", "down"]) {
    const w = el("span", `m-dp-w ${k}`);
    w.innerHTML = kitIcon("chevron-right");
    face.append(w);
  }
  const ok = el("span", "m-dp-ok");
  ok.innerHTML = kitIcon("return");
  face.append(ok);
  pad.append(face);
  box.append(term, pad);
  return box;
}

function sectionEl(s) {
  const sec = el("section", "m-sset");
  sec.dataset.group = s.id;
  const h = el("h2", "m-sset-head", s.title);
  h.id = `m-sset-kb-${s.id}`;
  sec.setAttribute("aria-labelledby", h.id);
  const list = el("div", "m-slist");
  if (s.preview) list.append(previewEl(s.preview));
  for (const r of s.rows) list.append(r.kind === "push" ? pushRow(r) : r.kind === "switch" ? switchRow(r) : segRow(r));
  sec.append(h, list);
  if (s.foot) sec.append(el("p", "m-sset-foot", s.foot));
  return sec;
}

/// Settings › Keyboard's render (mobileRouter.js): returns its cleanup.
export function renderKeyboard(screen) {
  const title = el("div", "m-ltitle", "Keyboard");
  title.setAttribute("role", "heading");
  title.setAttribute("aria-level", "1");
  const root = el("div", "m-settings m-kb");
  screen.append(title, root);
  let sig = "";
  let live = true;
  const paint = () => {
    if (!live) return;
    const m = modelNow();
    const next = JSON.stringify(m);
    if (next === sig) return;
    sig = next;
    // Keep focus on the same control across a repaint (VoiceOver, a keyboard).
    const f = document.activeElement;
    const keep = root.contains(f) ? { row: f.closest("[data-row]")?.dataset.row, value: f.dataset.value } : null;
    root.replaceChildren(...m.sections.map(sectionEl));
    if (keep?.row) {
      const sel = `[data-row="${CSS.escape(keep.row)}"]` + (keep.value ? ` [data-value="${CSS.escape(keep.value)}"]` : "");
      const back = root.querySelector(sel);
      // A radio group moves its focus to the choice now checked.
      const radio = keep.value ? root.querySelector(`[data-row="${CSS.escape(keep.row)}"] [aria-checked="true"]`) : null;
      (radio ?? back)?.focus({ preventScroll: true });
    }
  };
  paint();
  const off = onSettingsChange(paint);
  // The accessibility sizes change the default size the page shows.
  const watch = new MutationObserver(paint);
  watch.observe(document.documentElement, { attributes: true, attributeFilter: ["data-ax"] });
  return () => {
    live = false;
    off?.();
    watch.disconnect();
  };
}
