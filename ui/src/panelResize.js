// Drag-to-resize geometry for panels that sit above the composer and grow
// upward (the side-question panel, so far). Pure so the direction and the
// clamping are pinned in ui/test/panelResize.test.js — the DOM half is just
// pointer events and a style.height.

/// Below this a panel has no room for a thread and an input at once, so
/// dragging can't collapse it further — the close button is how you dismiss it.
export const MIN_PANEL_PX = 140;

/// How much of the space above the composer a panel may claim. Leaving a strip
/// of transcript visible is the point of a panel rather than a full view.
const MAX_FRACTION = 0.9;

/// Height for a drag in progress.
///
/// The panel is anchored at its bottom edge and grows upward, so pulling the
/// grip *up* (a smaller clientY) makes it taller — hence startY - clientY.
///
/// `available` is the room the panel has to grow into (top of the composer row
/// minus top of the panel's container). A non-finite or absent value means we
/// couldn't measure, and only the floor applies — better an over-tall panel
/// than one that snaps shut because a layout read came back empty.
export function resizedHeight({ startHeight, startY, clientY, available, min = MIN_PANEL_PX }) {
  const desired = startHeight + (startY - clientY);
  return clampPanelHeight(desired, { available, min });
}

/// The clamp on its own, for restoring a persisted height into a window that
/// may since have been resized smaller.
export function clampPanelHeight(desired, { available, min = MIN_PANEL_PX } = {}) {
  const want = Number.isFinite(desired) ? desired : min;
  const ceiling =
    Number.isFinite(available) && available > 0 ? Math.max(min, available * MAX_FRACTION) : Infinity;
  return Math.round(Math.min(Math.max(want, min), ceiling));
}
