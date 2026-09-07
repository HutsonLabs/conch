// AI inline completion in the editor: a dim, italic suggestion after the
// caret, from the user's own `claude` CLI (complete.rs), accepted with Tab.
//
// The thin half. ghostText.js owns the prompt, the cleaning, the cache and
// the state machine; this file is what CodeMirror sees: one StateField
// carrying the machine's state and the offset it belongs to, a widget
// decoration drawn from it, three keys, and the timer automatic mode runs
// on. Nothing here decides *whether* an answer may show — settle() in the
// pure module does, by request id — so an answer that arrives after the
// caret has moved on (or after the tab switched: every file has its own
// EditorState, and the new one's field is idle) changes nothing.
//
// Keys, at Prec.highest so they win over indentWithTab and the snippet
// field keymap — and each falls through (returns false) when there is
// nothing showing, so Tab still indents and Escape still closes the find
// panel:
//
//   ⌥\    ask for a suggestion (VS Code's "Trigger Inline Suggestion");
//         at a spot already asked at, the cache answers at once
//   Tab   accept — insert the text, caret after it
//   Esc   dismiss — and kill the request if one is in flight
//
// Any other edit dismisses; a caret move dismisses; typing the suggestion's
// own first characters trims it instead, so it keeps up with a user who is
// already writing what it proposed.
//
// It never fights the completion popup: while that is open the ghost is
// not drawn and Tab / Esc leave it alone (the popup has its own Escape).
//
// Modes (editorGhostText): "manual" answers ⌥\ only; "auto" also asks on
// its own, 600 ms after typing stops, when the caret sits at the end of a
// non-empty line — one request in flight at a time, the previous one
// killed; "off" does nothing at all. While a request runs a "…" sits in
// the slot, so the second or three a CLI launch takes is visibly *waiting*
// rather than silence (Nielsen's one-second rule).
import {
  Decoration, WidgetType, StateField, StateEffect, EditorView, ViewPlugin, keymap, Prec,
  completionStatus,
} from "../vendor/codemirror/codemirror.js";
import { invoke } from "./tauri.js";
import { toast } from "./toast.js";
import {
  buildPrompt, cleanCompletion, cacheKey, createCache,
  idle, begin, settle, fail, dismiss, edit, moved, accept, autoEligible,
} from "./ghostText.js";

/// How long a CLI launch may take before the marker is a lie. complete.rs
/// clamps whatever it is handed; keep the two in step.
export const TIMEOUT_MS = 12_000;
/// Automatic mode's idle wait after the last keystroke.
export const AUTO_DELAY_MS = 600;

/// Replace the field wholesale: { st, pos }.
const setGhost = StateEffect.define();

class GhostWidget extends WidgetType {
  constructor(text, pending) {
    super();
    this.text = text;
    this.pending = pending;
  }
  eq(other) { return other.text === this.text && other.pending === this.pending; }
  toDOM() {
    const span = document.createElement("span");
    span.className = this.pending ? "cm-ghost-text cm-ghost-pending" : "cm-ghost-text";
    span.textContent = this.pending ? "…" : this.text;
    // Not typed yet, so not content: a screen reader shouldn't read it as
    // if it were.
    span.setAttribute("aria-hidden", "true");
    return span;
  }
  ignoreEvent() { return true; }
}

/// The inserted text when `tr` is exactly one plain insertion at `pos`,
/// null for anything else (a deletion, a replacement, a multi-caret edit).
function insertedAt(tr, pos) {
  let count = 0;
  let typed = null;
  tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    count++;
    if (fromA === pos && toA === pos) typed = inserted.toString();
  });
  return count === 1 ? typed : null;
}

/// `doc()` → the buffer's { root, path, ext } (editor.js docCtx), null when
/// none; `mode()` → the editorGhostText setting. Returns { extensions }.
export function createGhostText({ doc, mode }) {
  const cache = createCache();
  let seq = 0;          // request ids, monotonically increasing
  let inflight = null;  // the id whose child is (maybe) still running
  let autoTimer = null;
  let warnedMissing = false;

  const field = StateField.define({
    create: () => ({ st: idle(), pos: 0 }),
    update(value, tr) {
      for (const e of tr.effects) if (e.is(setGhost)) return e.value;
      if (tr.docChanged) {
        const typed = insertedAt(tr, value.pos);
        const st = edit(value.st, typed);
        return { st, pos: st.kind === "shown" ? value.pos + typed.length : tr.state.selection.main.head };
      }
      if (tr.selection) {
        const main = tr.state.selection.main;
        if (main.empty && main.head === value.pos) return value; // a click on the same spot
        return { st: moved(value.st), pos: main.head };
      }
      return value;
    },
  });

  function decorations(state) {
    const { st, pos } = state.field(field);
    if (completionStatus(state) === "active") return Decoration.none;
    if (st.kind !== "shown" && st.kind !== "pending") return Decoration.none;
    const widget = new GhostWidget(st.kind === "shown" ? st.text : "", st.kind === "pending");
    return Decoration.set(Decoration.widget({ widget, side: 1 }).range(Math.min(pos, state.doc.length)));
  }

  // A plugin rather than `provide`: the popup's open/closed state is a field
  // this file can't name as a dependency, so the set is recomputed on every
  // update. It is one widget at most; that is cheap.
  const draw = ViewPlugin.define((view) => ({
    decorations: decorations(view.state),
    update(u) { this.decorations = decorations(u.state); },
  }), { decorations: (v) => v.decorations });

  /// Apply a pure transition to the live state; dispatch only if it moved.
  function transition(view, fn) {
    const cur = view.state.field(field, false);
    if (!cur) return; // a state without the field — a preview, not a buffer
    const next = fn(cur.st);
    if (next !== cur.st) view.dispatch({ effects: setGhost.of({ st: next, pos: cur.pos }) });
  }

  function cancelInflight() {
    if (inflight == null) return;
    invoke("claude_complete_cancel", { id: inflight }).catch(() => {});
    inflight = null;
  }

  /// The prompt's name for the file: anchor-relative when it lives in the
  /// anchor (so `src/` vs `test/` is context), the bare name otherwise —
  /// the home directory is nobody's business.
  function fileLabel(info) {
    if (!info?.path) return null;
    const { root, path } = info;
    return root && path.startsWith(root + "/") ? path.slice(root.length + 1) : path.split("/").pop();
  }

  function report(err, explicit) {
    const msg = String(err);
    if (msg === "claude-missing") {
      if (!warnedMissing) toast("Inline completion needs the claude CLI", "err");
      warnedMissing = true;
    } else if (msg === "cancelled") {
      // Ours: the caret moved, or a newer request took over.
    } else if (msg === "timeout") {
      if (explicit) toast("Inline completion timed out");
    } else if (explicit) {
      toast(`Inline completion: ${msg}`, "err");
    }
  }

  async function request(view, { explicit }) {
    if (view.state.readOnly || mode() === "off") return;
    const sel = view.state.selection.main;
    if (!sel.empty) return;
    const pos = sel.head;
    const before = view.state.doc.sliceString(0, pos);
    const after = view.state.doc.sliceString(pos);
    cancelInflight();
    const key = cacheKey(before, after);
    const hit = cache.get(key);
    if (hit) {
      view.dispatch({ effects: setGhost.of({ st: { kind: "shown", text: hit }, pos }) });
      return;
    }
    const id = ++seq;
    inflight = id;
    view.dispatch({ effects: setGhost.of({ st: begin(idle(), id), pos }) });
    const info = doc();
    const prompt = buildPrompt({ path: fileLabel(info), language: info?.ext || null, before, after });
    let text = "";
    try {
      const raw = await invoke("claude_complete", { id, prompt, timeoutMs: TIMEOUT_MS });
      text = cleanCompletion(raw, { before, after });
      if (text) cache.set(key, text);
    } catch (e) {
      report(e, explicit);
      if (inflight === id) inflight = null;
      transition(view, (st) => fail(st, id));
      return;
    }
    if (inflight === id) inflight = null;
    // settle() ignores an id that is no longer the pending one — the caret
    // moved, Esc was pressed, or a newer request superseded this one.
    transition(view, (st) => settle(st, id, text));
  }

  function acceptGhost(view) {
    if (completionStatus(view.state) === "active") return false;
    const cur = view.state.field(field, false);
    const a = cur && accept(cur.st);
    if (!a) return false;
    const end = cur.pos + a.text.length;
    view.dispatch({
      changes: { from: cur.pos, insert: a.text },
      selection: { anchor: end },
      effects: setGhost.of({ st: a.next, pos: end }),
      scrollIntoView: true,
      userEvent: "input.complete",
    });
    return true;
  }

  function dismissGhost(view) {
    if (completionStatus(view.state) === "active") return false;
    const cur = view.state.field(field, false);
    if (!cur || (cur.st.kind !== "shown" && cur.st.kind !== "pending")) return false;
    cancelInflight();
    view.dispatch({ effects: setGhost.of({ st: dismiss(cur.st), pos: cur.pos }) });
    return true;
  }

  function maybeAuto(view) {
    if (!view.hasFocus || view.state.readOnly) return;
    const cur = view.state.field(field, false);
    if (!cur) return;
    const head = view.state.selection.main.head;
    const line = view.state.doc.lineAt(head);
    const col = head - line.from;
    const ok = autoEligible({
      mode: mode(), state: cur.st,
      lineBefore: line.text.slice(0, col), lineAfter: line.text.slice(col),
      popupOpen: completionStatus(view.state) != null,
    });
    if (ok) request(view, { explicit: false });
  }

  const keys = Prec.highest(keymap.of([
    { key: "Alt-\\", run: (v) => { if (mode() === "off") return false; request(v, { explicit: true }); return true; } },
    { key: "Tab", run: acceptGhost },
    { key: "Escape", run: dismissGhost },
  ]));

  const watch = EditorView.updateListener.of((u) => {
    if (!u.docChanged && !u.selectionSet) return;
    clearTimeout(autoTimer);
    // The field has already dropped a pending request the edit or move
    // invalidated; the child behind it is still burning tokens. Kill it.
    const st = u.state.field(field, false)?.st;
    if (st?.kind !== "pending") cancelInflight();
    if (!u.docChanged || mode() !== "auto") return; // a bare caret move asks nothing
    autoTimer = setTimeout(() => maybeAuto(u.view), AUTO_DELAY_MS);
  });

  return {
    extensions: () => [field, draw, keys, watch],
  };
}
