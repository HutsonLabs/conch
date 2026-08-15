// Selection → chat handoffs (#6). Three ways to get what you are looking at
// into the composer without retyping it: the editor's selection as a line-range
// @-mention, a terminal selection as a quoted block, and the last failed
// command with its output.
//
// Everything here is pure text arithmetic — no DOM, no Tauri — so the formats
// are pinned by ui/test/handoff.test.js rather than by looking at a composer.
// The callers (editor.js, terminals.js, claude.js's "+" menu) supply the
// strings and do the inserting.
//
// --- On the line-range mention syntax ---
// `@path#L12-40` is not invented here: it is exactly what the official VS Code
// extension inserts. Its `claude-code.insertAtMentioned` command builds
//
//   selection empty      → `@${rel}`
//   one line             → `@${rel}#L${line}`
//   several lines        → `@${rel}#L${start}-${end}`
//
// (verified against the shipped bundle in docs/anthropic.claude-code-2.1.232-
// darwin-arm64.vsix, extension/extension.js). Note the asymmetry with the
// *outbound* convention the same bundle teaches the model for markdown links —
// `[file.ts:42-51](src/file.ts#L42-L51)`, with the second `L`. Mentions carry
// one L, links carry two; chatLinks.js parses both on the way back in.

/// 1-based inclusive line span covered by a selection over `text`, or null for
/// an empty selection (the caller then mentions the whole file, as before).
///
/// The end line backs off when the selection stops exactly at a line start:
/// selecting three whole lines by dragging past the third leaves the caret at
/// the head of the fourth, and `#L12-15` would ask Claude to read a line the
/// user never highlighted. (VS Code's own command doesn't do this — it hands
/// `selection.end.line` over as-is — but a mention is a request for context,
/// and one extra line of it read as a bug every time it was seen.)
export function lineSpan(text, from, to) {
  const s = String(text ?? "");
  const a = Math.max(0, Math.min(from | 0, s.length));
  const b = Math.max(0, Math.min(to | 0, s.length));
  if (b <= a) return null;
  const lineAt = (off) => {
    let n = 1;
    for (let i = 0; i < off; i++) if (s[i] === "\n") n++;
    return n;
  };
  return spanFromLines(lineAt(a), lineAt(b), s[b - 1] === "\n");
}

/// The same rule, from line numbers a caller already has. editor.js takes them
/// off CodeMirror's `doc.lineAt`, which is O(log n) — materialising a whole
/// buffer as a string just to count newlines would stall on a big file. Both
/// entry points share this one back-off so they cannot disagree.
export function spanFromLines(startLine, endLine, endsAtLineStart = false) {
  const start = Math.max(1, startLine | 0);
  let end = Math.max(start, endLine | 0);
  if (end > start && endsAtLineStart) end--;
  return { start, end };
}

/// The reference an @-mention carries — a path, plus the line range when one
/// was selected. `rel` is already in the form the rest of the app mentions
/// with (repo-relative under the anchor root, absolute otherwise — dnd.js
/// mentionPath / tree.js mentionForm). Returned WITHOUT the leading "@" so it
/// can go straight to dom.js's mentionInComposer, which owns that.
export function mentionRef(rel, span) {
  const p = String(rel ?? "").trim();
  if (!p || !span) return p;
  const { start, end } = span;
  return end > start ? `${p}#L${start}-${end}` : `${p}#L${start}`;
}

/// The mention exactly as it lands in the composer. This is the form pinned
/// against the extension's own builder (see the header note); mentionRef is
/// the half of it the composer helper prefixes.
export function mentionForRange(rel, span) {
  const ref = mentionRef(rel, span);
  return ref ? `@${ref}` : "";
}

// --- Quoted blocks ---------------------------------------------------------

/// The fence that can safely wrap `text`: three backticks, or one more than the
/// longest backtick run inside it. Terminal output and failing test logs quote
/// code all the time, and a three-backtick fence around a body containing ```
/// ends the block early — the rest of the paste would reach the model as prose.
export function fenceFor(text) {
  let longest = 0;
  for (const m of String(text ?? "").matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  return "`".repeat(Math.max(3, longest + 1));
}

/// Default budget for pasted terminal text. A failing build can print tens of
/// thousands of lines; the composer is not a viewer, and the model pays for
/// every one of them.
export const PASTE_MAX_LINES = 200;
export const PASTE_MAX_CHARS = 8000;

/// Clip `text` to the budget, keeping the head and the tail — the two ends a
/// reader (and a model) needs: what ran, and how it ended. The elision is
/// stated rather than silent, so nobody reasons about output that isn't there.
export function clipOutput(text, { maxLines = PASTE_MAX_LINES, maxChars = PASTE_MAX_CHARS } = {}) {
  let s = String(text ?? "").replace(/\s+$/, "");
  const lines = s.split("\n");
  if (lines.length > maxLines) {
    const head = Math.ceil(maxLines * 0.6);
    const tail = maxLines - head;
    const cut = lines.length - head - tail;
    s = [
      ...lines.slice(0, head),
      `… ${cut} line${cut === 1 ? "" : "s"} omitted …`,
      ...lines.slice(lines.length - tail),
    ].join("\n");
  }
  if (s.length > maxChars) s = s.slice(0, maxChars) + "\n… truncated …";
  return s;
}

/// A fenced block, optionally introduced by a line of prose and tagged with a
/// language. Returns "" for empty content so callers can bail on the result.
export function quotedBlock(text, { header = "", lang = "" } = {}) {
  const body = String(text ?? "").replace(/\s+$/, "");
  if (!body) return "";
  const f = fenceFor(body);
  const block = `${f}${lang}\n${body}\n${f}`;
  return header ? `${header}\n${block}` : block;
}

/// A terminal selection, framed so the model knows what it is looking at.
export function terminalSelectionBlock(text) {
  return quotedBlock(clipOutput(text), { header: "From the terminal:" });
}

/// The last failed command and its output as one console block. `command` is
/// the prompt line(s) as they appear on screen, `output` everything the command
/// printed. Returns "" when there is no command text to show — a block that
/// says only "exit 1" tells the model nothing it can act on.
///
/// The prompt line goes in VERBATIM, decorations and all. Stripping a sigil is
/// easy for `$ npm test` and a lie for `➜  repo git:(main) ✗ npm test`, where
/// what precedes the command is genuine context (which repo, which branch,
/// dirty tree) — and where the naive strip leaves "repo git:(main) ✗ npm test"
/// reading as though `repo` were the command. A console block is a transcript;
/// transcripts keep their prompts.
export function failedCommandBlock({ command = "", output = "", exit = null } = {}) {
  const cmd = String(command ?? "").replace(/\s+$/, "");
  if (!cmd.trim()) return "";
  const out = clipOutput(output);
  const code = Number.isInteger(exit) ? ` (exit ${exit})` : "";
  return quotedBlock(out ? `${cmd}\n${out}` : cmd, {
    header: `This command failed${code}:`,
    lang: "console",
  });
}

// --- Composer insertion ----------------------------------------------------

/// How a multi-line block joins whatever is already in the composer: a blank
/// line between the draft and the block, and a trailing newline so the caret
/// lands under it ready to type. An @-mention does NOT come through here — it
/// is a word, and mentionInComposer's single space is right for it.
export function joinComposer(existing, addition) {
  const draft = String(existing ?? "").replace(/\s+$/, "");
  const add = String(addition ?? "").trim();
  if (!add) return draft;
  return (draft ? draft + "\n\n" : "") + add + "\n";
}
