// The mockups site: the clickable app, an index of every mockup folder, and a
// click-and-comment trace over all of it.
//
//   bun docs/mockups/serve.ts            # http://127.0.0.1:4747
//   PORT=8080 HOST=0.0.0.0 bun docs/mockups/serve.ts   # e.g. to open it on a phone
//
// /app/ is the real app: this working tree's ui/, served as `th web` serves it,
// its backend the demo world in app/demo.ts (this repo's files read-only, the
// rest made up, a scripted shell). /app/?mobile=1 is the phone layout and
// /view/phone and /view/ipad frame it at a device's size. The desktop page
// stands in for the macOS app's chrome (traffic lights, the glass) unless
// ?chrome=web asks for the plain browser page `th web` serves.
//
// Every page gets trace/trace.js (Alt+Shift+T, or the "Comment" pill): pick an
// element, write a comment, assign it to the agent or to yourself. /__trace logs
// it to trace/events.jsonl (gitignored) with an id (C1, C2…) and this terminal
// prints it, after Spaces' "design system/tools/serve.py"; /comments lists them
// with their status. An agent running this server also runs scripts/trace-wait.sh
// in the background (it exits on each new comment assigned to the agent and once
// this server stops) and reports progress with scripts/trace-status.sh.
// Pages reload themselves when ui/ or docs/mockups/ change on disk.
import { readdirSync, statSync, readFileSync, existsSync, mkdirSync, appendFileSync, writeFileSync, watch } from "node:fs";
import { dirname, extname, join, resolve, sep } from "node:path";
import { backend, REPO } from "./app/demo.ts";

const ROOT = import.meta.dir;
const UI = join(REPO, "ui");
const PORT = Number(process.env.PORT ?? 4747);
const HOST = process.env.HOST ?? "127.0.0.1";
const LOG = process.env.TRACE_LOG ?? join(ROOT, "trace", "events.jsonl");

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const say = (line: string) => console.log(`${new Date().toTimeString().slice(0, 8)} ${line}`);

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
      const title = (html.match(/<title>([^<]*)<\/title>/)?.[1] ?? e.name).replace(/^term\.hut\s*[—-]\s*/, "");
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
  const cards = mockups().map((m) => card(m.href, m.href, m.title, `${m.name} · ${m.date}`)).join("\n");
  const all = comments();
  const open = all.filter((c) => c.status === "open" || c.status === "working").length;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>term.hut — mockups</title>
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
<h1>term.hut mockups</h1>
<h2>The app, clickable</h2>
<p>The real <code>ui/</code> from this working tree, on a demo backend: this repo's files (read-only; saves stay in memory), made-up servers and agents, a scripted shell. To comment on anything, press <b>💬 Comment</b> (bottom right of the app, or in the toolbar over the iPhone and iPad) or <kbd>⌥⇧T</kbd>, then click it.</p>
<div class="grid">
${apps}
</div>
<h2>Comments</h2>
<p>Every comment left with the trace: where it points, who it's assigned to, what happened to it. The agent marks its own <i>working</i>, then <i>done</i> with the commit.</p>
<div class="grid">
${card("/comments", "/comments", "Comments", `${open} open of ${all.length} · /comments`)}
</div>
<h2>Mockups</h2>
<p>Newest first. Each one is a self-contained page in <code>docs/mockups/</code>.</p>
<div class="grid">
${cards}
</div></main></body></html>`;
}

// A device frame around the app, at the device's size, scaled down to fit.
function viewPage(device: "phone" | "ipad") {
  const [w, h] = device === "phone" ? [390, 844] : [1180, 820];
  const radius = device === "phone" ? 54 : 26;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>term.hut — ${device === "phone" ? "iPhone" : "iPad"}</title>
<style>
html,body{margin:0;height:100%;background:hsl(240,23%,7%);color:hsl(228,24%,72%);font:13px -apple-system,sans-serif}
body{display:grid;grid-template-rows:auto 1fr;}
nav{display:flex;gap:16px;align-items:center;padding:10px 16px}
nav a{color:hsl(267,84%,81%);text-decoration:none}
#comment{margin-left:auto;padding:7px 14px;border-radius:999px;border:1px solid rgba(255,255,255,.18);background:#cba6f7;color:#1e1e2e;font:600 13px/1 -apple-system,sans-serif;cursor:pointer}
#comment[aria-pressed="true"]{background:#f9e2af}
.stage{display:grid;place-items:center;overflow:hidden;min-height:0}
.device{width:${w}px;height:${h}px;border-radius:${radius}px;overflow:hidden;box-shadow:0 0 0 12px #111,0 0 0 13px #333,0 30px 80px rgba(0,0,0,.6);transform-origin:center}
iframe{width:100%;height:100%;border:0;display:block}
</style></head><body>
<nav><a href="/">← mockups</a><span>${device === "phone" ? "iPhone · 390 × 844" : "iPad · 1180 × 820"}</span><a href="/app/?mobile=1&device=${device}" target="_blank">open unframed ↗</a>
<button id="comment" type="button" aria-pressed="false" title="Pick anything in the ${device === "phone" ? "iPhone" : "iPad"} and comment on it (Alt+Shift+T)">💬 Comment</button></nav>
<div class="stage"><div class="device"><iframe src="/app/?mobile=1&device=${device}" title="term.hut ${device}"></iframe></div></div>
<script>
const d = document.querySelector(".device"), s = document.querySelector(".stage");
const fit = () => { const k = Math.min(1, (s.clientWidth - 60) / ${w}, (s.clientHeight - 60) / ${h}); d.style.transform = "scale(" + k + ")"; };
addEventListener("resize", fit); fit();
// The frame's trace (trace.js) takes its toggle from here and reports back.
const btn = document.getElementById("comment"), frame = document.querySelector("iframe");
const label = (on) => { btn.setAttribute("aria-pressed", String(on)); btn.textContent = on ? "💬 Commenting · click anything · Esc" : "💬 Comment"; };
btn.onclick = () => frame.contentWindow.postMessage({ mockupsTrace: btn.getAttribute("aria-pressed") !== "true" }, location.origin);
addEventListener("message", (e) => { if (e.origin === location.origin && typeof e.data?.mockupsTraceState === "boolean") label(e.data.mockupsTraceState); });
addEventListener("keydown", (e) => { if (e.altKey && e.shiftKey && e.code === "KeyT") { e.preventDefault(); btn.click(); } });
</script>
</body></html>`;
}

// What every served page gets before </head>: the trace and the live reload.
// The app's pages also get its stand-ins for what a browser lacks.
const TRACE = `<link rel="stylesheet" href="/__mockups/trace.css"><script src="/__mockups/trace.js" data-trace-endpoint="/__trace" defer></script>`;
const RELOAD = `<script>(() => { if (window.__mockupsReload) return; window.__mockupsReload = 1;
  const es = new EventSource("/__reload"); let first = true;
  es.onmessage = (e) => { if (e.data === "hello") { if (!first) location.reload(); first = false; } else location.reload(); };
})();</script>`;

// Before the app's own scripts (at the top of <head>): an iPad says Macintosh
// with a touch screen, which a desktop browser in an iframe can't be told.
const DEVICE_PRE = (device: string | null) =>
  device === "ipad"
    ? `<script>Object.defineProperty(navigator,"maxTouchPoints",{get:()=>5});Object.defineProperty(navigator,"userAgent",{get:()=>"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Safari/605.1.15"});</script>`
    : "";

// After the app's head scripts: the phone's safe-area insets, or the macOS
// window — its traffic lights and the desktop behind the glass, which the
// app's vibrancy shows through (html.mac/.vibrant, as the head script sets in
// the real app).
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
html.demo-mac::after{content:"";position:fixed;top:var(--demo-tl-top,15px);left:20px;width:12px;height:12px;border-radius:50%;z-index:2147483000;pointer-events:none;
  background:#ff5f57;box-shadow:20px 0 0 #febc2e,40px 0 0 #28c840;filter:saturate(.9)}
</style>`;
};

function appHtml(url: URL) {
  const device = url.searchParams.get("device");
  const chrome = url.searchParams.get("chrome");
  let html = readFileSync(join(UI, "index.html"), "utf8");
  html = html.replace(/<head>/, `<head>${DEVICE_PRE(device)}`);
  return html.replace(/<\/head>/, `${DEVICE_POST(device, chrome)}${TRACE}${RELOAD}</head>`);
}

const withTrace = (html: string) => html.replace(/<\/head>/i, `${TRACE}${RELOAD}</head>`);
const htmlResponse = (body: string) => new Response(body, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } });

function serveFile(base: string, rel: string) {
  const file = resolve(base, "." + rel);
  if (file !== base && !file.startsWith(base + sep)) return null;
  if (!existsSync(file) || !statSync(file).isFile()) return null;
  if (extname(file) === ".html") return htmlResponse(withTrace(readFileSync(file, "utf8")));
  return new Response(Bun.file(file), { headers: { "cache-control": "no-cache" } });
}

/* ---- the trace log, its comments and the monitor ---- */

type TraceEvent = Record<string, any> & { type?: string; received?: string };
// A comment folded with the status events that name it.
type Comment = TraceEvent & { id: string; status: string; assignee: string; history: TraceEvent[] };
const TRACE_STATUSES = new Set(["open", "working", "done", "wontfix"]);
const ASSIGNEES = new Set(["agent", "me"]);

function readEvents(): TraceEvent[] {
  if (!existsSync(LOG)) return [];
  return readFileSync(LOG, "utf8").split("\n").filter(Boolean).flatMap((l) => {
    try {
      return [JSON.parse(l)];
    } catch {
      return [];
    }
  });
}

// A comment logged before ids existed is named by its place among the log's
// comments (the third is C3), the same count a new one is numbered by, so old
// and new never collide and a restart names them the same.
function comments(): Comment[] {
  const byId = new Map<string, Comment>();
  let n = 0;
  for (const e of readEvents()) {
    if (e.type === "comment") {
      const id = e.id ?? `C${n + 1}`;
      n++;
      byId.set(id, { ...e, id, status: "open", assignee: e.assignee ?? "agent", history: [] });
      continue;
    }
    const c = e.type === "status" ? byId.get(e.id) : undefined;
    if (!c) continue;
    if (e.status) c.status = e.status;
    if (e.assignee) c.assignee = e.assignee;
    c.history.push(e);
  }
  return [...byId.values()];
}

const where = (ev: TraceEvent) =>
  (ev.path ?? []).map((p: any) => p.name).join(" › ") || (ev.target?.id ? `#${ev.target.id}` : `<${ev.target?.tag ?? "?"}>`);
const summarize = (ev: TraceEvent) =>
  ev.type === "comment"
    ? `[comment ${ev.id ?? ""} → ${ev.assignee ?? "agent"}] ${ev.layout ?? ""} ${ev.page}  ${where(ev)}\n          “${ev.text}”`
    : ev.type === "status"
      ? `[${ev.id} ${ev.status ?? ""}${ev.assignee ? ` → ${ev.assignee}` : ""}] ${ev.note ?? ""}${ev.commit ? ` (${ev.commit})` : ""}`
      : ev.type === "click"
        ? `[click]   ${ev.layout ?? ""} ${ev.page}  ${where(ev)}${ev.through ? "  (through)" : ""}`
        : `[${ev.type}] ${ev.page ?? ""}`;

function logEvent(ev: TraceEvent) {
  mkdirSync(dirname(LOG), { recursive: true });
  const line = { received: new Date().toISOString(), ...ev };
  appendFileSync(LOG, JSON.stringify(line) + "\n");
  say(summarize(line));
  return line;
}

function listComments() {
  const all = comments();
  const open = all.filter((c) => c.status === "open" || c.status === "working");
  say(`monitor: watching ${LOG} · ${all.length} comment${all.length === 1 ? "" : "s"}, ${open.length} open`);
  for (const c of open) say(`  ${String(c.received).slice(0, 16)}  ${summarize(c)}${c.status === "working" ? "  (working)" : ""}`);
}

async function trace(req: Request, path: string) {
  if (path === "/__trace/comments") return Response.json(comments(), { headers: { "cache-control": "no-store" } });
  if (path !== "/__trace") return new Response("not found", { status: 404 });
  if (req.method === "HEAD") return new Response(null, { status: 204 });
  if (req.method === "GET") return new Response(existsSync(LOG) ? Bun.file(LOG) : "", { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
  if (req.method === "DELETE") {
    mkdirSync(dirname(LOG), { recursive: true });
    writeFileSync(LOG, "");
    say("[trace] log cleared");
    return new Response(null, { status: 204 });
  }
  if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
  const body = await req.text();
  if (body.length > 64 * 1024) return new Response("Body too large", { status: 413 });
  let ev: TraceEvent;
  try {
    ev = JSON.parse(body);
    if (!ev || typeof ev !== "object" || Array.isArray(ev)) throw 0;
  } catch {
    return new Response("Body must be a JSON object", { status: 400 });
  }
  if (ev.type === "comment") {
    if (typeof ev.text !== "string" || !ev.text.trim()) return new Response("A comment needs text", { status: 400 });
    const n = readEvents().filter((e) => e.type === "comment").length + 1;
    const line = logEvent({ ...ev, id: `C${n}`, assignee: ASSIGNEES.has(ev.assignee) ? ev.assignee : "agent" });
    return Response.json({ id: line.id });
  }
  if (ev.type === "status") {
    if (!comments().some((c) => c.id === ev.id)) return new Response("Unknown comment id", { status: 400 });
    if (ev.status !== undefined && !TRACE_STATUSES.has(ev.status)) return new Response(`status is one of ${[...TRACE_STATUSES].join(", ")}`, { status: 400 });
    if (ev.assignee !== undefined && !ASSIGNEES.has(ev.assignee)) return new Response("assignee is agent or me", { status: 400 });
    const note = typeof ev.note === "string" ? ev.note.slice(0, 20_000) : undefined;
    const line = logEvent({ type: "status", id: ev.id, status: ev.status, assignee: ev.assignee, note, commit: ev.commit, by: ev.by ?? "me", at: new Date().toISOString() });
    return Response.json({ id: line.id });
  }
  logEvent(ev);
  return new Response(null, { status: 204 });
}

/* ---- live reload ---- */

const reloaders = new Set<ReadableStreamDefaultController>();
let reloadTimer: Timer | null = null;
function changed(what: string) {
  if (reloadTimer) clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => {
    say(`[reload] ${what}`);
    for (const c of reloaders) {
      try {
        c.enqueue("data: reload\n\n");
      } catch {}
    }
  }, 250);
}
for (const dir of [UI, ROOT]) {
  watch(dir, { recursive: true }, (_, name) => {
    const n = String(name ?? "");
    if (!n || /(^|\/)(node_modules|\.git|e2e|test)(\/|$)|events\.jsonl$|\.DS_Store$/.test(n)) return;
    changed(`${dir === UI ? "ui" : "mockups"}/${n}`);
  });
}
function reloadStream() {
  let ctl: ReadableStreamDefaultController;
  return new Response(
    new ReadableStream({
      start(c) {
        ctl = c;
        reloaders.add(c);
        c.enqueue("retry: 1000\ndata: hello\n\n");
      },
      cancel() {
        reloaders.delete(ctl);
      },
    }),
    { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } },
  );
}

/* ---- the server ---- */

type WsData = { emit?: (event: string, payload: unknown) => void; demo?: ReturnType<typeof backend> };

Bun.serve<WsData, {}>({
  hostname: HOST,
  port: PORT,
  idleTimeout: 0,
  async fetch(req, server) {
    const url = new URL(req.url);
    const path = decodeURIComponent(url.pathname);
    if (path === "/app/ws") return server.upgrade(req, { data: {} }) ? undefined : new Response("upgrade failed", { status: 400 });
    if (path === "/__trace" || path.startsWith("/__trace/")) return trace(req, path);
    if (path === "/comments" || path === "/comments/") return serveFile(join(ROOT, "trace"), "/comments.html")!;
    if (path === "/__reload") return reloadStream();
    if (path.startsWith("/__mockups/")) return serveFile(join(ROOT, "trace"), path.slice("/__mockups".length)) ?? new Response("not found", { status: 404 });
    if (path === "/") return htmlResponse(withTrace(indexPage()));
    if (path === "/view/phone" || path === "/view/ipad") return htmlResponse(viewPage(path.endsWith("phone") ? "phone" : "ipad"));
    if (path === "/app") return Response.redirect("/app/" + url.search, 301);
    if (path === "/app/" || path === "/app/index.html") return htmlResponse(appHtml(url));
    // `th web` advertises the host's web fonts here; the demo's are the ones the phone bundles.
    if (path === "/app/webfonts.json") return serveFile(join(UI, "fonts"), "/fonts.json")!;
    if (path.startsWith("/app/webfont/")) return serveFile(join(UI, "fonts"), path.slice("/app/webfont".length)) ?? new Response("not found", { status: 404 });
    if (path.startsWith("/app/")) return serveFile(UI, path.slice(4)) ?? new Response("not found", { status: 404 });
    // a mockup folder without its trailing slash: redirect, so its relative links resolve
    const dir = resolve(ROOT, "." + path);
    if (dir.startsWith(ROOT + sep) && existsSync(dir) && statSync(dir).isDirectory()) {
      if (!path.endsWith("/")) return Response.redirect(path + "/", 301);
      return serveFile(ROOT, path + "index.html") ?? new Response("not found", { status: 404 });
    }
    return serveFile(ROOT, path) ?? new Response("not found", { status: 404 });
  },
  websocket: {
    open(ws) {
      const emit = (event: string, payload: unknown) => ws.send(JSON.stringify({ type: "event", event, payload }));
      ws.data.emit = emit;
      ws.data.demo = backend({ emit });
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
say(`mockups: http://${HOST}:${PORT}/ · the app at /app/ · comments at /comments · trace endpoint /__trace`);
listComments();
