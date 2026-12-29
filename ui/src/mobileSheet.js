// The iPhone redesign's sheets and pull-down menu (design/iphone/kit.css
// "sheets" and "menus"): the DOM over sheetDetents.js, which holds the
// numbers. N2's router hands these to every view as ctx.sheet(opts) and
// ctx.menu(anchor, entries) (design/plans/iphone-redesign.md §3).
//
// A sheet rests at medium (glass, 8pt in from the edges, the page in view
// above it) or large (solid, from under the status bar). Drag the grabber or
// the header (or the body, scrolled to its top) to move it between detents;
// drag it down, tap the dim, press × or Escape to dismiss it. A dirty sheet
// asks first. Focus moves into the sheet (never into a field: the keyboard
// doesn't open by itself) and goes back where it was on close.
//
// The menu hangs off the control that opened it; nothing dims, and a tap
// outside closes it. Rows are menuitems; arrows move between them.
//
// Reduce Motion: the slides and the menu's grow become fades (sheet.css).
// Reduce Transparency: html[data-glass="solid"] turns the glass solid with a
// 1px border (sheet.css).
import { detentFrames, stops, settle, dragTop, dimOpacity, menuPlacement } from "./sheetDetents.js";
import { ICONS, kitIcon } from "./mobileIcons.js";

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), ' +
  'textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';
const DRAG_SLOP = 6;
const OUT_MS = 420; // the longest close animation, plus room
const Z = 105; // above the old IA's scrims and modals (100)

let seq = 0;

/// A glyph by name: the app's own (ICONS), else the mockups' kit (KIT_ICONS:
/// text-cursor, xmark-circle…); "" for a name neither knows.
const glyph = (name) => (name && Object.hasOwn(ICONS, name) ? ICONS[name] : kitIcon(name));

/// The safe-area insets as the layout sees them (--m-sat and friends).
function insetsNow() {
  const p = document.createElement("div");
  p.style.cssText =
    "position:fixed;visibility:hidden;pointer-events:none;top:0;left:0;" +
    "padding:var(--m-sat,0px) var(--m-sar,0px) var(--m-sab,0px) var(--m-sal,0px)";
  document.body.append(p);
  const cs = getComputedStyle(p);
  const px = (v) => parseFloat(v) || 0;
  const out = { top: px(cs.paddingTop), right: px(cs.paddingRight), bottom: px(cs.paddingBottom), left: px(cs.paddingLeft) };
  p.remove();
  return out;
}

const viewportNow = () => ({ width: window.innerWidth, height: window.innerHeight });
const reducedMotion = () => !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function iconButton(cls, icon, label) {
  const b = el("button", `m-sheet-btn ${cls}`);
  b.type = "button";
  b.setAttribute("aria-label", label);
  b.innerHTML = glyph(icon);
  return b;
}

// --- layers: the open sheets and menus, topmost last --------------------------

const layers = [];

function onKey(e) {
  const top = layers[layers.length - 1];
  // A confirm or a prompt (toast.js) over the sheet has the keys while it asks.
  if (!top || document.querySelector(".confirm-overlay")) return;
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    top.escape();
  } else if (e.key === "Tab" && top.tab) {
    top.tab(e);
  } else if (e.key === "Tab") {
    const items = [...top.el.querySelectorAll(FOCUSABLE)].filter((n) => n.tabIndex >= 0 && n.getClientRects().length);
    e.preventDefault();
    if (!items.length) return top.el.focus();
    const at = items.indexOf(document.activeElement);
    const next = at < 0 ? (e.shiftKey ? items.length - 1 : 0) : (at + (e.shiftKey ? -1 : 1) + items.length) % items.length;
    items[next].focus();
  } else top.key?.(e);
}

function pushLayer(layer) {
  if (!layers.length) document.addEventListener("keydown", onKey, true);
  layers.push(layer);
}

function dropLayer(layer) {
  const i = layers.indexOf(layer);
  if (i >= 0) layers.splice(i, 1);
  if (!layers.length) document.removeEventListener("keydown", onKey, true);
}

/// Wait for `node`'s animation to end (or a timeout, if there's none).
function afterAnimation(node, then) {
  let done = false;
  const go = () => {
    if (done) return;
    done = true;
    then();
  };
  node.addEventListener("animationend", go, { once: true });
  setTimeout(go, OUT_MS);
}

// --- sheets -------------------------------------------------------------------

/// Open a sheet. `title`; `detent` ("medium" | "large") where it opens;
/// `detents` where it may rest (default: just `detent`); `content` a Node, a
/// string, or `(body, handle) => void`; `dirty` a boolean or `() => boolean`;
/// `toolbar` "close" (× Close) or "done-cancel" (× Cancel, ✓ Done);
/// `onDone(handle)` (return false to stay open), `onCancel()`, `onClose(reason)`;
/// `action` { icon, label, onSelect } for "close"'s trailing button;
/// `subtitle`, `label` (the dialog's name, default the title), `doneLabel`.
///
/// Returns { el, body, close(), dismiss(), setDetent(name), setDirty(v),
/// detent, closed: Promise<"done" | "cancel" | "close"> }.
export function sheet(opts = {}) {
  const {
    title = "", subtitle = null, label = null, content = null, toolbar = "close",
    onDone = null, onCancel = null, onClose = null, action = null, doneLabel = "Done",
  } = opts;
  let detent = opts.detent ?? "medium";
  const names = opts.detents?.length ? opts.detents : [detent];
  let dirty = opts.dirty ?? false;
  const isDirty = () => !!(typeof dirty === "function" ? dirty() : dirty);

  const restoreTo = document.activeElement;
  const depth = layers.length;
  const dim = el("div", "m-sheet-dim");
  dim.setAttribute("aria-hidden", "true");
  const box = el("div", "m-sheet");
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-modal", "true");
  box.tabIndex = -1;
  dim.style.zIndex = String(Z + depth * 2);
  box.style.zIndex = String(Z + depth * 2 + 1);

  const grab = el("button", "m-sheet-grab");
  grab.type = "button";
  const head = el("div", "m-sheet-head");
  const h2 = el("h2", "m-sheet-title", title);
  h2.id = `m-sheet-title-${++seq}`;
  if (subtitle) h2.append(el("small", null, subtitle));
  if (label) box.setAttribute("aria-label", label);
  else box.setAttribute("aria-labelledby", h2.id);

  const cancelBtn = iconButton("glass x", "x", toolbar === "done-cancel" ? "Cancel" : "Close");
  let trail;
  if (toolbar === "done-cancel") trail = iconButton("done", "check", doneLabel);
  else if (action) trail = iconButton("glass action", action.icon ?? "plus", action.label);
  else {
    trail = el("span", "m-sheet-ghost");
    trail.setAttribute("aria-hidden", "true");
  }
  head.append(cancelBtn, h2, trail);
  const body = el("div", "m-sheet-body");
  box.append(grab, head, body);

  let closed = false;
  let resolveClosed;
  const closedP = new Promise((r) => (resolveClosed = r));
  let confirming = null;

  // --- geometry
  let list = [];
  let frames = null;
  let vh = 0;
  const layout = () => {
    const vp = viewportNow();
    vh = vp.height;
    frames = detentFrames(vp, insetsNow());
    list = stops(frames, names);
    if (!list.some((s) => s.name === detent)) detent = list[list.length - 1].name;
    box.classList.toggle("medium", detent === "medium");
    box.classList.toggle("large", detent === "large");
    box.style.top = `${frames[detent].top}px`;
    box.dataset.detent = detent;
    const single = list.length < 2;
    grab.classList.toggle("fixed", single);
    if (single) {
      grab.setAttribute("aria-hidden", "true");
      grab.tabIndex = -1;
      grab.removeAttribute("aria-label");
    } else {
      grab.removeAttribute("aria-hidden");
      grab.removeAttribute("tabindex");
      grab.setAttribute("aria-label", detent === "large" ? "Shrink sheet" : "Expand sheet");
    }
  };
  const restTop = () => frames[detent].top;

  const setDetent = (name) => {
    if (closed || !list.some((s) => s.name === name)) return;
    detent = name;
    box.style.transform = "";
    dim.style.opacity = "";
    layout();
  };

  // --- closing
  const finish = (reason) => {
    if (closed) return;
    closed = true;
    confirming?.close();
    dropLayer(layer);
    window.removeEventListener("resize", layout);
    box.classList.add("out");
    dim.classList.add("out");
    box.style.pointerEvents = "none";
    dim.style.pointerEvents = "none";
    afterAnimation(box, () => {
      box.remove();
      dim.remove();
    });
    if (restoreTo && restoreTo.isConnected && typeof restoreTo.focus === "function") restoreTo.focus({ preventScroll: true });
    if (reason === "cancel") onCancel?.();
    onClose?.(reason);
    resolveClosed(reason);
  };

  /// Ask before throwing changes away, from the × (Discard / Keep editing).
  const askDiscard = () => {
    if (confirming) return;
    confirming = menu(cancelBtn, [
      { label: "Discard changes", role: "destructive", onSelect: () => finish("cancel") },
      { label: "Keep editing", onSelect: () => {} },
    ], { label: "Unsaved changes" });
    confirming.closed.then(() => (confirming = null));
  };

  const dismiss = () => {
    if (closed) return;
    if (isDirty()) askDiscard();
    else finish("cancel");
  };

  const done = async () => {
    if (closed) return;
    const keep = (await onDone?.(handle)) === false;
    if (!keep) finish("done");
  };

  const layer = { el: box, escape: dismiss };

  cancelBtn.addEventListener("click", dismiss);
  if (toolbar === "done-cancel") trail.addEventListener("click", done);
  else if (action) trail.addEventListener("click", () => action.onSelect?.(handle));
  dim.addEventListener("click", dismiss);
  grab.addEventListener("click", () => {
    if (list.length < 2) return;
    const i = list.findIndex((s) => s.name === detent);
    setDetent(list[i === 0 ? list.length - 1 : i - 1].name);
  });

  // --- dragging
  let drag = null;
  let suppressClick = false;
  const begin = (y) => {
    drag = { y0: y, top0: restTop(), samples: [{ t: performance.now(), y }], live: false };
  };
  const move = (y) => {
    if (!drag) return false;
    const dy = y - drag.y0;
    if (!drag.live) {
      if (Math.abs(dy) < DRAG_SLOP) return false;
      drag.live = true;
      box.classList.add("dragging");
      dim.classList.add("dragging");
    }
    const now = performance.now();
    drag.samples.push({ t: now, y });
    while (drag.samples.length > 2 && now - drag.samples[0].t > 100) drag.samples.shift();
    const top = dragTop(drag.top0, dy, list, vh);
    box.style.transform = `translateY(${top - drag.top0}px)`;
    dim.style.opacity = String(dimOpacity(top, list, vh));
    return true;
  };
  const end = (y) => {
    const d = drag;
    drag = null;
    if (!d?.live) return;
    suppressClick = true;
    setTimeout(() => (suppressClick = false), 0);
    box.classList.remove("dragging");
    dim.classList.remove("dragging");
    // The velocity over the last 100ms, up to the lift: a finger that
    // stopped before lifting carries nothing.
    const now = performance.now();
    const s = [...d.samples.filter((p) => now - p.t <= 100), { t: now, y }];
    const v = s.length > 1 && now > s[0].t ? (y - s[0].y) / (now - s[0].t) : 0;
    const top = dragTop(d.top0, y - d.y0, list, vh);
    const where = settle(top, v, list, { height: vh, dirty: isDirty() });
    if (where === "dismiss") return finish("cancel");
    if (where === "confirm") {
      setDetent(list[list.length - 1].name);
      return askDiscard();
    }
    setDetent(where);
  };

  // The grabber and the header drag the sheet at any scroll.
  for (const zone of [grab, head]) {
    zone.addEventListener("pointerdown", (e) => {
      if (closed || e.button > 0) return;
      begin(e.clientY);
      drag.pointer = e.pointerId;
    });
  }
  box.addEventListener("pointermove", (e) => {
    if (drag?.pointer !== e.pointerId) return;
    if (move(e.clientY) && !box.hasPointerCapture(e.pointerId)) box.setPointerCapture(e.pointerId);
  });
  const up = (e) => {
    if (drag?.pointer !== e.pointerId) return;
    end(e.clientY);
  };
  box.addEventListener("pointerup", up);
  box.addEventListener("pointercancel", up);
  box.addEventListener("click", (e) => {
    if (!suppressClick) return;
    e.preventDefault();
    e.stopPropagation();
  }, true);

  // The body drags the sheet down only from its top, when it isn't scrolled.
  body.addEventListener("touchstart", (e) => {
    if (closed || drag || e.touches.length !== 1) return;
    body._touch = { y: e.touches[0].clientY, atTop: body.scrollTop <= 0 };
  }, { passive: true });
  body.addEventListener("touchmove", (e) => {
    const t = body._touch;
    if (!t) return;
    const y = e.touches[0].clientY;
    if (!drag) {
      if (!t.atTop || y - t.y < DRAG_SLOP || body.scrollTop > 0) return;
      begin(t.y);
    }
    if (move(y)) e.preventDefault();
  }, { passive: false });
  const touchEnd = (e) => {
    const t = body._touch;
    body._touch = null;
    if (!t || drag?.pointer != null) return;
    if (drag) end(e.changedTouches[0]?.clientY ?? drag.y0);
  };
  body.addEventListener("touchend", touchEnd);
  body.addEventListener("touchcancel", touchEnd);

  const handle = {
    el: box,
    body,
    close: () => finish("close"),
    dismiss,
    setDetent,
    setDirty: (v) => (dirty = v),
    get detent() {
      return detent;
    },
    get open() {
      return !closed;
    },
    closed: closedP,
  };
  if (typeof content === "function") content(body, handle);
  else if (content instanceof Node) body.append(content);
  else if (content != null) body.textContent = String(content);

  layout();
  document.body.append(dim, box);
  window.addEventListener("resize", layout);
  pushLayer(layer);
  box.focus({ preventScroll: true });
  return handle;
}

// --- menus --------------------------------------------------------------------

/// Open a pull-down menu from `anchor` (an element, or a DOMRect-like box).
/// `entries`: { label, sub?, icon? (an ICONS or KIT_ICONS name), role?: "destructive",
/// disabled?, checked?, onSelect } rows; "-" or { separator: true } between
/// sections; { palette: [{ label, text, size?, onSelect } | { value, detail }] }
/// for a row of small controls that keep the menu open (an onSelect that
/// returns a string replaces the value's detail). `opts.label` names it.
///
/// Returns { el, close(), closed: Promise<entry | null> }.
export function menu(anchor, entries, { label = null } = {}) {
  const anchorEl = anchor instanceof Element ? anchor : null;
  const rect = anchorEl ? anchorEl.getBoundingClientRect() : anchor;
  const restoreTo = anchorEl ?? document.activeElement;
  const depth = layers.length;

  const catcher = el("div", "m-menu-catch");
  catcher.setAttribute("aria-hidden", "true");
  const box = el("div", "m-menu");
  box.setAttribute("role", "menu");
  if (label) box.setAttribute("aria-label", label);
  else if (anchorEl?.getAttribute("aria-label")) box.setAttribute("aria-label", anchorEl.getAttribute("aria-label"));
  catcher.style.zIndex = String(Z + 20 + depth * 2);
  box.style.zIndex = String(Z + 20 + depth * 2 + 1);

  let closed = false;
  let resolveClosed;
  const closedP = new Promise((r) => (resolveClosed = r));
  const prevExpanded = anchorEl?.getAttribute("aria-expanded");

  const finish = (entry) => {
    if (closed) return;
    closed = true;
    dropLayer(layer);
    window.removeEventListener("resize", onResize);
    catcher.remove();
    box.remove();
    if (anchorEl) {
      if (prevExpanded == null) anchorEl.removeAttribute("aria-expanded");
      else anchorEl.setAttribute("aria-expanded", prevExpanded);
      anchorEl.classList.remove("m-menu-open");
    }
    if (restoreTo?.isConnected && typeof restoreTo.focus === "function") restoreTo.focus({ preventScroll: true });
    resolveClosed(entry ?? null);
    entry?.onSelect?.();
  };

  for (const entry of entries) {
    if (entry === "-" || entry?.separator) {
      const sep = el("div", "m-menu-sep");
      sep.setAttribute("role", "separator");
      box.append(sep);
      continue;
    }
    if (entry?.palette) {
      const row = el("div", "m-menu-palette");
      row.setAttribute("role", "group");
      if (entry.label) row.setAttribute("aria-label", entry.label);
      for (const p of entry.palette) {
        if (p.value != null) {
          const v = el("span", "val", p.value);
          const b = el("b", null, p.detail ?? "");
          v.append(b);
          row.append(v);
          continue;
        }
        const b = el("button", "m-menu-pal");
        b.type = "button";
        b.tabIndex = -1;
        b.setAttribute("role", "menuitem");
        b.setAttribute("aria-label", p.label);
        const t = el("span", null, p.text ?? p.label);
        if (p.size) t.style.fontSize = `${p.size}px`;
        b.append(t);
        b.addEventListener("click", () => {
          const next = p.onSelect?.();
          const val = row.querySelector(".val b");
          if (typeof next === "string" && val) val.textContent = next;
        });
        row.append(b);
      }
      box.append(row);
      continue;
    }
    const row = el("button", "m-menu-row");
    row.type = "button";
    row.tabIndex = -1;
    const checkable = entry.checked != null;
    row.setAttribute("role", checkable ? "menuitemcheckbox" : "menuitem");
    if (checkable) {
      row.setAttribute("aria-checked", String(!!entry.checked));
      row.classList.add("chk");
      const ck = el("span", "ck");
      ck.setAttribute("aria-hidden", "true");
      if (entry.checked) ck.innerHTML = ICONS.check;
      row.append(ck);
    }
    if (entry.role === "destructive") row.classList.add("destructive");
    if (entry.disabled) {
      row.disabled = true;
      row.setAttribute("aria-disabled", "true");
    }
    const txt = el("span", "txt", entry.label);
    if (entry.sub) txt.append(el("small", null, entry.sub));
    row.append(txt);
    if (entry.icon && glyph(entry.icon)) {
      const i = el("span", "ic");
      i.setAttribute("aria-hidden", "true");
      i.innerHTML = glyph(entry.icon);
      row.append(i);
    }
    row.addEventListener("click", () => {
      if (!entry.disabled) finish(entry);
    });
    box.append(row);
  }

  const items = () => [...box.querySelectorAll('[role^="menuitem"]:not([disabled])')];
  const layer = {
    el: box,
    escape: () => finish(null),
    tab: (e) => {
      e.preventDefault();
      finish(null);
    },
    key: (e) => {
      const list = items();
      if (!list.length) return;
      const at = list.indexOf(document.activeElement);
      let next = null;
      if (e.key === "ArrowDown") next = (at + 1) % list.length;
      else if (e.key === "ArrowUp") next = (at - 1 + list.length) % list.length;
      else if (e.key === "Home") next = 0;
      else if (e.key === "End") next = list.length - 1;
      if (next == null) return;
      e.preventDefault();
      list[next].focus();
    },
  };

  const place = () => {
    const r = anchorEl ? anchorEl.getBoundingClientRect() : rect;
    box.style.maxHeight = "";
    const size = { width: box.offsetWidth, height: box.offsetHeight };
    const p = menuPlacement(r, size, viewportNow(), insetsNow());
    box.style.top = `${p.top}px`;
    box.style.left = `${p.left}px`;
    box.style.maxHeight = p.maxHeight == null ? "" : `${p.maxHeight}px`;
    box.style.transformOrigin = p.origin;
    box.dataset.direction = p.direction;
  };
  const onResize = () => (closed ? null : place());

  catcher.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    finish(null);
  });
  catcher.addEventListener("click", () => finish(null));

  box.style.visibility = "hidden";
  document.body.append(catcher, box);
  place();
  box.style.visibility = "";
  if (anchorEl) {
    anchorEl.setAttribute("aria-expanded", "true");
    if (!anchorEl.hasAttribute("aria-haspopup")) anchorEl.setAttribute("aria-haspopup", "menu");
    anchorEl.classList.add("m-menu-open");
  }
  window.addEventListener("resize", onResize);
  pushLayer(layer);
  (items()[0] ?? box).focus({ preventScroll: true });
  if (!items().length) box.tabIndex = -1;

  return { el: box, close: () => finish(null), closed: closedP };
}

