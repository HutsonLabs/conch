// The OSC sequences a program uses to say something about itself to the tab
// it runs in — pure parsing only; terminals.js registers the handlers and
// paints the result on the tab strip. Nothing here reaches outside the app:
// no OS banner, no dock badge (noFleetNotify.test.js).
//
//   OSC 9;4;<st>[;<pct>]   ConEmu progress (curl, winget, cargo, Claude Code)
//   OSC 9;<text>           iTerm2's message
//   OSC 777;notify;<t>;<b> urxvt's message
//   OSC 99;<meta>;<data>   kitty's message, possibly in chunks
//
// A message marks its tab the way a BEL does, until the shell is focused, and
// the last one stays on as the tab's tooltip.

/// The progress report in an OSC 9 payload, or null when the payload isn't
/// one. ConEmu's states: 0 clear, 1 percent, 2 error (percent optional),
/// 3 indeterminate, 4 paused — shown as clear, a paused bar reads as stuck.
/// A payload that starts like a report but isn't a valid one comes back as
/// `{ state: "invalid" }`: ignored by the caller, but never taken for text.
export function parseProgress(data) {
  if (typeof data !== "string" || !/^4(;|$)/.test(data)) return null;
  const invalid = { state: "invalid" };
  const parts = data.split(";").slice(1);
  if (parts.length > 2) return invalid;
  const [st, raw = ""] = parts;
  if (!/^[0-4]$/.test(st ?? "")) return invalid;
  if (st === "0" || st === "4") return { state: "clear" };
  if (st === "3") return { state: "indeterminate" };
  if (raw !== "" && !/^\d+$/.test(raw)) return invalid;
  const pct = raw === "" ? null : Math.min(100, Number(raw));
  if (st === "1") return { state: "value", pct: pct ?? 0 };
  return { state: "error", pct };
}

const RANK = { error: 3, indeterminate: 2, value: 1 };

/// What a tab shows given its shells' progress (null where a shell has none):
/// an error outranks a spinner, a spinner a percent, and of two percents the
/// one furthest behind is what the tab is still waiting on.
export function tabProgress(list) {
  let best = null;
  for (const p of list) {
    if (!p || !RANK[p.state]) continue;
    if (!best || RANK[p.state] > RANK[best.state]) best = p;
    else if (p.state === "value" && best.state === "value" && p.pct < best.pct) best = p;
  }
  return best;
}

// --- Messages ---

/// iTerm2's OSC 9 message, as { title, body }, or null. Not a progress
/// report, and not one of ConEmu's other numbered OSC 9 sub-commands (9;9 is
/// a cwd report, 9;2 a message box, …) — `<n>;…` or a bare `<n>` for n 1–12
/// is ConEmu's, so it never reads as text to show.
export function parseOsc9Message(data) {
  if (typeof data !== "string" || !data) return null;
  if (parseProgress(data) || /^(?:[1-9]|1[0-2])(?:;|$)/.test(data)) return null;
  return { title: "", body: data };
}

/// urxvt's `OSC 777;notify;<title>;<body>` as { title, body }, or null for
/// the other 777 sub-commands and an empty notify. The body is the rest of
/// the payload, semicolons and all.
export function parseOsc777(data) {
  if (typeof data !== "string") return null;
  const [kind, title = "", ...rest] = data.split(";");
  const body = rest.join(";");
  if (kind !== "notify" || (!title && !body)) return null;
  return { title, body };
}

const KITTY_PENDING = 16; // ids mid-message (d=0) held at once
const KITTY_MAX = 4096; // chars kept per title or body

/// kitty's OSC 99: `<k=v:k=v…>;<payload>`. A message may come in chunks under
/// one id (`i=`), every chunk but the last carrying `d=0`; `p=` says whether
/// a chunk is title (the default) or body, and `e=1` that it is base64 UTF-8.
/// Queries (`p=?`), closes, icons and buttons have nothing to show. Stateful,
/// so one per shell: `feed(data)` returns the finished { title, body }, or
/// null while chunks are still arriving (or there was nothing to show).
export function kittyAssembler() {
  const pending = new Map(); // id -> { title, body }, oldest first
  const decode = (s) => {
    const bin = atob(s);
    return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  };
  return {
    pending: () => pending.size,
    feed(data) {
      if (typeof data !== "string") return null;
      const semi = data.indexOf(";");
      if (semi < 0) return null;
      const meta = {};
      for (const kv of data.slice(0, semi).split(":")) {
        const eq = kv.indexOf("=");
        if (eq > 0) meta[kv.slice(0, eq)] = kv.slice(eq + 1);
      }
      const id = meta.i ?? "";
      const kind = meta.p ?? "title";
      let text = data.slice(semi + 1);
      if (kind !== "title" && kind !== "body") {
        if (kind === "close") pending.delete(id);
        return null;
      }
      if (meta.e === "1") {
        try {
          text = decode(text);
        } catch {
          pending.delete(id);
          return null; // a corrupt chunk spoils the message it belongs to
        }
      }
      const msg = pending.get(id) ?? { title: "", body: "" };
      pending.delete(id); // re-inserted below, so the Map stays oldest-first
      msg[kind] = (msg[kind] + text).slice(0, KITTY_MAX);
      if (meta.d === "0") {
        pending.set(id, msg);
        while (pending.size > KITTY_PENDING) pending.delete(pending.keys().next().value);
        return null;
      }
      return msg.title || msg.body ? msg : null;
    },
  };
}

const NOTE_MAX = 300;

/// A message as one line for a tooltip: `title: body`, control characters
/// and runs of whitespace folded to a space, capped in length.
export function messageText(msg) {
  if (!msg) return "";
  const tidy = (s) => String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
  const title = tidy(msg.title);
  const body = tidy(msg.body);
  const line = title && body ? `${title}: ${body}` : title || body;
  return line.length > NOTE_MAX ? `${line.slice(0, NOTE_MAX - 1)}…` : line;
}

// --- Attention ---
// `pane.rang` is the tab's attention dot (tabstrip.js `.rang`): set by a BEL
// or a message, cleared when the shell takes the focus. `pane.note` is the
// last message, kept for the tooltip after the dot is gone.

/// Mark a shell for attention, unless it is the one being typed in, and keep
/// `note` (if any) as its last message. True when anything changed — the
/// strip needs a repaint.
export function markAttention(pane, { focused, note = null, at = Date.now() }) {
  let changed = false;
  if (note) {
    if (note !== pane.note) changed = true;
    pane.note = note;
    pane.noteAt = at;
  }
  if (!focused && !pane.rang) {
    pane.rang = true;
    changed = true;
  }
  return changed;
}

/// The shell took the focus: drop its mark. True when there was one.
export function clearAttention(pane) {
  if (!pane.rang) return false;
  pane.rang = false;
  return true;
}

/// The tooltip note for a tab: the newest message among its shells, or null.
export function tabNote(panes) {
  let best = null;
  for (const p of panes) if (p?.note && (!best || (p.noteAt ?? 0) > (best.noteAt ?? 0))) best = p;
  return best?.note ?? null;
}
