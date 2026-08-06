// Pure logic for checkpoints/rewind (protocol notes §5). No DOM, no tauri:
// rewind.js and claude.js act on what these return, and
// ui/test/rewindProto.test.js pins the contract.
//
// Wire shape: client→CLI control_request
//   { subtype: "rewind_files", user_message_id: <user message uuid>, dry_run }
// → { canRewind, error?, filesChanged?, insertions?, deletions?, skippedLinks? }

/// The dry-run preview, reduced to what the confirm card says.
/// Returns { ok, text }: `ok` gates the confirm button (false = only a Close),
/// `text` is the summary line — "N lines will be removed and M added across
/// K files", or the error / nothing-to-rewind state when canRewind is false.
export function rewindSummary(res) {
  if (!res || res.canRewind !== true) {
    return {
      ok: false,
      text: res?.error
        ? `Cannot rewind — ${res.error}`
        : "Nothing to rewind — no tracked file changes after this message.",
    };
  }
  const files = fileList(res).length;
  const del = res.deletions ?? 0;
  const ins = res.insertions ?? 0;
  if (!files && !del && !ins) {
    return { ok: true, text: "No tracked file changes to undo." };
  }
  const n = (k, word) => `${k} ${word}${k === 1 ? "" : "s"}`;
  const links = Array.isArray(res.skippedLinks)
    ? res.skippedLinks.length
    : res.skippedLinks ?? 0;
  let text = `${n(del, "line")} will be removed and ${ins} added across ${n(files, "file")}`;
  if (links) text += ` (${n(links, "symlink")} skipped)`;
  return { ok: true, text };
}

/// filesChanged, normalized to display strings — the wire has shipped both
/// bare paths and objects.
export function fileList(res) {
  if (!Array.isArray(res?.filesChanged)) return [];
  return res.filesChanged.map((f) =>
    typeof f === "string" ? f : f?.path ?? f?.file_path ?? f?.file ?? JSON.stringify(f)
  );
}

/// Short excerpt of a user message, for the "Rewound files to …" sys-line.
export function messageExcerpt(text, max = 48) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max).trimEnd()}…` : s;
}

/// Where fork-and-rewind cuts the replayed transcript: the index of the
/// record whose uuid is the rewind target (that user message is being undone,
/// so display stops just before it), or -1 when the tail cap lost it.
export function truncateIndex(records, uuid) {
  if (!uuid || !Array.isArray(records)) return -1;
  return records.findIndex((r) => r?.uuid === uuid);
}

/// A typed slash command comes back inside the user echo as pseudo-XML —
/// <command-name>/<command-args>, the same wire tags the VS Code extension
/// parses (stream.js renders them; notes §8) — never as the typed text.
/// Reduced here to "<name> <args>" so the pill the composer rendered can still
/// bind its uuid. Returns null for anything that isn't a command echo.
export function parseCommandEcho(text) {
  const name = /<command-name>([\s\S]*?)<\/command-name>/.exec(String(text ?? ""));
  if (!name) return null;
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text);
  return `${name[1].trim()} ${args ? args[1].trim() : ""}`.trim();
}

/// Bind a --replay-user-messages echo to the composer bubble it confirms.
/// `pending` is the conversation's FIFO of rendered-but-unconfirmed user rows
/// ({ el, text }); the echo's text must match exactly — CLI-minted user frames
/// (skill content injections, "[Request interrupted…]") match nothing and must
/// not steal a bubble. A command echo matches through parseCommandEcho instead:
/// the CLI reflects a typed "/review 123" as wire tags, so the comparison is
/// tag-normalized against the typed text (whitespace collapsed — the args come
/// back retrimmed). Matching consumes the entry and every stale one before it;
/// rows that left the DOM (cancelled queue rows, cleared logs) are skipped.
/// Returns the matched element, or null.
export function matchEcho(pending, echoText) {
  const norm = (s) => String(s ?? "").trim();
  const collapse = (s) => norm(s).replace(/\s+/g, " ");
  const cmd = parseCommandEcho(echoText);
  const t = cmd != null ? collapse(cmd) : norm(echoText);
  if (!t) return null;
  for (let i = 0; i < pending.length; i++) {
    const p = pending[i];
    if (p.el?.isConnected === false) continue;
    const hit = cmd != null ? collapse(p.text) === t : norm(p.text) === t;
    if (hit) {
      const el = p.el;
      pending.splice(0, i + 1);
      return el;
    }
  }
  return null;
}
