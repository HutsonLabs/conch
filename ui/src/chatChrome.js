// Open/closed memory for the two docked chat-chrome widgets — the todo strip
// (todoStrip.js) and the turn rail (turnRail.js).
//
// Both widgets are off by default and neither is even offered until its
// conversation is long enough to need it (thresholds live in their own
// modules). What is remembered here is only the second decision: once the
// affordance exists and the user has opened it, it stays open for the rest of
// the session — otherwise every re-attach, resume or tab switch would close a
// panel the user deliberately docked, which is exactly the bug focusFold's
// chatFolds was added to fix.
//
// So this is chatFolds' shape one level up: uistate's "chatChrome", keyed
// conversation-key → part → true, session-scoped (claude.js wipes it at
// launch, so a restart starts uncluttered). Absence means closed, which is why
// closing deletes rather than storing `false`.
//
// No cap, unlike FOLD_CAP: the keys here are conversation keys, of which a
// session has a handful, not turn uuids, of which it has hundreds.
import { getUiState, saveUiState } from "./uistate.js";

/// The widget states this store holds. "todo" is the strip being docked at
/// all; "todoOpen" is that strip showing the full checklist rather than just
/// its in-progress line; "rail" is the turn rail being shown; "ctx" is the
/// shared context bar (#9) being pinned open — which is only ever the user
/// asking for it, since the bar shows itself unasked when something has
/// diverged and hides itself again when it hasn't. Separate flags rather than
/// one tri-state because they are independent gestures.
export const CHROME_PARTS = ["todo", "todoOpen", "rail", "ctx"];

/// Is `part` open for `convKey`? Tolerates a missing or corrupt store, and a
/// missing key — a conversation with no key yet simply gets the default.
export function chromeOpen(store, convKey, part) {
  const conv = (store ?? {})[convKey];
  return !!(conv && typeof conv === "object" && conv[part]);
}

/// The store with one part's state recorded. Pure: returns a new object, never
/// mutates the input, and returns the input untouched when there is no key to
/// file it under (same rule as withFoldExpanded — forgetting one toggle is
/// recoverable, restoring the wrong conversation's chrome is not).
export function withChromeOpen(store, convKey, part, open) {
  if (!convKey || !part) return store ?? {};
  const conv = { ...((store ?? {})[convKey] ?? {}) };
  if (open) conv[part] = true;
  else delete conv[part];
  const next = { ...(store ?? {}) };
  if (Object.keys(conv).length) next[convKey] = conv;
  else delete next[convKey];
  return next;
}

/// Drop every remembered widget state (launch, so a restart is uncluttered).
export function clearChromeState() {
  saveUiState({ chatChrome: {} });
}

/// Read/write one conversation's widget state through uistate.
export const isChromeOpen = (conv, part) => chromeOpen(getUiState().chatChrome, conv?.key, part);

export function setChromeOpen(conv, part, open) {
  saveUiState({ chatChrome: withChromeOpen(getUiState().chatChrome, conv?.key, part, open) });
}
