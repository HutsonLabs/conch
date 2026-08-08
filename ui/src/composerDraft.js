// Per-conversation composer drafts (pure logic; claude.js owns the textarea).
//
// Every chat tab shares one #chat-input, so switching conversations used to
// lose in-progress text. Instead the text is stashed on the conversation being
// left (conv.draft) and restored when it comes back on screen — and mirrored
// into uistate.js under "chatDrafts" so a restart restores it too.
//
// conv.draft is shared with ↑/↓ prompt-history browsing (claude.js
// historyNav): while browsing (histIdx !== -1) the composer shows a history
// entry and conv.draft already holds the pre-browse draft. Stashing in that
// state must keep the *draft*, not the recalled entry — the entry is still one
// ↑ away — and leave browse mode so the restore shows the user's own text.

/// Stash the composer's current text on the conversation being switched away
/// from. Returns the draft that should be persisted for conv.key.
export function stashDraft(conv, text) {
  if (conv.histIdx !== -1) {
    conv.histIdx = -1; // leave browse mode; conv.draft holds the pre-browse text
  } else {
    conv.draft = text;
  }
  return conv.draft;
}

/// The text to put back in the composer when `conv` comes on screen.
export function restoreDraft(conv) {
  return conv.draft ?? "";
}

/// The persisted drafts map with `key` set to `text` — empty drafts are
/// dropped rather than stored, so the map only ever holds real leftovers.
/// Pure: returns a new object, never mutates the input.
export function withDraft(drafts, key, text) {
  const next = { ...(drafts ?? {}) };
  if (text) next[key] = text;
  else delete next[key];
  return next;
}

/// A conversation's draft from the persisted map (restart restore path).
export function savedDraft(drafts, key) {
  const v = (drafts ?? {})[key];
  return typeof v === "string" ? v : "";
}
