// A desktop terminal tab's rename (#23), two ways, the way otty does it:
//
//   name    a fixed title. The shell's OSC 0/2 titles keep arriving (and the
//           pane keeps them — the notch and the agent check read them) but
//           the tab shows the name until it is reset.
//   prefix  text worn ahead of the live title — `prod: ssh db-01` — so a tab
//           says where it is and what it is running at once.
//
// An empty name or prefix is the reset: the tab goes back to its automatic
// title. The phone has its own renames (mobileStore.js tabNames), kept by tab
// key; this is the desktop's, and it is per tab, not per shell, so it lives
// beside the workspace's saved tabs in uistate rather than on any one shell.
//
// Pure so ui/test/tabLabel.test.js can pin it; terminals.js applies it where
// the tab strip is rendered and where the trees are saved and restored.

const MODES = new Set(["name", "prefix"]);

/// A label for `mode` with `text`, or null — the automatic title — when the
/// text is empty. A prefix's own trailing colon is dropped: the join adds it.
export function makeLabel(mode, text) {
  if (!MODES.has(mode)) return null;
  let t = String(text ?? "").trim();
  if (mode === "prefix") t = t.replace(/[\s:]+$/, "");
  return t ? { mode, text: t } : null;
}

/// What the tab shows, given the title it would have had on its own.
export function labelledTitle(auto, label) {
  if (!label) return auto;
  return label.mode === "name" ? label.text : `${label.text}: ${auto}`;
}

/// What the rename field opens with: naming starts from what the tab says
/// now, a prefix from the prefix it already has (if that is what it has).
export function editValue(mode, label, shown) {
  if (mode === "name") return label?.mode === "name" ? label.text : shown;
  return label?.mode === "prefix" ? label.text : "";
}

/// The stored form: one entry per tab, index for index with the workspace's
/// termSplits list, so the two are written and read together. Null when no
/// tab has a label — nothing to store.
export function packLabels(labels) {
  if (!labels.some(Boolean)) return null;
  return labels.map((l) => (l ? { m: l.mode, t: l.text } : null));
}

/// One stored entry back to a label; anything malformed is no label.
export function unpackLabel(v) {
  if (!v || typeof v !== "object" || typeof v.t !== "string") return null;
  return makeLabel(v.m, v.t);
}
