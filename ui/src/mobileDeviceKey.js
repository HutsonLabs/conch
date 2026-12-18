// Settings › This iPhone's key (design/iphone/settings.html A, note 3; the
// page isn't drawn, so it follows settings A/B's grouped list), the DOM over
// mobileSettingsServerModel.js deviceKeyPage: the key's type and
// fingerprint with what it's for, the public half with Copy and Share, and
// each server to install it on with its password, once (PRJ1's Install key
// sheet). Today's device key page, restyled. Pushed into Settings: no tab
// bar (settings B, note 1). Styles: ui/mobile/settings.css.
//
// The key is read (or made, on first use) through deviceKey.js
// ensureDeviceKey, the one path to ssh_pubkey / ssh_keygen; the reads on
// this page share the one in flight, so a key is made once.
//
// Nothing here approves, stops or deletes an agent.
import { invoke } from "./tauri.js";
import { el } from "./dom.js";
import { toast } from "./toast.js";
import { copyText } from "./clipboard.js";
import { anchorsSnapshot, onLocationChange } from "./anchors.js";
import { hostName } from "./remoteUi.js";
import { serverGroups } from "./servers.js";
import { serverAddress } from "./hostForm.js";
import { ensureDeviceKey, fingerprint } from "./deviceKey.js";
import { shareKey } from "./mobileServerSheet.js";
import { deviceName } from "./mobileStore.js";
import { installKey } from "./mobileProjects.js";
import { deviceKeyPage } from "./mobileSettingsServerModel.js";
import { section, infoRow, tintRow, tile, icon, largeTitle } from "./mobileSettingsServer.js";

let key = null; // { pubkey, fp } once read
let reading = null; // the read in flight, shared

/// The device's key, made on first use; every caller on this page shares
/// the one read in flight.
export function readDeviceKey() {
  if (key) return Promise.resolve(key);
  reading ??= (async () => {
    const { pubkey } = await ensureDeviceKey(invoke, { create: true });
    key = { pubkey, fp: await fingerprint(pubkey) };
    return key;
  })().finally(() => (reading = null));
  return reading;
}

/// The page's title: "iPhone's key".
export const deviceKeyTitle = () => deviceKeyPage({ device: deviceName() }).title;

function serverEl(ctx, g) {
  const name = hostName(g.conn);
  const addr = serverAddress(g.conn);
  const b = el("button", "m-srow");
  b.type = "button";
  b.dataset.server = g.key;
  b.setAttribute("aria-label", `Install key on ${name}, ${addr}`);
  const lead = el("span", "m-srow-lead");
  lead.append(tile("server", "grey"));
  const body = el("span", "m-srow-body");
  const meta = el("span", "m-srow-meta");
  meta.append(el("span", "m-saddr", addr));
  body.append(el("span", "m-srow-title", name), meta);
  const trail = el("span", "m-srow-trail");
  trail.append(icon("chevron-right", "m-chev"));
  b.append(lead, body, trail);
  b.addEventListener("click", () => installKey(ctx, g.conn, name));
  return b;
}

async function copyKey() {
  try {
    const { pubkey } = await readDeviceKey();
    if (await copyText(pubkey)) toast("Key copied: add it to ~/.ssh/authorized_keys on a server", "ok");
  } catch (e) {
    toast(String(e), "err");
  }
}

async function share() {
  try {
    await shareKey((await readDeviceKey()).pubkey);
  } catch (e) {
    toast(String(e), "err");
  }
}

function pageEl(ctx, m, groups) {
  const pub = el("pre", "m-pubkey");
  pub.dataset.row = "pubkey";
  pub.textContent = m.pubkey || (m.error ? m.error : "…");
  pub.setAttribute("aria-label", m.ready ? `Public key, ${m.type}${m.comment ? `, ${m.comment}` : ""}` : "Public key, reading");
  // No fingerprint without WebCrypto (a plain-http preview): no row.
  const fp = m.fingerprint ? infoRow({ id: "fingerprint", title: "Fingerprint", value: m.fingerprint, below: true, mono: true }) : null;
  return [
    section({ id: "key", foot: m.purpose },
      infoRow({ id: "type", title: "Type", value: m.type }),
      fp,
    ),
    section({ id: "public", title: "Public key", foot: m.keyFoot },
      pub,
      m.ready ? tintRow({ id: "copy", title: "Copy", glyph: "copy", label: "Copy public key", run: copyKey }) : null,
      m.ready ? tintRow({ id: "share", title: "Share", glyph: "share", label: "Share public key", run: share }) : null,
    ),
    groups.length
      ? section({ id: "install", title: "Install with a password, once" }, ...groups.map((g) => serverEl(ctx, g)))
      : null,
  ].filter(Boolean);
}

let repaint = null;
let wired = false;
function wireOnce() {
  if (wired) return;
  wired = true;
  onLocationChange(() => repaint?.());
}

/// The page's render (mobileRouter.js): returns its cleanup.
export function renderDeviceKey(screen, route, ctx) {
  wireOnce();
  let state = key; // null while read; { error } when it can't be
  const root = el("div", "m-settings m-skey");
  screen.append(largeTitle(deviceKeyTitle()), root);
  let live = true;
  const paint = () => {
    if (!live) return;
    const s = anchorsSnapshot();
    const groups = serverGroups(s.servers, s.anchors);
    const m = deviceKeyPage({ device: deviceName(), key: state });
    const f = document.activeElement;
    const keep = root.contains(f) && f.dataset.row ? `[data-row="${CSS.escape(f.dataset.row)}"]`
      : root.contains(f) && f.dataset.server ? `[data-server="${CSS.escape(f.dataset.server)}"]` : null;
    root.replaceChildren(...pageEl(ctx, m, groups));
    if (keep) root.querySelector(keep)?.focus({ preventScroll: true });
  };
  paint();
  if (!key) {
    readDeviceKey().then((k) => (state = k), (e) => (state = { error: String(e) })).then(paint);
  }
  repaint = paint;
  return () => {
    live = false;
    if (repaint === paint) repaint = null;
  };
}
