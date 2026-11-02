// The config file's wiring: ask the backend for ~/.config/term.hut/config.toml
// at launch, re-apply it on every save (`config://changed`, from config.rs's
// watcher), and write the modal's changes to the keys the file pins back into
// it. The sorting and the precedence are configFile.js's; this only moves
// things between the backend, settings.js and the keymap.
//
// In a served page (`th web`) the same commands reach the server through its
// WebSocket, so the file is the server user's. The phone and the iPad have
// no config file: initConfig does nothing there, the palette hides the two
// rows, and the iPad's Key Bindings pane keeps its lines in the UI state
// instead (writeKeybinds).
import { invoke, listen } from "./tauri.js";
import { DEFAULTS, adoptFileSettings, setFileWriter } from "./settings.js";
import { fileSettings } from "./configFile.js";
import { getUiState, saveUiState } from "./uistate.js";
import { toast } from "./toast.js";
import { hasConfigFile } from "./platform.js";

let keybinds = [...(getUiState().configFile?.keybinds ?? [])];
const keybindListeners = new Set();
let lastWarnings = "";

/// The file's keybind lines, in order (keys.js resolves them).
export const keybindLines = () => keybinds;

/// Hear the keybind lines change. Returns an unsubscribe function.
export function onKeybinds(fn) {
  keybindListeners.add(fn);
  return () => keybindListeners.delete(fn);
}

/// Apply a config_read report: settings, keybinds, and the warnings — shown
/// once per distinct set, so a watcher's repeat of the same broken file
/// doesn't toast again, and `announce` (Reload) always says something.
function apply(report, { announce = false } = {}) {
  const { values, keybinds: lines, warnings } = fileSettings(report, DEFAULTS);
  adoptFileSettings(values);
  if (JSON.stringify(lines) !== JSON.stringify(keybinds)) {
    keybinds = lines;
    for (const fn of keybindListeners) fn(lines);
  }
  saveUiState({ configFile: { values, keybinds: lines } });
  const said = warnings.join("\n");
  if (warnings.length && (announce || said !== lastWarnings)) {
    for (const w of warnings) console.warn(w);
    const more = warnings.length > 1 ? ` (+${warnings.length - 1} more in the console)` : "";
    toast(`${warnings[0]}${more}`, "err");
  } else if (announce) {
    toast(report?.exists ? "Config reloaded" : "No config file yet — Open config file makes one", "ok");
  }
  lastWarnings = said;
}

/// Read the file again (the palette's Reload config).
export async function reloadConfig({ announce = false } = {}) {
  if (!hasConfigFile) return;
  try {
    apply(await invoke("config_read"), { announce });
  } catch (e) {
    if (announce) toast(`Couldn't read the config file: ${e}`, "err");
  }
}

/// Open the file in the editor, made with its explanatory header if it
/// doesn't exist yet (the palette's Open config file).
export async function openConfigFile() {
  if (!hasConfigFile) return;
  try {
    const path = await invoke("config_ensure");
    const { openLocalInEditor } = await import("./editor.js");
    await openLocalInEditor(path);
  } catch (e) {
    toast(`Couldn't open the config file: ${e}`, "err");
  }
}

// One write at a time, in order: two quick changes must land in the file the
// way they were made.
let writing = Promise.resolve();
function write(args) {
  const next = writing.then(() => invoke("config_write", args));
  writing = next.catch(() => {});
  return next;
}

/// Replace the file's keybind lines (Settings ▸ Key Bindings), and apply the
/// answer at once rather than waiting for the watcher.
export async function writeKeybinds(lines) {
  if (!hasConfigFile) {
    // No file to write (the iPad): the lines live in the UI state, where
    // the next launch reads them back (keybinds, above).
    keybinds = [...lines];
    for (const fn of keybindListeners) fn(keybinds);
    saveUiState({ configFile: { ...getUiState().configFile, keybinds } });
    return;
  }
  try {
    apply(await write({ keybinds: lines }));
  } catch (e) {
    toast(`Couldn't write the config file: ${e}`, "err");
  }
}

export function initConfig() {
  window.addEventListener("config-open", () => openConfigFile());
  window.addEventListener("config-reload", () => reloadConfig({ announce: true }));
  if (!hasConfigFile) return;
  // The modal's change to a key the file pins. Not applied from the answer:
  // the watcher announces the file, and an answer arriving after a newer
  // change would put the older value back for a moment.
  setFileWriter((sets) => {
    write({ sets }).catch((e) => toast(`Couldn't write the config file: ${e}`, "err"));
  });
  Promise.resolve(listen("config://changed", (e) => apply(e.payload))).catch(() => {});
  reloadConfig();
}
