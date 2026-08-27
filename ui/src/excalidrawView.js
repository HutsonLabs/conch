// The .excalidraw canvas view: draws a parsed scene, and pans/zooms it.
//
// Read-only by design. Excalidraw's editor is a React application; what's
// portable is the *format*, and the format is JSON drawn with Rough.js —
// so this renders the drawing, and the header's toggle flips to the JSON when
// you want to change something. That division is the same one .ipynb and .svg
// already use here, and it's the honest one: an agent that writes a diagram
// gets it rendered, and a human who wants to redraw one opens Excalidraw.
//
// The drawing half lives here; everything decidable without a canvas is in
// excalidrawScene.js, where it's tested.
import rough from "../vendor/roughjs/rough.esm.js";
import { getStroke } from "../vendor/perfect-freehand/perfect-freehand.esm.js";
import { div, el } from "./dom.js";
import {
  sceneBounds, fitTransform, roughOptions, cornerRadius, opacityOf,
  imageDataUrl, fontString, textLayout, isDrawn,
} from "./excalidrawScene.js";

const MIN_SCALE = 0.05;
const MAX_SCALE = 8;

/// Draw `scene` into `host`. `onActions(list)` takes this view's contributions
/// to the pane header — fit, zoom, and the scene's element count — so the
/// canvas needs no toolbar of its own; it's optional, and a caller that omits
/// it gets a bare canvas with its wheel and keyboard zoom intact.
/// Returns a dispose function — the view holds a ResizeObserver and
/// window-level pointer listeners, and a tab that closed must not keep
/// repainting (the hazard preview hosts already learned).
export function renderExcalidrawCanvas(host, scene, { onActions } = {}) {
  const canvas = el("canvas", "xd-canvas");
  const wrap = div("xd-wrap");
  wrap.appendChild(canvas);

  // The zoom readout and the scene's element count live in the pane header
  // now, next to the buttons that move them (viewActions.js) — the canvas
  // fills the pane and grows no bar of its own.
  let zoomText = "100%";
  let sceneNote = "";

  const view = { scale: 1, offsetX: 0, offsetY: 0 };
  const bounds = sceneBounds(scene.elements);
  const images = new Map(); // fileId -> HTMLImageElement (decoded)
  let disposed = false;
  let frame = 0;

  // --- painting ------------------------------------------------------------

  const paint = () => {
    if (disposed) return;
    frame = 0;
    const dpr = window.devicePixelRatio || 1;
    const w = wrap.clientWidth;
    const h = wrap.clientHeight;
    if (!w || !h) return; // laid out but not shown yet
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
    }
    const ctx = canvas.getContext("2d");
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    // The scene's own background, not the app's: a diagram authored on white
    // is unreadable composited onto a dark pane.
    ctx.fillStyle = scene.appState?.viewBackgroundColor || "#ffffff";
    ctx.fillRect(0, 0, w, h);
    ctx.translate(view.offsetX, view.offsetY);
    ctx.scale(view.scale, view.scale);

    const rc = rough.canvas(canvas);
    for (const element of scene.elements) {
      try {
        drawElement(ctx, rc, element, scene, images);
      } catch {
        // One malformed element must not blank the whole drawing.
      }
    }
    ctx.restore();
    const pct = `${Math.round(view.scale * 100)}%`;
    // Only when it moved: paint runs on every frame of a pan, and the header
    // has nothing new to say about a drag that didn't zoom.
    if (pct !== zoomText) {
      zoomText = pct;
      publish();
    }
  };

  const schedule = () => {
    if (frame || disposed) return;
    frame = requestAnimationFrame(paint);
  };

  // --- view controls -------------------------------------------------------

  const fit = () => {
    const t = fitTransform(bounds, { width: wrap.clientWidth, height: wrap.clientHeight });
    view.scale = t.scale;
    view.offsetX = t.offsetX;
    view.offsetY = t.offsetY;
    schedule();
  };

  /// Zoom about a point in *screen* space, so the pixel under the cursor stays
  /// under the cursor.
  const zoomAt = (factor, sx, sy) => {
    const next = Math.max(MIN_SCALE, Math.min(MAX_SCALE, view.scale * factor));
    const k = next / view.scale;
    view.offsetX = sx - (sx - view.offsetX) * k;
    view.offsetY = sy - (sy - view.offsetY) * k;
    view.scale = next;
    schedule();
  };

  const centre = () => [wrap.clientWidth / 2, wrap.clientHeight / 2];

  /// What this view puts in the pane header. Rebuilt rather than mutated —
  /// renderActions diffs by id, so republishing costs nothing on screen.
  const publish = () => onActions?.([
    { id: "xd-fit", icon: "fit", title: "Fit the drawing to the pane (⌘0)", run: fit },
    {
      id: "xd-one",
      label: "1:1",
      title: "Actual size",
      run: () => zoomAt(1 / view.scale, ...centre()),
    },
    { id: "xd-out", icon: "zoomOut", title: "Zoom out (⌘−)", run: () => zoomAt(1 / 1.2, ...centre()) },
    { id: "xd-zoom", kind: "status", text: zoomText },
    { id: "xd-in", icon: "zoomIn", title: "Zoom in (⌘+)", run: () => zoomAt(1.2, ...centre()) },
    ...(sceneNote ? [{ id: "xd-note", kind: "status", text: sceneNote }] : []),
  ]);

  // --- interaction ---------------------------------------------------------

  const onWheel = (ev) => {
    ev.preventDefault();
    const r = wrap.getBoundingClientRect();
    const sx = ev.clientX - r.left;
    const sy = ev.clientY - r.top;
    // A trackpad pinch arrives as ctrlKey+wheel; a plain wheel scrolls the
    // canvas, which is what it does over any other document.
    if (ev.ctrlKey || ev.metaKey) {
      zoomAt(Math.exp(-ev.deltaY / 100), sx, sy);
      return;
    }
    view.offsetX -= ev.deltaX;
    view.offsetY -= ev.deltaY;
    schedule();
  };
  wrap.addEventListener("wheel", onWheel, { passive: false });

  let drag = null;
  const onPointerDown = (ev) => {
    if (ev.button !== 0) return;
    drag = { x: ev.clientX, y: ev.clientY };
    wrap.setPointerCapture(ev.pointerId);
    wrap.classList.add("panning");
  };
  const onPointerMove = (ev) => {
    if (!drag) return;
    view.offsetX += ev.clientX - drag.x;
    view.offsetY += ev.clientY - drag.y;
    drag = { x: ev.clientX, y: ev.clientY };
    schedule();
  };
  const onPointerUp = () => {
    drag = null;
    wrap.classList.remove("panning");
  };
  wrap.addEventListener("pointerdown", onPointerDown);
  wrap.addEventListener("pointermove", onPointerMove);
  wrap.addEventListener("pointerup", onPointerUp);
  wrap.addEventListener("pointercancel", onPointerUp);

  const onKey = (ev) => {
    if (ev.key === "0" && (ev.metaKey || ev.ctrlKey)) {
      ev.preventDefault();
      fit();
    } else if ((ev.key === "=" || ev.key === "+") && (ev.metaKey || ev.ctrlKey)) {
      ev.preventDefault();
      zoomAt(1.2, ...centre());
    } else if (ev.key === "-" && (ev.metaKey || ev.ctrlKey)) {
      ev.preventDefault();
      zoomAt(1 / 1.2, ...centre());
    }
  };
  wrap.tabIndex = 0;
  wrap.addEventListener("keydown", onKey);

  const ro = new ResizeObserver(() => schedule());
  ro.observe(wrap);

  host.appendChild(wrap);

  // --- images --------------------------------------------------------------
  // Decoded up front and cached: fetching inside the paint loop would restart
  // it on every frame, and an <img> that isn't loaded draws nothing.
  for (const element of scene.elements) {
    if (element.type !== "image") continue;
    const url = imageDataUrl(element, scene.files);
    if (!url || images.has(element.fileId)) continue;
    const img = new Image();
    img.src = url;
    img.decode().then(
      () => {
        if (disposed) return;
        images.set(element.fileId, img);
        schedule();
      },
      () => {}, // an undecodable embed draws as its placeholder box
    );
  }

  const skipped = scene.elements.filter((e) => !isDrawn(e)).length;
  const count = scene.elements.length;
  sceneNote = skipped
    ? `${count} elements · ${skipped} not renderable here`
    : `${count} elements`;

  if (!bounds) sceneNote = "This scene is empty.";
  publish();
  fit();

  return () => {
    disposed = true;
    if (frame) cancelAnimationFrame(frame);
    ro.disconnect();
    wrap.removeEventListener("wheel", onWheel);
    wrap.removeEventListener("pointerdown", onPointerDown);
    wrap.removeEventListener("pointermove", onPointerMove);
    wrap.removeEventListener("pointerup", onPointerUp);
    wrap.removeEventListener("pointercancel", onPointerUp);
    wrap.removeEventListener("keydown", onKey);
    // The decoded images are held only by this map and were never in the
    // document, so dropping it is the whole teardown — and their sources are
    // data: URLs, so there's no fetch left in flight to abort.
    images.clear();
  };
}

// --- element drawing --------------------------------------------------------

/// Draw one element. Exported so every branch can be driven headlessly in
/// ui/test/excalidrawDraw.test.js against a recording context — this file can't
/// otherwise be tested without a real canvas, and a typo in a rarely-hit shape
/// would only ever show up as a missing element in someone's diagram.
export function drawElement(ctx, rc, element, scene, images) {
  ctx.save();
  ctx.globalAlpha = opacityOf(element);

  // Rotation is about the element's own centre.
  const angle = typeof element.angle === "number" ? element.angle : 0;
  if (angle) {
    const cx = element.x + (element.width || 0) / 2;
    const cy = element.y + (element.height || 0) / 2;
    ctx.translate(cx, cy);
    ctx.rotate(angle);
    ctx.translate(-cx, -cy);
  }

  switch (element.type) {
    case "rectangle": drawRectangle(rc, element); break;
    case "diamond": drawDiamond(rc, element); break;
    case "ellipse": drawEllipse(rc, element); break;
    case "line":
    case "arrow": drawLinear(ctx, rc, element); break;
    case "freedraw": drawFreedraw(ctx, element); break;
    case "text": drawText(ctx, element); break;
    case "image": drawImage(ctx, element, scene, images); break;
    case "frame": drawFrame(ctx, element); break;
    default: drawPlaceholder(ctx, element); break;
  }
  ctx.restore();
}

function drawRectangle(rc, element) {
  const { x, y, width: w, height: h } = element;
  const r = cornerRadius(element);
  const opts = roughOptions(element);
  if (r <= 0) {
    rc.rectangle(x, y, w, h, opts);
    return;
  }
  // Rough.js has no rounded rectangle, so it draws the path Excalidraw builds.
  rc.path(roundedRectPath(x, y, w, h, Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2)), opts);
}

const roundedRectPath = (x, y, w, h, r) =>
  `M ${x + r} ${y} L ${x + w - r} ${y} Q ${x + w} ${y}, ${x + w} ${y + r} ` +
  `L ${x + w} ${y + h - r} Q ${x + w} ${y + h}, ${x + w - r} ${y + h} ` +
  `L ${x + r} ${y + h} Q ${x} ${y + h}, ${x} ${y + h - r} ` +
  `L ${x} ${y + r} Q ${x} ${y}, ${x + r} ${y}`;

function drawDiamond(rc, element) {
  const { x, y, width: w, height: h } = element;
  rc.polygon(
    [[x + w / 2, y], [x + w, y + h / 2], [x + w / 2, y + h], [x, y + h / 2]],
    roughOptions(element),
  );
}

function drawEllipse(rc, element) {
  const { x, y, width: w, height: h } = element;
  rc.ellipse(x + w / 2, y + h / 2, w, h, roughOptions(element));
}

function drawLinear(ctx, rc, element) {
  const pts = Array.isArray(element.points) ? element.points : [];
  if (pts.length < 2) return;
  const abs = pts.map((p) => [element.x + (p?.[0] ?? 0), element.y + (p?.[1] ?? 0)]);
  const opts = roughOptions(element, { continuousPath: true });
  // A many-point line is a drawn curve; two points is a straight segment, and
  // curving through two points just makes it wobble.
  if (abs.length > 2) rc.curve(abs, opts);
  else rc.line(abs[0][0], abs[0][1], abs[1][0], abs[1][1], opts);

  if (element.type === "arrow") {
    // Arrowheads are solid, not sketched — Excalidraw draws them the same way,
    // and a rough arrowhead at small sizes reads as a smudge.
    ctx.strokeStyle = element.strokeColor || "#1e1e1e";
    ctx.lineWidth = element.strokeWidth || 1;
    ctx.lineCap = "round";
    if (element.endArrowhead !== null) {
      arrowhead(ctx, abs[abs.length - 2], abs[abs.length - 1], element.endArrowhead ?? "arrow");
    }
    if (element.startArrowhead) arrowhead(ctx, abs[1], abs[0], element.startArrowhead);
  }
}

/// Draw an arrowhead at `tip`, pointing away from `from`.
function arrowhead(ctx, from, tip, kind) {
  const angle = Math.atan2(tip[1] - from[1], tip[0] - from[0]);
  const size = 15 + (ctx.lineWidth - 1) * 2;
  if (kind === "dot" || kind === "circle") {
    ctx.beginPath();
    ctx.arc(tip[0], tip[1], size / 4, 0, Math.PI * 2);
    ctx.fillStyle = ctx.strokeStyle;
    ctx.fill();
    return;
  }
  if (kind === "bar") {
    const p = angle + Math.PI / 2;
    ctx.beginPath();
    ctx.moveTo(tip[0] + (Math.cos(p) * size) / 2, tip[1] + (Math.sin(p) * size) / 2);
    ctx.lineTo(tip[0] - (Math.cos(p) * size) / 2, tip[1] - (Math.sin(p) * size) / 2);
    ctx.stroke();
    return;
  }
  const spread = Math.PI / 7;
  const a = [tip[0] - Math.cos(angle - spread) * size, tip[1] - Math.sin(angle - spread) * size];
  const b = [tip[0] - Math.cos(angle + spread) * size, tip[1] - Math.sin(angle + spread) * size];
  ctx.beginPath();
  ctx.moveTo(a[0], a[1]);
  ctx.lineTo(tip[0], tip[1]);
  ctx.lineTo(b[0], b[1]);
  if (kind === "triangle") {
    ctx.closePath();
    ctx.fillStyle = ctx.strokeStyle;
    ctx.fill();
  }
  ctx.stroke();
}

function drawFreedraw(ctx, element) {
  const pts = Array.isArray(element.points) ? element.points : [];
  if (!pts.length) return;
  // perfect-freehand is what Excalidraw draws pencil strokes with, so the
  // pressure profile comes out the same shape rather than a lookalike.
  const pressures = Array.isArray(element.pressures) ? element.pressures : [];
  const input = pts.map((p, i) => [
    element.x + (p?.[0] ?? 0),
    element.y + (p?.[1] ?? 0),
    pressures[i] ?? 0.5,
  ]);
  const outline = getStroke(input, {
    size: (element.strokeWidth || 1) * 4.25,
    thinning: 0.6,
    smoothing: 0.5,
    streamline: 0.5,
    simulatePressure: element.simulatePressure !== false,
    last: true,
  });
  if (outline.length < 2) return;
  ctx.beginPath();
  ctx.moveTo(outline[0][0], outline[0][1]);
  for (let i = 1; i < outline.length; i++) ctx.lineTo(outline[i][0], outline[i][1]);
  ctx.closePath();
  // A freehand stroke is a filled outline, not a stroked path — that's how it
  // gets its variable width.
  ctx.fillStyle = element.strokeColor || "#1e1e1e";
  ctx.fill();
}

function drawText(ctx, element) {
  const { align, lines } = textLayout(element);
  ctx.font = fontString(element);
  ctx.fillStyle = element.strokeColor || "#1e1e1e";
  ctx.textAlign = align;
  ctx.textBaseline = "middle";
  for (const line of lines) if (line.text) ctx.fillText(line.text, line.x, line.y);
}

function drawImage(ctx, element, scene, images) {
  const img = images.get(element.fileId);
  if (!img) {
    drawPlaceholder(ctx, element, "image");
    return;
  }
  ctx.drawImage(img, element.x, element.y, element.width, element.height);
}

function drawFrame(ctx, element) {
  ctx.strokeStyle = "hsl(0, 0%, 60%)";
  ctx.lineWidth = 2;
  ctx.strokeRect(element.x, element.y, element.width, element.height);
  if (element.name) {
    ctx.fillStyle = "hsl(0, 0%, 45%)";
    ctx.font = "14px system-ui, sans-serif";
    ctx.textAlign = "left";
    ctx.textBaseline = "bottom";
    ctx.fillText(element.name, element.x, element.y - 6);
  }
}

/// What an element we can't draw looks like: a dashed box saying what it was,
/// so a missing embed reads as "not shown here" rather than as a hole.
function drawPlaceholder(ctx, element, label = element.type) {
  const w = element.width || 120;
  const h = element.height || 60;
  ctx.strokeStyle = "hsl(0, 0%, 65%)";
  ctx.setLineDash([6, 4]);
  ctx.lineWidth = 1;
  ctx.strokeRect(element.x, element.y, w, h);
  ctx.setLineDash([]);
  ctx.fillStyle = "hsl(0, 0%, 50%)";
  ctx.font = "12px system-ui, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(String(label ?? "element"), element.x + w / 2, element.y + h / 2);
}
