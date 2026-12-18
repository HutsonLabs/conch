// The iPhone redesign's sheets and pull-down menu, as numbers (design/iphone/
// kit.css "sheets" and "menus"; project D, add-server A, session C and E).
// Pure: no DOM at import. mobileSheet.js draws them; ui/test/sheetDetents
// .test.js pins them.
//
// A sheet rests at a detent: medium (the mockup's 460pt on its 844pt phone,
// plus the home indicator's safe area under it, 8pt in from the edges) or large (from just under the status bar to the
// bottom). Positions are the sheet's top edge in viewport pixels. A drag
// follows the finger down and rubber-bands up past the highest detent; on
// release `settle` projects the velocity and picks a detent, "dismiss", or,
// for a sheet with unsaved changes, "confirm" (ask first).
//
// The menu hangs under the control that opened it, its leading or trailing
// edge on the control's, and opens up when there's no room below.

export const SHEET = {
  target: 44, // every control's hit box
  inset: 8, // the medium sheet's gap to the screen edges
  mediumFraction: 460 / 844, // medium's height above the bottom safe area, of the viewport's
  grabber: { width: 36, height: 5 },
  radius: { top: 38, mediumBottom: 47, largeBottom: 55 },
  dismissFraction: 0.35, // of the lowest detent's height, dragged down
  flick: 1.0, // px/ms: a flick down from the lowest detent dismisses
  projectMs: 150, // how far a release's velocity carries
  rubber: 0.55, // UIScrollView's constant
};

export const MENU = {
  width: 254,
  radius: 26,
  row: 46,
  gap: 11, // under (or over) the anchor
  edge: 14, // from the screen's sides
  snap: 24, // a control this close to a side puts the menu at `edge`
  margin: 8, // from the safe area, top and bottom
};

/// The two detents' frames for a viewport and its safe-area insets. In
/// compact height (landscape) there's no medium: it is the large frame.
export function detentFrames(viewport, insets) {
  const h = viewport.height;
  const top = insets?.top ?? 0;
  const large = { top, height: h - top, inset: 0 };
  if (viewport.width > h) return { medium: { ...large }, large };
  const height = Math.min(Math.round(h * SHEET.mediumFraction) + (insets?.bottom ?? 0), large.height);
  return { medium: { top: h - SHEET.inset - height, height, inset: SHEET.inset }, large };
}

/// The detents a sheet may rest at, as `{ name, top }`, highest first. A
/// medium that doesn't fit below large folds into it.
export function stops(frames, names) {
  const out = [];
  for (const name of names) {
    const f = frames[name];
    if (!f) continue;
    const real = name === "medium" && f.top <= frames.large.top ? "large" : name;
    if (!out.some((s) => s.name === real)) out.push({ name: real, top: frames[real].top });
  }
  return out.sort((a, b) => a.top - b.top);
}

/// Where a released sheet goes: a detent's name, "dismiss", or "confirm"
/// (a dismiss of a dirty sheet). `y` is its top at release, `velocity` in
/// px/ms (down is positive), `height` the viewport's.
export function settle(y, velocity, list, { height, dirty = false } = {}) {
  const lowest = list[list.length - 1];
  const dismiss = dirty ? "confirm" : "dismiss";
  const projected = y + velocity * SHEET.projectMs;
  if (velocity > -SHEET.flick) {
    if (projected > lowest.top + (height - lowest.top) * SHEET.dismissFraction) return dismiss;
    if (velocity >= SHEET.flick && y >= lowest.top) return dismiss;
  }
  if (velocity <= -SHEET.flick) {
    const above = list.filter((s) => s.top < y);
    if (above.length) return above[above.length - 1].name;
    return list[0].name;
  }
  let best = list[0];
  for (const s of list) if (Math.abs(s.top - projected) < Math.abs(best.top - projected)) best = s;
  return best.name;
}

/// How far a pull of `over` px moves against the resistance, in a space of
/// `dim` px: less than the pull, more for a longer pull, never `dim`.
export function rubberBand(over, dim) {
  if (over <= 0) return 0;
  return (1 - 1 / ((over * SHEET.rubber) / dim + 1)) * dim;
}

/// The sheet's top while dragged by `dy` from `startTop`.
export function dragTop(startTop, dy, list, dim) {
  const raw = startTop + dy;
  const highest = list[0].top;
  return raw < highest ? highest - rubberBand(highest - raw, dim) : raw;
}

/// The dim's opacity for a sheet whose top is at `top`: full at or above the
/// lowest detent, fading to nothing at the bottom of the screen.
export function dimOpacity(top, list, height) {
  const lowest = list[list.length - 1].top;
  if (top <= lowest) return 1;
  return Math.max(0, Math.min(1, 1 - (top - lowest) / (height - lowest)));
}

/// Where a menu of `size` opens from `anchor` (a DOMRect-like box), inside
/// the safe area. `maxHeight` is null when it fits; else it scrolls. Its
/// leading or trailing edge lines up with the control's, or sits 14pt from
/// the screen's side when the control is that close to it (session C).
export function menuPlacement(anchor, size, viewport, insets) {
  const ins = { top: 0, bottom: 0, left: 0, right: 0, ...insets };
  const trailing = anchor.left + anchor.width / 2 >= viewport.width / 2;
  const minLeft = ins.left + MENU.edge;
  const maxLeft = viewport.width - ins.right - MENU.edge - size.width;
  let left = trailing ? anchor.right - size.width : anchor.left;
  if (trailing && viewport.width - ins.right - anchor.right <= MENU.snap) left = maxLeft;
  if (!trailing && anchor.left - ins.left <= MENU.snap) left = minLeft;
  left = Math.max(minLeft, Math.min(maxLeft, left));

  const downTop = anchor.bottom + MENU.gap;
  const below = viewport.height - ins.bottom - MENU.margin - downTop;
  const above = anchor.top - MENU.gap - (ins.top + MENU.margin);
  let direction = "down";
  if (size.height > below && (size.height <= above || above > below)) direction = "up";
  const room = direction === "down" ? below : above;
  const maxHeight = size.height > room ? room : null;
  const h = maxHeight ?? size.height;
  const top = direction === "down" ? downTop : anchor.top - MENU.gap - h;
  const origin = `${direction === "down" ? "top" : "bottom"} ${trailing ? "right" : "left"}`;
  return { top, left, maxHeight, direction, origin };
}
