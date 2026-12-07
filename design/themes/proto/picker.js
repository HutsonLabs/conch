// Settings › Appearance, as proposed (docs/mockups/themes/plan.md Phase 3),
// injected into the real settings modal. Two rows in the Theme card:
//
//   Transparency — a slider, above the themes (it replaces the Reduce
//   transparency segmented row): 0 is solid, 100 the full glass.
//   The themes — the current thumbnail cards (.settings-theme: the palette's
//   bars over the theme's base, name and appearance under), in the same
//   3-column grid, now scrolling through Default and all of Gogh. The
//   terminal/editor text sample is gone.
//
// Hover previews the whole app, a click keeps it, leaving the grid reverts.
import { derive, DEFAULT, fromGogh } from "/proto/derive.js";

const h = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

/// The glass at `v` (0–100): 0 is the solid fallback; above it the tints
/// thin out toward the shipped glass (100 = today's frost).
export function applyTransparency(v) {
  const root = document.documentElement;
  root.dataset.glass = v === 0 ? "solid" : "frost";
  const t = v / 100;
  root.style.setProperty("--glass-bg", `color-mix(in srgb, var(--glass-tint) ${Math.round(100 * t)}%, var(--bg-alt))`);
  root.style.setProperty("--panel-glass-bg", `color-mix(in srgb, var(--bg) ${Math.round(100 - 20 * t)}%, transparent)`);
}

export async function mountPicker({ chosen = "Default", hover = null, transparency = 100, scrollTo = null } = {}) {
  const cat = (window.__gogh ??= await (await fetch("/gogh.json")).json()).map(fromGogh);
  const all = [DEFAULT, ...cat];
  const byName = (n) => all.find((t) => t.name === n);
  let current = chosen;

  const apply = (name) => {
    const t = derive(byName(name));
    const root = document.documentElement;
    for (const [k, v] of Object.entries(t.tokens)) root.style.setProperty(k, v);
    root.style.colorScheme = t.appearance;
    root.dataset.appearance = t.appearance;
    dispatchEvent(new CustomEvent("theme-changed", { detail: { id: t.id, appearance: t.appearance } }));
  };

  const wrap = document.querySelector(".settings-themes-wrap");
  const card = wrap.parentElement;
  // Out: the text sample, the old 3×2 grid, and Reduce transparency's
  // segmented row (the slider takes its place, above the themes).
  wrap.querySelector(".settings-preview")?.remove();
  wrap.querySelector(".settings-themes")?.remove();
  card.querySelector('.settings-row[data-key="reduceTransparency"]')?.remove();
  card.querySelectorAll(".tp-row").forEach((e) => e.remove());

  // Transparency, first in the card.
  const row = h("div", "settings-row tp-row");
  const text = h("div", "settings-text");
  const line = h("div", "settings-labelline"); line.append(h("label", "settings-label", "Transparency"));
  text.append(line, h("div", "settings-hint", "Glass for the sidebar and panels. 0 is solid."));
  const slider = h("div", "tp-slider");
  const input = h("input"); input.type = "range"; input.min = 0; input.max = 100; input.value = transparency;
  const out = h("span", "tp-value");
  const paint = () => {
    const v = +input.value;
    out.textContent = v === 0 ? "Solid" : `${v}%`;
    input.style.setProperty("--fill", `${v}%`);
    applyTransparency(v);
  };
  input.oninput = paint;
  slider.append(h("span", "tp-end", "Solid"), input, h("span", "tp-end", "Glass"), out);
  row.append(text, slider);
  // Desktop only, like the row it replaces: the phone paints no glass.
  if (!document.documentElement.classList.contains("mobile")) card.prepend(row);

  // The grid: the shipped thumbnail, one per theme.
  const grid = h("div", "settings-themes tp-grid");
  grid.setAttribute("role", "radiogroup");
  grid.setAttribute("aria-label", "Theme");
  const cards = [];
  for (const src of all) {
    const t = derive(src);
    const c = h("button", "settings-theme"); c.type = "button"; c.dataset.theme = src.name;
    c.setAttribute("role", "radio"); c.title = src.author === "term.hut" ? src.name : `${src.name} — ${src.author.replace(/\s*\([^)]*\)/g, "")}`;
    const art = h("div", "settings-theme-art");
    art.style.background = t.tokens["--ctp-base"];
    // The bars the shipped card draws (accent, green, text, blue), then the
    // theme's six ANSI hues: its palette at a glance.
    for (const [tok, w, op] of [["--accent", 70], ["--ctp-green", 45], ["--ctp-text", 85, 0.5], ["--ctp-blue", 55]]) {
      const bar = h("i"); bar.style.background = t.tokens[tok]; bar.style.width = `${w}%`; if (op) bar.style.opacity = op; art.append(bar);
    }
    const dots = h("span", "tp-dots");
    for (const i of [1, 3, 2, 6, 4, 5]) { const d = h("b"); d.style.background = src.ansi[i]; dots.append(d); }
    art.append(dots);
    const name = h("div", "settings-theme-name");
    name.append(h("span", null, src.name), h("small", null, src.variant));
    c.append(art, name);
    c.onclick = () => { current = src.name; apply(current); check(); };
    cards.push(c);
    grid.append(c);
  }
  const check = () => { for (const c of cards) c.setAttribute("aria-checked", String(c.dataset.theme === current)); };
  grid.addEventListener("mouseover", (e) => { const n = e.target.closest(".settings-theme")?.dataset.theme; if (n) apply(n); });
  grid.addEventListener("mouseleave", () => apply(current));
  wrap.prepend(grid);
  check();
  apply(current);
  paint();
  if (scrollTo) grid.querySelector(`[data-theme="${scrollTo}"]`)?.scrollIntoView({ block: "center" });
  if (hover) apply(hover);
  return { apply };
}
