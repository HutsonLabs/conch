#!/usr/bin/env bun
/* kit trace: pin comments on any page a repo serves — the devkit standard. Run with Bun.

  kit trace [serve] [--root DIR] [--proxy URL] [--port N] [REPO]   serve the pages with pins on
  kit trace service install|uninstall|status [REPO]                serve the main checkout as a
                                                                   service that survives reboot
  kit trace status [REPO]                 service, URLs (tailscale, LAN, local), comment counts,
                                          whether a watcher is alive
  kit trace url [REPO]                    the best URL to open (tailscale, else LAN, else local)
  kit trace watch [--page P] [REPO]       print each new comment (one JSON line) as it arrives;
                                          beats watch.json every 30 s so status can tell it's alive
  kit trace wait [--page P] [REPO]        wait for the next comment, print it, exit
  kit trace comments [--open] [--page P] [REPO]   every comment, as JSON
  kit trace claim ID [--by NAME]          take a comment (one agent per comment); fails while
                                          another holds a claim younger than 2 h
  kit trace unclaim ID                    let it go
  kit trace done ID [NOTE…|--note NOTE]   mark a comment done, with what changed (pin turns green;
                                          clears the claim)
  kit trace note ID NOTE…                 answer on a comment, leaving it open
  kit trace reopen ID | rm ID

In the browser: C (or the Comment pill, a round speech-bubble button at the top centre, amber while
on, its title giving the here/open counts), click the outlined element, write, ⌘↵ (⌥↑ while
writing picks its parent). A pin is kept per page (path + hash) and per view, as a fraction of the page's
root element, so it lands in the same place at any size, and with the element it is on
(element: selector, tag, id, classes, text, path, rect), drawn on it again while the selector
finds it. Hover a pin to read it, mark it done or delete it. Pages reload themselves when
a served file changes (static mode). Comments live in <git-common-dir>/devkit/trace/comments.json
(shared by every worktree, never committed); events.jsonl logs every change.

A page can tell the pins where they live (e.g. a device frame) before or after the client loads:
  window.devkitTrace = { view: () => 'tv', root: () => document.querySelector('.screen') }
and put the pill (just the circle) in its own toolbar with an element marked data-devkit-trace-pill.

Defaults come from the repo's .devkit.toml:
  [trace]
  root = ["site", "static"]              # static dirs, searched in order (or: proxy = "http://127.0.0.1:5173")
  mounts = { "/assets" = "assets" }      # URL prefix → dir (repo-relative or absolute)
  routes = "site/routes.ts"              # optional: export default (req, ctx) => Response | undefined
  port = 12049

HTTP: GET /__trace/client.js|client.css|version, GET|POST /__trace/comments,
PATCH|DELETE /__trace/comments/<id>. Proxy mode forwards plain HTTP (no websockets).
*/
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, watch, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import { homedir, networkInterfaces } from "node:os";

const HERE = import.meta.dir;
const TAG = '<link rel="stylesheet" href="/__trace/client.css"><script src="/__trace/client.js" defer></script>';
const DEFAULT_PORT = 12049;
const CLAIM_TTL = 2 * 3600 * 1000; // a claim older than this is free to take (its agent died or forgot)
const BEAT = 30 * 1000, BEAT_ALIVE = 90 * 1000; // watcher heartbeat, and how old one may be to count

// The element a comment is on, as the client describes it: a selector that finds it again
// (nearest id, then tag:nth-of-type steps), what it is, its path (section › block › element),
// its box in page pixels, and where in it the click was (fractions).
type PinElement = {
  selector: string; tag: string; id: string | null; classes: string[]; text: string; path: string[];
  rect: { x: number; y: number; w: number; h: number }; offset?: { x: number; y: number };
};
type Comment = { id: string; at: string; page: string; view: string; x: number; y: number; target: string; text: string; element?: PinElement; state: "open" | "done"; note?: string; done_at?: string; claimed_by?: string; claimed_at?: string };
const claimed = (c: Comment) => c.state !== "done" && !!c.claimed_at && Date.now() - Date.parse(c.claimed_at) < CLAIM_TTL;

// Whatever the client sent, as a PinElement, with every field typed and capped; undefined if not an object.
function element(d: any): PinElement | undefined {
  if (!d || typeof d !== "object" || Array.isArray(d)) return;
  const str = (v: any, n: number) => String(v ?? "").slice(0, n);
  const num = (v: any) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : 0);
  const frac = (v: any) => (Number.isFinite(Number(v)) ? Math.min(1, Math.max(0, Number(v))) : 0);
  const list = (v: any, n: number, len: number) => (Array.isArray(v) ? v.slice(0, n).map((s) => str(s, len)) : []);
  const r = d.rect && typeof d.rect === "object" ? d.rect : {};
  const e: PinElement = {
    selector: str(d.selector, 1000), tag: str(d.tag, 40).toLowerCase(), id: d.id ? str(d.id, 200) : null,
    classes: list(d.classes, 20, 100), text: str(d.text, 80), path: list(d.path, 8, 120),
    rect: { x: num(r.x), y: num(r.y), w: num(r.w), h: num(r.h) },
  };
  if (d.offset && typeof d.offset === "object") e.offset = { x: frac(d.offset.x), y: frac(d.offset.y) };
  return e;
}

// ---------------- repo, config, store ----------------
function git(dir: string, ...args: string[]) {
  const r = Bun.spawnSync(["git", "-C", dir, ...args], { stderr: "pipe" });
  if (r.exitCode) throw new Error(`not a git repo: ${dir}`);
  return r.stdout.toString().trim();
}
function repoOf(arg?: string) {
  const top = git(resolve(arg ?? "."), "rev-parse", "--show-toplevel");
  let common = git(top, "rev-parse", "--git-common-dir");
  if (!isAbsolute(common)) common = resolve(top, common);
  const main = basename(common) === ".git" ? dirname(common) : top; // the main checkout
  return { top, main, state: join(common, "devkit", "trace") };
}
function config(top: string): Record<string, any> {
  const f = join(top, ".devkit.toml");
  if (!existsSync(f)) return {};
  return (Bun.TOML.parse(readFileSync(f, "utf8")) as any).trace ?? {};
}
class Store {
  file: string; log: string;
  constructor(dir: string) { mkdirSync(dir, { recursive: true }); this.file = join(dir, "comments.json"); this.log = join(dir, "events.jsonl"); }
  read(): Comment[] { try { return JSON.parse(readFileSync(this.file, "utf8")); } catch { return []; } }
  write(cs: Comment[]) { const tmp = this.file + ".tmp"; writeFileSync(tmp, JSON.stringify(cs, null, 1) + "\n"); renameSync(tmp, this.file); }
  event(kind: string, c: Partial<Comment>) { appendFileSync(this.log, JSON.stringify({ t: new Date().toISOString(), kind, ...c }) + "\n"); }
  add(d: any): Comment {
    const c: Comment = {
      id: crypto.randomUUID().slice(0, 6), at: new Date().toISOString(), page: String(d.page ?? "/"), view: String(d.view ?? ""),
      x: Number(d.x) || 0, y: Number(d.y) || 0, target: String(d.target ?? "").slice(0, 160), text: String(d.text ?? "").trim(), state: "open",
    };
    const el = element(d.element);
    if (el) c.element = el;
    const cs = this.read();
    // The same pin posted again within 5 s (a double submit) is the same comment.
    const dup = cs.find((o) => o.page === c.page && o.view === c.view && o.text === c.text && o.x === c.x && o.y === c.y && Date.now() - Date.parse(o.at) < 5000);
    if (dup) return dup;
    this.write([...cs, c]); this.event("add", c); return c;
  }
  update(id: string, patch: Partial<Comment>): Comment | undefined {
    const cs = this.read(); const c = cs.find((x) => x.id === id); if (!c) return;
    for (const k of ["text", "note", "state"] as const) if (patch[k] !== undefined) (c as any)[k] = patch[k];
    if (patch.state === "done") c.done_at = new Date().toISOString();
    if (patch.state === "open") delete c.done_at;
    if (patch.state) { delete c.claimed_by; delete c.claimed_at; } // done or reopened: nobody holds it
    this.write(cs); this.event("update", { id, ...patch }); return c;
  }
  // Take a comment for one agent: refused while it is done or someone else's claim is fresh.
  claim(id: string, by: string): { c?: Comment; error?: string } {
    const cs = this.read(); const c = cs.find((x) => x.id === id); if (!c) return { error: `no comment ${id}` };
    if (c.state === "done") return { error: `${id} is done` };
    if (claimed(c) && c.claimed_by !== by) return { error: `${id} is claimed by ${c.claimed_by} since ${c.claimed_at}` };
    c.claimed_by = by; c.claimed_at = new Date().toISOString();
    this.write(cs); this.event("claim", { id, claimed_by: by }); return { c };
  }
  unclaim(id: string): Comment | undefined {
    const cs = this.read(); const c = cs.find((x) => x.id === id); if (!c) return;
    delete c.claimed_by; delete c.claimed_at; this.write(cs); this.event("unclaim", { id }); return c;
  }
  remove(id: string) { const cs = this.read(); const n = cs.filter((c) => c.id !== id); if (n.length === cs.length) return false; this.write(n); this.event("remove", { id }); return true; }
}

// ---------------- serving ----------------
const say = (s: string) => console.log(`${new Date().toTimeString().slice(0, 8)} ${s}`);
function inject(html: string) {
  if (html.includes("/__trace/client.js")) return html;
  const i = html.search(/<\/head>/i);
  return i >= 0 ? html.slice(0, i) + TAG + html.slice(i) : html + TAG;
}
function inside(base: string, rel: string) {
  const p = normalize(join(base, rel));
  if (p !== base && !p.startsWith(base.endsWith(sep) ? base : base + sep)) return null;
  for (const c of [p, join(p, "index.html"), p + ".html"]) {
    try { if (statSync(c).isFile() && !basename(c).startsWith(".")) return c; } catch {}
  }
  return null;
}
async function serve(repo: ReturnType<typeof repoOf>, opts: Record<string, any>) {
  const cfg = { ...config(repo.top), ...opts };
  const store = new Store(repo.state);
  const abs = (p: string) => (isAbsolute(p) ? p : resolve(repo.top, p));
  const roots: string[] = cfg.proxy ? [] : [cfg.root ?? "."].flat().map(abs);
  const mounts: [string, string][] = Object.entries(cfg.mounts ?? {}).map(([k, v]) => [k.replace(/\/?$/, "/"), abs(String(v))] as [string, string]).sort((a, b) => b[0].length - a[0].length);
  const routes = cfg.routes ? (await import(abs(cfg.routes))).default : null;
  const proxy: string | null = cfg.proxy ?? null;

  // Live reload: any change under a served dir inside the repo bumps the version.
  let version = Date.now();
  const watched = [...roots, ...mounts.map((m) => m[1]), ...(cfg.routes ? [dirname(abs(cfg.routes))] : [])].filter((d) => d.startsWith(repo.top) && existsSync(d));
  for (const d of new Set(watched)) { try { watch(d, { recursive: true }, () => (version = Date.now())); } catch {} }

  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  const page = async (res: Response) => {
    const ct = res.headers.get("content-type") ?? "";
    if (!ct.includes("text/html")) return res;
    const h = new Headers(res.headers); h.delete("content-length"); h.delete("content-encoding"); h.set("cache-control", "no-store");
    return new Response(inject(await res.text()), { status: res.status, headers: h });
  };

  const server = Bun.serve({
    port: Number(cfg.port ?? DEFAULT_PORT), hostname: cfg.host ?? "127.0.0.1", idleTimeout: 60,
    async fetch(req) {
      const url = new URL(req.url); const path = decodeURIComponent(url.pathname);
      if (path === "/__trace/client.js" || path === "/__trace/client.css")
        return new Response(Bun.file(join(HERE, basename(path))), { headers: { "cache-control": "no-store" } });
      if (path === "/__trace/version") return json({ v: proxy ? null : version });
      if (path === "/__trace/comments") {
        if (req.method === "POST") {
          const c = store.add(await req.json());
          say(`comment ${c.id} on ${c.page}${c.view ? ` [${c.view}]` : ""} (${c.target}): ${c.text}`);
          return json(c);
        }
        const p = url.searchParams.get("page");
        return json(store.read().filter((c) => !p || c.page === p));
      }
      const m = path.match(/^\/__trace\/comments\/([\w-]+)$/);
      if (m) {
        if (req.method === "DELETE") return store.remove(m[1]) ? json({ ok: true }) : json({ error: "no such comment" }, 404);
        const c = store.update(m[1], await req.json());
        return c ? json(c) : json({ error: "no such comment" }, 404);
      }
      if (routes) { const r = await routes(req, { repo: repo.top }); if (r) return page(r); }
      if (proxy) {
        const up = new URL(url.pathname + url.search, proxy);
        const h = new Headers(req.headers); h.delete("host"); h.delete("accept-encoding");
        const r = await fetch(up, { method: req.method, headers: h, body: ["GET", "HEAD"].includes(req.method) ? undefined : await req.arrayBuffer(), redirect: "manual" });
        return page(r);
      }
      for (const [prefix, dir] of mounts) if (path.startsWith(prefix) || path + "/" === prefix) {
        const f = inside(dir, path.slice(prefix.length));
        if (f) return page(new Response(Bun.file(f), { headers: { "cache-control": dir.startsWith(repo.top) ? "no-store" : "max-age=86400" } }));
      }
      for (const dir of roots) { const f = inside(dir, path); if (f) return page(new Response(Bun.file(f), { headers: { "cache-control": "no-store" } })); }
      return new Response("Not found", { status: 404 });
    },
  });
  say(`kit trace: http://${server.hostname}:${server.port}/  (${proxy ? `proxy → ${proxy}` : roots.map((r) => r.replace(repo.top + sep, "")).join(", ")}; comments: ${store.file})`);
}

// ---------------- agent side: read the store directly, so it works with or without a server ----------------
function show(c: Comment) { return JSON.stringify(c); }
// A watcher (watch or wait) beats <state>/watch.json, so `kit trace status` can say one is alive.
const beatFile = (repo: ReturnType<typeof repoOf>) => join(repo.state, "watch.json");
function beat(repo: ReturnType<typeof repoOf>, opts: Record<string, any>) {
  const tmp = beatFile(repo) + `.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ pid: process.pid, t: new Date().toISOString(), page: opts.page ?? null }) + "\n");
  renameSync(tmp, beatFile(repo));
}
function watcher(repo: ReturnType<typeof repoOf>): { alive: boolean; pid?: number; age?: number } {
  try {
    const b = JSON.parse(readFileSync(beatFile(repo), "utf8")); const age = Date.now() - Date.parse(b.t);
    let running = false; try { process.kill(b.pid, 0); running = true; } catch (e: any) { running = e?.code === "EPERM"; }
    return { alive: running && age < BEAT_ALIVE, pid: b.pid, age };
  } catch { return { alive: false }; }
}
async function watchComments(repo: ReturnType<typeof repoOf>, opts: Record<string, any>, once: boolean) {
  const store = new Store(repo.state);
  const seen = new Set(store.read().map((c) => c.id));
  let beaten = 0;
  for (;;) {
    if (Date.now() - beaten >= BEAT) { try { beat(repo, opts); } catch {} beaten = Date.now(); }
    for (const c of store.read()) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      if (opts.page && c.page !== opts.page) continue;
      console.log(show(c));
      if (once) return;
    }
    await Bun.sleep(500);
  }
}

// ---------------- where it can be reached ----------------
const run = (cmd: string[]) => { try { const r = Bun.spawnSync(cmd, { stderr: "pipe", stdout: "pipe" }); return { code: r.exitCode, out: (r.stdout.toString() + r.stderr.toString()).trim() }; } catch (e: any) { return { code: 127, out: String(e?.message ?? e) }; } };
// This machine's Tailscale IPv4 (KIT_TAILSCALE_IP overrides; "" = none), from the local CLI only.
function tailscaleIP(): string | null {
  if (process.env.KIT_TAILSCALE_IP !== undefined) return process.env.KIT_TAILSCALE_IP || null;
  for (const cli of [Bun.which("tailscale"), "/Applications/Tailscale.app/Contents/MacOS/Tailscale"]) {
    if (!cli || !existsSync(cli)) continue;
    const r = run([cli, "ip", "-4"]);
    const ip = r.code ? null : r.out.split(/\s+/)[0];
    return ip && /^\d+\.\d+\.\d+\.\d+$/.test(ip) ? ip : null;
  }
  return null;
}
// The first IPv4 on a real interface (not loopback, not Tailscale's 100.64/10); KIT_LAN_IP overrides.
function lanIP(): string | null {
  if (process.env.KIT_LAN_IP !== undefined) return process.env.KIT_LAN_IP || null;
  const all = Object.entries(networkInterfaces()).sort(([a], [b]) => Number(!a.startsWith("en")) - Number(!b.startsWith("en")));
  for (const [name, addrs] of all) {
    if (/^(lo|utun|tailscale|docker|br-|veth|bridge)/.test(name)) continue;
    for (const a of addrs ?? []) {
      if (a.family !== "IPv4" || a.internal) continue;
      const [x, y] = a.address.split(".").map(Number);
      if (x === 100 && y >= 64 && y < 128) continue;
      return a.address;
    }
  }
  return null;
}
// Every URL the server answers on, best first: Tailscale and LAN (only when bound beyond loopback), local.
function urls(top: string): { url: string; kind: string }[] {
  const cfg = config(top), port = Number(cfg.port ?? DEFAULT_PORT), host = String(cfg.host ?? "127.0.0.1");
  const out: { url: string; kind: string }[] = [];
  const wide = host === "0.0.0.0" || host === "::";
  const ts = wide ? tailscaleIP() : null, lan = wide ? lanIP() : null;
  if (ts) out.push({ url: `http://${ts}:${port}/`, kind: "tailscale" });
  if (lan) out.push({ url: `http://${lan}:${port}/`, kind: "lan" });
  if (!wide && host !== "127.0.0.1" && host !== "localhost") out.push({ url: `http://${host}:${port}/`, kind: "host" });
  out.push({ url: `http://127.0.0.1:${port}/`, kind: "local" });
  return out;
}
const LOCAL_ONLY = 'bound to 127.0.0.1: other machines need host = "0.0.0.0" in [trace]';

// ---------------- service: the main checkout, served at login and kept alive ----------------
function serviceNames(repo: ReturnType<typeof repoOf>) {
  const name = basename(repo.main).replace(/[^\w.-]/g, "-");
  return { name, label: `com.hutsonlabs.devkit.trace.${name}`, unitName: `devkit-trace-${name}.service`, log: join(homedir(), ".local", "state", "devkit", `trace-${name}.log`) };
}
// launchd domains: gui/<uid> when there's an Aqua session, else user/<uid> (over SSH with nobody logged
// in at the console, gui/<uid> doesn't exist and bootstrap fails with 125).
const launchdDomains = () => [`gui/${process.getuid!()}`, `user/${process.getuid!()}`];
const launchdLoaded = (label: string) => launchdDomains().find((d) => run(["launchctl", "print", `${d}/${label}`]).code === 0) ?? null;
const launchdUnload = (label: string) => { for (const d of launchdDomains()) run(["launchctl", "bootout", `${d}/${label}`]); };
// user/<uid> only takes agents limited to the Background session (the default, Aqua, fails with 5);
// Background-only also keeps a later GUI login from starting a second copy.
const BACKGROUND = "<key>LimitLoadToSessionType</key><string>Background</string>";
function backgroundSession(plist: string, on: boolean) {
  let text = readFileSync(plist, "utf8").replace(`  ${BACKGROUND}\n`, "").replace(BACKGROUND, "");
  if (on) text = text.replace("<dict>\n", `<dict>\n  ${BACKGROUND}\n`);
  writeFileSync(plist, text);
}
function launchdLoad(label: string, plist: string): { domain: string; err: string | null } {
  launchdUnload(label);
  const [gui, user] = launchdDomains();
  let domain = run(["launchctl", "print", gui]).code === 0 ? gui : user;
  backgroundSession(plist, domain === user);
  let r = run(["launchctl", "bootstrap", domain, plist]);
  if (r.code && domain === gui) { domain = user; backgroundSession(plist, true); r = run(["launchctl", "bootstrap", domain, plist]); }
  return { domain, err: r.code ? r.out || `bootstrap ${domain} exited ${r.code}` : null };
}
// "running", "not installed", or launchd's / systemd's word for it.
function serviceState(repo: ReturnType<typeof repoOf>): string {
  const { label, unitName } = serviceNames(repo);
  if (process.platform === "darwin") {
    const domain = launchdLoaded(label);
    if (!domain) return "not installed";
    const r = run(["launchctl", "print", `${domain}/${label}`]);
    return `${r.out.match(/state = (\w+)/)?.[1] ?? "loaded"} (${domain})`;
  }
  const r = run(["systemctl", "--user", "is-active", unitName]);
  return r.out === "active" ? "running" : r.out || "not installed";
}
function service(action: string, repo: ReturnType<typeof repoOf>, opts: Record<string, any>) {
  const { name, label, log } = serviceNames(repo);
  const args = [process.execPath, join(HERE, "server.ts"), "serve", repo.main];
  const port = Number(config(repo.main).port ?? DEFAULT_PORT);
  const reach = () => { const u = urls(repo.main); return u.length > 1 ? ` · open ${u[0].url}` : ` (${LOCAL_ONLY})`; };
  mkdirSync(dirname(log), { recursive: true });
  if (process.platform === "darwin") {
    const plist = join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
    if (action === "install") {
      const x = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
      const body = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array>${args.map((a) => `<string>${x(a)}</string>`).join("")}</array>
  <key>WorkingDirectory</key><string>${x(repo.main)}</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${x(dirname(process.execPath))}:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${x(log)}</string>
  <key>StandardErrorPath</key><string>${x(log)}</string>
</dict></plist>
`;
      if (opts["dry-run"]) return console.log(body);
      mkdirSync(dirname(plist), { recursive: true }); writeFileSync(plist, body);
      const { domain, err } = launchdLoad(label, plist);
      if (err) { console.error(`launchd: ${err}`); process.exit(1); }
      return console.log(`kit trace: ${domain}/${label} serves ${repo.main} on http://127.0.0.1:${port}/ (at login, kept alive; log: ${log})${reach()}`);
    }
    if (action === "uninstall") { launchdUnload(label); if (existsSync(plist)) unlinkSync(plist); return console.log(`kit trace: ${label} removed`); }
    return console.log(`${label}: ${serviceState(repo)} · ${urls(repo.main).map((u) => u.url).join(" · ")} · log: ${log}`);
  }
  const { unitName } = serviceNames(repo);
  const unit = join(homedir(), ".config", "systemd", "user", unitName);
  if (action === "install") {
    const q = (s: string) => `"${s.replace(/(["\\])/g, "\\$1")}"`;
    const body = `[Unit]\nDescription=kit trace: ${repo.main}\n\n[Service]\nExecStart=${args.map(q).join(" ")}\nWorkingDirectory=${repo.main}\nRestart=always\nRestartSec=5\nStandardOutput=append:${log}\nStandardError=append:${log}\n\n[Install]\nWantedBy=default.target\n`;
    if (opts["dry-run"]) return console.log(body);
    mkdirSync(dirname(unit), { recursive: true }); writeFileSync(unit, body);
    run(["systemctl", "--user", "daemon-reload"]);
    const r = run(["systemctl", "--user", "enable", "--now", unitName]);
    if (r.code) { console.error(`systemd: ${r.out}`); process.exit(1); }
    return console.log(`kit trace: ${unitName} serves ${repo.main} on http://127.0.0.1:${port}/ (log: ${log})${reach()}. To start at boot without a login: loginctl enable-linger $USER`);
  }
  if (action === "uninstall") { run(["systemctl", "--user", "disable", "--now", unitName]); if (existsSync(unit)) unlinkSync(unit); return console.log(`kit trace: ${unitName} removed`); }
  return console.log(`${unitName}: ${serviceState(repo)} · ${urls(repo.main).map((u) => u.url).join(" · ")} · log: ${log}`);
}

// ---------------- status: one block, the answer to "is it still watching?" ----------------
const ago = (ms: number) => { const s = Math.max(0, Math.round(ms / 1000)); return s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`; };
async function status(repo: ReturnType<typeof repoOf>) {
  const port = Number(config(repo.main).port ?? DEFAULT_PORT);
  let answering = false;
  try { answering = (await fetch(`http://127.0.0.1:${port}/__trace/version`, { signal: AbortSignal.timeout(800) })).ok; } catch {}
  const u = urls(repo.main);
  const cs = new Store(repo.state).read();
  const held = cs.filter(claimed), open = cs.filter((c) => c.state !== "done" && !claimed(c)), done = cs.filter((c) => c.state === "done");
  const w = watcher(repo);
  console.log([
    `kit trace ${basename(repo.main)}: service ${serviceState(repo)} · ${answering ? `answering on :${port}` : `nothing answering on :${port}`}`,
    `  ${u.map((x) => `${x.url} (${x.kind})`).join("  ")}${u.length === 1 ? `  (${LOCAL_ONLY})` : ""}`,
    `  comments: ${open.length} open · ${held.length} claimed${held.length ? ` (${held.map((c) => `${c.id} by ${c.claimed_by}, ${ago(Date.now() - Date.parse(c.claimed_at!))}`).join("; ")})` : ""} · ${done.length} done`,
    `  watcher: ${w.alive ? `alive (pid ${w.pid}, beat ${ago(w.age!)} ago)` : w.pid ? `none (last beat ${ago(w.age!)} ago, pid ${w.pid})` : "none"}`,
  ].join("\n"));
}

// ---------------- CLI ----------------
const COMMANDS = ["serve", "service", "status", "url", "watch", "wait", "comments", "claim", "unclaim", "done", "note", "reopen", "rm"];
function parse(argv: string[]) {
  const opts: Record<string, any> = {}; const pos: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) { const k = a.slice(2); if (["open", "dry-run"].includes(k)) opts[k] = true; else opts[k] = argv[++i]; }
    else pos.push(a);
  }
  return { opts, pos };
}
async function main(argv: string[]) {
  if (argv[0] === "-h" || argv[0] === "--help") return console.log(readFileSync(import.meta.path, "utf8").split("*/")[0].replace("#!/usr/bin/env bun\n/*", "").trimEnd());
  const cmd = COMMANDS.includes(argv[0]) ? argv[0] : "serve";
  const { opts, pos } = parse(cmd === argv[0] ? argv.slice(1) : argv);
  // Comment commands take the id (and note words) first; the repo is the cwd.
  if (["claim", "unclaim", "done", "note", "reopen", "rm"].includes(cmd)) {
    const [id, ...words] = pos; if (!id) throw new Error(`kit trace ${cmd} ID`);
    const store = new Store(repoOf(opts.repo).state);
    if (cmd === "claim") {
      const r = store.claim(id, String(opts.by ?? process.env.KIT_TRACE_BY ?? `agent-${process.ppid}`));
      if (r.error) { console.error(`kit trace: ${r.error}`); process.exit(1); }
      return console.log(show(r.c!));
    }
    if (cmd === "unclaim") { const c = store.unclaim(id); if (!c) { console.error(`kit trace: no comment ${id}`); process.exit(1); } return console.log(show(c)); }
    const note = words.join(" ") || opts.note || undefined;
    const c = cmd === "rm" ? store.remove(id) : store.update(id, cmd === "done" ? { state: "done", note } : cmd === "reopen" ? { state: "open" } : { note });
    if (!c) { console.error(`kit trace: no comment ${id}`); process.exit(1); }
    return console.log(typeof c === "object" ? show(c) : `removed ${id}`);
  }
  if (cmd === "service") return service(pos[0] ?? "status", repoOf(pos[1]), opts);
  const repo = repoOf(pos[0]);
  if (opts.root) opts.root = resolve(opts.root);
  if (cmd === "serve") return serve(repo, opts);
  if (cmd === "status") return status(repo);
  if (cmd === "url") { const u = urls(repo.main); if (u.length === 1) console.error(`kit trace: ${LOCAL_ONLY}`); return console.log(u[0].url); }
  if (cmd === "watch" || cmd === "wait") return watchComments(repo, opts, cmd === "wait");
  const cs = new Store(repo.state).read().filter((c) => (!opts.page || c.page === opts.page) && (!opts.open || c.state !== "done"));
  console.log(JSON.stringify(cs, null, 2));
}
main(process.argv.slice(2)).catch((e) => { console.error(`kit trace: ${e.message}`); process.exit(1); });
