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
//
// The iPad is the touch app too, but it keeps the desktop's sidebar shell
// (docs/mockups/ios "iPad"): html.ipad instead of html.mobile, one panel of
// mixed tabs, and still no "this machine".

/// `{ mobile, ipad }` for an environment. `tauri`: Tauri's internals exist;
/// `touchPoints`: navigator.maxTouchPoints. `mobile` is the phone layout
/// (html.mobile), `ipad` the iPad's (html.ipad); never both. `pad`: what UIKit
/// says the device is (the iOS shell's `window.__HUT_IPAD__`), which beats the
/// user agent: the iPad app on a Mac says Macintosh and has no touch screen.
export function mobileFromEnv({ userAgent = "", search = "", tauri = false, touchPoints = 0, shell = null, pad = null } = {}) {
  const q = new URLSearchParams(search).get("mobile");
  if (q === "0") return { mobile: false, ipad: false };
  const phone = /iPhone|iPod|Android/.test(userAgent);
  const ipad = typeof pad === "boolean" ? pad
    : !phone && (/iPad/.test(userAgent) || (/Macintosh/.test(userAgent) && (touchPoints > 1 || shell === "ios")));
  const touch = q === "1" || !!shell || (tauri && (phone || ipad));
  if (!touch) return { mobile: false, ipad: false };
  return { mobile: !ipad, ipad };
}

const rootHas = (c) => typeof document !== "undefined" && !!document.documentElement?.classList?.contains(c);

/// True on the phone layout (index.html set html.mobile).
export const isPhone = rootHas("mobile");

/// True on the iPad (html.ipad): the desktop's shell, one panel at a time.
export const isIpad = rootHas("ipad");

/// An iPad window under this many points wide (Slide Over, a small Stage
/// Manager window) has no room for the sidebar beside the panels: the sidebar
/// slides over them and one panel shows. Any wider is the Mac's layout.
export const COMPACT_WIDTH = 700;
export const isCompact = (width = globalThis.window?.innerWidth ?? Infinity) => isIpad && width < COMPACT_WIDTH;

/// True in the touch app, phone or iPad: there is no "this machine" there to
/// run a local shell in, forward a port to, or install a language server on.
export const isMobile = isPhone || isIpad;

/// The iPad app running on a Mac (the shell's `window.__HUT_ON_MAC__`,
/// this_mac.rs `available`). It is sandboxed, so there is still no local
/// machine for it to use directly, but there is one: This Mac, reached through
/// a conch-server on it (thisMac.js). It stands where the Mac app has the
/// local machine: first in the server menu, and where "No project", Open
/// folder… and a new terminal go.
export const onMac = isIpad && globalThis.window?.__HUT_ON_MAC__ === true;

// What this device can do, rather than which device it is. Gate a feature on
// the capability it needs, so a new desktop feature reaches the iPad unless
// there is a reason it can't (docs/mockups/ipad-parity): the iPad is the Mac's
// shell minus a local machine, not a big phone. isPhone stays the test for
// the phone's own layout.

/// A "this machine" to run local shells on, open local folders, forward
/// ports to, install language servers on, take Finder drops from.
export const hasLocalMachine = !isMobile;

/// ~/.config/conch/config.toml exists to open, watch and reload.
export const hasConfigFile = !isMobile;

/// System-wide hotkeys and overlays (the quick terminal) and the
/// app's own updater: a desktop app's, never an App Store app's.
export const hasDesktopShell = !isMobile;

/// Room and a pointer for the desktop's tab menus, tab rename and Key
/// Bindings: everything but the phone.
export const hasDesktopChrome = !isPhone;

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

/// Linux's webview (WebKitGTK), from its user agent: what draws the window
/// differs there (termRenderer.js) and so does the picker (picker.js).
export function linuxWebview(ua = globalThis.navigator?.userAgent ?? "") {
  return /Linux/.test(ua) && !/Android/.test(ua);
}
