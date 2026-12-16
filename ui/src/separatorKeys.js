// A panel divider from the keyboard (panels.js gutters, WAI-ARIA's window
// splitter pattern): a focusable role="separator" whose value is the first
// side's share. Pure, so bun pins the keys.
//
//   ← / ↑      the first side smaller by STEP (⇧: BIG_STEP)
//   → / ↓      larger
//   Home / End as small / as large as the divider goes (MIN_PANEL either side)
//   ↵          even (the double-click's 50:50)
//
// Both arrow pairs work on either orientation: a divider has one axis, and
// a user shouldn't have to know which a split is to move it.

export const STEP = 0.02;
export const BIG_STEP = 0.1;

/// The ratio after `key`, or null when the key isn't the divider's. `lo` is
/// the smallest share either side may have (panels.js: MIN_PANEL over the
/// container's room); the result stays within [lo, 1 - lo].
export function separatorKey(key, ratio, { lo = 0.05, shift = false } = {}) {
  const step = shift ? BIG_STEP : STEP;
  let next;
  switch (key) {
    case "ArrowLeft":
    case "ArrowUp":
      next = ratio - step;
      break;
    case "ArrowRight":
    case "ArrowDown":
      next = ratio + step;
      break;
    case "Home":
      next = lo;
      break;
    case "End":
      next = 1 - lo;
      break;
    case "Enter":
      next = 0.5;
      break;
    default:
      return null;
  }
  return Math.min(1 - lo, Math.max(lo, next));
}

/// The separator's ARIA value: the first side's share in whole percent.
export const separatorValue = (ratio) => Math.round(ratio * 100);
