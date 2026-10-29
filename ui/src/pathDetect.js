// File-path detection for terminal output. Pure text → candidate matcher, no
// DOM and no Tauri, so it unit-tests under bun. The terminal link provider
// (termLinks.js) feeds it one rendered line at a time and then checks each
// candidate against the filesystem — this module only has to be *generous
// enough* to catch what compilers print, and strict enough not to drown the
// stat cache. False positives here cost a cached fs_list; false negatives cost
// a dead link. So: lone numbers, versions and IPs are rejected outright,
// `a/b` in prose is accepted (the existence check arbitrates), and http(s)
// URLs are carved out entirely — links.js already owns those.
//
// Formats covered (tested):
//   rust    -->  src/main.rs:2:5
//   gcc     main.c:12:31: error: …
//   node    at fn (/Users/x/app.js:10:5)
//   python  File "/Users/x/app.py", line 12, in <module>
// plus bare absolute (`/…`), home (`~/…`) and dot-relative (`./x`, `../x`)
// paths, with an optional `:line[:col]` suffix on any of them.

// One path segment. Deliberately no `:` (that's the line-number separator) and
// no quotes/parens/whitespace, so shells' own delimiters end the token.
const SEG = "[\\w.@$+%=-]+";

const TOKEN_RE = new RegExp(
  "(" +
    // Rooted: /abs, ~/x, ./x, ../x — a leading anchor then at least one segment.
    `(?:~|\\.{1,2})?/${SEG}(?:/${SEG})*` +
    // Relative with at least one slash: src/foo.rs
    `|${SEG}(?:/${SEG})+` +
    // Bare filename with a letter-led extension (gcc prints `main.c:12:31`).
    // Letter-led is what keeps versions ("1.2.3") and IPs from qualifying.
    `|${SEG}\\.[A-Za-z][A-Za-z0-9]{0,7}` +
    ")" +
    "(?::(\\d+)(?::(\\d+))?)?",
  "g",
);

// Any scheme URL, not just http(s): a match inside `file:///x` or `ssh://…`
// belongs to the URL, not to us.
const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;

// Python tracebacks carry the line number outside the token: File "x", line N.
const PY_RE = /File "([^"]+)", line (\d+)/g;

/// Ranges [start, end) of every URL in `text`, so path candidates inside them
/// can be skipped.
function urlRanges(text) {
  const out = [];
  URL_RE.lastIndex = 0;
  for (let m; (m = URL_RE.exec(text)); ) out.push([m.index, m.index + m[0].length]);
  return out;
}

/// Every URL in `text`, any scheme, as [{ url, start, end }] — the same
/// scanner that carves URLs out of the path candidates above, trimmed for
/// acting on: trailing sentence punctuation goes, and so does a closing
/// bracket the URL never opened ("(see https://x.io/y)"), while a balanced one
/// stays (wikipedia's "Foo_(bar)"). Hint mode (termHints.js) reads this.
export function detectUrls(text) {
  if (!text || text.length > 4096) return [];
  const out = [];
  URL_RE.lastIndex = 0;
  for (let m; (m = URL_RE.exec(text)); ) {
    const url = trimUrl(m[0]);
    if (url.length > url.indexOf("://") + 3) out.push({ url, start: m.index, end: m.index + url.length });
  }
  return out;
}

const OPENER = { ")": "(", "]": "[", "}": "{", ">": "<" };
const count = (s, c) => s.split(c).length - 1;

function trimUrl(u) {
  for (;;) {
    const last = u[u.length - 1];
    const pair = OPENER[last];
    if (/[.,;:!?'"`]/.test(last) || (pair && count(u, last) > count(u, pair))) u = u.slice(0, -1);
    else return u;
  }
}

const overlaps = (ranges, s, e) => ranges.some(([rs, re]) => s < re && e > rs);

/// Whether `path` is plausible enough to be worth a stat. Pure digits/dots
/// ("3.14", "1.2.3") are numbers, not files.
function plausible(path) {
  if (/^[\d.]+$/.test(path)) return false;
  if (path.length > 512) return false;
  return true;
}

/// Find file-path candidates in one line of terminal text.
/// Returns [{ path, line, col, start, end }] in text order — `path` with any
/// `:line[:col]` suffix stripped (line/col are null when absent), start/end
/// the [start, end) indices of the whole clickable token including the suffix.
/// Existence is NOT checked here; every result is a candidate.
export function detectPaths(text) {
  if (!text || text.length > 4096) return [];
  const urls = urlRanges(text);
  const taken = []; // ranges already claimed (python paths beat the generic token)
  const out = [];

  // Python first: its line number lives outside the token, so the generic
  // matcher would find the path but lose the location.
  PY_RE.lastIndex = 0;
  for (let m; (m = PY_RE.exec(text)); ) {
    const path = m[1];
    if (!plausible(path)) continue;
    const start = m.index + 'File "'.length;
    const end = start + path.length;
    if (overlaps(urls, start, end)) continue;
    taken.push([start, end]);
    out.push({ path, line: parseInt(m[2], 10), col: null, start, end });
  }

  TOKEN_RE.lastIndex = 0;
  for (let m; (m = TOKEN_RE.exec(text)); ) {
    let path = m[1];
    const start = m.index;
    let end = start + m[0].length;
    // Sentence-final dots aren't part of the name ("see src/foo.rs.").
    if (!m[2]) {
      while (path.endsWith(".")) {
        path = path.slice(0, -1);
        end--;
      }
    }
    if (!path || !plausible(path)) continue;
    if (overlaps(urls, start, end) || overlaps(taken, start, end)) continue;
    out.push({
      path,
      line: m[2] ? parseInt(m[2], 10) : null,
      col: m[3] ? parseInt(m[3], 10) : null,
      start,
      end,
    });
    if (out.length >= 12) break; // a pathological line must not flood the stat cache
  }

  out.sort((a, b) => a.start - b.start);
  return out;
}

/// Collapse `.` and `..` segments of an absolute path ("/a/b/../c" → "/a/c").
/// The backend stats whatever string it's given; a cwd-joined "./src/x" needs
/// this to hit the fs_list cache under one canonical key.
export function normalizePath(p) {
  const parts = [];
  for (const seg of p.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return "/" + parts.join("/");
}

/// The home directory implied by an absolute path, or null. There's no
/// backend tilde-expansion command, but every cwd/anchor this app sees is
/// home-rooted in practice ("/Users/x/…" locally, "/home/x/…" or "/root/…"
/// over SSH) — enough to resolve a printed `~/…`.
export function homeOf(p) {
  if (!p) return null;
  const m = /^\/(?:Users|home)\/[^/]+/.exec(p);
  if (m) return m[0];
  if (p === "/root" || p.startsWith("/root/")) return "/root";
  return null;
}
