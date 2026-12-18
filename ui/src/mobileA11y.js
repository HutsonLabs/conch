// The iPhone's accessibility rules (design/iphone/accessibility.html;
// design/plans/iphone-redesign.md, A11Y1). Pure: no DOM at import, pinned by
// ui/test/mobileA11y.test.js. settings.js measures and applies; the screen
// slices and the e2e suites read the rules from here.
//
// Dynamic Type in a webview: WebKit sizes `font: -apple-system-body` to the
// person's text size, so the measured px of a probe styled that way names the
// content size category. From it come html[data-ax] (AX1–AX5 only), the root
// font size every rem resolves against, and the caps the bars and the
// session chrome stop growing at (iOS's own bars hold their size; the large
// content viewer shows them big instead, accessibility A note 4, B).

/// iOS's content size categories, smallest first, with the body style's
/// point size at each (UIFont.TextStyle.body).
export const SIZES = [
  { name: "xSmall", body: 14 },
  { name: "small", body: 15 },
  { name: "medium", body: 16 },
  { name: "large", body: 17 }, // the default
  { name: "xLarge", body: 19 },
  { name: "xxLarge", body: 21 },
  { name: "xxxLarge", body: 23 },
  { name: "AX1", body: 28 },
  { name: "AX2", body: 33 },
  { name: "AX3", body: 40 },
  { name: "AX4", body: 47 },
  { name: "AX5", body: 53 },
];

/// The accessibility sizes (Settings › Accessibility › Larger Text).
export const AX_SIZES = SIZES.filter((s) => s.name.startsWith("AX")).map((s) => s.name);

const DEFAULT_BODY = 17;

/// The category whose body size is nearest the measured `bodyPx` (a number
/// or "40px"), or null when nothing was measured (a browser that doesn't
/// know `-apple-system-body`).
export function axSize(bodyPx) {
  const px = typeof bodyPx === "string" ? parseFloat(bodyPx) : bodyPx;
  if (!Number.isFinite(px) || px <= 0) return null;
  let best = SIZES[0];
  for (const s of SIZES) if (Math.abs(s.body - px) < Math.abs(best.body - px)) best = s;
  return best.name;
}

/// Whether `size` is one of the accessibility sizes, AX1–AX5.
export const isAx = (size) => AX_SIZES.includes(size);

/// The body point size at `size`; Large's 17 when unknown.
export const bodyPt = (size) => SIZES.find((s) => s.name === size)?.body ?? DEFAULT_BODY;

/// How much larger than the default text is at `size` (1 at Large).
export const typeScale = (size) => bodyPt(size) / DEFAULT_BODY;

/// The root font size, in percent of the webview's 16px, at `size`.
export const rootScale = (size) => Math.round(typeScale(size) * 1000) / 10;

/// The bars (the tab bar, the nav title, the accessory) grow to xLarge's
/// size and no further: the nav title's 17pt stops at 19 (accessibility A).
export const BAR_CAP = 19 / 17;

/// The session's chrome (the title capsule, the back and ⋯ circles, the
/// session bar) grows a step further, to xxLarge's: the title's 15.5pt is 19
/// at AX3 (accessibility C, note 1).
export const CHROME_CAP = 21 / 17;

const capped = (size, cap) => Math.min(cap, Math.max(1, typeScale(size)));

/// The bars' scale at `size`: never below their drawn size, never past BAR_CAP.
export const barScale = (size) => capped(size, BAR_CAP);

/// The session chrome's scale at `size`, capped at CHROME_CAP.
export const chromeScale = (size) => capped(size, CHROME_CAP);

/// The terminal's starting font size (Q18): 13pt, 19pt at an accessibility
/// size (32 columns on a 390pt phone, accessibility C). It stays its own
/// setting after that (⋯ › A− A+).
export function termStartSize({ ax = false } = {}) {
  return ax ? 19 : 13;
}

/// The html data-attributes the phone wears, as values to set (null: remove).
/// `contrast`: "more" when iOS's Increase Contrast is on or the page's
/// `prefers-contrast: more` matches. `ax`: the size's name at AX1–AX5. `vo`:
/// "" (present) while VoiceOver runs.
export function a11yAttrs({ size = null, increaseContrast = false, mediaContrast = false, voiceOver = false } = {}) {
  return {
    contrast: increaseContrast || mediaContrast ? "more" : null,
    ax: isAx(size) ? size : null,
    vo: voiceOver ? "" : null,
  };
}

/// Whether a control may fade when idle (the D-pad, its edge tab): never with
/// VoiceOver, Increase Contrast or Reduce Transparency on, since a faint
/// control is hard to find for exactly the people those are for (session I).
/// Reduce Motion leaves it alone: the fade is a cross-fade.
export function fadeAllowed({ voiceOver = false, increaseContrast = false, reduceTransparency = false } = {}) {
  return !(voiceOver || increaseContrast || reduceTransparency);
}

/// HIG's minimum hit target, in points.
export const MIN_TARGET = 44;

/// The hit sizes the checklist names (accessibility, "Hit targets"): the
/// smaller of width and height a person can touch. Server chips and the
/// segmented control are drawn smaller (30, 40) and hit at 44 (Q17, .m-slop).
export const TARGETS = {
  toolbar: 44, primary: 50, tabBar: 62, search: 62, accessory: 52, row: 60, pager: 48, hunkHead: 44,
  menuRow: 46, key: 48, serverChip: 44, segmented: 44,
};

/// What grows with the type at the accessibility sizes (accessibility C).
export const AX_TARGETS = { sessionBar: 58, keyboard: 58, navButton: 52, titleCapsule: 58 };

/// Whether a control's hit area is at least `min` square: its own box, or
/// its hit slop's (the ::after of .m-slop) when it has one.
export function hitOk(box, slop = null, min = MIN_TARGET) {
  const ok = (b) => !!b && b.width >= min && b.height >= min;
  return ok(box) || ok(slop);
}

/// Whether `name` is a usable accessible name: words (at least one letter or
/// digit, so not a bare glyph like ⋯ or ←), without the role in it (VoiceOver
/// says "Button" itself).
export function labelOk(name) {
  const s = String(name ?? "").trim();
  if (!/[\p{L}\p{N}]/u.test(s)) return false;
  return !/\b(button|tab|heading|link)\s*$/i.test(s);
}

/// "2 minutes ago", as VoiceOver reads a row's time (no abbreviations).
export function spokenAgo(minutes) {
  const m = Math.max(0, Math.floor(Number(minutes) || 0));
  if (m < 1) return "just now";
  if (m < 60) return `${m} minute${m === 1 ? "" : "s"} ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} hour${h === 1 ? "" : "s"} ago`;
  const d = Math.floor(h / 24);
  return `${d} day${d === 1 ? "" : "s"} ago`;
}

const sentence = (s) => (/[.?!…]$/.test(s) ? s : `${s}.`);

/// A row's one label, in accessibility H's fixed order: who (agent,
/// project), the state in words, what it's asking, when. The glyph, the
/// quote box and the separators are never spoken on their own.
export function rowLabel({ agent, project, word, asking = "", minutes = null }) {
  const who = [agent, project, word].filter(Boolean).join(", ");
  const parts = [asking ? `${who}: ${sentence(String(asking).trim())}` : sentence(who)];
  if (minutes != null) parts.push(sentence(spokenAgo(minutes)));
  return parts.join(" ");
}

/// A section heading's label: "Waiting on you, 2".
export const sectionLabel = (title, count) => `${title}, ${count}`;
