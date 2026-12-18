// Customize keys: the one editor for both key rows (Q22), opened from the
// session's ⋯ › Customize keys, Settings › Keyboard, either row's slider, or
// Search. Terminal / Editor picks the row being edited. ⊖ removes a key, the
// ≡ handle drags it (or, for VoiceOver and a keyboard, Move up / Move down:
// a tap on ≡ offers them, ↑ / ↓ on it moves), ⊕ in More keys adds one, and
// Record a combo… builds a chord. The preview follows; ✓ saves both rows
// (settings mobile.keyRow.terminal / .editor), × leaves them as they were
// (asking first when something changed). keyEditorModel.js holds the state.
//
// The iPhone (html.mobile) shows it as a large sheet (design/iphone/
// session.html E, canonical; settings.html C is the same sheet; mobileSheet.js,
// styled in ui/mobile/sheet.css). The iPad (html.ipad) keeps its drawer
// (docs/mockups/ios 10; mobile.css).
import { div, el, mkBtn } from "./dom.js";
import { asDialog } from "./a11y.js";
import { getSetting, setSettings } from "./settings.js";
import {
  ROW_SETTING, DEFAULT_ROWS, normalizeRow, rowButtons, moreKeys, moveKey, storedRow, itemOf, comboId, COMBO_KEYS,
} from "./keyRow.js";
import { ICONS, kitIcon } from "./mobileIcons.js";
import { sheet as openSheetLayer, menu } from "./mobileSheet.js";
import { createKeyEditorModel, comboDraft, comboFromKey } from "./keyEditorModel.js";

const KINDS = [
  { id: "terminal", label: "Terminal", icon: "shell" },
  { id: "editor", label: "Editor", icon: "code" },
];

let open = null; // the drawer on screen, so a second slider tap doesn't stack another

/// Open the editor on `kind`'s row ("terminal" | "editor"). Resolves true
/// when saved. The iPhone gets the large sheet (session E); the iPad keeps
/// its drawer.
export function openKeyEditor(kind = "terminal") {
  if (open) return open.promise;
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  open = { promise };
  const settle = (ok) => {
    open = null;
    resolve(ok);
  };
  if (document.documentElement.classList.contains("mobile")) openSheet(kind, settle);
  else openDrawer(kind, settle);
  return promise;
}

/// The iPad's drawer (docs/mockups/ios 10), as it was.
function openDrawer(kind, settle) {
  const rows = {
    terminal: normalizeRow("terminal", getSetting(ROW_SETTING.terminal)),
    editor: normalizeRow("editor", getSetting(ROW_SETTING.editor)),
  };
  let at = kind === "editor" ? "editor" : "terminal";
  let recording = false;

  const overlay = div("m-scrim");
  const sheet = div("m-drawer m-keyed");
  sheet.setAttribute("role", "dialog");
  sheet.setAttribute("aria-label", "Key rows");
  overlay.appendChild(sheet);
  sheet.appendChild(div("m-grab"));
  const bar = div("m-shbar");
  const cancel = circle("x", "Cancel", () => done(false));
  const save = circle("check", "Done", () => done(true));
  save.classList.add("tint");
  const title = div("m-sht");
  title.append("Key rows", el("small", null, "Settings › Keyboard"));
  bar.append(cancel, title, save);
  sheet.appendChild(bar);

  const body = div("m-dbody");
  sheet.appendChild(body);
  const seg = div("m-seg");
  seg.setAttribute("role", "tablist");
  const segBtns = KINDS.map((k, i) => {
    const b = mkBtn("", "", () => {
      at = k.id;
      recording = false;
      paint();
    });
    b.innerHTML = `${ICONS[k.icon]}<span>${k.label}</span>`;
    b.dataset.kind = k.id;
    b.setAttribute("role", "tab");
    seg.appendChild(b);
    return { b, i, id: k.id };
  });
  const preview = div("m-kprev");
  const inRow = div("m-list m-inrow");
  const more = div("m-list m-more");
  const reset = div("m-list");
  body.append(seg, preview, div("m-sh", "In the row"), inRow, div("m-sh", "More keys"), more, div("m-sh", ""), reset);

  function paint() {
    seg.dataset.at = String(KINDS.findIndex((k) => k.id === at));
    for (const s of segBtns) {
      s.b.classList.toggle("on", s.id === at);
      s.b.setAttribute("aria-selected", String(s.id === at));
    }
    paintPreview();
    paintRow();
    paintMore();
    reset.replaceChildren(ecell({
      cls: "danger m-tap", label: "", desc: "Reset to defaults",
      run: () => {
        rows[at] = [...DEFAULT_ROWS[at]];
        paint();
      },
    }));
  }

  function paintPreview() {
    const keys = div("m-keys m-glass");
    const ks = div("m-ks");
    for (const b of rowButtons(at, rows[at])) {
      if (b.bar) {
        ks.appendChild(div("m-kbar"));
        continue;
      }
      const k = el("span", "m-key" + (b.combo ? " combo" : ""));
      if (b.icon && ICONS[b.icon]) k.innerHTML = ICONS[b.icon];
      else k.textContent = b.label;
      ks.appendChild(k);
    }
    keys.appendChild(ks);
    preview.replaceChildren(keys);
  }

  function paintRow() {
    inRow.replaceChildren(...rows[at].map((id, i) => {
      const it = itemOf(at, id);
      const c = ecell({
        op: "rm", opLabel: `Remove ${it.desc}`, label: it.label, combo: !!it.combo, desc: it.desc,
        run: () => {
          rows[at] = rows[at].filter((x) => x !== id);
          paint();
        },
      });
      c.dataset.id = id;
      const grip = mkBtn("", "m-grip", () => {});
      grip.innerHTML = ICONS.grip;
      grip.setAttribute("aria-label", `Move ${it.desc}`);
      dragFrom(grip, c, i);
      c.appendChild(grip);
      return c;
    }));
    if (!rows[at].length) inRow.appendChild(div("m-hint", "No keys: add some from More keys."));
  }

  function paintMore() {
    const cells = moreKeys(at, rows[at]).map((it) => {
      const c = ecell({
        op: "ad", opLabel: `Add ${it.desc}`, label: it.label, combo: !!it.combo, desc: it.desc,
        run: () => {
          rows[at] = [...rows[at], it.id];
          paint();
        },
      });
      c.dataset.id = it.id;
      return c;
    });
    const rec = ecell({
      op: "ad", opLabel: "Record a combo", label: "＋", desc: "Record a combo…", cls: "acc m-tap",
      run: () => {
        recording = !recording;
        paintMore();
      },
    });
    rec.dataset.id = "record";
    more.replaceChildren(...cells, rec);
    if (recording) more.appendChild(recorder());
  }

  /// Record a combo: an iOS keyboard has no modifier keys, so the chord is
  /// built here — toggle ctrl / alt / shift, then type or pick its key.
  function recorder() {
    const box = div("m-record");
    const state = { ctrl: true, alt: false, shift: false, key: "" };
    const modsRow = div("m-record-mods");
    for (const m of ["ctrl", "alt", "shift"]) {
      const b = mkBtn(m, "m-btn sm", () => {
        state[m] = !state[m];
        b.setAttribute("aria-pressed", String(state[m]));
        show();
      });
      b.dataset.mod = m;
      b.setAttribute("aria-pressed", String(state[m]));
      modsRow.appendChild(b);
    }
    const line = div("m-record-row");
    const input = el("input", "m-inp");
    input.placeholder = "a key: x, /, tab, f5, left…";
    input.setAttribute("aria-label", "The combo's key");
    input.autocapitalize = "off";
    input.spellcheck = false;
    input.setAttribute("autocorrect", "off");
    input.addEventListener("input", () => {
      const v = input.value.trim();
      state.key = v.length === 1 ? v : COMBO_KEYS.includes(v.toLowerCase()) ? v.toLowerCase() : "";
      show();
    });
    const label = el("span", "m-kl");
    const add = mkBtn("Add", "m-btn sm primary", () => {
      const id = comboId(state);
      if (!id || rows[at].includes(id)) return;
      rows[at] = [...rows[at], id];
      recording = false;
      paint();
    });
    add.dataset.act = "add-combo";
    const show = () => {
      const id = comboId(state);
      label.textContent = id ? itemOf(at, id)?.label ?? "" : "";
      add.disabled = !id || rows[at].includes(id);
    };
    line.append(input, label, add);
    box.append(modsRow, line);
    show();
    requestAnimationFrame(() => input.focus());
    return box;
  }

  /// Press and drag the ≡ handle: the row lifts and follows the finger; the
  /// others make room; letting go drops it there.
  function dragFrom(grip, cell, from) {
    grip.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      const cells = [...inRow.querySelectorAll(".m-ecell")];
      const tops = cells.map((c) => c.getBoundingClientRect().top);
      const h = cell.getBoundingClientRect().height;
      const startY = e.clientY;
      let to = from;
      cell.classList.add("lift");
      grip.setPointerCapture?.(e.pointerId);
      const move = (ev) => {
        const dy = ev.clientY - startY;
        cell.style.transform = `translateY(${dy}px) scale(1.03) translateX(4px)`;
        const y = tops[from] + dy + h / 2;
        to = Math.max(0, Math.min(cells.length - 1, tops.findIndex((t, i) => y < t + h || i === tops.length - 1)));
        cells.forEach((c, i) => {
          if (c === cell) return;
          const shift = from < to && i > from && i <= to ? -h : from > to && i >= to && i < from ? h : 0;
          c.style.transform = shift ? `translateY(${shift}px)` : "";
        });
      };
      const up = () => {
        grip.removeEventListener("pointermove", move);
        grip.removeEventListener("pointerup", up);
        grip.removeEventListener("pointercancel", up);
        rows[at] = moveKey(rows[at], from, to);
        paint();
      };
      grip.addEventListener("pointermove", move);
      grip.addEventListener("pointerup", up);
      grip.addEventListener("pointercancel", up);
    });
  }

  function done(ok) {
    if (ok) {
      setSettings({
        [ROW_SETTING.terminal]: storedRow("terminal", rows.terminal),
        [ROW_SETTING.editor]: storedRow("editor", rows.editor),
      });
    }
    document.removeEventListener("keydown", onKey, true);
    release?.();
    overlay.remove();
    settle(ok);
  }
  const onKey = (e) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      done(false);
    }
  };
  document.addEventListener("keydown", onKey, true);
  overlay.addEventListener("mousedown", (e) => e.target === overlay && done(false));
  document.body.appendChild(overlay);
  const release = asDialog(overlay, sheet);
  paint();
}

function circle(icon, label, run) {
  const b = mkBtn("", "m-gc soft", run);
  b.innerHTML = ICONS[icon];
  b.setAttribute("aria-label", label);
  return b;
}

/// One edit-mode row: ⊖ / ⊕, the key, what it is.
function ecell({ op = null, opLabel = "", label, combo = false, desc, run, cls = "" }) {
  const c = div(`m-ecell ${cls}`.trim());
  if (op) {
    const b = mkBtn("", `m-op ${op}`, run);
    b.innerHTML = op === "rm" ? ICONS.minus : ICONS.plus;
    b.setAttribute("aria-label", opLabel);
    c.appendChild(b);
  }
  c.appendChild(el("span", "m-kl" + (combo ? " combo" : ""), label));
  c.appendChild(el("span", "m-ds", desc));
  if (!op || cls.includes("m-tap")) c.addEventListener("click", (e) => {
    if (e.target.closest(".m-op")) return;
    run();
  });
  return c;
}

// --- the iPhone's sheet (session E, settings C) ---------------------------------

const DRAG_SLOP = 6;

/// The sheet on `kind`'s row; `settle(saved)` when it's gone.
function openSheet(kind, settle) {
  const model = createKeyEditorModel({
    terminal: getSetting(ROW_SETTING.terminal),
    editor: getSetting(ROW_SETTING.editor),
  }, kind);
  let recording = false;
  let focusAfter = null; // [data-id, ".m-ke-grip" | ".m-ke-op"] to focus after a paint

  const seg = div("m-ke-seg");
  const segBtns = KINDS.map((k) => {
    const b = mkBtn("", "m-ke-segb", () => {
      model.select(k.id);
      recording = false;
      paint();
    });
    b.type = "button";
    b.dataset.kind = k.id;
    b.innerHTML = `${kitIcon(k.id === "editor" ? "doc" : "terminal")}<span>${k.label}</span>`;
    seg.appendChild(b);
    return b;
  });
  const preview = div("m-ke-prev");
  preview.setAttribute("aria-hidden", "true");
  const caption = div("m-ke-cap", "The preview follows your changes. Drag ≡ to reorder.");
  const inHead = el("h3", "m-ke-sec", "In the row");
  const inRow = div("m-ke-list m-ke-in");
  const moreHead = el("h3", "m-ke-sec", "More keys");
  const more = div("m-ke-list m-ke-more");
  const resetList = div("m-ke-list m-ke-resetl");
  const live = div("m-ke-live");
  live.setAttribute("aria-live", "polite");
  live.setAttribute("role", "status");

  const say = (text) => {
    live.textContent = "";
    requestAnimationFrame(() => (live.textContent = text));
  };

  function paint() {
    for (const b of segBtns) b.setAttribute("aria-pressed", String(b.dataset.kind === model.at));
    paintPreview();
    paintRow();
    paintMore();
    paintReset();
    if (focusAfter) {
      const [id, sel] = focusAfter;
      focusAfter = null;
      inRow.querySelector(`.m-ke-row[data-id="${CSS.escape(id)}"] ${sel}`)?.focus({ preventScroll: false });
    }
  }

  function paintPreview() {
    const ks = div("m-ke-ks");
    for (const b of model.preview()) {
      if (b.bar) {
        ks.appendChild(div("m-ke-bar"));
        continue;
      }
      const k = el("span", `m-ke-k ${b.look}`);
      if (b.item === model.last) k.classList.add("new");
      if (b.icon && ICONS[b.icon]) k.innerHTML = ICONS[b.icon];
      else k.textContent = b.label;
      ks.appendChild(k);
    }
    const keys = div("m-ke-keys");
    keys.appendChild(ks);
    preview.replaceChildren(keys);
  }

  /// The key's cap and its words (title, then the note, small).
  const face = (e) => {
    const cap = el("span", `m-ke-kc${e.combo ? " chip" : ""}`, e.cap);
    const words = el("span", "m-ke-kd", e.title);
    if (e.note) words.append(" ", el("small", null, `· ${e.note}`));
    return [cap, words];
  };

  function paintRow() {
    const rows = model.rows();
    inRow.replaceChildren(...rows.map((e, i) => {
      const r = div("m-ke-row");
      r.dataset.id = e.id;
      const rm = opButton("rm", "remove", e.removeLabel, () => {
        const next = rows[i + 1]?.id ?? rows[i - 1]?.id;
        model.remove(e.id);
        if (next) focusAfter = [next, ".m-ke-op"];
        say(`${e.title} removed`);
        paint();
      });
      const grip = mkBtn("", "m-ke-grip", () => {});
      grip.type = "button";
      grip.innerHTML = kitIcon("grip");
      grip.setAttribute("aria-label", e.reorderLabel);
      grip.setAttribute("aria-description", `${model.positionText(e.id)}. Move up or Move down`);
      reorder(grip, r, i, e);
      r.append(rm, ...face(e), grip);
      return r;
    }));
    if (!rows.length) inRow.appendChild(div("m-ke-empty", "No keys: add some from More keys."));
  }

  /// Move a key by one, from the ≡ menu or the arrow keys, and say where it went.
  function step(e, by) {
    const to = by < 0 ? model.moveUp(e.id) : model.moveDown(e.id);
    if (to < 0) return;
    focusAfter = [e.id, ".m-ke-grip"];
    paint();
    say(`${e.title}, ${model.positionText(e.id)}`);
  }

  /// The ≡ handle: press and drag lifts the row and drops it where it's let
  /// go; a tap (VoiceOver's double-tap) offers Move up / Move down; ↑ / ↓
  /// move it from a keyboard.
  function reorder(grip, row, from, e) {
    let dragged = false;
    grip.addEventListener("touchstart", (ev) => ev.stopPropagation(), { passive: true });
    grip.addEventListener("keydown", (ev) => {
      if (ev.key !== "ArrowUp" && ev.key !== "ArrowDown") return;
      ev.preventDefault();
      step(e, ev.key === "ArrowUp" ? -1 : 1);
    });
    grip.addEventListener("click", () => {
      if (dragged) {
        dragged = false;
        return;
      }
      const rows = model.rows();
      const at = rows.find((x) => x.id === e.id);
      menu(grip, [
        { label: "Move up", icon: "chevron-up", disabled: !at?.canUp, onSelect: () => step(e, -1) },
        { label: "Move down", icon: "chevron-down", disabled: !at?.canDown, onSelect: () => step(e, 1) },
      ], { label: `${e.title}, ${model.positionText(e.id)}` });
    });
    grip.addEventListener("pointerdown", (ev) => {
      if (ev.button > 0) return;
      ev.preventDefault();
      const cells = [...inRow.querySelectorAll(".m-ke-row")];
      const tops = cells.map((c) => c.getBoundingClientRect().top);
      const h = row.getBoundingClientRect().height;
      const startY = ev.clientY;
      let to = from;
      let live = false;
      grip.setPointerCapture?.(ev.pointerId);
      const move = (mv) => {
        const dy = mv.clientY - startY;
        if (!live) {
          if (Math.abs(dy) < DRAG_SLOP) return;
          live = true;
          row.classList.add("lift");
          inRow.classList.add("dragging");
        }
        row.style.transform = `translateY(${dy}px)`;
        const y = tops[from] + dy + h / 2;
        to = Math.max(0, Math.min(cells.length - 1, tops.findIndex((t, i) => y < t + h || i === tops.length - 1)));
        cells.forEach((c, i) => {
          if (c === row) return;
          const shift = from < to && i > from && i <= to ? -h : from > to && i >= to && i < from ? h : 0;
          c.style.transform = shift ? `translateY(${shift}px)` : "";
        });
        row.setAttribute("aria-label", `${e.title}, moving: position ${to + 1} of ${cells.length}`);
      };
      const up = () => {
        grip.removeEventListener("pointermove", move);
        grip.removeEventListener("pointerup", up);
        grip.removeEventListener("pointercancel", up);
        inRow.classList.remove("dragging");
        if (!live) return;
        dragged = true;
        setTimeout(() => (dragged = false), 0);
        model.move(from, to);
        paint();
        say(`${e.title}, ${model.positionText(e.id)}`);
      };
      grip.addEventListener("pointermove", move);
      grip.addEventListener("pointerup", up);
      grip.addEventListener("pointercancel", up);
    });
  }

  function paintMore() {
    const rec = mkBtn("", "m-ke-row m-ke-rec", () => {
      recording = !recording;
      paintMore();
    });
    rec.type = "button";
    rec.dataset.id = "record";
    rec.setAttribute("aria-expanded", String(recording));
    rec.innerHTML = `<span class="m-ke-ic">${kitIcon("record")}</span>`;
    rec.appendChild(el("span", "m-ke-kd", "Record a combo…"));
    const cells = model.more().map((e) => {
      const b = mkBtn("", "m-ke-row m-ke-add", () => {
        model.add(e.id);
        say(`${e.title} added, ${model.positionText(e.id)}`);
        paint();
      });
      b.type = "button";
      b.dataset.id = e.id;
      b.setAttribute("aria-label", e.addLabel);
      b.innerHTML = `<span class="m-ke-op ad" aria-hidden="true">${kitIcon("add")}</span>`;
      b.append(...face(e));
      return b;
    });
    more.replaceChildren(rec, ...(recording ? [recorder()] : []), ...cells);
  }

  /// Record a combo: press a chord on a hardware keyboard, or build one —
  /// toggle ctrl / alt / shift, then type or name its key.
  function recorder() {
    const box = div("m-ke-recbox");
    const state = { ctrl: true, alt: false, shift: false, key: "" };
    const mods = div("m-ke-mods");
    const modBtns = {};
    for (const m of ["ctrl", "alt", "shift"]) {
      const b = mkBtn(m, "m-ke-mod", () => {
        state[m] = !state[m];
        show();
      });
      b.type = "button";
      b.dataset.mod = m;
      modBtns[m] = b;
      mods.appendChild(b);
    }
    const line = div("m-ke-recline");
    const input = el("input", "m-ke-inp");
    input.placeholder = "a key: x, /, tab, f5, left…";
    input.setAttribute("aria-label", "The combo's key");
    input.autocapitalize = "off";
    input.spellcheck = false;
    input.setAttribute("autocorrect", "off");
    input.addEventListener("input", () => {
      const v = input.value.trim();
      state.key = v.length === 1 ? v : COMBO_KEYS.includes(v.toLowerCase()) ? v.toLowerCase() : "";
      show();
    });
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.ctrlKey && !ev.altKey) {
        ev.preventDefault();
        add.click();
        return;
      }
      const c = comboFromKey(ev);
      if (!c) return;
      ev.preventDefault();
      Object.assign(state, c);
      input.value = c.key;
      show();
    });
    const cap = el("span", "m-ke-kc chip");
    cap.setAttribute("aria-live", "polite");
    const add = mkBtn("Add", "m-ke-addbtn", () => {
      if (!model.addCombo(state)) return;
      recording = false;
      paint();
      say(`${cap.textContent} added`);
    });
    add.type = "button";
    add.dataset.act = "add-combo";
    const show = () => {
      for (const [m, b] of Object.entries(modBtns)) b.setAttribute("aria-pressed", String(state[m]));
      const d = comboDraft(model, state);
      cap.textContent = d.label;
      cap.hidden = !d.label;
      add.disabled = !d.ok;
    };
    line.append(input, cap, add);
    box.append(mods, line);
    show();
    requestAnimationFrame(() => input.focus());
    return box;
  }

  function paintReset() {
    const b = mkBtn("", "m-ke-row m-ke-reset", () => {
      menu(b, [
        { label: "Reset to defaults", role: "destructive", onSelect: () => {
          model.reset();
          recording = false;
          paint();
          say(`The ${model.at} row is back to its defaults`);
        } },
        { label: "Keep my keys", onSelect: () => {} },
      ], { label: `Reset the ${model.at} row?` });
    });
    b.type = "button";
    b.appendChild(el("span", "m-ke-kd", "Reset to defaults"));
    b.disabled = model.isDefault();
    resetList.replaceChildren(b);
  }

  const h = openSheetLayer({
    title: "Key row",
    label: "Key rows",
    detent: "large",
    toolbar: "done-cancel",
    doneLabel: "Save",
    dirty: () => model.dirty(),
    onDone: () => {
      setSettings(model.changes());
    },
    onClose: (reason) => settle(reason === "done"),
    content: (body) => {
      body.classList.add("m-ke-body");
      body.append(seg, preview, caption, inHead, inRow, moreHead, more, resetList, live);
    },
  });
  h.el.classList.add("m-keysheet");
  paint();
}

/// ⊖ as a 44pt button around the drawn 22pt glyph.
function opButton(op, icon, label, run) {
  const b = mkBtn("", `m-ke-op ${op}`, run);
  b.type = "button";
  b.innerHTML = kitIcon(icon);
  b.setAttribute("aria-label", label);
  return b;
}
