// Which renderer a terminal draws with: xterm's WebGL addon, or its DOM
// renderer.
//
// Not WebGL in Linux's webview (WebKitGTK). There, loading the WebGL addon
// stopped the whole page from reaching the screen (Omarchy in a VM,
// webkit2gtk 2.54 on a virtio GPU): the first frame stayed up and nothing
// after it — no shell output, no typed text, no menu or dialog — though the
// page ran on, requestAnimationFrame kept firing and xterm held every byte.
// No error, no lost context: nothing the page could notice and fall back
// from. The same xterm on the DOM renderer draws fine there, as does a
// WebGL canvas clearing on its own. The backdrop-filter that hangs the same
// webview (preview.js) is this family of failure.

import { linuxWebview } from "./platform.js";

/// `ua`: the webview's user agent (navigator.userAgent in the app).
export function webglTerminals(ua = globalThis.navigator?.userAgent ?? "") {
  return !linuxWebview(ua);
}
