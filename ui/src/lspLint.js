// Diagnostics through @codemirror/lint: the pure half of what lspUi.js wires
// into the editor. Lint owns the drawing — squiggles, a marker per line in
// the gutter, the hover tooltip, the ⌘⇧M "Problems" panel — and maps every
// range through later edits itself, which is what let the hand-rolled
// decoration field and gutter-dot overlay go. This module is what goes into
// the state, how it is read back out (header counts, the diagnostics under
// the caret for ⌘.), and the three keys. No DOM: everything here works on an
// EditorState, or on a view-shaped object with state/dispatch, which is how
// ui/test/lspLint.test.js drives it under bun.
import {
  keymap, Prec, linter, lintGutter, lintKeymap, setDiagnostics,
  setDiagnosticsEffect, forEachDiagnostic, nextDiagnostic, previousDiagnostic,
  openLintPanel, closeLintPanel,
} from "../vendor/codemirror/codemirror.js";
import { toLintDiagnostics } from "./lspMap.js";

/// The transaction spec that replaces the state's diagnostics with a fresh
/// publishDiagnostics, mapped against the state's own document.
export function publishDiagnostics(state, lspDiagnostics) {
  return setDiagnostics(state, toLintDiagnostics(lspDiagnostics, state.doc));
}

/// Every diagnostic in the state, in document order — the objects
/// toLintDiagnostics made (with `raw`), not copies. For the header counts.
export function currentDiagnostics(state) {
  const out = [];
  forEachDiagnostic(state, (d) => out.push(d));
  return out;
}

/// The diagnostics overlapping [from, to], both ends inclusive — a caret
/// resting at either edge of a squiggle is "on" it. Positions are lint's
/// mapped ones, so this stays right after edits the server hasn't seen yet.
export function diagnosticsAt(state, from, to = from) {
  const out = [];
  forEachDiagnostic(state, (d, dFrom, dTo) => {
    if (dFrom <= to && dTo >= from) out.push(d);
  });
  return out;
}

/// Whether any of an update's transactions carried a publish — the moment
/// the header counts need repainting.
export function diagnosticsChanged(transactions) {
  return transactions.some((tr) => tr.effects.some((e) => e.is(setDiagnosticsEffect)));
}

/// ⌘⇧M. Lint's own binding only opens the panel (and focuses its list); a
/// key whose job is the Problems list should also put it away. Closing hands
/// focus back to the editor, since the list had it.
export function toggleLintPanel(view) {
  if (closeLintPanel(view)) {
    view.focus();
    return true;
  }
  return openLintPanel(view);
}

/// The keys every editor has for this. Listed ahead of lintKeymap so these
/// win where the two overlap (⌘⇧M toggles here, opens there).
export const lintKeys = [
  { key: "F8", run: nextDiagnostic },
  { key: "Shift-F8", run: previousDiagnostic },
  { key: "Mod-Shift-m", run: toggleLintPanel, preventDefault: true },
];

/// The lint extensions for a file's state.
export function lintExtensions() {
  return [
    // No lint source — diagnostics are pushed by the server, not computed
    // here — but this installs lint's state, tooltip and base theme up front,
    // so F8 and ⌘⇧M work before the first publish arrives.
    linter(null),
    // High precedence puts the marker column left of the line numbers,
    // where the old dots were, rather than between the fold gutter and the
    // text.
    Prec.high(lintGutter()),
    keymap.of([...lintKeys, ...lintKeymap]),
  ];
}
