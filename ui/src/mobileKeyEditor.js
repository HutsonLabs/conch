// Customize the key rows (docs/mockups/ios 10): a full-screen drawer opened
// from either row's settings slider (it opens on that row) or from Settings ›
// Keyboard. Terminal / Editor picks the row being edited. It is an iOS
// edit-mode list: ⊖ removes a key, the ≡ handle drags it, ⊕ in More keys adds
// one, and Record a combo… captures a chord. The preview at the top updates
// live; ✓ saves both rows (settings mobile.keyRow.terminal / .editor), ×
// leaves them as they were. Reset to defaults is at the bottom of the list.
import { div, el, mkBtn } from "./dom.js";
import { asDialog } from "./a11y.js";
import { getSetting, setSettings } from "./settings.js";
import {
  ROW_SETTING, DEFAULT_ROWS, normalizeRow, rowButtons, moreKeys, moveKey, storedRow, itemOf, comboId, COMBO_KEYS,
} from "./keyRow.js";
import { ICONS } from "./mobileIcons.js";

const KINDS = [
  { id: "terminal", label: "Terminal", icon: "shell" },
  { id: "editor", label: "Editor", icon: "code" },
];

let open = null; // the drawer on screen, so a second slider tap doesn't stack another

/// Open the editor on `kind`'s row ("terminal" | "editor"). Resolves true
/// when saved.
export function openKeyEditor(kind = "terminal") {
  if (open) return open.promise;
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  open = { promise };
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
    open = null;
    resolve(ok);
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
  return promise;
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
