// A small server for the mockups: an index of every mockup folder (its <title>,
// when it last changed, and a live thumbnail), and the files themselves.
//
//   bun docs/mockups/serve.ts            # http://127.0.0.1:4747
//   PORT=8080 HOST=0.0.0.0 bun docs/mockups/serve.ts   # e.g. to open it on a phone
import { readdirSync, statSync, readFileSync, existsSync } from "node:fs";
import { join, resolve, sep } from "node:path";

const ROOT = import.meta.dir;
const PORT = Number(process.env.PORT ?? 4747);
const HOST = process.env.HOST ?? "127.0.0.1";

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

// When a folder last changed: git's date if it's tracked, else the newest file on disk.
function lastChanged(dir: string): string {
  const git = Bun.spawnSync(["git", "log", "-1", "--format=%cs", "--", dir], { cwd: ROOT });
  const d = git.stdout.toString().trim();
  if (d) return d;
  let newest = 0;
  const walk = (p: string) => {
    for (const e of readdirSync(p, { withFileTypes: true })) {
      const f = join(p, e.name);
      if (e.isDirectory()) walk(f);
      else newest = Math.max(newest, statSync(f).mtimeMs);
    }
  };
  walk(dir);
  return new Date(newest).toISOString().slice(0, 10) + " (uncommitted)";
}

function mockups() {
  return readdirSync(ROOT, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(ROOT, e.name, "index.html")))
    .map((e) => {
      const dir = join(ROOT, e.name);
      const html = readFileSync(join(dir, "index.html"), "utf8");
      const title = (html.match(/<title>([^<]*)<\/title>/)?.[1] ?? e.name).replace(/^term\.hut\s*[—-]\s*/, "");
      return { name: e.name, title, date: lastChanged(dir) };
    })
    .sort((a, b) => b.date.localeCompare(a.date));
}

function indexPage() {
  const cards = mockups()
    .map(
      (m) => `<a class="card" href="/${esc(m.name)}/">
  <div class="thumb"><iframe src="/${esc(m.name)}/" loading="lazy" tabindex="-1" aria-hidden="true"></iframe></div>
  <div class="body"><b>${esc(m.title)}</b><span>${esc(m.name)} · ${esc(m.date)}</span></div>
</a>`,
    )
    .join("\n");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>term.hut — mockups</title>
<style>
body{margin:0;background:hsl(240,23%,9%);color:hsl(226,64%,88%);font:14px/1.55 "Avenir Next",-apple-system,sans-serif;-webkit-font-smoothing:antialiased}
main{max-width:1240px;margin:0 auto;padding:40px 28px 80px}
h1{font-size:28px;letter-spacing:-.02em;margin:0 0 6px}
p{color:hsl(228,24%,72%);margin:0 0 28px}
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
<p>Newest first. Each one is a self-contained page in <code>docs/mockups/</code>.</p>
<div class="grid">
${cards}
</div></main></body></html>`;
}

Bun.serve({
  hostname: HOST,
  port: PORT,
  fetch(req) {
    const path = decodeURIComponent(new URL(req.url).pathname);
    if (path === "/") return new Response(indexPage(), { headers: { "content-type": "text/html; charset=utf-8" } });
    // a folder without its trailing slash: redirect, so its relative links resolve
    let file = resolve(ROOT, "." + path);
    if (file !== ROOT && !file.startsWith(ROOT + sep)) return new Response("not found", { status: 404 });
    if (existsSync(file) && statSync(file).isDirectory()) {
      if (!path.endsWith("/")) return Response.redirect(path + "/", 301);
      file = join(file, "index.html");
    }
    if (!existsSync(file) || !statSync(file).isFile()) return new Response("not found", { status: 404 });
    return new Response(Bun.file(file));
  },
});
console.log(`mockups: http://${HOST}:${PORT}/`);
