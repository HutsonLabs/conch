// Shape colors for the BPMN editor: the paint entry on the context pad.
//
// bpmn-js ships the *capability* — `modeling.setColor(elements, colors)` is in
// the vendored bundle, and it writes `bioc:fill` / `bioc:stroke` onto the
// element's DI, which is the interchange-standard place for them — but it
// ships no UI to reach it. The official picker is a separate npm module; this
// is the same job in ~150 lines against the app's own popover, so the vendored
// bundle stays a single unmodified file.
//
// Three things worth knowing about what this writes:
//
//   - Colors are resolved to a concrete `#rrggbb` before they go in. A theme
//     token would be meaningless to every other BPMN tool, and the file has to
//     survive leaving this app.
//   - Six digits, opaque, is not a house style — it is the format. BPMN in
//     Color (OMG non-normative, the `color:` namespace bpmn-js writes beside
//     its own `bioc:`) types every color as HexColor, `#[0-9a-fA-F]{6}`: no
//     `#abc` shorthand, and transparency explicitly out of scope. bpmn-js
//     enforces it — setColor pushes the value through a canvas and throws
//     `invalid color value` on anything that doesn't serialize to six digits,
//     which is every color carrying alpha. So the picker is opened without an
//     alpha slider and pinned to hex, and toHex() gates the presets.
//   - Which means a colored element stops following the app theme. That's
//     deliberate and matches bpmn-theme.css, which repaints only the shapes
//     still wearing bpmn-js's defaults and leaves authored colors alone.
import { openColorPicker, closeColorPicker } from "./colorpicker.js";
import { div, el } from "./dom.js";

/// The preset row, in palette order. `token` is read off the live theme at
/// click time, so the swatches follow whatever scheme is loaded; `null` is the
/// reset entry, which clears bioc:* and hands the element back to the theme.
const PRESETS = [
  { name: "Default", token: null },
  { name: "Accent", token: "--accent" },
  { name: "Blue", token: "--blue" },
  { name: "Teal", token: "--teal" },
  { name: "Green", token: "--green" },
  { name: "Yellow", token: "--yellow" },
  { name: "Peach", token: "--ctp-peach" },
  { name: "Red", token: "--red" },
];

/// A drag on the picker's SV square emits on every pointermove. Each apply is
/// a command on bpmn-js's undo stack, so they're coalesced to this window —
/// enough for live feedback on the canvas, few enough that ⌘Z isn't a hundred
/// shades deep.
const APPLY_MS = 120;

/// Any CSS color → the `#rrggbb` BPMN in Color allows, or null. The canvas is
/// the same normalizer bpmn-js's setColor uses, so agreeing with it here means
/// nothing this module hands over can be rejected: `rgb()`, `hsl()` and named
/// colors all land on six digits, and anything with alpha comes back `rgba(…)`
/// and is dropped.
let hexCtx = null;
function toHex(css) {
  if (!css) return null;
  hexCtx ??= document.createElement("canvas").getContext("2d");
  hexCtx.fillStyle = "#000000";
  hexCtx.fillStyle = css; // an unparseable value leaves the sentinel in place
  const out = hexCtx.fillStyle;
  if (out === "#000000" && css.trim().toLowerCase() !== "#000000") {
    // Could be a genuine black or a rejected value; re-test against a second
    // sentinel to tell them apart.
    hexCtx.fillStyle = "#ffffff";
    hexCtx.fillStyle = css;
    if (hexCtx.fillStyle === "#ffffff") return null;
  }
  return /^#[0-9a-fA-F]{6}$/.test(out) ? out : null;
}

/// Resolve a theme token to the concrete color that goes in the file. Returns
/// null for the reset entry, for a token the current theme doesn't define, and
/// for one BPMN can't carry (a token with alpha).
function resolve(token) {
  if (!token) return null;
  return toHex(getComputedStyle(document.documentElement).getPropertyValue(token).trim());
}

/// The elements a color applies to: the whole selection when the clicked shape
/// is part of it, otherwise just that shape — the same rule the rest of the
/// context pad follows.
function targets(element, selection) {
  const sel = selection.get();
  return sel.length > 1 && sel.includes(element) ? sel : [element];
}

// --- The popover -------------------------------------------------------------

let openPop = null;
let popTeardown = null;

export function closeBpmnColors() {
  // State cleared and node pulled before teardown runs: teardown closes the
  // color picker, which flushes a pending pick into setColor, and a throw
  // there must not strand this popover on screen with no way to dismiss it.
  const [el, done] = [openPop, popTeardown];
  openPop = null;
  popTeardown = null;
  el?.remove();
  done?.();
}

/// One row of swatches — a label, the presets, and the custom button that
/// hands off to the app's picker. `apply(color)` takes a `#rrggbb` or null for
/// reset. Every call goes through this: setColor is the one thing here that
/// can throw, and it must not take the popovers down with it.
function swatchRow(label, current, applyColor) {
  const apply = (color) => {
    try {
      applyColor(color);
    } catch (err) {
      // Unreachable while toHex() and the pinned picker hold, and a warning
      // rather than a toast because the user's next click still works.
      console.warn(`bpmn: setColor rejected ${color}`, err);
    }
  };
  const row = div("bpmn-colors-row");
  row.appendChild(div("bpmn-colors-label", label));
  const wrap = div("bpmn-colors-swatches");
  for (const preset of PRESETS) {
    const b = el("button", "bpmn-colors-swatch");
    b.type = "button";
    b.title = preset.name;
    b.setAttribute("aria-label", `${label}: ${preset.name}`);
    const color = resolve(preset.token);
    if (color) b.style.background = color;
    else b.classList.add("bpmn-colors-none"); // the reset entry wears a slash
    // Deliberately left open: setColor re-renders the shape, which closes the
    // context pad, and diagram-js only reopens it on a *selection* change — so
    // a popover that dismissed itself here would strand the user re-clicking a
    // shape that is already selected. Staying open also means fill and stroke
    // are one visit. Escape or a click outside dismisses.
    b.addEventListener("click", () => apply(color));
    wrap.appendChild(b);
  }
  // Custom opens the same SV-square popover the code editor uses for color
  // literals, so there's one color UI in the app rather than two.
  const custom = el("button", "bpmn-colors-swatch bpmn-colors-custom");
  custom.type = "button";
  custom.title = "Custom…";
  custom.setAttribute("aria-label", `${label}: custom color`);
  custom.addEventListener("click", () => {
    let timer = null;
    let pending = null;
    const flush = () => {
      timer = null;
      if (pending != null) apply(pending);
      pending = null;
    };
    openColorPicker({
      anchor: custom.getBoundingClientRect(),
      color: toHex(current()) || "#ffffff",
      // BPMN has no transparency and one syntax, so neither does the picker:
      // no alpha slider, no hex → rgb → hsl cycling on the value line. Left as
      // defaults it emits `#rrggbbaa` the moment alpha moves, which setColor
      // throws on — the pick was silently lost and the throw, unwinding out of
      // onClose, left both popovers undismissable.
      alpha: false,
      format: "hex",
      onChange: (text) => {
        pending = text;
        if (timer == null) timer = setTimeout(flush, APPLY_MS);
      },
      // The last move may still be sitting in the debounce when the picker
      // closes; without this the committed color isn't the one on screen.
      onClose: () => {
        clearTimeout(timer);
        flush();
      },
    });
  });
  wrap.appendChild(custom);
  row.appendChild(wrap);
  return row;
}

/// Open the fill/stroke popover next to `anchor` (a DOMRect).
function openPopover(anchor, elements, modeling) {
  closeBpmnColors();
  const first = elements[0];
  const di = () => first?.di ?? {};

  const pop = div("bpmn-colors");
  pop.appendChild(swatchRow("Fill", () => di()["bioc:fill"] ?? di().fill,
    (color) => modeling.setColor(elements, { fill: color })));
  pop.appendChild(swatchRow("Stroke", () => di()["bioc:stroke"] ?? di().stroke,
    (color) => modeling.setColor(elements, { stroke: color })));

  // Measure hidden, then place: below the pad entry, flipped above when there
  // is no room, clamped to the viewport. Same rules as the color picker.
  pop.style.visibility = "hidden";
  document.body.appendChild(pop);
  const r = pop.getBoundingClientRect();
  const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
  const left = clamp(anchor.left - 8, 6, window.innerWidth - r.width - 6);
  let top = anchor.bottom + 6;
  if (top + r.height > window.innerHeight - 6) top = Math.max(6, anchor.top - r.height - 6);
  pop.style.left = `${left}px`;
  pop.style.top = `${top}px`;
  pop.style.visibility = "";

  // A pointerdown inside the app's color picker must not dismiss us — the
  // picker is a sibling in <body>, not a child of this popover.
  const onDown = (ev) => {
    if (pop.contains(ev.target) || ev.target?.closest?.(".color-picker")) return;
    closeBpmnColors();
  };
  const onKey = (ev) => {
    if (ev.key !== "Escape") return;
    ev.stopPropagation();
    closeBpmnColors();
  };
  window.addEventListener("pointerdown", onDown, true);
  window.addEventListener("keydown", onKey, true);

  openPop = pop;
  popTeardown = () => {
    window.removeEventListener("pointerdown", onDown, true);
    window.removeEventListener("keydown", onKey, true);
    closeColorPicker();
  };
}

// --- The diagram-js module ---------------------------------------------------

/// A context pad provider is just an object with getContextPadEntries that
/// registers itself; bpmn-js merges every provider's entries, so this adds one
/// button without replacing the stock pad.
function ColorContextPadProvider(contextPad, modeling, selection) {
  this._modeling = modeling;
  this._selection = selection;
  contextPad.registerProvider(this);
}

ColorContextPadProvider.$inject = ["contextPad", "modeling", "selection"];

ColorContextPadProvider.prototype.getContextPadEntries = function (element) {
  // Labels take their color from the shape they belong to, and the root has
  // nothing to paint — offering the entry there would just no-op.
  if (element.labelTarget || !element.parent) return {};
  const modeling = this._modeling;
  const selection = this._selection;
  return {
    "set-color": {
      group: "edit",
      className: "bpmn-color-entry",
      title: "Set color",
      action: {
        click: (event, el) => {
          const anchor = event.currentTarget?.getBoundingClientRect?.()
            ?? { left: event.clientX, right: event.clientX, top: event.clientY, bottom: event.clientY };
          openPopover(anchor, targets(el, selection), modeling);
          // The pad's own click handling would re-run on the element beneath.
          event.preventDefault();
          event.stopPropagation();
        },
      },
    },
  };
};

/// Hand this to BpmnModeler's `additionalModules`.
export const bpmnColorModule = {
  __init__: ["bpmnColorContextPad"],
  bpmnColorContextPad: ["type", ColorContextPadProvider],
};
