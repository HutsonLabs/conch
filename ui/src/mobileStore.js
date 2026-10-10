// What the phone layout keeps on the device, beside the anchors doc: server
// nicknames (the doc's servers are bare descriptors, and the desktop passes
// them verbatim to commands, so a name can't ride in them) and the
// accessory's place (mobileNav.js saveNav). localStorage, like uistate.js.
import { connKey } from "./anchors.js";

const NAMES = "hut.mobile.serverNames";
const NAV = "hut.mobile.nav";

function read(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}

function write(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Private mode / full: a name or a place not remembered is no loss.
  }
}

/// connKey → nickname.
export const serverNames = () => read(NAMES, {});

/// Name `conn` (empty: no name). `was`, when the server was edited to a new
/// address, drops the old address's name.
export function setServerName(conn, name, was = null) {
  const names = serverNames();
  if (was) delete names[connKey(was)];
  if (name) names[connKey(conn)] = name;
  else delete names[connKey(conn)];
  write(NAMES, names);
}

export const loadNav = () => read(NAV, null);
export const storeNav = (saved) => write(NAV, saved);

/// How the copy names this device: "this iPhone", "this iPad", "this phone".
export function deviceName() {
  const ua = navigator.userAgent || "";
  if (document.documentElement.classList.contains("ipad")) return "this iPad";
  if (/iPhone|iPod/.test(ua)) return "this iPhone";
  if (/Android/.test(ua)) return "this phone";
  return "this iPhone";
}
