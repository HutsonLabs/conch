// Headless smoke test for the canvas renderer.
//
// The drawing code needs a real canvas to produce pixels, but it doesn't need
// one to be *driven*: a recording stub for the 2D context and for Rough.js'
// canvas surface exercises every element branch and catches the failure this
// file is most prone to — a typo in a shape nobody looks at often, which would
// otherwise surface as one silently missing element in someone's diagram.
import { test, expect } from "bun:test";
import { drawElement } from "../src/excalidrawView.js";

/// Records every call, and tracks save/restore balance — an unbalanced pair
/// leaks a clip or a transform onto every element drawn after it.
function stubCtx() {
  const calls = [];
  let depth = 0;
  let maxDepth = 0;
  const ctx = new Proxy(
    { lineWidth: 1, strokeStyle: "", fillStyle: "", font: "", globalAlpha: 1 },
    {
      get(target, prop) {
        if (prop in target) return target[prop];
        return (...args) => {
          calls.push(String(prop));
          if (prop === "save") maxDepth = Math.max(maxDepth, ++depth);
          if (prop === "restore") depth--;
          if (prop === "measureText") return { width: 10 };
          return undefined;
        };
      },
      set(target, prop, value) {
        target[prop] = value;
        return true;
      },
    },
  );
  return { ctx, calls, balance: () => depth, depth: () => maxDepth };
}

/// Rough.js' canvas surface, recording which primitive each shape reached for.
function stubRough() {
  const calls = [];
  const rec = (name) => (...args) => calls.push({ name, args });
  return {
    calls,
    rc: {
      rectangle: rec("rectangle"), ellipse: rec("ellipse"), polygon: rec("polygon"),
      line: rec("line"), curve: rec("curve"), linearPath: rec("linearPath"), path: rec("path"),
    },
  };
}

const base = {
  x: 0, y: 0, width: 100, height: 50, angle: 0, strokeColor: "#1e1e1e",
  backgroundColor: "transparent", fillStyle: "hachure", strokeWidth: 2,
  strokeStyle: "solid", roughness: 1, opacity: 100, seed: 7,
};

const draw = (element, scene = { files: {} }, images = new Map()) => {
  const { ctx, calls, balance } = stubCtx();
  const { rc, calls: rough } = stubRough();
  drawElement(ctx, rc, element, scene, images);
  expect(balance()).toBe(0); // every save is restored, whatever the branch did
  return { ctx, calls, rough };
};

// --- shapes -----------------------------------------------------------------

test("a sharp rectangle is a rough rectangle", () => {
  const { rough } = draw({ ...base, type: "rectangle" });
  expect(rough.map((c) => c.name)).toEqual(["rectangle"]);
});

test("a rounded rectangle becomes a path, since Rough.js has no rounded rect", () => {
  const { rough } = draw({ ...base, type: "rectangle", roundness: { type: 3 } });
  expect(rough[0].name).toBe("path");
  // A path Rough.js can parse: starts with a moveto, and curves the corners.
  expect(rough[0].args[0]).toMatch(/^M /);
  expect(rough[0].args[0]).toContain("Q");
});

test("a corner radius never exceeds half the shape, so a tiny box stays a box", () => {
  const { rough } = draw({
    ...base, type: "rectangle", width: 10, height: 10, roundness: { type: 3 },
  });
  // Radius clamps to 5 here; a larger one would fold the path inside out.
  expect(rough[0].args[0]).toContain("M 2.5 0");
});

test("a diamond is a four-point polygon", () => {
  const { rough } = draw({ ...base, type: "diamond" });
  expect(rough[0].name).toBe("polygon");
  expect(rough[0].args[0]).toHaveLength(4);
});

test("an ellipse is drawn from its centre", () => {
  const { rough } = draw({ ...base, type: "ellipse" });
  expect(rough[0].name).toBe("ellipse");
  expect(rough[0].args.slice(0, 4)).toEqual([50, 25, 100, 50]);
});

// --- linear elements --------------------------------------------------------

test("a two-point line is a straight segment, not a curve", () => {
  // Curving through two points just makes a straight line wobble.
  const { rough } = draw({ ...base, type: "line", points: [[0, 0], [100, 0]] });
  expect(rough[0].name).toBe("line");
});

test("a multi-point line is a drawn curve", () => {
  const { rough } = draw({ ...base, type: "line", points: [[0, 0], [50, 20], [100, 0]] });
  expect(rough[0].name).toBe("curve");
});

test("points are offset by the element's origin", () => {
  const { rough } = draw({ ...base, type: "line", x: 10, y: 20, points: [[0, 0], [5, 5]] });
  expect(rough[0].args.slice(0, 4)).toEqual([10, 20, 15, 25]);
});

test("a degenerate line draws nothing rather than throwing", () => {
  expect(draw({ ...base, type: "line", points: [[0, 0]] }).rough).toHaveLength(0);
  expect(draw({ ...base, type: "line", points: [] }).rough).toHaveLength(0);
  expect(draw({ ...base, type: "line" }).rough).toHaveLength(0);
});

test("an arrow draws its head as solid strokes on top of the sketched shaft", () => {
  const { calls, rough } = draw({
    ...base, type: "arrow", points: [[0, 0], [100, 0]], endArrowhead: "arrow",
  });
  expect(rough[0].name).toBe("line");
  expect(calls).toContain("stroke");
});

test("an arrow with its head explicitly removed doesn't grow one", () => {
  // null is Excalidraw's "no arrowhead"; undefined means the default.
  const { calls } = draw({
    ...base, type: "arrow", points: [[0, 0], [100, 0]], endArrowhead: null,
  });
  expect(calls).not.toContain("stroke");
});

test("a triangle or dot head is filled, a bar head is only stroked", () => {
  const tri = draw({ ...base, type: "arrow", points: [[0, 0], [9, 0]], endArrowhead: "triangle" });
  expect(tri.calls).toContain("fill");
  const dot = draw({ ...base, type: "arrow", points: [[0, 0], [9, 0]], endArrowhead: "dot" });
  expect(dot.calls).toContain("arc");
  const bar = draw({ ...base, type: "arrow", points: [[0, 0], [9, 0]], endArrowhead: "bar" });
  expect(bar.calls).not.toContain("fill");
});

test("a start arrowhead points back the other way", () => {
  const { calls } = draw({
    ...base, type: "arrow", points: [[0, 0], [100, 0]], startArrowhead: "arrow", endArrowhead: null,
  });
  expect(calls).toContain("stroke");
});

// --- freehand, text, images -------------------------------------------------

test("a freehand stroke is a filled outline, not a stroked path", () => {
  // That's what gives it its variable width.
  const { calls } = draw({
    ...base, type: "freedraw", points: [[0, 0], [10, 10], [20, 5]], pressures: [0.5, 0.6, 0.4],
  });
  expect(calls).toContain("fill");
  expect(calls).not.toContain("stroke");
});

test("a freehand stroke with no points draws nothing", () => {
  expect(draw({ ...base, type: "freedraw", points: [] }).calls).not.toContain("fill");
});

test("text draws one fillText per line and skips empty ones", () => {
  const { calls } = draw({
    ...base, type: "text", text: "one\n\ntwo", fontSize: 20, lineHeight: 1.25,
  });
  expect(calls.filter((c) => c === "fillText")).toHaveLength(2);
});

test("an image draws only once it has decoded", () => {
  const element = { ...base, type: "image", fileId: "f1" };
  const scene = { files: { f1: { dataURL: "data:image/png;base64,AA" } } };
  // Not yet decoded: the placeholder stands in rather than a hole.
  expect(draw(element, scene, new Map()).calls).toContain("strokeRect");
  const decoded = new Map([["f1", { width: 10, height: 10 }]]);
  expect(draw(element, scene, decoded).calls).toContain("drawImage");
});

test("a frame draws its border and its name", () => {
  const { calls } = draw({ ...base, type: "frame", name: "Flow" });
  expect(calls).toContain("strokeRect");
  expect(calls).toContain("fillText");
});

test("an element type we can't draw becomes a labelled placeholder", () => {
  // Embeddables are live web views in Excalidraw; a hole would read as a bug.
  const { calls } = draw({ ...base, type: "embeddable" });
  expect(calls).toContain("strokeRect");
  expect(calls).toContain("fillText");
});

// --- shared state -----------------------------------------------------------

test("rotation is applied about the element's own centre and unwound after", () => {
  const { calls } = draw({ ...base, type: "rectangle", angle: Math.PI / 4 });
  expect(calls.filter((c) => c === "translate")).toHaveLength(2);
  expect(calls).toContain("rotate");
});

test("an unrotated element pays for no transform at all", () => {
  const { calls } = draw({ ...base, type: "rectangle" });
  expect(calls).not.toContain("rotate");
});

test("opacity is applied per element, so one faded shape doesn't fade the rest", () => {
  const { ctx } = draw({ ...base, type: "rectangle", opacity: 40 });
  expect(ctx.globalAlpha).toBe(0.4);
});

test("every element type leaves the context balanced", () => {
  // The renderer draws elements back to back into one context; a branch that
  // returned early without restoring would corrupt everything after it.
  const types = [
    "rectangle", "diamond", "ellipse", "line", "arrow", "freedraw", "text", "image",
    "frame", "embeddable",
  ];
  for (const type of types) {
    const { balance } = (() => {
      const s = stubCtx();
      drawElement(s.ctx, stubRough().rc, { ...base, type, points: [[0, 0], [1, 1]], text: "x" },
        { files: {} }, new Map());
      return s;
    })();
    expect(balance()).toBe(0);
  }
});
