// The iPhone's Settings, pure (design/iphone/settings.html A, B; pinned by
// ui/test/mobileSettingsModel.test.js). What the root lists, in the order
// people come for it: the servers (each with its state in F3's word,
// mobileStates.js), this device's key, Display (Appearance, the terminal
// text stepper, Keyboard), then the rest of today's settings one push away.
// Appearance's theme grid is the catalog filtered by appearance
// (themePicker.js), Default and a few well-known themes first.
//
// No DOM here: mobileSettings.js draws it.
import { stateOf, NOT_CONNECTED } from "./mobileStates.js";
import { filterThemes } from "./themePicker.js";
import { cardColors } from "./themes.js";
import { shortFingerprint } from "./deviceKey.js";

/// The terminal's text size in pt: settingsModal.js's termFontSize bounds,
/// the phone's start (Q18).
export const TERM_TEXT = Object.freeze({ min: 8, max: 32, step: 1, start: 13 });

export function clampTermText(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return TERM_TEXT.start;
  return Math.min(TERM_TEXT.max, Math.max(TERM_TEXT.min, Math.round(v)));
}

/// One tap of the stepper: `dir` is 1 (Larger) or -1 (Smaller).
export const stepTermText = (size, dir) => clampTermText(clampTermText(size) + Math.sign(dir) * TERM_TEXT.step);

/// The stepper and the slider: the value printed, what VoiceOver says,
/// which halves still do something, and where the slider's knob sits (0–1).
export function termText(size) {
  const s = clampTermText(size);
  return {
    size: s,
    value: `${s} pt`,
    label: `Terminal text size, ${s} points`,
    smaller: s > TERM_TEXT.min,
    larger: s < TERM_TEXT.max,
    at: (s - TERM_TEXT.min) / (TERM_TEXT.max - TERM_TEXT.min),
  };
}

/// A server's row: its name, its state as shape + word (F3: Connected /
/// Connecting / Disconnected; SSH is only the first connect step, never the
/// word), then the address it signs in as.
export function serverRow({ key, conn = null, name, address = "", entry = null }) {
  const { word, glyph, tone } = entry ? stateOf(entry) : NOT_CONNECTED;
  return {
    key, conn, name, word, glyph, tone, meta: address,
    label: [name, word, address].filter(Boolean).join(", "),
  };
}

const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);

/// "this iPhone" → its group: the title, the key's row (type and short
/// fingerprint once read) and the footer that says what it is.
export function deviceKeyGroup({ device = "this iPhone", key = null }) {
  const bare = String(device).replace(/^this /, "");
  const title = `${bare}'s key`;
  let meta;
  if (!key) meta = "Reading key…";
  else if (key.error) meta = "No key yet";
  else meta = [key.label, shortFingerprint(key.fp)].filter(Boolean).join(" · ");
  return {
    title: cap(device),
    row: { title, meta, label: [title, ...meta.split(" · ")].join(", ") },
    foot: `Made on ${device}; it never leaves it. Copy or share the public half to add a server.`,
  };
}

/// The rest, each opening today's settings section (settingsModal.js
/// openSettings(pane)); About shows the version and copies it. `tile` is
/// the colored square's palette role.
export const MORE_ROWS = Object.freeze([
  { id: "terminal", title: "Terminal", icon: "terminal", tile: "green", pane: "terminal" },
  { id: "editor", title: "Editor", icon: "doc", tile: "peach", pane: "editor" },
  { id: "git", title: "Git", icon: "branch", tile: "red", pane: "git" },
  { id: "claudeMods", title: "Claude mods", icon: "sparkle", tile: "mauve", pane: "claudeMods" },
  { id: "notifications", title: "Notifications", icon: "bubble", tile: "pink", pane: "notifications" },
  { id: "about", title: "About", icon: "info", tile: "grey", pane: null },
]);

export const aboutValue = (version) => (version ? String(version) : "");

export const keyCount = (n) => `${n} key${n === 1 ? "" : "s"}`;

/// The root: `servers` are serverRow()s, `key` the device key (`{ label,
/// fp }`, `{ error }` or null while it's read), `keys` how many keys the
/// terminal's row has.
export function settingsRoot({ servers = [], device = "this iPhone", key = null, themeName = "Default", termFontSize = TERM_TEXT.start, keys = 0, version = null }) {
  const dev = deviceKeyGroup({ device, key });
  const tt = termText(termFontSize);
  return {
    sections: [
      { id: "servers", title: "Servers", rows: servers, add: { title: "Add server" } },
      { id: "device", title: dev.title, rows: [{ id: "deviceKey", ...dev.row, route: { view: "deviceKey" } }], foot: dev.foot },
      {
        id: "display", title: "Display", rows: [
          { id: "appearance", title: "Appearance", icon: "palette", tile: "mauve", value: themeName, route: { view: "settingsAppearance" } },
          { id: "termText", title: "Terminal text", icon: "textsize", tile: "blue", value: tt.value, stepper: tt },
          { id: "keyboard", title: "Keyboard", icon: "keyboard", tile: "teal", value: keyCount(keys), route: { view: "settingsKeyboard" } },
        ],
      },
      {
        id: "more", title: null,
        rows: MORE_ROWS.map((r) => ({ ...r, value: r.id === "about" ? aboutValue(version) : "" })),
      },
    ],
  };
}

/// A theme's appearance: its variant; Default (and anything unknown) is dark.
export const appearanceOf = (src) => (src?.variant === "light" ? "light" : "dark");

/// The themes the grid leads with, per appearance (Gogh ids, themes.js
/// fromGogh); the catalog's order fills the rest. There is no built-in light
/// theme (Q30).
export const FEATURED = Object.freeze({
  dark: ["default", "gogh:catppuccin-mocha"],
  light: ["gogh:catppuccin-latte", "gogh:solarized-light", "gogh:one-light"],
});

export const GRID_SIZE = 3;

/// Appearance's grid: `GRID_SIZE` themes of `appearance` (themePicker.js
/// filterThemes), the featured ones first, then the catalog's order; the
/// current theme is always in it (it takes the last place). Each card is
/// drawn from the theme's own colors.
export function themeGrid(sources, { appearance = "dark", current = "default", size = GRID_SIZE } = {}) {
  const all = filterThemes(sources ?? [], { variant: appearance });
  const byId = new Map(all.map((s) => [s.id, s]));
  const picked = [];
  for (const id of FEATURED[appearance] ?? []) if (byId.has(id) && picked.length < size) picked.push(byId.get(id));
  for (const s of all) {
    if (picked.length >= size) break;
    if (!picked.includes(s)) picked.push(s);
  }
  const cur = byId.get(current);
  if (cur && !picked.includes(cur)) picked.splice(Math.max(0, Math.min(picked.length, size) - 1), 1, cur);
  return {
    appearance,
    total: all.length,
    totalLabel: `${all.length.toLocaleString("en-US")} ${appearance}`,
    themes: picked.map((s) => {
      const c = cardColors(s);
      const on = s.id === current;
      return { id: s.id, name: s.name, on, label: on ? `${s.name}, selected` : s.name, swatch: { bg: c.base, bars: [c.accent, c.green, c.blue] }, source: s };
    }),
  };
}
