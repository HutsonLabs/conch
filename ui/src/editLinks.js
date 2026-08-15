// Editor → chat back-links (#7, the second half): which message edited the
// file you are looking at.
//
// The forward direction already exists — a tool run records `data-path` and
// stream.js hands it to editor.js's claudeEdited() the moment the write lands
// on disk. What was missing is the return trip: the buffer changes under you
// and there is nothing in the editor that says *who* changed it, let alone
// which turn to go read. So every edit that reaches claudeEdited is also filed
// here, path → the tool run that made it, and the editor header grows a chip
// that jumps back to it.
//
// Why ephemeral, when focusFold's chatFolds and chatChrome persist:
// what is stored here is a DOM element, and an element cannot survive a
// restart. The persisted stores key a *boolean* by an identifier that outlives
// a rebuild (a user-message uuid, a conversation key), so a replay can put the
// state back. There is no such identifier for "the tool call that edited this
// file": a resumed transcript renders tool chips with no file_path at all
// (stream.js renderAssistantHistory), so a persisted path→turn map would come
// back pointing at turns that no longer claim the edit. A link that is
// sometimes right is worse than a chip that is honestly absent — so the index
// lives for the session, and entries drop themselves as soon as the element
// they point at leaves the log (a re-attach, a resume, a rewind).
//
// The index itself is a pure factory (createEditIndex, pinned by
// ui/test/editLinks.test.js); the DOM half is at the bottom.
import { setTurnExpanded } from "./focusFold.js";
import { revealShellRun } from "./shellBlock.js";

/// How many edited files one session remembers. An agent working through a
/// refactor touches dozens; the ones worth a back-link are the recent ones,
/// and the map is walked on eviction, not indexed.
export const EDIT_CAP = 200;

/// Path → last edit, with liveness delegated so the store is testable without
/// a DOM. `isLive(entry)` answers "is this entry's target still on screen";
/// the default asks the element, which is false for a detached (cleared) log.
export function createEditIndex({ cap = EDIT_CAP, isLive } = {}) {
  const live = isLive ?? ((e) => !!e?.el?.isConnected);
  const map = new Map(); // path -> { el, tool, convKey, at }

  return {
    /// File one edit. Re-noting a path replaces its entry and moves it to the
    /// front of the eviction order — the newest edit is the one the chip
    /// should jump to, not the first.
    note(path, entry) {
      const p = String(path ?? "");
      if (!p || !entry) return null;
      map.delete(p);
      map.set(p, entry);
      // Insertion order is oldest-first, so the overflow drops the files
      // touched furthest back in the session.
      for (const k of [...map.keys()].slice(0, Math.max(0, map.size - cap))) map.delete(k);
      return entry;
    },

    /// The live entry for a path, or null. A dead entry is deleted on the way
    /// past rather than left to be re-checked forever: the log it pointed into
    /// is gone and is never coming back.
    get(path) {
      const e = map.get(String(path ?? ""));
      if (!e) return null;
      if (live(e)) return e;
      map.delete(String(path));
      return null;
    },

    /// Drop every dead entry (a log clear). Returns how many were removed, so
    /// a caller can skip a repaint that would change nothing.
    prune() {
      let n = 0;
      for (const [k, e] of map) {
        if (!live(e)) {
          map.delete(k);
          n++;
        }
      }
      return n;
    },

    get size() {
      return map.size;
    },

    clear() {
      map.clear();
    },
  };
}

/// The chip's tooltip. Names the tool when we know it, because "Claude wrote
/// this file" and "Claude edited this file" are different claims and the user
/// can check only one of them against what they see in the buffer.
export function editChipTitle(entry) {
  const tool = String(entry?.tool ?? "").trim();
  const what =
    tool === "Write" ? "Claude wrote this file"
    : tool ? `Claude edited this file (${tool})`
    : "Claude edited this file";
  return `${what} in this session — click to show the message`;
}

// --- DOM -------------------------------------------------------------------

/// The app's one index. Session-scoped: nothing writes it to uistate, and a
/// reload starts empty (see the header).
export const editIndex = createEditIndex();

/// Record an edit as it lands. Called from stream.js next to the existing
/// claudeEdited() hand-off, so there is exactly one place that decides an edit
/// happened — this only files where to find it again.
export function noteChatEdit(path, el, tool, convKey) {
  if (!path || !el) return;
  editIndex.note(path, { el, tool: tool ?? null, convKey: convKey ?? null, at: Date.now() });
  // The editor's chip is painted from the index, and the file may already be
  // open — tell it rather than making it poll.
  window.dispatchEvent(new Event("chat-edits-changed"));
}

/// Scroll the transcript to the message that made an edit and flash it. Opens
/// whatever is folded over it first: a collapsed shell block hides its rows
/// outright, and a collapsed Focus-view turn hides everything but the final
/// answer — scrolling to a `display: none` element lands on nothing, which is
/// the failure mode this whole feature exists to avoid.
export function revealChatEdit(entry) {
  const el = entry?.el;
  if (!el?.isConnected) return false;
  window.dispatchEvent(new CustomEvent("show-panel", { detail: "claude" }));
  revealShellRun(el);
  const turn = el.closest?.(".focus-turn");
  // Passed conv=null / persist=false: this expansion is ours (the user asked
  // to see a message, not to change how their transcript folds), so it must
  // not be written into chatFolds. persistFold already declines a null conv.
  if (turn) setTurnExpanded(null, turn, true, false);
  el.scrollIntoView({ block: "center", behavior: "smooth" });
  el.classList.add("chat-jumped");
  setTimeout(() => el.classList.remove("chat-jumped"), 1200);
  return true;
}
