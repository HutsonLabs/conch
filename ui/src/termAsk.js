// ⌘I in the terminal — "describe it, get the command" — the pure half: the
// prompt, the reading of the answer, and the destructive-command check. No
// DOM, no Tauri: termAskUi.js is the popover over this, and it runs the
// prompt through complete.rs's `claude_complete`, the same headless
// `claude -p` the editor's ghost text uses (ghostText.js). So the auth is
// the user's own CLI's and the app still contains no Anthropic auth code
// (PRODUCT.md); this file only adds a second prompt template.
//
// The guardrail that matters is not here but in the popover: the answer is
// only ever *typed* into the shell's input line, through the paste gate, and
// never followed by a ↩. What this file adds is a second opinion before
// that: detectDestructive reads the command itself, so the warning does not
// depend on the model admitting the command is dangerous.
//
// Nothing here logs: the prompt carries the user's cwd and recent output.

/// How many of the shell's recent commands go in as context, and how much of
/// each one's output. The tail of an output is where the error is, so that's
/// the end kept.
export const MAX_BLOCKS = 3;
export const BLOCK_LINES = 15;
export const BLOCK_CHARS = 1200;

/// A command longer than this is not "a command" any more; the answer is cut
/// (and the popover shows what was kept, so nothing is inserted unseen).
export const MAX_COMMAND_CHARS = 2000;

// ---- Context ---------------------------------------------------------------

/// The last logical lines of an output, read from the bottom up — `prev()`
/// hands over the next line up, or null past the top — so a command that
/// printed fifty thousand lines costs what fifteen do. At most `maxLines`
/// lines within `maxChars` (joined with "\n"; one line longer than that
/// keeps its end), trailing blank lines skipped. `note`: a line the caller
/// will append — room for it is kept within both caps. terminals.js reads
/// xterm rows and tmux's exact copies through this one rule. Returns the
/// lines, and how many lines above them were read and let go (`shifted`);
/// the lines `prev()` was never asked for are the caller's to count.
export function tailLines(prev, { maxLines, maxChars, note = null }) {
  const lineCap = Math.max(1, note != null ? maxLines - 1 : maxLines);
  const charCap = Math.max(1, note != null ? maxChars - note.length - 1 : maxChars);
  const lines = [];
  let chars = -1; // the joined length: one "\n" fewer than lines
  let shifted = 0;
  let line;
  while (lines.length < lineCap && chars < charCap && (line = prev()) != null) {
    if (!lines.length && !line) continue; // a trailing blank line
    lines.unshift(line);
    chars += line.length + 1;
  }
  while (lines.length > 1 && chars > charCap) {
    chars -= lines.shift().length + 1;
    shifted++;
  }
  if (lines.length === 1 && lines[0].length > charCap) lines[0] = lines[0].slice(-charCap);
  return { lines, shifted };
}

/// The last `maxLines` lines of `text`, within `maxChars`, with a marker for
/// what was dropped above. "" stays "". `earlier` is lines already left out
/// before `text` was read (terminals.js reads only the tail rows), counted
/// into the marker.
export function trimOutput(text, { maxLines = BLOCK_LINES, maxChars = BLOCK_CHARS, earlier = 0 } = {}) {
  const s = String(text ?? "").replace(/\s+$/, "");
  if (!s) return "";
  const lines = s.split("\n");
  let kept = lines.slice(-maxLines);
  while (kept.length > 1 && kept.join("\n").length > maxChars) kept.shift();
  let out = kept.join("\n");
  if (out.length > maxChars) out = out.slice(-maxChars); // one enormous line
  const dropped = lines.length - kept.length + earlier;
  return dropped > 0 ? `… (${dropped} earlier line${dropped === 1 ? "" : "s"})\n${out}` : out;
}

/// "/bin/zsh" → "zsh"; "" → "".
export const shellName = (path) => String(path ?? "").split("/").pop() || "";

/// The popover's context chip: "Linux · zsh · ~/srv/api" — the facts the
/// answer was written for, so a wrong guess is visible before Insert.
export function contextChip({ os, distro, shell, cwd }) {
  const sys = distro ? distro.replace(/\s+\d[\d.]*.*$/, "") : String(os ?? "").split(" ")[0];
  return [sys, shellName(shell), cwd].filter(Boolean).join(" · ");
}

// ---- The prompt ------------------------------------------------------------

const INSTRUCTION = [
  "You write shell commands. The user describes what they want done in their terminal;",
  "reply with ONE command for their shell, OS and directory that does it. A pipeline or a",
  "short && chain is fine; a script is not. You run nothing, and the user reads the",
  "command before running it. Reply in exactly this form and nothing else:",
  "<command>the command, exactly as it should be typed</command>",
  "<explain>one plain sentence saying what it does</explain>",
  "If the command deletes, overwrites or force-changes anything (rm, dd, mkfs, git push",
  "--force, git reset --hard, DROP, TRUNCATE, chmod -R, a > redirect onto a file), add:",
  "<dryrun>a variant that changes nothing and only shows what would be affected (ls",
  "instead of rm, --dry-run, -n, SELECT instead of DELETE)</dryrun>",
  "If it can't be done with a command, reply <command></command> and say why in <explain>.",
].join("\n");

/// The environment block. `remote` is the SSH host's label when the anchor
/// is remote — the facts are that host's (complete.rs host_facts), which is
/// what makes a remote anchor a first-class one: GNU find on a Linux box.
function environment({ remote, os, distro, shell, cwd }) {
  const lines = [];
  lines.push(`Host: ${remote ? `${remote} (remote, over SSH)` : "this machine"}`);
  const sys = [distro, os && os !== distro ? `(${os})` : ""].filter(Boolean).join(" ");
  if (sys) lines.push(`OS: ${sys}`);
  if (shell) lines.push(`Shell: ${shellName(shell)} (${shell})`);
  if (cwd) lines.push(`Working directory: ${cwd}`);
  return lines.join("\n");
}

/// One recent command as the model sees it: the line, its exit, the tail of
/// its output.
function block({ command, exit, output, earlier = 0 }) {
  const status = exit == null ? "" : ` (exit ${exit})`;
  const out = trimOutput(output, { earlier });
  return `$ ${command}${status}${out ? `\n${out}` : ""}`;
}

/// The whole prompt. `blocks` are the shell's recent commands, oldest first
/// (only the last MAX_BLOCKS are sent); `turns` are the conversation so far
/// — [{ request, command }] — when this is a Refine, and `request` is then
/// the follow-up.
export function buildAskPrompt({ request, remote = null, os = "", distro = "", shell = "", cwd = "", blocks = [], turns = [] }) {
  const parts = [INSTRUCTION, `Environment:\n${environment({ remote, os, distro, shell, cwd })}`];
  const recent = blocks.filter((b) => b?.command).slice(-MAX_BLOCKS);
  if (recent.length) parts.push(`Recent commands in this shell, oldest first:\n${recent.map(block).join("\n\n")}`);
  if (turns.length) {
    const said = turns.map((t) => `Request: ${t.request}\nYou answered: <command>${t.command}</command>`);
    parts.push(`Earlier in this conversation:\n${said.join("\n")}`);
    parts.push(`Follow-up (answer with the revised command): ${request}`);
  } else {
    parts.push(`Request: ${request}`);
  }
  return parts.join("\n\n");
}

/// The follow-up the Dry run button sends when the answer was destructive
/// and came without a <dryrun> of its own.
export const DRY_RUN_FOLLOW_UP =
  "Give me a dry run of that instead: a command that changes nothing and only shows what it would affect.";

// ---- Reading the answer ----------------------------------------------------

const tag = (raw, name) => {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, "i").exec(raw);
  return m ? m[1] : null;
};

/// One command as it may be typed: no fence, no leading "$ " prompt, no
/// trailing newline (a newline is an Enter in a shell that isn't bracketing
/// the paste, and Insert must never run anything), capped.
export function cleanCommand(text) {
  let s = String(text ?? "").replace(/\r\n?/g, "\n");
  const fence = /```[^\n]*\n([\s\S]*?)\n?```/.exec(s);
  if (fence) s = fence[1];
  s = s.replace(/^\s*`([^`\n]*)`\s*$/, "$1"); // an inline-code wrapper
  s = s.replace(/^\s+|\s+$/g, "");
  s = s.split("\n").map((l, i) => (i === 0 ? l.replace(/^\$\s+/, "") : l)).join("\n");
  return s.length > MAX_COMMAND_CHARS ? s.slice(0, MAX_COMMAND_CHARS) : s;
}

/// The explanation as one line.
const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

/// { command, explain, dryRun } out of the model's reply, or null when there
/// is nothing in it at all. `command` may be "" — the model said it can't —
/// and then `explain` says why. A reply that ignored the tags still yields
/// its fenced block (or its one line) as the command.
export function parseAnswer(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  const cmd = tag(s, "command");
  if (cmd != null) {
    const dry = tag(s, "dryrun");
    return {
      command: cleanCommand(cmd),
      explain: oneLine(tag(s, "explain")),
      dryRun: dry == null ? "" : cleanCommand(dry),
    };
  }
  // No tags. A fenced block is the command and the prose around it is the
  // explanation; failing that, a lone line is the command.
  const fence = /```[^\n]*\n([\s\S]*?)\n?```/.exec(s);
  if (fence) {
    const prose = oneLine(s.replace(fence[0], " "));
    return { command: cleanCommand(fence[1]), explain: prose, dryRun: "" };
  }
  if (!s.includes("\n")) return { command: cleanCommand(s), explain: "", dryRun: "" };
  return { command: "", explain: oneLine(s), dryRun: "" };
}

// ---- Destructive commands --------------------------------------------------
//
// A lexical check, not a shell parser: it is meant to say "look twice" for
// the common ways a one-liner destroys something, and a false positive costs
// one line of yellow text. Quoted strings are blanked before the verbs and
// redirects are read, so `echo "rm -rf /"` and `grep '>' f` are not
// destructive; the SQL check reads the raw text, because the SQL is *in*
// the quotes (`psql -c "DROP TABLE t"`).

/// Quoted spans replaced by same-length filler, so positions survive and
/// nothing inside a quote reads as syntax.
function blankQuotes(s) {
  return s.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, (q) => q[0] + "_".repeat(Math.max(0, q.length - 2)) + q[0]);
}

/// Words that run the next word as the command: `sudo rm`, `xargs -0 rm`.
const WRAPPERS = new Set(["sudo", "doas", "env", "command", "exec", "nohup", "time", "nice", "ionice", "xargs", "builtin"]);

/// Each simple command's words, wrappers and VAR=x prefixes stripped. Split
/// on ; & | && || newlines, parens and $( — the places a new command starts.
function simpleCommands(s) {
  const out = [];
  for (const seg of s.split(/;|&&|\|\||\||&|\n|\$\(|\(|\)|`/)) {
    const words = seg.trim().split(/\s+/).filter(Boolean);
    while (words.length) {
      const w = words[0];
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) { words.shift(); continue; }
      if (WRAPPERS.has(w)) {
        words.shift();
        while (words.length && words[0].startsWith("-")) words.shift(); // its flags
        if (words[0] === "{}") words.shift(); // xargs -I {} rm {}
        continue;
      }
      break;
    }
    if (words.length) out.push(words);
  }
  return out;
}

const has = (args, re) => args.some((a) => re.test(a));
/// A short-flag cluster carrying `ch` (-rf, -fr, -f) or the long form.
const flag = (args, ch, long) => args.some((a) => (a.startsWith("--") ? long && a === `--${long}` : a.startsWith("-") && a.slice(1).includes(ch)));

/// Per verb: the reason it's destructive given its arguments, or null.
const VERBS = {
  rm: () => "deletes files",
  srm: () => "deletes files",
  shred: () => "destroys file contents",
  unlink: () => "deletes a file",
  dd: (a) => (has(a, /^of=/) ? "writes raw blocks (dd of=)" : null),
  wipefs: () => "erases filesystem signatures",
  fdisk: () => "edits a partition table",
  sfdisk: () => "edits a partition table",
  parted: () => "edits a partition table",
  diskutil: (a) => (has(a, /^(erase|zero|secureErase|partition|reformat)/i) ? "erases a disk" : null),
  truncate: () => "truncates files",
  chmod: (a) => (flag(a, "R", "recursive") ? "changes permissions recursively" : null),
  chown: (a) => (flag(a, "R", "recursive") ? "changes ownership recursively" : null),
  find: (a) => (has(a, /^-delete$/) ? "deletes what it finds" : null),
  kubectl: (a) => (a[0] === "delete" ? "deletes cluster resources" : null),
  git(a) {
    const sub = a[0];
    if (sub === "push" && (flag(a, "f", "force") || has(a, /^--force-with-lease/) || has(a, /^\+/))) return "force-pushes, rewriting the remote branch";
    if (sub === "reset" && has(a, /^--hard$/)) return "discards uncommitted changes (reset --hard)";
    if (sub === "clean" && flag(a, "f", "force")) return "deletes untracked files";
    if (sub === "checkout" && a.includes("--")) return "discards changes to files";
    if (sub === "restore" && !flag(a, "S", "staged")) return "discards changes to files";
    if (sub === "branch" && (has(a, /^-D$/) || (flag(a, "d", "delete") && flag(a, "f", "force")))) return "force-deletes a branch";
    if (sub === "stash" && (a[1] === "drop" || a[1] === "clear")) return "drops stashed changes";
    return null;
  },
  docker: (a) => (a.includes("prune") || (["rm", "rmi"].includes(a[0]) && flag(a, "f", "force")) ? "deletes containers, images or volumes" : null),
};

const SQL = [
  [/\bdrop\s+(table|database|schema|index|view|user|role)\b/i, "drops a database object"],
  // TABLE, or the keyword in capitals: `truncate -s 0 f` is the shell's.
  [/\btruncate\s+table\b/i, "empties a table (TRUNCATE)"],
  [/\bTRUNCATE\s+[\w."`]/, "empties a table (TRUNCATE)"],
  [/\bdelete\s+from\s+[\w."`]+(?![\s\S]*\bwhere\b)/i, "deletes every row (DELETE without WHERE)"],
];

/// Output redirects that replace a file: `>` and `>|`, not `>>`, not `>&2`,
/// not onto /dev/null and friends.
function overwrites(s) {
  const out = [];
  const re = /(^|[^>&\d])(\d?)>\|?(?![>&])\s*([^\s;&|()<>]+)/g;
  for (let m; (m = re.exec(s)); ) {
    const target = m[3];
    if (/^\/dev\/(null|stdout|stderr|tty|fd\/\d+)$/.test(target)) continue;
    out.push(target);
  }
  return out;
}

/// Why `command` is destructive — a list of short reasons, empty when it
/// isn't. Each reason once.
export function detectDestructive(command) {
  const raw = String(command ?? "");
  if (!raw.trim()) return [];
  const s = blankQuotes(raw);
  const reasons = [];
  for (const words of simpleCommands(s)) {
    const verb = words[0].split("/").pop(); // /bin/rm
    const rule = /^mkfs(\.|$)/.test(verb) ? () => "formats a filesystem" : Object.hasOwn(VERBS, verb) ? VERBS[verb] : null;
    const why = rule?.(words.slice(1));
    if (why) reasons.push(why);
    // find … -exec rm / -execdir rm, xargs rm (handled by WRAPPERS)
    if (verb === "find") {
      const i = words.findIndex((w) => w === "-exec" || w === "-execdir" || w === "-ok");
      if (i >= 0 && words[i + 1] && /^(\/bin\/)?(rm|shred|unlink)$/.test(words[i + 1])) reasons.push("deletes what it finds");
    }
  }
  for (const target of overwrites(s)) reasons.push(`overwrites ${target}`);
  for (const [re, why] of SQL) if (re.test(raw)) reasons.push(why);
  return [...new Set(reasons)];
}
