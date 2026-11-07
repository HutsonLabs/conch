// The native file / folder picker: tauri-plugin-dialog's open(), except on
// Linux, where linux_picker.rs opens GTK's chooser as a dialog of this window
// (a parentless one was tiled by Hyprland into a slot too small to use).
// Same options and answer as the plugin's open(): a path, or null.
import { invoke } from "./tauri.js";
import { linuxWebview } from "./platform.js";

/// { title, directory, multiple: false, defaultPath, filters } → path | null.
export async function pickPath(opts = {}) {
  if (!linuxWebview()) return (await window.__TAURI__?.dialog?.open(opts)) ?? null;
  return invoke("pick_path", {
    title: opts.title ?? null,
    directory: !!opts.directory,
    defaultPath: opts.defaultPath ?? null,
    filters: opts.filters ?? null,
  });
}
