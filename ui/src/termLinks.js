// File-path links in the terminal. WebLinksAddon (links.js) covers http(s);
// this provider covers what compilers and test runners actually print —
// `src/main.rs:42:5`, stack frames, tracebacks — and ⌘-clicking one opens the
// file in the editor pane at that line. Plain click stays inert so selection
// (and everything else a terminal click means) keeps working.
//
// Verification-before-underline: xterm asks a link provider for links only for
// the line under the pointer, so the async gap before the callback is where
// existence is checked — a candidate that doesn't stat never becomes a link
// and never underlines. Relative candidates resolve against the shell's cwd
// (session_info, same probe the titlebar polls) falling back to the anchor
// root, and the stat is fs_list on the parent directory with the workspace's
// conn — so SSH workspaces resolve on the remote filesystem. Both probes are
// cached briefly; nothing here runs during rendering, only under the pointer.
//
// File links never leave the app: activation goes to openInEditor, not the
// opener plugin — links.js's http(s)-only rule for external opens stands.
import { invoke } from "./tauri.js";
import { activePath, activeConn, connKey } from "./anchors.js";
import { openInEditor } from "./editor.js";
import { detectPaths, normalizePath, homeOf } from "./pathDetect.js";

const CWD_TTL_MS = 2000; // session_info per tab — the titlebar polls at 3s
const STAT_TTL_MS = 3000; // fs_list per directory

// --- cwd probe ---
// One entry per termId: { t, cwd }. session_info reports null for remote
// shells (no local pid to lsof), so the anchor root is the fallback either way.

const cwdCache = new Map();

async function cwdFor(termId) {
  const hit = cwdCache.get(termId);
  if (hit && Date.now() - hit.t < CWD_TTL_MS) return hit.cwd;
  let cwd = null;
  try {
    [cwd] = await invoke("session_info", { termId });
  } catch {
    // backend not ready; the anchor root carries it
  }
  cwdCache.set(termId, { t: Date.now(), cwd: cwd ?? null });
  return cwd ?? null;
}

// --- existence probe ---
// There is no fs_stat command; fs_list on the parent directory is the
// SSH-aware equivalent, and caching it means ten candidates in one stack
// trace cost one listing. fs_list caps at 500 entries (dirs first), so a file
// past the cap in a huge directory reads as absent — a dead link, not a wrong
// one. Only files link: the editor can't open a directory.

const dirCache = new Map(); // `${connKey}|${dir}` → { t, files: Set | null }

/// Exported as `fileExists` for the chat's path links (chatLinks.js): same
/// question, same answer, and — the reason it isn't a second copy — the same
/// short-lived directory cache, so a transcript naming ten files in one
/// message costs the listings the terminal may already have paid for.
export async function fileExists(absPath, conn) {
  return isFile(absPath, conn);
}

async function isFile(absPath, conn) {
  const cut = absPath.lastIndexOf("/");
  if (cut < 0) return false;
  const dir = cut === 0 ? "/" : absPath.slice(0, cut);
  const name = absPath.slice(cut + 1);
  if (!name) return false;
  const key = `${conn ? connKey(conn) : "local"}|${dir}`;
  let hit = dirCache.get(key);
  if (!hit || Date.now() - hit.t >= STAT_TTL_MS) {
    const res = await invoke("fs_list", { path: dir, conn }).catch(() => null);
    const files = res
      ? new Set(res.entries.filter((e) => !e.isDir).map((e) => e.name))
      : null; // unreadable/absent dir: every child is absent
    hit = { t: Date.now(), files };
    dirCache.set(key, hit);
  }
  return hit.files?.has(name) ?? false;
}

/// Resolve one detected candidate to an absolute path, or null when it can't
/// be anchored (a `~/…` with no recognizable home, a relative path with no
/// cwd and no anchor). Relative paths try the shell's cwd first, then the
/// anchor root — `src/main.rs` in rustc output is repo-rooted even when the
/// user cd'd since.
async function resolveBases(path, termId) {
  if (path.startsWith("/")) return [path];
  const cwd = await cwdFor(termId);
  const root = activePath();
  if (path.startsWith("~/") || path === "~") {
    const home = homeOf(cwd) ?? homeOf(root);
    return home ? [normalizePath(home + path.slice(1))] : [];
  }
  const bases = [...new Set([cwd, root].filter(Boolean))];
  return bases.map((b) => normalizePath(`${b}/${path}`));
}

/// Rebuild the logical (unwrap-joined) line containing buffer row `y`
/// (1-based), with a per-character map back to buffer cells so match indices
/// convert to link ranges. Empty cells read as spaces to keep string offsets
/// aligned with columns; a wide char contributes its one glyph at its left
/// cell and skips the zero-width right half.
function logicalLine(term, y) {
  const buf = term.buffer.active;
  let first = y - 1;
  while (first > 0 && buf.getLine(first)?.isWrapped) first--;
  let text = "";
  const map = []; // string index → { x, y } (0-based cell coords)
  let row = first;
  for (;;) {
    const line = buf.getLine(row);
    if (!line) break;
    for (let x = 0; x < line.length; x++) {
      const cell = line.getCell(x);
      if (!cell) break;
      if (cell.getWidth() === 0) continue;
      for (const ch of cell.getChars() || " ") {
        text += ch;
        map.push({ x, y: row });
      }
    }
    if (!buf.getLine(row + 1)?.isWrapped) break;
    row++;
  }
  return { text, map };
}

/// Register the file-path link provider on `term`. `termId` names the tab's
/// backend session for the cwd probe. Returns the registration's dispose.
export function attachPathLinks(term, termId) {
  return term.registerLinkProvider({
    provideLinks(y, callback) {
      const { text, map } = logicalLine(term, y);
      const candidates = detectPaths(text);
      if (!candidates.length) return callback(undefined);

      // Verify concurrently; the callback fires once with the survivors. If
      // the buffer scrolled meanwhile xterm has already dropped this request.
      Promise.all(
        candidates.map(async (c) => {
          const conn = activeConn();
          for (const abs of await resolveBases(c.path, termId)) {
            if (await isFile(abs, conn)) return { c, abs, conn };
          }
          return null;
        }),
      )
        .then((hits) => {
          const links = hits.filter(Boolean).map(({ c, abs }) => ({
            text: text.slice(c.start, c.end),
            range: {
              // ILink ranges are 1-based and end-inclusive.
              start: { x: map[c.start].x + 1, y: map[c.start].y + 1 },
              end: { x: map[c.end - 1].x + 1, y: map[c.end - 1].y + 1 },
            },
            decorations: { pointerCursor: true, underline: true },
            activate(ev) {
              // ⌘ only: a bare click in a terminal is selection/focus, and
              // must stay that way.
              if (!ev.metaKey) return;
              window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
              openInEditor(
                abs,
                undefined,
                c.line != null ? { line: c.line, col: c.col ?? 1 } : undefined,
              );
            },
          }));
          callback(links.length ? links : undefined);
        })
        .catch(() => callback(undefined));
    },
  });
}
