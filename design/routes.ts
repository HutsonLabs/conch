// The design site's pages, served by devkit's `kit trace` ([trace] in
// .devkit.toml), which adds the pin comments and the live reload to all of them:
//
//   kit trace                      # http://<host>:4747/
//
// This module answers what isn't a plain file: the index of mockups (`/`), the
// clickable app and its device frames. Everything else falls through to kit
// trace's mounts (/app/* → ui/) and root (design/).
//
// /app/ is the real app: this working tree's ui/, served as `conch web` serves it,
// its backend the demo world in app/demo.ts (this repo's files read-only, the
// rest made up, a scripted shell). /app/?mobile=1 is the phone layout and
// /view/phone and /view/ipad frame it at a device's size. The desktop page
// stands in for the macOS app's chrome (traffic lights, the glass) unless
// ?chrome=web asks for the plain browser page `conch web` serves.
//
// kit trace's server can't upgrade a WebSocket, so the app's /app/ws lives on a
// side server on a random port, started when this module loads; the /app/ page
// gets a WebSocket wrapper that points <anything>/app/ws there.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { backend, REPO } from "./app/demo.ts";

const ROOT = import.meta.dir;
const UI = join(REPO, "ui");

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/* ---- the app's WebSocket, on a side server ---- */

// Bound like kit trace itself ([trace] host), so a phone on the LAN reaches both.
function traceHost(): string {
  try {
    return (Bun.TOML.parse(readFileSync(join(REPO, ".devkit.toml"), "utf8")) as any).trace?.host ?? "0.0.0.0";
  } catch {
    return "0.0.0.0";
  }
}

type WsData = { demo?: ReturnType<typeof backend> };

const ws = Bun.serve<WsData, {}>({
  hostname: traceHost(),
  port: 0,
  fetch(req, server) {
    if (new URL(req.url).pathname === "/app/ws" && server.upgrade(req, { data: {} })) return undefined;
    return new Response("not found", { status: 404 });
  },
  websocket: {
    open(ws) {
      ws.data.demo = backend({ emit: (event: string, payload: unknown) => ws.send(JSON.stringify({ type: "event", event, payload })) });
    },
    async message(ws, raw) {
      let m;
      try {
        m = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (m.type === "ping") return ws.send(JSON.stringify({ type: "pong" }));
      if (m.type !== "invoke") return;
      try {
        const ok = await ws.data.demo!.invoke(m.cmd, m.args);
        ws.send(JSON.stringify({ id: m.id, ok: ok ?? null }));
      } catch (e) {
        ws.send(JSON.stringify({ id: m.id, err: String(e) }));
      }
    },
  },
});
export const WS_PORT = ws.port;

// First thing in the app's <head>: ui/src/tauri.js opens <base>/ws, here
// /app/ws on kit trace's port; send it to the side server instead.
const WS_SHIM = `<script>(() => {
  const W = window.WebSocket;
  if (W.__demoWs) return;
  const to = (u) => {
    try {
      const x = new URL(String(u), location.href);
      if (!/\\/app\\/ws$/.test(x.pathname)) return u;
      x.protocol = location.protocol === "https:" ? "wss:" : "ws:";
      x.hostname = location.hostname;
      x.port = "${WS_PORT}";
      return x.href;
    } catch { return u; }
  };
  class DemoWs extends W { constructor(u, p) { super(to(u), p); } }
  DemoWs.__demoWs = true;
  window.WebSocket = DemoWs;
})();</script>`;

/* ---- the pages ---- */

// When a path last changed: git's date if it's tracked, else its newest file on disk.
function lastChanged(path: string): string {
  const git = Bun.spawnSync(["git", "log", "-1", "--format=%cs", "--", path], { cwd: ROOT });
  const d = git.stdout.toString().trim();
  if (d) return d;
  let newest = 0;
  const walk = (p: string) => {
    if (!statSync(p).isDirectory()) return void (newest = Math.max(newest, statSync(p).mtimeMs));
    for (const e of readdirSync(p, { withFileTypes: true })) walk(join(p, e.name));
  };
  walk(path);
  return new Date(newest).toISOString().slice(0, 10) + " (uncommitted)";
}

// Mockups: a folder with an index.html, or a loose .html page.
function mockups() {
  return readdirSync(ROOT, { withFileTypes: true })
    .flatMap((e) => {
      const page = e.isDirectory() ? join(ROOT, e.name, "index.html") : e.name.endsWith(".html") ? join(ROOT, e.name) : null;
      if (!page || !existsSync(page)) return [];
      const html = readFileSync(page, "utf8");
      const title = (html.match(/<title>([^<]*)<\/title>/)?.[1] ?? e.name).replace(/^(?:Conch|term\.hut)\s*[—-]\s*/, "");
      const href = e.isDirectory() ? `/${e.name}/` : `/${e.name}`;
      return [{ name: e.name, href, title, date: lastChanged(join(ROOT, e.name)) }];
    })
    .sort((a, b) => b.date.localeCompare(a.date));
}

const VIEWS = [
  { href: "/app/", thumb: "/app/", title: "Desktop app", sub: "the macOS window · /app/" },
  { href: "/view/phone", thumb: "/app/?mobile=1&device=phone", title: "iPhone app", sub: "390 × 844 · /view/phone" },
  { href: "/view/ipad", thumb: "/app/?mobile=1&device=ipad", title: "iPad app", sub: "1180 × 820 · /view/ipad" },
];

const card = (href: string, thumb: string, title: string, sub: string) => `<a class="card" href="${esc(href)}">
  <div class="thumb"><iframe src="${esc(thumb)}" loading="lazy" tabindex="-1" aria-hidden="true"></iframe></div>
  <div class="body"><b>${esc(title)}</b><span>${esc(sub)}</span></div>
</a>`;

function indexPage() {
  const apps = VIEWS.map((v) => card(v.href, v.thumb, v.title, v.sub)).join("\n");
  const list = mockups();
  const cards = list.map((m) => card(m.href, m.href, m.title, `${m.name} · ${m.date}`)).join("\n");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Conch — mockups</title>
<style>
body{margin:0;background:hsl(240,23%,9%);color:hsl(226,64%,88%);font:14px/1.55 "Avenir Next",-apple-system,sans-serif;-webkit-font-smoothing:antialiased}
main{max-width:1240px;margin:0 auto;padding:40px 28px 80px}
h1{font-size:28px;letter-spacing:-.02em;margin:0 0 6px}
h2{font-size:17px;margin:36px 0 4px}
p{color:hsl(228,24%,72%);margin:0 0 20px}
kbd{font:12px "SF Mono",Menlo,monospace;padding:1px 5px;border:1px solid hsl(237,16%,26%);border-radius:4px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(360px,1fr));gap:22px}
.card{display:block;color:inherit;text-decoration:none;background:hsl(240,21%,12%);border:1px solid hsl(237,16%,20%);border-radius:14px;overflow:hidden}
.card:hover{border-color:hsl(267,84%,81%)}
.thumb{position:relative;aspect-ratio:16/10;overflow:hidden;background:hsl(240,23%,7%);border-bottom:1px solid hsl(237,16%,20%)}
/* the page at 4× the card's width, scaled to a quarter */
.thumb iframe{width:400%;height:400%;border:0;transform:scale(.25);transform-origin:0 0;pointer-events:none}
.body{padding:12px 16px 14px;display:flex;flex-direction:column;gap:2px}
.body b{font-size:15px}
.body span{font:12px "Maple Mono","SF Mono",Menlo,monospace;color:hsl(230,13%,55%)}
</style></head><body><main>
<h1>Conch mockups</h1>
<h2>The app, clickable</h2>
<p>The real <code>ui/</code> from this working tree, on a demo backend: this repo's files (read-only; saves stay in memory), made-up servers and agents, a scripted shell. To comment on anything, press <kbd>C</kbd> or the Comment pill (top centre, or in the toolbar over the iPhone and iPad), then click it.</p>
<p><b>Claude Code mods:</b> in the desktop app's terminal pane, type <code>claude mods</code> for the nine mods that ship with Conch (plugins of TypeScript hooks), then <code>claude mod 1</code>…<code>9</code> or <code>claude mod all</code> to play them, or <code>claude mods live</code> for every mod that's on running together in one session, in this Mac's Claude Code look (its theme, status line and mode), with <b>1</b>–<b>9</b> turning mods on and off as it plays. Settings → Claude mods turns each on or off, and the list and <code>claude mod</code> follow it. Each draws only what Claude Code's mod API can draw in a terminal: the mod's pane in the engine's own chrome (a left rule, a tab row with ✕), docked beside the transcript from 110 columns when you opened it and from 144 when the mod opened it on its own (narrower, one you opened is a box above the prompt and one it opened isn't placed, so its band says it), rows above the prompt (a status band, a chip, [ Buttons ], a meter, a tinted alert, a banner that folds), toasts, one-line notices and a status line entry; no ⌘ keys, which a terminal never receives. Play a scene at 180 and at 100 columns to see both. The app gets only the light touches: the tab's title, progress and marks, program status, an agent in Sessions. <a href="/claude-customization.html" style="color:hsl(267,84%,81%)">What Claude Code lets you customize</a>.</p>
<div class="grid">
${apps}
</div>
${list.length ? `<h2>Mockups</h2>
<p>Newest first. Each one is a self-contained page in <code>design/</code>.</p>
<div class="grid">
${cards}
</div>` : ""}</main></body></html>`;
}

// A device frame around the app, at the device's size, scaled down to fit.
// Pins on it are kept per device, at a fraction of the device's screen.
function viewPage(device: "phone" | "ipad") {
  const [w, h] = device === "phone" ? [390, 844] : [1180, 820];
  const radius = device === "phone" ? 54 : 26;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Conch — ${device === "phone" ? "iPhone" : "iPad"}</title>
<script>window.devkitTrace = { view: () => "${device}", root: () => document.querySelector(".device") };</script>
<style>
html,body{margin:0;height:100%;background:hsl(240,23%,7%);color:hsl(228,24%,72%);font:13px -apple-system,sans-serif}
body{display:grid;grid-template-rows:auto 1fr;}
nav{display:flex;gap:16px;align-items:center;padding:10px 16px}
nav a{color:hsl(267,84%,81%);text-decoration:none}
nav [data-devkit-trace-pill]{margin-left:auto}
.stage{display:grid;place-items:center;overflow:hidden;min-height:0}
.device{width:${w}px;height:${h}px;border-radius:${radius}px;overflow:hidden;box-shadow:0 0 0 12px #111,0 0 0 13px #333,0 30px 80px rgba(0,0,0,.6);transform-origin:center}
iframe{width:100%;height:100%;border:0;display:block}
</style></head><body>
<nav><a href="/">← mockups</a><span>${device === "phone" ? "iPhone · 390 × 844" : "iPad · 1180 × 820"}</span><a href="/app/?mobile=1&device=${device}" target="_blank">open unframed ↗</a>
<span data-devkit-trace-pill></span></nav>
<div class="stage"><div class="device"><iframe src="/app/?mobile=1&device=${device}" title="Conch ${device}"></iframe></div></div>
<script>
const d = document.querySelector(".device"), s = document.querySelector(".stage");
const fit = () => { const k = Math.min(1, (s.clientWidth - 60) / ${w}, (s.clientHeight - 60) / ${h}); d.style.transform = "scale(" + k + ")"; };
addEventListener("resize", fit); fit();
</script>
</body></html>`;
}

// Before the app's own scripts (at the top of <head>): an iPad says Macintosh
// with a touch screen, which a desktop browser in an iframe can't be told.
const DEVICE_PRE = (device: string | null) =>
  device === "ipad"
    ? `<script>Object.defineProperty(navigator,"maxTouchPoints",{get:()=>5});Object.defineProperty(navigator,"userAgent",{get:()=>"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Safari/605.1.15"});</script>`
    : "";

// After the app's head scripts: the phone's safe-area insets, or the macOS
// window — its traffic lights and the desktop behind the glass, which the
// app's vibrancy shows through (html.mac/.vibrant, as the head script sets in
// the real app). The stand-in lights sit where the real ones go: the 12px
// circles --wc-pad in from the left, centred on the icon row (--sb-row, which
// grows with the UI scale, as window_buttons.rs moves the real ones), and
// hidden when topbar.js hides the real ones (body[data-lights="off"]: the
// top bar away and the sidebar closed).
const DEVICE_POST = (device: string | null, chrome: string | null) => {
  if (device === "phone") return `<style>html.mobile{--m-sat:47px;--m-sab:34px}</style>`;
  if (device || chrome === "web") return "";
  return `<script>(() => {
  const h = document.documentElement;
  if (h.classList.contains("mobile") || h.classList.contains("ipad")) return;
  h.classList.remove("web"); h.classList.add("mac", "vibrant", "demo-mac");
  let saved = {}; try { saved = JSON.parse(localStorage.getItem("termhut.ui.v1") || "{}").settings || {}; } catch {}
  if (typeof saved.transparency !== "number") h.dataset.glass = "frost";
})();</script>
<style>
html.demo-mac::before{content:"";position:fixed;inset:0;z-index:-1;pointer-events:none;
  background:radial-gradient(ellipse at 18% 12%,#6a4a9e 0,transparent 55%),radial-gradient(ellipse at 85% 85%,#1f5a7a 0,transparent 55%),linear-gradient(160deg,#2a1f45,#141a2c)}
html.demo-mac:has(body[data-lights="off"])::after{visibility:hidden}
html.demo-mac::after{content:"";position:fixed;top:calc(var(--sb-row) - 6px);left:var(--wc-pad);width:12px;height:12px;border-radius:50%;z-index:2147483000;pointer-events:none;
  background:#ff5f57;box-shadow:20px 0 0 #febc2e,40px 0 0 #28c840;filter:saturate(.9)}
</style>`;
};

function appHtml(url: URL) {
  const device = url.searchParams.get("device");
  const chrome = url.searchParams.get("chrome");
  let html = readFileSync(join(UI, "index.html"), "utf8");
  html = html.replace(/<head>/, `<head>${WS_SHIM}${DEVICE_PRE(device)}`);
  return html.replace(/<\/head>/, `${DEVICE_POST(device, chrome)}</head>`);
}

const html = (body: string) => new Response(body, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } });

function file(base: string, rel: string) {
  const f = resolve(base, "." + rel);
  if (f !== base && !f.startsWith(base + sep)) return null;
  if (!existsSync(f) || !statSync(f).isFile()) return null;
  return new Response(Bun.file(f), { headers: { "cache-control": "no-cache" } });
}
const notFound = () => new Response("not found", { status: 404 });

export default function routes(req: Request): Response | undefined {
  const url = new URL(req.url);
  const path = decodeURIComponent(url.pathname);
  if (path === "/") return html(indexPage());
  if (path === "/view/phone" || path === "/view/ipad") return html(viewPage(path.endsWith("phone") ? "phone" : "ipad"));
  if (path === "/app") return Response.redirect("/app/" + url.search, 301);
  if (path === "/app/" || path === "/app/index.html") return html(appHtml(url));
  // `conch web` advertises the host's web fonts here; the demo's are the ones the phone bundles.
  if (path === "/app/webfonts.json") return file(join(UI, "fonts"), "/fonts.json") ?? notFound();
  if (path.startsWith("/app/webfont/")) return file(join(UI, "fonts"), path.slice("/app/webfont".length)) ?? notFound();
  if (path.startsWith("/app/")) return undefined; // ui/, via the /app mount
  // a mockup folder without its trailing slash: redirect, so its relative links resolve
  const dir = resolve(ROOT, "." + path);
  if (!path.endsWith("/") && dir.startsWith(ROOT + sep) && existsSync(dir) && statSync(dir).isDirectory())
    return Response.redirect(path + "/", 301);
  return undefined;
}
