// The D-pad on the phone's session screen (design/iphone/session.html F–J;
// design/plans/iphone-redesign.md §3 "The D-pad", DP2): four arrow wedges
// round a center Enter on one circle of thin glass over the terminal, with
// the keyboard down. It sends keys and nothing else: no approve, stop or
// delete, and no haptics (Q31).
//
// The model is dpad.js's (sizes, hit testing, bytes, repeat, fade, spots,
// the flick, placement); this module draws it into the session screen's
// layer (mobileSession.js attachSession) and wires the touches:
//   - a press sends at once, holding repeats (400ms, then every 83ms),
//     sliding onto another wedge changes direction, sliding off stops;
//   - untouched for 4s it fades to 35% (never under VoiceOver, Increase
//     Contrast or Reduce Transparency), and a faded pad's first touch still
//     sends (Q26);
//   - the grabber drags it (the keys stop listening while it's lifted) to
//     the nearest of four spots, remembered per orientation (mobileStore
//     dpadSpot), or a flick at the edge tucks it into a 26pt tab (dpadTucked
//     `{ side, y }`) that brings it back on a tap and slides along the edge;
//   - hidden while the keyboard is up (m-keyboard, body[data-mkb] /
//     [data-mtyping]); the top folds while it's on (collapseTop "dpad").
// Bytes go in through xterm's own input(), as the key row's do
// (mobileTyping.js), so the size claim and the paste gate see them; DECCKM
// comes from terminals.js promptState().appCursor. Nothing here focuses the
// terminal: the keyboard never opens by itself (Q28).
//
// On its side with the keyboard down (session K, DP4) the pad stops
// floating: it takes placement()'s 160pt column on the hand's side, inside
// the ear, and the column carries the chrome — the title with its state (a
// tap goes back, as the edge swipe does), then the keyboard, the D-pad
// switch and ⋯ in one group. The terminal gets the rest of the width
// (body[data-mdpad="column"], dpad.css), so its columns change and the
// phone's size claim follows (terminals.js scheduleFit, claimFront).
//
// Turned on from the session (the bar's switch, ⋯'s item), the top and the
// bar stay up with the pad standing 14pt over the bar (session L) until the
// first press on the pad folds them away, the pad sliding down into the
// thumb zone; a session that opens with the pad on (Settings › Keyboard)
// opens folded. The capsule's tap brings them back, until the next press.
//
// Hooks:
//   dpadOn() / setDpadOn(on)   the `mobile.dpad` setting
//   onDpad(fn)                 fn(state) whenever the pad is laid out again
//   dpadState()                { on, mode, spot, tucked, size } now
//   setDpadColumn(on)          landscape draws the column (on; off floats
//                              the pad in landscape as in portrait)
//   showSessionChrome(on)      unfold the top and the bar while the pad is
//                              on (the capsule's tap does this; session L)
import { el } from "./dom.js";
import { attachSession, collapseTop, currentSession } from "./mobileSession.js";
import { getSetting, setSettings, onSettingsChange } from "./settings.js";
import { storeGet, storeSet } from "./mobileStore.js";
import { activeTerm, promptState, scheduleFit, claimFront } from "./terminals.js";
import { showKeyboard } from "./mobileTyping.js";
import { dpadSize } from "./mobileSettingsKeyboard.js";
import { KIT_ICONS, ICONS } from "./mobileIcons.js";
import { menu } from "./mobileSheet.js";
import {
  geometry, hitTest, padBytes, createRepeat, fadeOpacity, touchPad, snapSpots, nearestSpot,
  tuckOnFlick, placement, HIT_SLOP, FADE, TUCK_TAB,
} from "./dpad.js";

// The five keys in VoiceOver's reading order (session G note 5).
const KEYS = [
  { key: "up", label: "Up arrow" },
  { key: "left", label: "Left arrow" },
  { key: "enter", label: "Enter" },
  { key: "right", label: "Right arrow" },
  { key: "down", label: "Down arrow" },
];
// The grabber's actions, one per spot (session H note 1), and the tuck.
const SPOTS = [
  { id: "low-left", label: "Bottom left" },
  { id: "low-right", label: "Bottom right" },
  { id: "high-left", label: "Top left" },
  { id: "high-right", label: "Top right" },
];
// A drag starts once the finger has moved this far (a tap opens the actions).
const DRAG_SLOP = 6;

let columnMode = true;
let current = null; // the mounted pad's API, while a session screen is up
const subs = new Set();
let last = { on: false, mode: "hidden", spot: null, tucked: null, size: "medium" };

/// Is the pad on (the `mobile.dpad` setting)?
export const dpadOn = () => !!getSetting("mobile.dpad");
/// Turn the pad on or off (the bar's switch, ⋯'s item, Settings › Keyboard).
export function setDpadOn(on) {
  setSettings({ "mobile.dpad": !!on });
}
/// fn(state) each time the pad is laid out. Returns the unsubscribe.
export function onDpad(fn) {
  subs.add(fn);
  return () => subs.delete(fn);
}
/// Where the pad is now: `{ on, mode, spot, tucked, size }`.
export const dpadState = () => ({ ...last });
/// Landscape draws placement()'s column (session K), the terminal's columns
/// beside it; off, the pad floats in landscape as in portrait.
export function setDpadColumn(on) {
  columnMode = !!on;
  current?.layout();
}
/// Unfold the session's top and its bar while the pad is on (or fold them
/// again): the pad stands 14pt above the full bar (session L).
export function showSessionChrome(on = true) {
  current?.chrome(!!on);
}

attachSession(({ layer, session, ctx }) => mount(layer, session, ctx));

/// The tucked state as kept: `{ side, y }` (an older bare side reads as one
/// with no y).
function readTucked() {
  const t = storeGet("dpadTucked");
  if (t === "left" || t === "right") return { side: t, y: null };
  if (t && (t.side === "left" || t.side === "right")) return { side: t.side, y: Number.isFinite(t.y) ? t.y : null };
  return null;
}

const reduceMotion = () => !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

function mount(layer, session, ctx) {
  const html = document.documentElement;
  const body = document.body;
  const off = [];
  const listen = (target, type, fn, opts) => {
    target.addEventListener(type, fn, opts);
    off.push(() => target.removeEventListener(type, fn, opts));
  };

  // --- the drawing ------------------------------------------------------------
  // The pad is a hit area 8pt past the rim (dpad.js HIT_SLOP) holding the
  // glass circle; the wedges and Enter are buttons, in reading order.
  const pad = el("div", "m-dpad");
  pad.setAttribute("role", "group");
  pad.setAttribute("aria-label", "Arrow keys");
  const face = el("div", "m-dpad-face");
  const buttons = new Map();
  for (const k of KEYS) {
    const b = el("button", k.key === "enter" ? "m-dp-ok" : `m-dp-w ${k.key}`);
    b.type = "button";
    b.dataset.key = k.key;
    b.setAttribute("aria-label", k.label);
    b.innerHTML = KIT_ICONS[k.key === "enter" ? "return" : "chevron-right"] ?? "";
    buttons.set(k.key, b);
    face.append(b);
  }
  pad.append(face);

  const handle = el("button", "m-dpad-handle m-slop");
  handle.type = "button";
  handle.setAttribute("aria-label", "Move D-pad");
  handle.setAttribute("aria-roledescription", "grabber");
  handle.setAttribute("aria-haspopup", "menu");
  handle.setAttribute("aria-description", SPOTS.map((s) => s.label).join(", ") + ", or Tuck away");

  const tab = el("button", "m-dpad-tab");
  tab.type = "button";
  tab.setAttribute("aria-label", "Show D-pad");
  const puck = el("span", "m-dpad-puck");
  puck.setAttribute("aria-hidden", "true");
  puck.innerHTML = KIT_ICONS.dpad ?? "";
  tab.append(puck);

  const slots = SPOTS.map(() => {
    const s = el("span", "m-dpad-slot");
    s.setAttribute("aria-hidden", "true");
    return s;
  });

  // The safe areas and the bar's height, as the stylesheets resolve them.
  const probe = el("div", "m-dpad-probe");
  probe.setAttribute("aria-hidden", "true");

  // The switch on the session bar, first in the group with the keyboard
  // (session L note 1): filled while on, read "D-pad, on, switch".
  const ses = layer.closest(".m-ses");
  const barSwitch = dpadSwitch("m-ses-dpad m-gc");
  const keys = ses?.querySelector(".m-ses-keys");
  keys?.prepend(barSwitch);

  // Landscape's column (session K note 3): the title with its state, then
  // the keyboard, the D-pad switch and ⋯ in one group. Back is the edge
  // swipe, or the title.
  const col = el("div", "m-dpad-col");
  const colTitle = el("div", "m-dpad-col-title m-glass");
  colTitle.setAttribute("role", "heading");
  colTitle.setAttribute("aria-level", "1");
  colTitle.setAttribute("aria-description", "Double-tap to go back");
  colTitle.addEventListener("click", (e) => {
    e.stopPropagation();
    ctx?.pop?.();
  });
  const tools = el("div", "m-dpad-tools m-glass");
  tools.setAttribute("role", "group");
  tools.setAttribute("aria-label", "Session tools");
  const colKbd = toolBtn("keyboard", "Show keyboard", () => showKeyboard());
  colKbd.classList.add("m-dpad-kbd");
  const colSwitch = dpadSwitch("m-dpad-sw m-gc");
  const colMore = toolBtn("ellipsis", "Session menu", () => openMenu(colMore));
  colMore.classList.add("m-dpad-more");
  tools.append(colKbd, colSwitch, colMore);
  col.append(colTitle, tools);
  col.hidden = true;

  // The title follows the session's own (mobileSession.js paints it).
  const srcTitle = ses?.querySelector(".m-ses-title");
  const mirror = () => {
    if (!srcTitle) return;
    const copy = [...srcTitle.childNodes].map((n) => n.cloneNode(true));
    // A copy, not the screen's own: none of the classes or ids the session
    // screen and its states look theirs up by.
    for (const n of copy) {
      if (n.nodeType !== 1) continue;
      for (const e of [n, ...n.querySelectorAll("*")]) {
        e.removeAttribute("id");
        for (const c of [...e.classList]) {
          if (!/^m-(ses|sst)-/.test(c)) continue;
          e.classList.remove(c);
          if (c === "m-ses-name") e.classList.add("m-dpad-col-name");
          if (c === "m-ses-state") e.classList.add("m-dpad-col-state");
        }
      }
    }
    colTitle.replaceChildren(...copy);
    colTitle.setAttribute("aria-label", srcTitle.getAttribute("aria-label") ?? "");
  };
  const titleWatch = new MutationObserver(mirror);
  if (srcTitle) titleWatch.observe(srcTitle, { childList: true, subtree: true, characterData: true, attributes: true });
  mirror();

  layer.append(probe, ...slots, col, pad, handle, tab);

  // The touches on the pad, its grabber and its tab are theirs: never the
  // edge swipe's (Back), the terminal's scroll or its long press.
  for (const t of [pad, handle, tab]) {
    listen(t, "touchstart", (e) => e.stopPropagation(), { passive: true });
    listen(t, "contextmenu", (e) => e.preventDefault());
  }

  // --- where it goes ----------------------------------------------------------
  let chromeOpen = false; // the capsule tapped: full top and bar back
  let kbUp = body.hasAttribute("data-mkb");
  let geom = geometry("medium");
  let place = { mode: "hidden" };
  let frame = null; // { vw, vh, insets, barHeight, ox, oy }
  let dragging = null; // the grabber's drag
  let tabDrag = null;

  const orientation = () => (window.innerWidth > window.innerHeight ? "landscape" : "portrait");
  // Large is the default at the accessibility text sizes (session M); a
  // size picked in Settings › Keyboard stays as picked.
  const sizeName = () => dpadSize({
    size: getSetting("mobile.dpad.size") ?? "medium",
    chosen: !!getSetting("mobile.dpad.sizeChosen"),
    ax: html.hasAttribute("data-ax"),
  });
  const measure = () => {
    const r = layer.getBoundingClientRect();
    const cs = getComputedStyle(probe);
    const px = (v) => parseFloat(v) || 0;
    return {
      vw: r.width || window.innerWidth,
      vh: r.height || window.innerHeight,
      insets: { top: px(cs.paddingTop), right: px(cs.paddingRight), bottom: px(cs.paddingBottom), left: px(cs.paddingLeft) },
      barHeight: px(cs.height),
    };
  };
  const spotsNow = () => snapSpots({ width: frame.vw, height: frame.vh }, frame.insets, geom.size, { minimized: !chromeOpen, height: frame.barHeight });

  const at = (node, x, y) => {
    node.style.left = `${x}px`;
    node.style.top = `${y}px`;
  };

  function layout() {
    const on = dpadOn();
    const typing = body.hasAttribute("data-mtyping");
    const size = sizeName();
    geom = geometry(size);
    frame = measure();
    const orient = orientation();
    const spot = storeGet("dpadSpot")?.[orient] ?? null;
    const tucked = readTucked();
    place = on
      ? placement({
          orientation: orient === "landscape" && columnMode ? "landscape" : "portrait",
          hand: getSetting("mobile.dpad.hand") ?? "right",
          keyboardUp: kbUp || typing,
          barMinimized: !chromeOpen,
          spot,
          tucked: tucked?.side ?? null,
          viewport: { width: frame.vw, height: frame.vh },
          insets: frame.insets,
          size,
          barHeight: frame.barHeight,
        })
      : { mode: "hidden" };

    // The column holds the chrome itself; floating, the top folds and the
    // bar steps aside unless the capsule's tap brought them back.
    const column = place.mode === "column";
    const folded = on && (column || !chromeOpen);
    collapseTop("dpad", folded);
    const was = body.dataset.mdpad ?? "";
    if (folded) body.dataset.mdpad = place.mode;
    else delete body.dataset.mdpad;
    if (column) body.dataset.mdpadSide = place.side;
    else delete body.dataset.mdpadSide;
    col.hidden = !column;
    if (column) col.style.left = `${place.column.x}px`;
    // The terminal's room changed (the column, the bar folding): it fits
    // again, and the phone claims the pty's new size (session K note 1).
    if ((body.dataset.mdpad ?? "") !== was) claimSoon();

    for (const b of [barSwitch, colSwitch]) b.setAttribute("aria-checked", String(on));

    pad.style.setProperty("--dp", `${geom.size}px`);
    pad.style.setProperty("--dp-ok", `${geom.enter}px`);
    for (const s of slots) s.style.setProperty("--dp", `${geom.size}px`);

    const floating = place.mode === "float" || place.mode === "column";
    pad.hidden = !floating;
    handle.hidden = place.mode !== "float";
    tab.hidden = place.mode !== "tucked";
    if (floating && !dragging) at(pad, place.pad.x - HIT_SLOP, place.pad.y - HIT_SLOP);
    if (place.mode === "float" && !dragging) at(handle, place.handle.cx, place.handle.y);
    if (place.mode === "tucked") {
      const t = place.tab;
      const y = clampTabY(tucked?.y ?? t.y);
      tab.classList.toggle("left", t.side === "left" || place.side === "left");
      at(tab, t.hit.x, y);
    }
    pad.dataset.mode = place.mode;
    if (!floating) release();
    paintHints();
    paintFade();

    last = { on, mode: place.mode, spot: place.spot ?? null, tucked: place.mode === "tucked" ? readTucked() : null, size };
    for (const fn of subs) {
      try {
        fn(dpadState());
      } catch (e) {
        console.error(e);
      }
    }
  }
  const clampTabY = (y) => {
    const top = frame.insets.top + 52;
    const bottom = frame.vh - frame.insets.bottom - TUCK_TAB.height;
    return Math.round(Math.max(top, Math.min(bottom, y)));
  };

  // VoiceOver's hint names who the keys go to (session G note 5).
  function paintHints() {
    const cur = session()?.current;
    const who = cur?.agent ?? cur?.title ?? "the terminal";
    for (const b of buttons.values()) b.setAttribute("aria-description", `Sends to ${who}`);
  }

  // --- the fade -----------------------------------------------------------------
  let touched = performance.now();
  let fadeTimer = 0;
  const faded = () => pad.classList.contains("idle");
  function paintFade() {
    clearTimeout(fadeTimer);
    const idleMs = held ? 0 : performance.now() - touched;
    const o = fadeOpacity({
      idleMs,
      fade: getSetting("mobile.dpad.fade") !== false,
      voiceOver: html.hasAttribute("data-vo") && html.dataset.vo !== "false",
      increaseContrast: html.dataset.contrast === "more",
      reduceTransparency: html.dataset.glass === "solid",
    });
    const idle = o < 1;
    for (const n of [pad, handle, tab]) n.classList.toggle("idle", idle);
    if (!idle && !held && !dragging && !tabDrag) {
      const left = FADE.afterMs - idleMs;
      fadeTimer = setTimeout(paintFade, Math.max(16, left));
    }
  }
  const wake = () => {
    touched = performance.now();
    paintFade();
  };

  // --- pressing -------------------------------------------------------------------
  let repeat = createRepeat({ enabled: getSetting("mobile.dpad.repeat") !== false });
  let held = null; // the pointer id pressing the pad
  let repeatTimer = 0;
  // A press made by a pointer: the click that follows it is not another press.
  let pointerAt = -Infinity;

  const send = (keys) => {
    if (!keys.length) return;
    const t = activeTerm();
    if (!t) return;
    const appCursor = !!promptState()?.appCursor;
    for (const k of keys) {
      const bytes = padBytes(k, { appCursor });
      if (bytes) t.input(bytes, true);
    }
  };
  const paintOn = () => {
    const k = held != null ? repeat.key() : null;
    for (const [key, b] of buttons) b.classList.toggle("on", key === k);
  };
  const schedule = () => {
    clearTimeout(repeatTimer);
    const next = repeat.nextAt();
    if (next == null) return;
    repeatTimer = setTimeout(() => {
      send(repeat.tick());
      schedule();
    }, Math.max(0, next - Date.now()));
  };
  const keyAt = (e) => {
    const r = face.getBoundingClientRect();
    const k = geom.size / (r.width || geom.size); // undo the lift's scale
    return hitTest((e.clientX - r.left) * k, (e.clientY - r.top) * k, geom);
  };
  function release() {
    clearTimeout(repeatTimer);
    repeat.up();
    held = null;
    paintOn();
  }

  listen(pad, "pointerdown", (e) => {
    if (dragging || held != null || e.button > 0) return;
    e.preventDefault(); // no focus, no selection, no callout
    const key = keyAt(e);
    // A faded pad's first touch sends its key (Q26).
    const t = touchPad(key, { faded: faded() });
    if (!t.send) return;
    pointerAt = performance.now();
    held = e.pointerId;
    pad.setPointerCapture?.(e.pointerId);
    wake();
    send(repeat.down(t.send));
    paintOn();
    schedule();
  });
  listen(pad, "pointermove", (e) => {
    if (held !== e.pointerId) return;
    send(repeat.move(keyAt(e)));
    paintOn();
    schedule();
  });
  const up = (e) => {
    if (held !== e.pointerId) return;
    pointerAt = performance.now();
    release();
    foldAfterPress();
    wake();
  };
  listen(pad, "pointerup", up);
  listen(pad, "pointercancel", up);
  listen(pad, "lostpointercapture", up);
  // VoiceOver's double-tap, Full Keyboard Access, Switch Control: a click
  // with no pointer press before it sends once.
  for (const [key, b] of buttons) {
    listen(b, "click", (e) => {
      e.stopPropagation();
      if (performance.now() - pointerAt < 800) return;
      wake();
      send([key]);
      foldAfterPress();
    });
  }

  // --- moving it by the grabber -------------------------------------------------------
  const showSlots = (on) => {
    if (on) {
      for (const [i, s] of spotsNow().entries()) at(slots[i], s.x, s.y);
    }
    for (const s of slots) s.classList.toggle("on", on);
  };
  const padCenter = () => {
    const x = parseFloat(pad.style.left) + HIT_SLOP + geom.size / 2;
    const y = parseFloat(pad.style.top) + HIT_SLOP + geom.size / 2;
    return { x, y };
  };
  const toSpot = (id) => {
    const o = orientation();
    const all = storeGet("dpadSpot") ?? {};
    storeSet("dpadSpot", { portrait: null, landscape: null, ...all, [o]: id });
    storeSet("dpadTucked", null);
  };
  const tuck = (side, y) => storeSet("dpadTucked", { side, y: Math.round(y) });
  /// Move with the motion setting: a spring, or a cross-fade under Reduce
  /// Motion (session H note 2).
  const settle = (nodes) => {
    if (!reduceMotion()) return;
    for (const n of nodes) n.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: "ease-out" });
  };

  listen(handle, "pointerdown", (e) => {
    if (e.button > 0 || place.mode !== "float") return;
    e.preventDefault();
    handle.setPointerCapture?.(e.pointerId);
    release();
    dragging = {
      id: e.pointerId, x: e.clientX, y: e.clientY, live: false,
      px: parseFloat(pad.style.left), py: parseFloat(pad.style.top),
      hx: parseFloat(handle.style.left), hy: parseFloat(handle.style.top),
      samples: [{ t: e.timeStamp, x: e.clientX, y: e.clientY }],
    };
    wake();
  });
  listen(handle, "pointermove", (e) => {
    const d = dragging;
    if (!d || d.id !== e.pointerId) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (!d.live && Math.hypot(dx, dy) < DRAG_SLOP) return;
    if (!d.live) {
      d.live = true;
      // Lifted: it grows a little, its keys stop listening (session H).
      pad.classList.add("lift");
      for (const n of [pad, handle]) n.classList.add("drag");
      body.toggleAttribute("data-mdpad-drag", true);
      showSlots(true);
    }
    at(pad, d.px + dx, d.py + dy);
    at(handle, d.hx + dx, d.hy + dy);
    d.samples.push({ t: e.timeStamp, x: e.clientX, y: e.clientY });
    if (d.samples.length > 6) d.samples.shift();
  });
  const drop = (e) => {
    const d = dragging;
    if (!d || d.id !== e.pointerId) return;
    dragging = null;
    pad.classList.remove("lift");
    for (const n of [pad, handle]) n.classList.remove("drag");
    body.removeAttribute("data-mdpad-drag");
    showSlots(false);
    // The click that follows a pointer on the grabber is that pointer's.
    handleClickAt = performance.now();
    if (!d.live) {
      if (e.type === "pointerup") openSpots();
      layout();
      return;
    }
    // The finger's speed over its last moves, in pt/s.
    const first = d.samples[0];
    const lastS = d.samples.at(-1);
    const dt = Math.max(1, lastS.t - first.t);
    const recent = e.timeStamp - lastS.t < 80;
    const v = recent ? { x: ((lastS.x - first.x) / dt) * 1000, y: ((lastS.y - first.y) / dt) * 1000 } : { x: 0, y: 0 };
    const c = padCenter();
    const side = tuckOnFlick(v, c, { width: frame.vw, height: frame.vh });
    if (side) tuck(side, parseFloat(pad.style.top) + HIT_SLOP - 26);
    else toSpot(nearestSpot(c, spotsNow()).id);
    layout();
    settle(side ? [tab] : [pad, handle]);
    wake();
  };
  listen(handle, "pointerup", drop);
  listen(handle, "pointercancel", drop);
  // A click with no drag (VoiceOver's double-tap, a key): the spots as actions.
  let handleClickAt = -Infinity;
  listen(handle, "click", (e) => {
    e.stopPropagation();
    if (performance.now() - handleClickAt < 800) return;
    openSpots();
  });

  /// The grabber's actions: one per spot, and the tuck (session H note 1).
  function openSpots() {
    const entries = [
      ...SPOTS.map((s) => ({ label: s.label, onSelect: () => { toSpot(s.id); layout(); settle([pad, handle]); } })),
      { label: "Tuck away", onSelect: () => {
        const c = padCenter();
        tuck(c.x >= frame.vw / 2 ? "right" : "left", parseFloat(pad.style.top) + HIT_SLOP - 26);
        layout();
        settle([tab]);
      } },
    ];
    menu(handle, entries, { label: "Move D-pad" });
  }

  // --- the tuck tab -----------------------------------------------------------------------
  listen(tab, "pointerdown", (e) => {
    if (e.button > 0) return;
    e.preventDefault();
    tab.setPointerCapture?.(e.pointerId);
    tabDrag = { id: e.pointerId, y: e.clientY, top: parseFloat(tab.style.top), live: false };
    wake();
  });
  listen(tab, "pointermove", (e) => {
    const d = tabDrag;
    if (!d || d.id !== e.pointerId) return;
    const dy = e.clientY - d.y;
    if (!d.live && Math.abs(dy) < DRAG_SLOP) return;
    d.live = true;
    tab.classList.add("drag");
    tab.style.top = `${clampTabY(d.top + dy)}px`;
  });
  const tabUp = (e) => {
    const d = tabDrag;
    if (!d || d.id !== e.pointerId) return;
    tabDrag = null;
    tab.classList.remove("drag");
    pointerAt = performance.now();
    if (d.live) {
      // Slid along the edge: it stays tucked, there (session J note 2).
      tuck(readTucked()?.side ?? "right", parseFloat(tab.style.top));
      layout();
    } else if (e.type === "pointerup") untuck();
    wake();
  };
  listen(tab, "pointerup", tabUp);
  listen(tab, "pointercancel", tabUp);
  listen(tab, "click", (e) => {
    e.stopPropagation();
    if (performance.now() - pointerAt < 800) return;
    untuck();
  });
  function untuck() {
    storeSet("dpadTucked", null);
    layout();
    settle([pad, handle]);
    wake();
  }

  // --- what moves it --------------------------------------------------------------------
  listen(window, "m-keyboard", (e) => {
    kbUp = !!e.detail?.up;
    layout();
  });
  // Turned: laid out now, and again once the safe areas have followed.
  listen(window, "resize", () => {
    layout();
    requestAnimationFrame(() => current === api && layout());
  });
  const watch = new MutationObserver(() => {
    const k = body.hasAttribute("data-mkb");
    if (k !== kbUp) kbUp = k;
    layout();
  });
  watch.observe(body, { attributes: true, attributeFilter: ["data-mkb", "data-mtyping"] });
  const watchHtml = new MutationObserver(() => layout());
  watchHtml.observe(html, { attributes: true, attributeFilter: ["data-vo", "data-contrast", "data-glass", "data-ax"] });
  const offSettings = onSettingsChange((patch) => {
    if (!Object.keys(patch).some((k) => k === "mobile.dpad" || k.startsWith("mobile.dpad."))) return;
    if ("mobile.dpad.repeat" in patch) {
      release();
      repeat = createRepeat({ enabled: getSetting("mobile.dpad.repeat") !== false });
    }
    // Turned on here (the bar's switch, ⋯'s item): the top and the bar stay
    // up — the switch stays under the finger — until the first press on the
    // pad folds them (session L). Off: nothing to fold for.
    if ("mobile.dpad" in patch) chromeOpen = !!patch["mobile.dpad"];
    layout();
  });
  // The folded capsule's tap brings the top and the bar back (session F
  // note 6); the pad stands above the bar then (session L).
  const mini = layer.closest(".m-ses")?.querySelector(".m-ses-mini");
  if (mini) listen(mini, "click", () => {
    if (dpadOn()) chrome(true);
  });
  // The agent's name in the hint follows the session in front.
  const hintTimer = setInterval(paintHints, 1500);

  function chrome(on) {
    chromeOpen = on;
    layout();
  }
  /// The top and bar, brought back by the capsule or by turning the pad on,
  /// fold away again once the pad is used (session L note 2): after the
  /// press, so the pad never moves under a finger.
  function foldAfterPress() {
    if (chromeOpen && place.mode === "float") chrome(false);
  }

  let claimRaf = 0;
  function claimSoon() {
    cancelAnimationFrame(claimRaf);
    claimRaf = requestAnimationFrame(() => {
      scheduleFit();
      claimRaf = requestAnimationFrame(() => claimFront());
    });
  }

  /// A D-pad switch: on the bar, and in landscape's column.
  function dpadSwitch(cls) {
    const b = el("button", `${cls} m-dpad-switch`);
    b.type = "button";
    b.setAttribute("role", "switch");
    b.setAttribute("aria-label", "D-pad");
    b.setAttribute("aria-checked", String(dpadOn()));
    b.innerHTML = KIT_ICONS.dpad ?? "";
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      setDpadOn(!dpadOn());
    });
    return b;
  }
  function toolBtn(icon, label, run) {
    const b = el("button", "m-gc");
    b.type = "button";
    b.setAttribute("aria-label", label);
    b.innerHTML = KIT_ICONS[icon] ?? ICONS[icon] ?? "";
    b.addEventListener("click", (e) => {
      e.stopPropagation(); // the menus they open close on a click at the window
      run(e);
    });
    return b;
  }
  /// ⋯ from the column: the session's own menu, hanging off this button.
  async function openMenu(btn) {
    const m = currentSession();
    const cur = m?.current ? { ...m.current, tab: m.current.ref, ref: m.full(m.current.ref) } : null;
    (await import("./mobileSessionMenu.js")).openSessionMenu(btn, cur);
  }

  const api = { layout, chrome };
  current = api;
  // The layer is laid out once the screen is in the document.
  layout();
  // ...and only then springs between spots: never from where it was made.
  requestAnimationFrame(() => {
    if (current !== api) return;
    layout();
    requestAnimationFrame(() => {
      for (const n of [pad, handle, tab]) n.classList.add("ready");
    });
  });

  return () => {
    clearTimeout(fadeTimer);
    clearTimeout(repeatTimer);
    clearInterval(hintTimer);
    cancelAnimationFrame(claimRaf);
    titleWatch.disconnect();
    watch.disconnect();
    watchHtml.disconnect();
    offSettings();
    for (const f of off) f();
    if (current === api) {
      current = null;
      collapseTop("dpad", false);
      delete body.dataset.mdpad;
      delete body.dataset.mdpadSide;
      body.removeAttribute("data-mdpad-drag");
      last = { ...last, mode: "hidden" };
    }
    for (const n of [probe, ...slots, col, pad, handle, tab, barSwitch]) n.remove();
  };
}
