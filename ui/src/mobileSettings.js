// The iPhone's Settings tab (design/iphone/settings.html A, B), the DOM over
// mobileSettingsModel.js: one iOS grouped list — your servers (each with its
// state in a word, a tap pushes it; Add server in the tint), this device's
// key, Display (Appearance, the terminal text stepper inline, Keyboard), then
// the rest of today's settings one push away (settingsModal.js's sections,
// About). Appearance is pushed: the theme grid filtered Dark / Light, the
// app icon (the iOS app: the Conch icons as tiles, appIcons.js), the terminal
// text with a live preview, the fonts. Styles: ui/mobile/settings.css.
//
// The data is the app's own: the servers anchors.js's (serverGroups), their
// state remoteStatus's, the key deviceKey.js's, every value settings.js's
// (getSetting / setSettings), the themes themes.js's catalog.
//
// Nothing here approves, stops or deletes an agent.
import { invoke } from "./tauri.js";
import { el } from "./dom.js";
import { toast } from "./toast.js";
import { anchorsSnapshot, onLocationChange } from "./anchors.js";
import { remoteStatus, hostName } from "./remoteUi.js";
import { serverGroups } from "./servers.js";
import { serverAddress } from "./hostForm.js";
import { ensureDeviceKey, parsePubkey, fingerprint } from "./deviceKey.js";
import { getSetting, setSettings, onSettingsChange } from "./settings.js";
import { DEFAULT_SOURCE, DEFAULT_THEME_ID, resolveTheme, loadCatalog, catalogNow } from "./themes.js";
import { normalizeRow } from "./keyRow.js";
import { openSettings } from "./settingsModal.js";
import { openAbout } from "./about.js";
import { openServerSheet } from "./mobileServerSheet.js";
import { deviceName } from "./mobileStore.js";
import { kitIcon } from "./mobileIcons.js";
import {
  APP_ICON_IDS, appIconArt, appIconChoosable, appIconName, appIconShown, appIconValue,
} from "./appIcons.js";
import {
  settingsRoot, serverRow, termText, stepTermText, clampTermText, themeGrid, appearanceOf, TERM_TEXT,
} from "./mobileSettingsModel.js";

let key = null; // { label, fp } | { error } once read
let version = null;

async function readKey() {
  if (key && !key.error) return key;
  try {
    const { pubkey } = await ensureDeviceKey(invoke, { create: false });
    const p = parsePubkey(pubkey);
    key = { label: (p?.label ?? "key").toUpperCase(), fp: await fingerprint(pubkey) };
  } catch (e) {
    key = { error: String(e) };
  }
  return key;
}

async function readVersion() {
  if (version) return version;
  try {
    version = (await window.__TAURI__?.app?.getVersion?.()) ?? (await invoke("app_version"));
  } catch {
    version = null;
  }
  return version;
}

const currentTheme = () => resolveTheme(getSetting("theme"), getSetting("themeSource"));

function serversNow() {
  const s = anchorsSnapshot();
  return serverGroups(s.servers, s.anchors).map((g) => serverRow({
    key: g.key, conn: g.conn, name: hostName(g.conn), address: serverAddress(g.conn), entry: remoteStatus.get(g.conn) ?? null,
  }));
}

function modelNow() {
  return settingsRoot({
    servers: serversNow(),
    device: deviceName(),
    key,
    themeName: currentTheme().name,
    termFontSize: getSetting("termFontSize"),
    keys: normalizeRow("terminal", getSetting("mobile.keyRow.terminal")).length,
    version,
  });
}

// --- the pieces ---------------------------------------------------------------------

const icon = (name, cls = "") => {
  const s = el("span", `m-si ${cls}`.trim());
  s.setAttribute("aria-hidden", "true");
  s.innerHTML = kitIcon(name);
  return s;
};

/// iOS Settings' colored tile: the glyph on a filled square.
const tile = (name, color) => {
  const t = el("span", `m-stile c-${color}`);
  t.setAttribute("aria-hidden", "true");
  t.innerHTML = kitIcon(name);
  return t;
};

/// A row that goes somewhere: lead, title (+ meta), the value on the
/// trailing edge, a chevron.
function row({ lead = null, title, meta = null, value = "", label = null, chev = true, cls = "", run }) {
  const b = el("button", `m-srow ${cls}`.trim());
  b.type = "button";
  if (label) b.setAttribute("aria-label", label);
  else if (value) b.setAttribute("aria-label", `${title}, ${value}`);
  if (lead) {
    const l = el("span", "m-srow-lead");
    l.append(lead);
    b.append(l);
  }
  const body = el("span", "m-srow-body");
  body.append(el("span", "m-srow-title", title));
  if (meta) body.append(meta);
  b.append(body);
  const trail = el("span", "m-srow-trail");
  if (value) trail.append(el("span", "m-sval", value));
  if (chev) trail.append(icon("chevron-right", "m-chev"));
  b.append(trail);
  b.addEventListener("click", run);
  return b;
}

function section({ id, title = null, foot = null }, ...rows) {
  const sec = el("section", "m-sset");
  sec.dataset.group = id;
  if (title) {
    const h = el("h2", "m-sset-head", title);
    h.id = `m-sset-${id}`;
    sec.setAttribute("aria-labelledby", h.id);
    sec.append(h);
  }
  const list = el("div", "m-slist");
  list.append(...rows.filter(Boolean));
  sec.append(list);
  if (foot) sec.append(el("p", "m-sset-foot", foot));
  return sec;
}

function serverRowEl(ctx, r) {
  const meta = el("span", "m-srow-meta");
  const st = el("span", `m-state ${r.tone}`);
  st.append(el("i", `m-glyph ${r.glyph}`), document.createTextNode(r.word));
  meta.append(st);
  if (r.meta) meta.append(el("span", "m-ssep", "·"), el("span", "m-saddr", r.meta));
  const b = row({ lead: tile("server", "grey"), title: r.name, meta, label: r.label, run: () => ctx.push({ view: "settingsServer", key: r.key }) });
  b.dataset.server = r.key;
  return b;
}

/// − 13 pt +: two 44pt halves in one capsule, no push (settings A, note 5).
function stepper(tt, onStep) {
  const g = el("span", "m-stepper");
  g.setAttribute("role", "group");
  g.setAttribute("aria-label", tt.label);
  const half = (dir, label, glyph, on) => {
    const b = el("button", "m-step", glyph);
    b.type = "button";
    b.dataset.step = dir > 0 ? "up" : "down";
    b.setAttribute("aria-label", label);
    b.disabled = !on;
    b.addEventListener("click", () => onStep(dir));
    return b;
  };
  const v = el("span", "m-step-val", tt.value);
  v.setAttribute("aria-hidden", "true");
  g.append(half(-1, "Smaller", "−", tt.smaller), el("i", "m-step-sep"), v, el("i", "m-step-sep"), half(1, "Larger", "+", tt.larger));
  return g;
}

const setTermSize = (n) => setSettings({ termFontSize: clampTermText(n) });

function termTextRow(tt) {
  const r = el("div", "m-srow static");
  r.dataset.row = "termText";
  const lead = el("span", "m-srow-lead");
  lead.append(tile("textsize", "blue"));
  const body = el("span", "m-srow-body");
  body.append(el("span", "m-srow-title", "Terminal text"));
  const trail = el("span", "m-srow-trail");
  trail.append(stepper(tt, (dir) => setTermSize(stepTermText(getSetting("termFontSize"), dir))));
  r.append(lead, body, trail);
  return r;
}

function rootEl(ctx, m) {
  const [servers, device, display, more] = m.sections;
  const tag = (b, id) => ((b.dataset.row = id), b);
  const k = device.rows[0];
  return [
    section(servers,
      ...servers.rows.map((r) => serverRowEl(ctx, r)),
      tag(row({ lead: icon("plus", "m-sadd-i"), title: servers.add.title, chev: false, cls: "add", run: () => openServerSheet() }), "addServer"),
    ),
    section(device, tag(row({
      lead: tile("key", "yellow"), title: k.title, meta: el("span", "m-srow-meta mono", k.meta), label: k.label,
      run: () => ctx.push(k.route),
    }), k.id)),
    section(display, ...display.rows.map((r) => (r.stepper
      ? termTextRow(r.stepper)
      : tag(row({ lead: tile(r.icon, r.tile), title: r.title, value: r.value, run: () => ctx.push(r.route) }), r.id)))),
    section(more, ...more.rows.map((r) => tag(row({
      lead: tile(r.icon, r.tile), title: r.title, value: r.value,
      run: () => (r.pane ? openSettings(r.pane) : openAbout()),
    }), r.id))),
  ];
}

// A server added, edited or forgotten (anchors.js keeps its listeners).
let repaintRoot = null;
let wired = false;
function wireOnce() {
  if (wired) return;
  wired = true;
  onLocationChange(() => repaintRoot?.());
}

/// The root's render (mobileRouter.js): returns its cleanup.
export function renderSettings(screen, route, ctx) {
  wireOnce();
  const title = el("div", "m-ltitle", "Settings");
  title.setAttribute("role", "heading");
  title.setAttribute("aria-level", "1");
  const root = el("div", "m-settings");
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
    const keep = root.contains(f) ? { server: f.closest("[data-server]")?.dataset.server, row: f.closest("[data-row]")?.dataset.row, step: f.dataset.step } : null;
    root.replaceChildren(...rootEl(ctx, m));
    if (keep) {
      const back = keep.step ? root.querySelector(`.m-step[data-step="${keep.step}"]`)
        : keep.server ? root.querySelector(`[data-server="${CSS.escape(keep.server)}"]`)
          : keep.row ? root.querySelector(`[data-row="${CSS.escape(keep.row)}"]`) : null;
      back?.focus({ preventScroll: true });
    }
  };
  paint();
  readKey().then(paint);
  readVersion().then(paint);
  const unStatus = remoteStatus.subscribe(paint);
  const unSettings = onSettingsChange(paint);
  repaintRoot = paint;
  return () => {
    live = false;
    repaintRoot = null;
    unStatus?.();
    unSettings?.();
  };
}

// --- Appearance ---------------------------------------------------------------------

const FOOT = "One theme for the app and the terminal. Picking a light one makes term.hut light.";

function pickTheme(src) {
  setSettings({ theme: src.id, themeSource: src.id === DEFAULT_THEME_ID ? null : src });
}

function themeCard(t) {
  const b = el("button", "m-theme" + (t.on ? " on" : ""));
  b.type = "button";
  b.dataset.theme = t.id;
  b.setAttribute("aria-label", t.label);
  b.setAttribute("aria-pressed", String(t.on));
  const sw = el("span", "m-theme-sw");
  sw.setAttribute("aria-hidden", "true");
  sw.style.setProperty("--bgc", t.swatch.bg);
  [62, 80, 40].forEach((w, i) => {
    const bar = el("i");
    bar.style.width = `${w}%`;
    bar.style.background = t.swatch.bars[i];
    sw.append(bar);
  });
  const name = el("span", "m-theme-name", t.name);
  name.setAttribute("aria-hidden", "true");
  b.append(sw, name);
  b.addEventListener("click", () => pickTheme(t.source));
  return b;
}

/// The appearance filter: which half of the catalog the grid shows. It
/// starts on the current theme's.
let shown = null;

function themeSection(sources) {
  const cur = currentTheme();
  const appearance = shown ?? appearanceOf(cur.source ?? DEFAULT_SOURCE);
  const g = themeGrid(sources, { appearance, current: cur.id });
  const seg = el("div", "m-sseg");
  seg.setAttribute("role", "group");
  seg.setAttribute("aria-label", "Show themes");
  for (const [v, label] of [["dark", "Dark"], ["light", "Light"]]) {
    const b = el("button", null, label);
    b.type = "button";
    b.dataset.appearance = v;
    b.setAttribute("aria-pressed", String(v === appearance));
    b.addEventListener("click", () => {
      shown = v;
      window.dispatchEvent(new CustomEvent("m-settings-repaint"));
    });
    seg.append(b);
  }
  const grid = el("div", "m-themes");
  grid.append(...g.themes.map(themeCard));
  const all = row({ title: "All themes", value: g.totalLabel, cls: "flush", run: () => openSettings("appearance") });
  all.dataset.row = "allThemes";
  return section({ id: "theme", title: "Theme", foot: FOOT }, seg, grid, all);
}

/// The home screen's icon: the twelve Conch icons as tiles, styled as the
/// theme grid is (a ring, a check and a bold name on the chosen one). The
/// choice is the setting `appIcon`; appIconSync.js hands it to iOS. Only in
/// the iOS app (appIcons.js appIconPlatform).
function appIconSection() {
  if (!appIconChoosable()) return null;
  const on = appIconShown(getSetting("appIcon"));
  const grid = el("div", "m-appicons");
  for (const id of APP_ICON_IDS) {
    const b = el("button", "m-appicon" + (id === on ? " on" : ""));
    b.type = "button";
    b.dataset.appIcon = id;
    b.setAttribute("aria-label", appIconName(id));
    b.setAttribute("aria-pressed", String(id === on));
    const art = el("span", "m-appicon-art");
    art.setAttribute("aria-hidden", "true");
    const img = el("img");
    img.src = appIconArt(id);
    img.alt = "";
    img.draggable = false;
    art.append(img);
    const name = el("span", "m-appicon-name", appIconName(id));
    name.setAttribute("aria-hidden", "true");
    b.append(art, name);
    b.addEventListener("click", () => setSettings({ appIcon: appIconValue(id) }));
    grid.append(b);
  }
  return section({ id: "appIcon", title: "App icon", foot: "iOS draws the chosen icon dark, clear or tinted with the rest of your Home Screen." }, grid);
}

function termTextSection() {
  const tt = termText(getSetting("termFontSize"));
  const preview = el("div", "m-tprev");
  preview.setAttribute("aria-hidden", "true");
  preview.style.fontSize = `${tt.size}px`;
  const line1 = el("div");
  line1.append(el("span", "p", "~/term.hut"), " ", el("span", "d", "main"), " $ cargo test");
  const line2 = el("div");
  line2.append(el("span", "ok", "test result: ok."), " 48 passed; 0 failed");
  preview.append(line1, line2);
  const slider = el("div", "m-sslider");
  const input = el("input", "m-srange");
  input.type = "range";
  input.min = String(TERM_TEXT.min);
  input.max = String(TERM_TEXT.max);
  input.step = String(TERM_TEXT.step);
  input.value = String(tt.size);
  input.style.setProperty("--v", `${tt.at * 100}%`);
  input.setAttribute("aria-label", "Terminal text");
  input.setAttribute("aria-valuetext", `${tt.size} points`);
  input.addEventListener("input", () => {
    const n = clampTermText(input.value);
    input.style.setProperty("--v", `${((n - TERM_TEXT.min) / (TERM_TEXT.max - TERM_TEXT.min)) * 100}%`);
    preview.style.fontSize = `${n}px`;
  });
  input.addEventListener("change", () => setTermSize(input.value));
  const a = el("span", "m-sa", "A");
  const A = el("span", "m-sa big", "A");
  a.setAttribute("aria-hidden", "true");
  A.setAttribute("aria-hidden", "true");
  slider.append(a, input, A);
  const size = el("div", "m-srow static flush");
  size.dataset.row = "size";
  const body = el("span", "m-srow-body");
  body.append(el("span", "m-srow-title", "Size"));
  const trail = el("span", "m-srow-trail");
  trail.append(el("span", "m-sval", tt.value));
  size.append(body, trail);
  return section({ id: "termText", title: "Terminal text" }, preview, slider, size);
}

function fontsSection() {
  const mono = getSetting("fontMono") || "Maple Mono";
  const ui = getSetting("fontUi") || "Oak Sans";
  const m = row({ title: "Terminal and code", value: mono, cls: "flush", run: () => openSettings("appearance") });
  m.querySelector(".m-sval").classList.add("mono");
  m.dataset.row = "fontMono";
  const u = row({ title: "Interface", value: ui, cls: "flush", run: () => openSettings("appearance") });
  u.dataset.row = "fontUi";
  return section({ id: "fonts", title: "Fonts" }, m, u);
}

/// Appearance's render (mobileRouter.js): returns its cleanup.
export function renderAppearance(screen, route, ctx) {
  shown = null;
  const title = el("div", "m-ltitle", "Appearance");
  title.setAttribute("role", "heading");
  title.setAttribute("aria-level", "1");
  const root = el("div", "m-settings m-appearance");
  screen.append(title, root);
  let live = true;
  const paint = () => {
    if (!live) return;
    const f = document.activeElement;
    const keep = root.contains(f) ? (f.dataset.theme ? `[data-theme="${CSS.escape(f.dataset.theme)}"]`
      : f.dataset.appIcon ? `[data-app-icon="${f.dataset.appIcon}"]`
      : f.dataset.appearance ? `[data-appearance="${f.dataset.appearance}"]` : f.classList.contains("m-srange") ? ".m-srange" : null) : null;
    root.replaceChildren(...[themeSection([DEFAULT_SOURCE, ...(catalogNow() ?? [])]), appIconSection(), termTextSection(), fontsSection()].filter(Boolean));
    if (keep) root.querySelector(keep)?.focus({ preventScroll: true });
  };
  paint();
  if (!catalogNow()) loadCatalog().then(paint, (e) => toast(`Couldn't load the themes: ${e}`, "err"));
  const unSettings = onSettingsChange(paint);
  window.addEventListener("m-settings-repaint", paint);
  return () => {
    live = false;
    unSettings?.();
    window.removeEventListener("m-settings-repaint", paint);
  };
}
