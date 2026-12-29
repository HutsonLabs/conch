// Choose some of a commit's edits, by file, hunk and line: the dialog behind
// "Split…" and "Move part of this to…" in the panel. pickPartsModel.js holds
// what is chosen; hut_core::pick applies it.
import { invoke } from "./tauri.js";
import { div, el } from "./dom.js";
import { asDialog } from "./a11y.js";
import { toast } from "./toast.js";
import { plainError, unitHeader, unitRows, unitStat } from "./commitReviewModel.js";
import { createPick, fileState, pickText, setFile, setLine, setUnit, toPicks, unitState, verdict } from "./pickPartsModel.js";

/// Resolves { picks, commit, message } for a split or a move, { files,
/// message } on a server that only knows whole files (`files`, the panel's
/// own list, are shown then), or null. `message`: what to ask the new
/// commit's message with.
export async function pickParts({ root, conn, change, files, title, body, message, confirmLabel }) {
  let review = null;
  try {
    const args = { path: root, change, conn };
    review = await invoke("jj_review", args);
    // The working copy, as its files are now.
    if (review?.current) review = await invoke("jj_review_edit", { ...args, edit: { op: "refresh" } });
  } catch (e) {
    if (!/unknown command/i.test(String(e))) {
      toast(plainError(e), "err");
      return null;
    }
  }
  const pick = createPick(review?.files ?? files);
  const text = await ask({ pick, title, body, message, confirmLabel });
  if (text === null) return null;
  const picks = toPicks(pick);
  return review ? { picks, commit: review.commit, message: text } : { files: picks.map((p) => p.path), message: text };
}

function ask({ pick, title, body, message, confirmLabel }) {
  return new Promise((resolve) => {
    const overlay = div("modal-overlay confirm-overlay");
    const panel = div("modal confirm-modal pp-modal");
    panel.append(el("h2", "modal-title", title));
    if (body) panel.append(el("p", "confirm-body", body));
    let text = null;
    if (message) {
      text = document.createElement("input");
      text.type = "text";
      text.className = "prompt-input";
      text.placeholder = message;
      text.setAttribute("aria-label", message);
      panel.append(text);
    }
    const list = div("jjc-pick");
    const paints = []; // every checkbox drawn so far, to paint after a change
    for (const f of pick) list.append(fileBlock(f, paints, changed));
    panel.append(list);
    const actions = div("modal-actions");
    const said = el("span", "pp-said");
    said.setAttribute("role", "status");
    const cancel = el("button", "modal-btn", "Cancel");
    const ok = el("button", "modal-btn primary", confirmLabel);
    actions.append(said, cancel, ok);
    panel.append(actions);
    overlay.append(panel);

    function changed() {
      for (const p of paints) p();
      const v = verdict(pick);
      ok.disabled = !v.ok;
      ok.title = v.why;
      said.textContent = v.ok ? pickText(pick) : v.why;
    }
    let release = null;
    const finish = (v) => {
      document.removeEventListener("keydown", onKey, true);
      release?.();
      overlay.remove();
      resolve(v);
    };
    const done = () => finish(text?.value.trim() ?? "");
    const onKey = (e) => {
      e.stopPropagation();
      if (e.key === "Escape") {
        e.preventDefault();
        finish(null);
      } else if (e.key === "Enter" && !(e.target instanceof HTMLButtonElement)) {
        e.preventDefault();
        if (!ok.disabled) done();
      }
    };
    cancel.addEventListener("click", () => finish(null));
    ok.addEventListener("click", done);
    overlay.addEventListener("mousedown", (e) => { if (e.target === overlay) finish(null); });
    document.addEventListener("keydown", onKey, true);
    document.body.append(overlay);
    release = asDialog(overlay, panel);
    changed();
    (text ?? list.querySelector("input"))?.focus();
  });
}

/// A checkbox that shows `state()` and calls `set(on)`.
function box(label, state, set, paints, changed) {
  const cb = document.createElement("input");
  cb.type = "checkbox";
  cb.setAttribute("aria-label", label);
  const paint = () => {
    const s = state();
    cb.checked = s === "all";
    cb.indeterminate = s === "some";
  };
  paint();
  paints.push(paint);
  cb.addEventListener("change", () => {
    set(cb.checked);
    changed();
  });
  return cb;
}

function fileBlock(f, paints, changed) {
  const { file } = f;
  const wrap = div("pp-file");
  const row = div("jjc-pick-row");
  const lab = el("label", "pp-name");
  lab.append(box(file.path, () => fileState(f), (on) => setFile(f, on), paints, changed), el("span", null, file.path));
  // Its parts can be chosen one by one when there are several, or lines.
  if (!f.lines && f.units.length < 2) {
    if (file.units?.[0]?.whole) lab.append(el("span", "pp-whole", file.units[0].whole));
    row.append(lab);
    wrap.append(row);
    return wrap;
  }
  const more = el("button", "pp-more", "›");
  more.type = "button";
  more.setAttribute("aria-label", `Parts of ${file.path}`);
  more.setAttribute("aria-expanded", "false");
  const stat = file.units.map(unitStat).reduce((a, b) => ({ added: a.added + b.added, deleted: a.deleted + b.deleted }));
  row.append(more, lab, el("span", "pp-stat", `+${stat.added} −${stat.deleted}`));
  wrap.append(row);
  if (!f.lines) {
    more.disabled = true;
    more.title = "This file can only be chosen whole";
    return wrap;
  }
  let units = null; // drawn when first opened
  more.addEventListener("click", () => {
    if (!units) {
      units = div("pp-units");
      for (const u of f.units) units.append(unitBlock(u, paints, changed));
      units.hidden = true;
      wrap.append(units);
    }
    units.hidden = !units.hidden;
    more.setAttribute("aria-expanded", String(!units.hidden));
  });
  return wrap;
}

function unitBlock(u, paints, changed) {
  const wrap = div("pp-unit");
  const head = el("label", "pp-hunk");
  const name = unitHeader(u.unit);
  head.append(box(name, () => unitState(u), (on) => setUnit(u, on), paints, changed), el("span", null, name));
  wrap.append(head);
  unitRows(u.unit).forEach((r, i) => {
    const line = el(r.kind === "ctx" ? "div" : "label", `pp-line ${r.kind}`);
    if (r.kind !== "ctx") {
      const label = `${r.kind === "add" ? "Added" : "Removed"}: ${r.text}`;
      line.append(box(label, () => (u.on.has(i) ? "all" : "none"), (on) => setLine(u, i, on), paints, changed));
    }
    line.append(el("span", "pp-sign", { add: "+", del: "−", ctx: "" }[r.kind]), el("span", "pp-text", r.text));
    wrap.append(line);
  });
  return wrap;
}
