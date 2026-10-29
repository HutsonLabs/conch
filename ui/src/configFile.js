// The config file's pure half: what ~/.config/term.hut/config.toml says,
// sorted for the app. The backend (src-tauri/src/config.rs) owns the syntax
// and hands over `{path, exists, entries:[{key,value,line}], errors}`; this
// decides which entries are settings (a key settings.js has a default for,
// with a value of the default's type), which are keybind lines (keys.js
// resolves those), and what the user is told about the rest.
//
// Precedence is file > stored > defaults (`layered`): a line in the file
// pins the setting, the modal writes back to the keys the file has, and
// deleting a line hands the key back to what the app stored. No DOM, no
// Tauri — configSync.js does the asking and the listening.

export const CONFIG_NAME = "config.toml";

const kind = (v) => (Array.isArray(v) ? "array" : v === null ? "null" : typeof v);
const WANTS = { number: "a number", boolean: "true or false", string: "a string", array: "a list", object: "a table" };

/// `{ values, keybinds, warnings }` from a config_read report. Unknown keys
/// and wrongly-typed values are left out with a warning; the backend's own
/// parse errors are passed on, each with its line.
export function fileSettings(report, defaults) {
  const out = { values: {}, keybinds: [], warnings: [] };
  if (!report?.exists) return out;
  const notes = [];
  for (const { line, message } of report.errors ?? []) notes.push([line, message]);
  for (const { key, value, line } of report.entries ?? []) {
    if (key === "keybind") {
      out.keybinds.push(String(value));
      continue;
    }
    if (!Object.hasOwn(defaults, key)) {
      notes.push([line, `unknown key "${key}" ignored`]);
      continue;
    }
    // A null default (themeSource, the phone's key rows) takes any shape.
    const want = kind(defaults[key]);
    if (want !== "null" && kind(value) !== want) {
      notes.push([line, `${key} wants ${WANTS[want] ?? want}, not ${JSON.stringify(value)}`]);
      continue;
    }
    out.values[key] = value;
  }
  notes.sort((a, b) => a[0] - b[0]);
  out.warnings = notes.map(([line, msg]) => `${CONFIG_NAME}:${line}: ${msg}`);
  return out;
}

/// The settings as the app runs them: file > stored > defaults.
export function layered(defaults, stored, file) {
  return { ...defaults, ...(stored || {}), ...(file || {}) };
}
