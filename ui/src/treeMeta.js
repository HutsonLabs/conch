// Row metadata formatting for the file tree: human file sizes and the
// size · age tooltip. Pure; the relative-time wording rides on dom.js's
// timeAgo so "3h ago" reads the same here as everywhere else in the app.
import { timeAgo } from "./dom.js";

/// "512 B", "4.2 KB", "13 MB" — one decimal below 10, none above.
export function humanSize(bytes) {
  if (bytes == null) return "";
  if (bytes < 1024) return `${bytes} B`;
  let v = bytes;
  for (const unit of ["KB", "MB", "GB", "TB"]) {
    v /= 1024;
    if (v < 1024 || unit === "TB") {
      return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${unit}`;
    }
  }
}

/// Tooltip text for a file row: the name, then "size · age" on a second line
/// when either is known. `mtime` is unix seconds; `nowSecs` is injected so
/// tests don't depend on the clock.
export function fileTooltip(name, size, mtime, nowSecs) {
  const meta = [];
  if (size != null) meta.push(humanSize(size));
  if (mtime != null) meta.push(timeAgo(Math.max(0, nowSecs - mtime)));
  return meta.length ? `${name}\n${meta.join(" · ")}` : name;
}
