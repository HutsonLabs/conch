// Which layout this page gets: the desktop's, or the phone's (`html.mobile`,
// docs/mobile.md). index.html decides it in an inline <head> script, before
// first paint, with the same rule as `mobileFromEnv` below — a module loads
// too late to stop a frame of the desktop titlebar. Keep the two in step.
//
// The rule: the iOS/Android shell says so itself — it sets
// `window.__HUT_MOBILE__` ("ios" / "android") and html.mobile before any
// module runs — and, as a fallback for a shell that doesn't, the app build
// (Tauri's internals are present
// and the webview says iPhone, iPad, iPod or Android — an iPad in desktop-class
// browsing says Macintosh but has a touch screen, which no Mac has), or any
// page opened with `?mobile=1` (a browser preview of the layout; `?mobile=0`
// forces the desktop one). A phone browser on `th web` keeps the desktop
// layout: that page has a "this machine", and the phone layout has none.

/// `{ mobile, ipad }` for an environment. `tauri`: Tauri's internals exist;
/// `touchPoints`: navigator.maxTouchPoints.
export function mobileFromEnv({ userAgent = "", search = "", tauri = false, touchPoints = 0, shell = null } = {}) {
  const q = new URLSearchParams(search).get("mobile");
  const ipad = /iPad/.test(userAgent) || (/Macintosh/.test(userAgent) && touchPoints > 1);
  if (q === "1") return { mobile: true, ipad };
  if (q === "0") return { mobile: false, ipad: false };
  const phone = /iPhone|iPod|Android/.test(userAgent);
  if (shell) return { mobile: true, ipad: !phone && ipad };
  if (!tauri) return { mobile: false, ipad: false };
  return { mobile: phone || ipad, ipad: !phone && ipad };
}

/// True when the phone layout is on (index.html set html.mobile).
export const isMobile =
  typeof document !== "undefined" && !!document.documentElement?.classList?.contains("mobile");

/// Whether the backend runs on the machine showing this page — the only case
/// where "this machine's file manager" means anything to the person clicking:
/// the desktop app, or a browser on `th web` over loopback. A browser across
/// the LAN talks to someone else's machine, and a phone has no file manager
/// of its own to drive.
export function backendIsHereFor({ tauri = false, hostname = "", mobile = false } = {}) {
  if (mobile) return false;
  return tauri || /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(hostname);
}

export const backendIsHere =
  typeof window !== "undefined" &&
  backendIsHereFor({ tauri: !!window.__TAURI__, hostname: window.location?.hostname, mobile: isMobile });

/// True when the backend is this machine and it's a Mac: Finder and the
/// Keychain are real. Elsewhere nothing is promised about the backend's OS.
export const isMacHere =
  backendIsHere && typeof navigator !== "undefined" && /Mac/.test(navigator.platform ?? "");

/// What this machine calls its file manager, for "Show in …".
export const fileManagerName = isMacHere ? "Finder" : "File Manager";
