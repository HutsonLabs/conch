// Terminal hint mode (#26), the pure half: what on screen is a target, which
// label each one gets, and what a keystroke does while the labels are up.
// No DOM, no xterm — termHintsUi.js reads the viewport into strings, calls
// in here, and draws the result — so bun pins all of it
// (ui/test/termHints.test.js).
//
// kitty's hints kitten and Alacritty's hint mode are the model: ⌘⇧J labels
// every link, path, git hash and IP on screen with one or two letters, typing
// a label acts on its target (open; ⇧ on the last key copies instead), Esc
// lets go. Paths and URLs are pathDetect.js's own matchers — the ⌘-click links
// (termLinks.js) and these labels must agree on what a path is — and this
// module adds the two kinds nothing else clicks: hashes and addresses.
import { detectPaths, detectUrls } from "./pathDetect.js";

/// Label letters, best first: the home row, then the row above, then below.
/// The first ones go to the targets the caller lists first.
export const ALPHABET = "asdfghjklqwertyuiopzxcvbnm";

// A git hash: 7–40 hex, not glued to a word. Requiring a digit and a letter
// keeps numbers ("1234567 ms") and hex-only words ("effaced") out; a real
// short hash with no digit is ~0.1% of them, and still clickable in a full one.
const HASH_RE = /(?<![\w-])[0-9a-f]{7,40}(?![\w-])/gi;
const isHash = (s) => /\d/.test(s) && /[a-f]/i.test(s);

// IPv4 with an optional port. Not inside a longer dotted run (versions).
const IPV4_RE = /(?<![\w.])(\d{1,3}(?:\.\d{1,3}){3})(?::\d{1,5})?(?!\w|\.\d)/g;
const isIpv4 = (s) => s.split(".").every((o) => +o <= 255 && !(o.length > 1 && o[0] === "0"));

// IPv6: colon-separated hex groups, validated after the match — a time
// (12:34:56) or a MAC (six groups, no "::") has the same shape.
const IPV6_RE = /(?<![\w:.])(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}(?![\w:])/gi;
function isIpv6(s) {
  if (!/[0-9a-f]/i.test(s) || s.includes(":::")) return false;
  const halves = s.split("::");
  if (halves.length > 2) return false;
  // A lone colon at either end is only legal as half of "::".
  if ((s.startsWith(":") && !s.startsWith("::")) || (s.endsWith(":") && !s.endsWith("::"))) return false;
  const groups = s.split(":").filter(Boolean).length;
  return halves.length === 2 ? groups <= 7 : groups === 8;
}

/// Every target in one line of terminal text, in text order:
/// [{ kind, start, end, text, …}] with [start, end) indexing `text` and
/// `text` the string an action uses — the URL, the path as printed (with its
/// :line:col), the hash, the address. Paths also carry `path`, `line`, `col`
/// as pathDetect.js reports them.
///
/// `osc` lists the line's OSC 8 hyperlinks as [{ start, end, uri }] over the
/// same indices: the cells are the label's place, the uri what it acts on.
/// Where matches overlap the stronger kind wins — OSC 8, then a printed URL,
/// a path, an address, a hash — so a hash inside a URL is the URL's.
export function matchLine(text, osc = []) {
  if (!text) return [];
  const found = [];
  for (const o of osc) found.push({ kind: "url", start: o.start, end: o.end, text: o.uri });
  for (const u of detectUrls(text)) found.push({ kind: "url", start: u.start, end: u.end, text: u.url });
  for (const p of detectPaths(text)) {
    found.push({ kind: "path", start: p.start, end: p.end, text: text.slice(p.start, p.end),
      path: p.path, line: p.line, col: p.col });
  }
  scan(text, IPV4_RE, (m) => isIpv4(m[1]), "ip", found);
  scan(text, IPV6_RE, (m) => isIpv6(m[0]), "ip", found);
  scan(text, HASH_RE, (m) => isHash(m[0]), "hash", found);

  // `found` is already in priority order; keep each match nothing earlier claims.
  const kept = [];
  for (const t of found) {
    if (!kept.some((k) => t.start < k.end && t.end > k.start)) kept.push(t);
  }
  return kept.sort((a, b) => a.start - b.start);
}

function scan(text, re, ok, kind, out) {
  re.lastIndex = 0;
  for (let m; (m = re.exec(text)); ) {
    if (ok(m)) out.push({ kind, start: m.index, end: m.index + m[0].length, text: m[0] });
  }
}

/// `n` labels, shortest first and prefix-free (no label begins another, so
/// typing one is never ambiguous). Up to the alphabet's length they're single
/// letters. Past it, as many letters as possible stay single and the rest
/// lead two-letter labels: s singles leave (k − s)·k doubles, so s is the
/// largest with s + (k − s)·k ≥ n. Capped at k² — two letters' worth.
export function makeLabels(n, alphabet = ALPHABET) {
  const k = alphabet.length;
  n = Math.min(Math.max(0, n), k * k);
  if (n <= k) return [...alphabet.slice(0, n)];
  const singles = Math.floor((k * k - n) / (k - 1));
  const out = [...alphabet.slice(0, singles)];
  for (let i = singles; i < k && out.length < n; i++) {
    for (let j = 0; j < k && out.length < n; j++) out.push(alphabet[i] + alphabet[j]);
  }
  return out;
}

/// Label `targets`, in the order given (the caller puts the ones it wants on
/// the short, home-row labels first). The same thing printed twice — one
/// hash in a log and its graph — is one target with one label, shown at both
/// places. Targets past the label cap are dropped.
export function labelTargets(targets) {
  const keyOf = (t) => `${t.kind}\u0000${t.text}`;
  const distinct = [...new Set(targets.map(keyOf))];
  const labels = makeLabels(distinct.length);
  const byKey = new Map(distinct.slice(0, labels.length).map((key, i) => [key, labels[i]]));
  return targets.filter((t) => byKey.has(keyOf(t))).map((t) => ({ ...t, label: byKey.get(keyOf(t)) }));
}

/// One keydown while the labels are up. `typed` is what has been typed so
/// far; returns the next state:
///   { state: "pending", typed }               keep going (a prefix, a
///                                              Backspace, a key that leads
///                                              nowhere, a bare modifier)
///   { state: "done", typed, label, shift }    `label` was completed; shift
///                                              is ⇧ on that last key (copy)
///   { state: "cancel", typed }                Esc, or any ⌘/⌃/⌥ chord —
///                                              the user has moved on
const MODIFIERS = new Set(["Shift", "Meta", "Control", "Alt", "AltGraph", "CapsLock", "Fn"]);

export function hintKey(typed, e, labels) {
  const key = e.key ?? "";
  // A modifier going down is the start of a chord, not one: ⌘ arrives before
  // the J of ⌘⇧J, and ⇧ before the shifted last letter.
  if (MODIFIERS.has(key)) return { state: "pending", typed };
  if (key === "Escape" || e.metaKey || e.ctrlKey || e.altKey) return { state: "cancel", typed };
  if (key === "Backspace") return { state: "pending", typed: typed.slice(0, -1) };
  if (key.length !== 1) return { state: "pending", typed };
  const next = typed + key.toLowerCase();
  if (labels.includes(next)) return { state: "done", typed: next, label: next, shift: !!e.shiftKey };
  if (labels.some((l) => l.startsWith(next))) return { state: "pending", typed: next };
  return { state: "pending", typed };
}

/// What picking `target` does: the mode the labels were raised in ("open",
/// "copy", "paste"), ⇧ on the last key meaning copy. Opening is for what can
/// be opened — an http(s) URL (links.js won't hand any other scheme to the
/// OS) or a file — so a hash or an address, or an ssh:// link, is copied.
export function actionFor(target, mode, shift) {
  if (shift || mode === "copy") return "copy";
  if (mode === "paste") return "paste";
  if (target.kind === "path") return "open";
  if (target.kind === "url" && /^https?:\/\//i.test(target.text)) return "open";
  return "copy";
}
