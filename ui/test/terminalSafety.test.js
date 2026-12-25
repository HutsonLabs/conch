// Pins the wiring that keeps shells from being ended by accident or on the
// wrong host (terminals.js, anchors.js, mobileUi.js) — review 2026-12-15 #1,
// #2, #9, #10 and the shell cap. Those modules pull in most of the app (and bun
// shares one module registry across files), so this scans the code with the
// comments blanked (support/scan.js), the way topbarNoToast.test.js does; the
// decisions themselves are unit-tested in shellSessions, termKeys and
// shellRestore.
import { test, expect } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { SRC, split } from "./support/scan.js";

const code = (file) => split(readFileSync(join(SRC, file), "utf8")).code;

/// The body of `function name(` in `src`, up to the next top-level `}`.
function body(src, name) {
  const at = src.search(new RegExp(`(?:export )?(?:async )?function ${name}\\(`));
  expect(at).toBeGreaterThanOrEqual(0);
  return src.slice(at, src.indexOf("\n}\n", at));
}

const terms = code("terminals.js");

test("a pane's shell is killed on the pane's own host, never the active project's", () => {
  const b = body(terms, "destroyPane");
  expect(b).toContain("dropShell(pane.id, pane.conn ?? null, pane.holder)");
  expect(b).not.toContain("anchor?.connection");
});

test("the chip's × and the phone's Remove project ask first, and no confirm says nothing is deleted", () => {
  const anchors = code("anchors.js");
  const chip = body(anchors, "renderChip");
  expect(chip).toContain("confirmRemoveAnchor(a.id)");
  expect(chip).not.toMatch(/[^m]removeAnchor\(a\.id\)/);
  expect(body(anchors, "confirmRemoveAnchor")).toContain("confirmDialog(projectRemovePrompt(");
  expect(body(anchors, "forgetServer")).toContain("serverForgetPrompt(");
  const mobile = code("mobileUi.js");
  expect(mobile).toContain("confirmRemoveAnchor(a.id)");
  for (const f of ["anchors.js", "mobileUi.js"]) expect(code(f)).not.toContain("Nothing on the server is deleted");
});

test("closing any tab, the last one too, asks when a command or an agent is running", () => {
  const b = body(terms, "closeTab");
  expect(b).toContain("tabClosePrompt(closeFacts(tab)");
  expect(b).toContain("confirm: settings().termConfirmClose !== false");
  expect(b).toContain("await confirmDialog(ask)");
  // and then it ends, rather than hiding to come back later, on the phone too
  expect(body(terms, "closeTabNow")).toMatch(/if \(tabs\.length < 2\) \{\s*const tab = tabs\[i\];\s*destroyTab\(tab/);
  for (const f of ["closeTab", "closeTabNow"]) expect(body(terms, f)).not.toContain("panelsEnabled()");
  expect(terms).not.toContain("termCloseLastTab");
});

test("a workspace whose shells were all closed reopens without one, and the phone never starts one by itself", () => {
  const b = body(terms, "restoreTabs");
  expect(b).toContain("!stored.length && (!panelsEnabled() || Array.isArray(getUiState().termSplits?.[treeKey()]))");
});

test("a lost WebGL context is disposed and retried, as the quick terminal does", () => {
  expect(body(terms, "giveWebgl")).toContain("onContextLoss(");
  const lost = body(terms, "webglLost");
  expect(lost).toContain("dropWebgl(pane)");
  expect(lost).toContain("giveWebgl(pane)");
});

test("Option as Meta is a setting, not hard-wired, in both terminals", () => {
  for (const f of ["terminals.js", "quick.js"]) {
    const c = code(f);
    expect(c).not.toContain("macOptionIsMeta: true");
    expect(c).toContain("optionIsMeta(settings().termOptionMeta");
    expect(c).toContain("attachCustomKeyEventHandler(");
  }
  const key = body(terms, "onTermKey");
  expect(key).toContain("isShiftEnter(ev)");
  expect(key).toContain("pane.term.input(ALT_ENTER, true)");
});

test("the shell cap says so: at ⌘T, and for tabs a restore or reconcile leaves out", () => {
  expect(body(terms, "newTab")).toContain("if (!quiet) capNotice()");
  expect(body(terms, "restoreTabs").match(/capNotice\(/g)?.length).toBe(2);
  expect(body(terms, "reconcileTabs")).toContain("capNotice(plan.add.length - n)");
});

test("the crash snapshot skips clean panes and reads only the tail", () => {
  const b = body(terms, "snapshotPane");
  expect(b).toContain("if (!pane.snapDirty) return;");
  expect(b).toContain("readTail(pane.term.buffer.normal)");
  expect(b).not.toContain("captureBuffer(");
});
