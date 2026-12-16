// Titlebar update pill, left of ⌘P. Rust's background watcher
// (spawn_update_watch, src-tauri/src/main.rs) emits update://available when
// the endpoint advertises a newer signed build; the pill's one action is
// install-and-relaunch. GUI-only: the WS bridge fans the event to `th web`
// browser pages too, but a browser can't swap the .app, so without __TAURI__
// this wires nothing.
import { invoke, listen } from "./tauri.js";
import { toast } from "./toast.js";

export function initUpdate() {
  if (!window.__TAURI__) return;
  const btn = document.getElementById("update-btn");
  const label = document.getElementById("update-btn-text");
  let version = "";
  const show = (v) => {
    if (!v || v === version) return;
    version = v;
    label.textContent = `${v} available`;
    btn.setAttribute("aria-label", `Install term.hut ${v} and relaunch`);
    btn.hidden = false;
  };
  listen("update://available", (e) => show(e.payload?.version));
  // The launch check can beat this page load, and the webview can reload
  // mid-session, so also pull the last answer the backend recorded.
  invoke("update_status").then(show).catch(() => {});
  btn.addEventListener("click", async () => {
    if (btn.disabled) return;
    btn.disabled = true;
    label.textContent = "Updating…";
    try {
      // On success the windows flush (quitFlush.js) and the app relaunches.
      await invoke("update_install");
      label.textContent = "Restarting…";
    } catch (err) {
      console.error("update install:", err);
      label.textContent = `${version} available`;
      btn.disabled = false;
      // A failed download, signature check or install would otherwise read
      // as the pill silently resetting.
      toast(updateFailedText(version, err), "err", 15000);
    }
  });
}

/// The toast for an install that failed: which version, and why.
export function updateFailedText(version, err) {
  const why = String(err?.message ?? err ?? "").trim() || "unknown error";
  return `Couldn't install term.hut ${version}: ${why}`;
}
