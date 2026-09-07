// The editor→terminal direction, pure. termLinks.js already carries the other
// way (a path in shell output opens in the editor); this is what the editor
// sends *back*: a selection to run, a `cd` to the file's directory, or the
// file's path typed onto the shell's input line. The wiring — which shell,
// the keystrokes, the menu rows — is editorTerminalUi.js; nothing here reads
// the DOM or talks to the backend, so bun can pin the rules.
//
// Three rules the wiring must not bend:
//
// * A multi-line send is ONE paste. Written raw, every \n is an Enter and the
//   shell runs the lines as they arrive — half a heredoc, a `for` with no
//   `done`. Bracketed paste (\e[200~ … \e[201~, DECSET 2004) is the fix every
//   modern line editor honours: the bytes land in the edit buffer as a block,
//   and a single Enter after the closing mark submits it. (VS Code's
//   runSelectedText grew the same wrap in #159153.) The Enter goes OUTSIDE
//   the bracket, the way runCommandInShell sends it — inside, a bracketing
//   shell would keep it as text and the line would sit there unsubmitted.
//
// * Paths are quoted for the shell the way `shlex.quote` does it: bare when
//   nothing in them means anything to a shell, otherwise single-quoted with
//   the one character single quotes cannot hold (') spelled '\''. A bare
//   /Users/dev/app/main.rs reads better than a quoted one, and quoting a path
//   with a space is what separates a `cd` that works from one that doesn't.
//
// * A file is only ever sent to a shell on ITS OWN host. hostPaths.js's rule
//   (a path is only meaningful within one filesystem) applies with more
//   force when the path is about to be *executed*: `cd /srv/app` typed into
//   the wrong machine's shell is not a wrong answer, it is a different
//   directory. terminalForFile returns null rather than the nearest shell.
import { hostKey, normDir, isUnder } from "./hostPaths.js";

const ENTER = "\r"; // the Enter byte runCommandInShell writes after a paste
const BRACKET_OPEN = "\x1b[200~";
const BRACKET_CLOSE = "\x1b[201~";

/// Drop exactly one trailing line break. A selection made by dragging past
/// the end of a line ends in \n and would otherwise send an empty second
/// command; a deliberate blank last line (two breaks) stays.
function dropTrailingNewline(s) {
  return s.replace(/\r\n$|\r$|\n$/, "");
}

/// What "run this" sends: the selection when there is one, else the caret's
/// line (VS Code's runSelectedText rule). One trailing newline is dropped.
/// Empty when there is nothing worth sending — a blank line runs nothing.
export function textToRun(selectionText, currentLineText) {
  const sel = dropTrailingNewline(String(selectionText ?? ""));
  if (sel.trim()) return sel;
  const line = dropTrailingNewline(String(currentLineText ?? ""));
  return line.trim() ? line : "";
}

/// The bytes that put `text` on the shell's input line and submit it.
///
/// Single-line: the text and an Enter. Multi-line with `bracketed` (the
/// receiver has DECSET 2004 on — the caller reads that off the pane, the same
/// bit xterm's own paste() consults): wrapped in the paste marks, Enter after
/// the close. Multi-line WITHOUT it: the marks would arrive as keystrokes, so
/// the fallback is the one xterm makes — every line break becomes an Enter
/// and the lines run one by one. A trailing newline is dropped first either
/// way, so the result always ends in exactly one Enter.
export function wrapForShell(text, { bracketed = true } = {}) {
  const s = dropTrailingNewline(String(text ?? ""));
  if (!s) return "";
  if (!/[\r\n]/.test(s)) return s + ENTER;
  if (bracketed) return BRACKET_OPEN + s + BRACKET_CLOSE + ENTER;
  return s.replace(/\r\n|\r|\n/g, ENTER) + ENTER;
}

/// Characters that never need quoting in a POSIX shell word — the set
/// shlex.quote leaves bare (letters, digits, and @%+=:,./-_), which covers
/// nearly every real path.
const SAFE_WORD = /^[A-Za-z0-9@%+=:,./_-]+$/;

/// `path` as one shell word. Bare when it is already one; otherwise
/// single-quoted, which neutralises everything ($, backticks, globs, ;, "…)
/// except the single quote itself, spelled '\'' (close, escaped quote,
/// reopen). The empty string is '' so it still counts as an argument.
export function shellQuote(path) {
  const s = String(path ?? "");
  if (s && SAFE_WORD.test(s)) return s;
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/// The command that puts a shell in `dir`.
export function cdCommand(dir) {
  return `cd ${shellQuote(dir)}`;
}

/// The directory holding `path`: everything before the last slash, the root
/// for a top-level file, the path itself when it already names a directory
/// (trailing slash). Empty in, empty out.
export function dirOf(path) {
  const s = String(path ?? "");
  if (!s) return "";
  if (s.endsWith("/")) return s.length > 1 ? s.slice(0, -1) : s;
  const i = s.lastIndexOf("/");
  if (i < 0) return "";
  return i === 0 ? "/" : s.slice(0, i);
}

/// How `filePath` is spelled for a shell whose cwd is `termCwd`: relative
/// when the file is inside that directory (`src/main.rs`, or `.` for the
/// directory itself), absolute otherwise — including when the cwd is unknown
/// (no OSC 7 yet) and when the cwd is merely a string prefix (/a/b is not
/// above /a/bc/x; isUnder insists on the slash boundary). Unquoted: the
/// caller quotes, because it is the caller that knows the path is going to a
/// shell rather than, say, a label.
export function pathForTerminal(filePath, termCwd) {
  const file = String(filePath ?? "");
  const cwd = normDir(termCwd);
  if (!cwd || !isUnder(file, cwd)) return file;
  const f = normDir(file);
  if (f === cwd) return ".";
  return f.slice(cwd === "/" ? 1 : cwd.length + 1);
}

/// The shell a file on `fileConn` (null/undefined = local) may be sent to:
/// the focused one on that host if there is one, else the first on that
/// host, else null — never a shell on another machine. `terminals` is
/// [{ termId, conn, focused, … }]; the match is on hostKey, so two
/// descriptors for the same host compare equal and two ports do not.
export function terminalForFile(fileConn, terminals) {
  const want = hostKey(fileConn ?? null);
  const here = (terminals ?? []).filter((t) => hostKey(t.conn ?? null) === want);
  return here.find((t) => t.focused) ?? here[0] ?? null;
}
