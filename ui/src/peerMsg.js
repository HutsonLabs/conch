// Cross-session peer messages (CLI 2.1.224+, docs/claude-2.1.224-protocol-notes.md §1).
//
// Another Claude session's SendMessage is injected over the recipient's unix
// socket and lands in the transcript as a user-role record whose text is
// wrapped in <cross-session-message ...> tags — it looks like user input but
// nobody typed it here, so the composer never rendered a bubble for it. The
// panel renders these as attributed peer cards instead, live and in replay.
//
// The parsing replicates the CLI's own TUI renderer: an open tag
// `<cross-session-message ...>` at the very start of the text, attributes
// from="..." (the sender's reply address, e.g. uds:/…/cc-socks/123.sock) and
// from-name="..." (a display name the peer claims, unverified), body = the
// text minus the open tag (and its newline) and the trailing close tag.
// Anything not opening with the tag is not a peer message — return null and
// let the normal user-echo rendering have it.

const OPEN_RE = /^<cross-session-message\b([^>]*)>/;

export function parsePeerMessage(text) {
  if (typeof text !== "string") return null;
  const open = OPEN_RE.exec(text);
  if (!open) return null;
  const attrs = open[1] ?? "";
  const from = attrs.match(/\bfrom="([^"]+)"/)?.[1] ?? null;
  const name = attrs.match(/\bfrom-name="([^"]+)"/)?.[1] ?? null;
  const body = text
    .slice(open[0].length)
    .replace(/^\n/, "")
    .replace(/\n?<\/cross-session-message>\s*$/, "")
    .trim();
  return { from, name, label: peerLabel(from, name), body };
}

/// What to call the sender: the claimed name wins (that's what a human reply
/// would address), else the tail of the reply address (a full uds: socket path
/// is plumbing, not a name), else "peer".
function peerLabel(from, name) {
  if (name) return name;
  if (from) {
    // uds:/run/user/1000/cc-socks/4242.sock → 4242.sock is noise; keep the
    // address short but recognizable: scheme plus basename.
    const m = from.match(/^([a-z]+):.*?([^/]+)$/);
    return m ? `${m[1]}:${m[2]}` : from;
  }
  return "peer";
}
