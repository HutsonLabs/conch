// Transport for invoke()/listen(). Two backends behind one interface:
//
// - In the app, tauri.conf.json sets `app.withGlobalTauri: true`, which exposes
//   the JS API on `window.__TAURI__` — so the frontend needs no `@tauri-apps/api`
//   npm package and this file is a thin re-export.
// - In a plain browser (`th web` serving this same ui/ over HTTP), there is no
//   global, and invoke/listen ride a WebSocket to the server's bridge at
//   <base>/ws (src-tauri/src/web/mod.rs). Frames:
//     → { type:"hello", client }               once per (re)connect
//     → { id, type:"invoke", cmd, args }       replies { id, ok } | { id, err }
//     ← { type:"event", event, payload }       fan-out of every backend emit
//     → { type:"ping" } / ← { type:"pong" }    keepalive
//     ← { type:"resync" }                      server lagged; replay terminals
//
// Reconnect catch-up: pty output frames carry a byte-offset `seq`, and after
// any gap (socket reopen, or a server-side "resync" frame) the local event
// "ws://resync" fires so terminals.js can pull the missed bytes via the
// `pty_replay` command. Purely browser-side; the webview transport never
// drops events and never sees any of this.
const T = window.__TAURI__;

// One id per page load, reused verbatim on every reconnect: the server keys
// terminal ownership on it, so a WS blip doesn't orphan this page's shells.
// randomUUID needs a secure context, and plain-http LAN serving isn't one.
const clientId = T
  ? ""
  : (crypto.randomUUID?.() ?? Date.now().toString(36) + Math.random().toString(36).slice(2));

/// True in the app's webview, false in a served browser page.
export const inApp = !!T;

/// This native window's label: "main", or "win-<n>" for one File ▸ New Window
/// opened (main.rs open_window). Null in a browser. The internals' metadata is
/// the same value the webviewWindow API reads, kept as a fallback so a missing
/// global module can never make every window claim every menu pick.
export const ownLabel =
  T?.webviewWindow?.getCurrentWebviewWindow?.()?.label ??
  window.__TAURI_INTERNALS__?.metadata?.currentWebview?.label ??
  null;

/// Whether a menu-bar event (`{ id, window }`, main.rs emit_to_focused) is
/// this window's. Every webview hears it; only the one in front acts.
export const forThisWindow = (payload) => !payload?.window || !ownLabel || payload.window === ownLabel;

// Browser-only terminal-id prefix. Several browser pages share one backend
// session map, so bare `t<n>` ids would collide across clients; the GUI
// webview keeps the empty prefix (terminals.js leaves its ids untouched).
export const bootId = T ? "" : (Math.random().toString(36) + "000000").slice(2, 8);

// --- WebSocket bridge (browser mode only) -----------------------------------

let ws = null;
let nextId = 1;
const inflight = new Map(); // id -> { resolve, reject }
const pending = []; // [{ id, frame }] issued before the socket opened
const listeners = new Map(); // event name -> Set<cb>
let backoff = 500;

// The WS lives next to index: served at `/` that's `/ws`, under a base path
// `/hut/` it's `/hut/ws`. Resolve against pathname (not href — a stray query
// would eat the last segment) and tolerate a missing trailing slash.
function wsUrl() {
  const dir = location.pathname.endsWith("/") ? location.pathname : location.pathname + "/";
  const u = new URL("ws", location.origin + dir);
  u.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  return u;
}

// Fire a purely local event at this page's listeners (no server round trip).
function emitLocal(event, payload = null) {
  const set = listeners.get(event);
  if (!set) return;
  for (const cb of [...set]) {
    try {
      cb({ payload });
    } catch (err) {
      console.error(`listener for ${event} failed`, err);
    }
  }
}

let everOpened = false;

function connect() {
  ws = new WebSocket(wsUrl());

  ws.onopen = () => {
    // Backoff resets only once the connection has proven itself: every reopen
    // makes every subscriber replay what it missed (ws://resync, reason
    // "reopen"). Resetting instantly would let a connect-then-die flap
    // reconnect (and replay) at ~1Hz forever; holding the reset keeps a flap
    // climbing toward the 8s cap, which spaces the replay passes too.
    const opened = ws;
    setTimeout(() => {
      if (ws === opened && ws.readyState === WebSocket.OPEN) backoff = 500;
    }, 3000);
    ws.send(JSON.stringify({ type: "hello", client: clientId }));
    for (const p of pending.splice(0)) ws.send(p.frame);
    // A reopen means a gap: everything broadcast while the socket was down is
    // gone from the wire. Terminals replay what they missed from the server's
    // ring buffer.
    // reason distinguishes a real gap (reopen: frames provably lost) from a
    // server lag hint, which a subscriber may choose to rate-limit.
    if (everOpened) emitLocal("ws://resync", { reason: "reopen" });
    everOpened = true;
  };

  ws.onmessage = (e) => {
    let m;
    try {
      m = JSON.parse(e.data);
    } catch {
      return;
    }
    if (m.type === "resync") {
      // The server's broadcast ring lapped our pump: frames were skipped.
      emitLocal("ws://resync", { reason: "lag" });
      return;
    }
    if (m.type === "event") {
      const set = listeners.get(m.event);
      if (!set) return;
      // Snapshot: a callback may unlisten (itself or a sibling) mid-dispatch.
      for (const cb of [...set]) {
        try {
          cb({ payload: m.payload });
        } catch (err) {
          console.error(`listener for ${m.event} failed`, err);
        }
      }
      return;
    }
    const p = inflight.get(m.id);
    if (!p) return; // pong, or a reply outliving its rejected invoke
    inflight.delete(m.id);
    if ("err" in m) p.reject(m.err);
    else p.resolve(decodeOk(m.ok));
  };

  ws.onclose = () => {
    // Invokes already on the wire are lost — their replies can't arrive on the
    // next socket. Ones still queued locally survive and flush on reconnect.
    const queued = new Set(pending.map((p) => p.id));
    for (const [id, p] of inflight) {
      if (queued.has(id)) continue;
      inflight.delete(id);
      p.reject("connection lost");
    }
    setTimeout(connect, backoff);
    backoff = Math.min(backoff * 2, 8000);
  };
}

// fs_read_bytes callers expect an ArrayBuffer; JSON can't carry one, so
// web::dispatch wraps bytes as { $bin: <base64> } and both transports unwrap
// here.
function decodeOk(v) {
  if (v && typeof v === "object" && typeof v.$bin === "string") {
    const raw = atob(v.$bin);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return bytes.buffer;
  }
  return v;
}

function wsInvoke(cmd, args = {}) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    const frame = JSON.stringify({ id, type: "invoke", cmd, args });
    inflight.set(id, { resolve, reject });
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(frame);
    else pending.push({ id, frame });
  });
}

// Same contract as Tauri's listen: resolves to an unlisten fn that removes
// only this registration. Registrations are purely local, so they survive a
// reconnect untouched — events simply resume when the socket is back.
function wsListen(event, cb) {
  let set = listeners.get(event);
  if (!set) listeners.set(event, (set = new Set()));
  set.add(cb);
  return Promise.resolve(() => {
    set.delete(cb);
    if (!set.size) listeners.delete(event);
  });
}

if (!T) {
  connect();
  // Keepalive: some proxies drop idle WebSockets well before our backoff would
  // notice. The server answers pong (ignored above).
  setInterval(() => {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "ping" }));
  }, 20000);
}

/// In the webview, `invoke` reaches a registered Tauri command directly. A
/// reply dispatch produced (an SSH workspace's that the app routed to
/// conch-server) is JSON, so bytes arrive as `{ $bin }` here too and are
/// unwrapped exactly as the WebSocket transport does.
const nativeInvoke = (cmd, args) => T.core.invoke(cmd, args).then(decodeOk);

export const invoke = T ? nativeInvoke : wsInvoke;
export const listen = T ? T.event.listen : wsListen;
