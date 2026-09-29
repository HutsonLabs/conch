// Pins ui/src/lspStatus.js: what the status-bar chip says about a file's
// language server, how the backend's event stream folds into that, which
// shell steps install a missing server, and the polling that waits for the
// binary to appear afterwards.
import { test, expect } from "bun:test";
import {
  SERVERS,
  PORTABLE,
  BREW_INSTALL,
  serverForExt,
  extOf,
  rootFor,
  launchFor,
  launchKey,
  connTag,
  createProbeCache,
  runnable,
  statusFor,
  nextState,
  IDLE,
  spinnerDue,
  installOptions,
  installPlan,
  installCommand,
  pollUntil,
  statusMenu,
} from "../src/lspStatus.js";

const by = (id) => SERVERS.find((s) => s.id === id);
const PY = by("python");
const RUST = by("rust");
const GO = by("go");
const TS = by("ts");
const WEB = by("web");
const CPP = by("cpp");
const SWIFT = by("swift");

/// A probe over a fixed set of installed names.
const have = (...names) => (n) => names.includes(n);

// --- table lookups --------------------------------------------------------

test("extOf lowercases the extension and is empty without one", () => {
  expect(extOf("/a/b/Main.PY")).toBe("py");
  expect(extOf("/a/b/Makefile")).toBe("");
});

test("serverForExt finds the server by extension", () => {
  expect(serverForExt("rs")?.id).toBe("rust");
  expect(serverForExt("tsx")?.id).toBe("ts");
  expect(serverForExt("txt")).toBeNull();
});

test("rootFor is the anchor when the file is inside it, else the file's directory", () => {
  expect(rootFor("/w/app/src/a.rs", "/w/app")).toBe("/w/app");
  expect(rootFor("/tmp/x/a.rs", "/w/app")).toBe("/tmp/x");
  expect(rootFor("/tmp/x/a.rs", null)).toBe("/tmp/x");
  // Prefix without the slash boundary is another directory.
  expect(rootFor("/w/apple/a.rs", "/w/app")).toBe("/w/apple");
});

test("launchFor mirrors lsp.js's resolution: the binary, then bun x, else nothing", () => {
  expect(launchFor(PY, "py", { hasBin: true, hasBun: false })).toEqual(["pyright-langserver", "--stdio"]);
  expect(launchFor(TS, "ts", { hasBin: false, hasBun: true }))
    .toEqual(["bun", "x", "typescript-language-server", "--stdio"]);
  // pyright has no bun launch: bun alone can't run it.
  expect(launchFor(PY, "py", { hasBin: false, hasBun: true })).toBeNull();
  // The web server picks its binary per extension.
  expect(launchFor(WEB, "css", { hasBin: true, hasBun: true })).toEqual(["vscode-css-language-server", "--stdio"]);
  expect(launchFor(CPP, "c", { hasBin: true, hasBun: false })).toEqual(["xcrun:clangd"]);
});

test("launchKey is the backend's key: command words joined, @ root", () => {
  expect(launchKey(["bun", "x", "typescript-language-server", "--stdio"], "/w/app"))
    .toBe("bun x typescript-language-server --stdio@/w/app");
});

// The remote key mirrors lsp.rs's server_key: the SSH pool key (user@host:port,
// the same string hostPaths.js's hostKey makes) between the command and the
// root, so the same command in the same-named directory on two hosts is two
// servers — and so the chip's key matches the one the backend reports under.
test("launchKey tags an SSH connection with its pool key, between command and root", () => {
  const conn = { host: "box", user: "dr", port: 2222 };
  expect(launchKey(["rust-analyzer"], "/srv/app", conn)).toBe("rust-analyzer@dr@box:2222:/srv/app");
  // Omitted user/port read the way SshConn::key() renders them.
  expect(launchKey(["gopls"], "/srv/app", { host: "box" })).toBe("gopls@@box:0:/srv/app");
  // null is local, and local is the plain key.
  expect(launchKey(["gopls"], "/srv/app", null)).toBe("gopls@/srv/app");
});

test("connTag: the pool key for SSH, empty for local", () => {
  expect(connTag(null)).toBe("");
  expect(connTag({ host: "box", user: "dr" })).toBe("dr@box:0");
});

// --- the probe cache ---------------------------------------------------------
//
// One answer per (host, binary) for the run: probing means a round trip (an
// ssh exec for a remote host), and the answer only changes when something is
// installed — which is what probeFresh is for.

/// A fetch that records what it was asked and answers from a per-host table.
function fakeFetch(table) {
  const calls = [];
  const fetch = async (names, conn) => {
    calls.push({ names, tag: connTag(conn) });
    return names.map((n) => !!table[connTag(conn)]?.includes(n));
  };
  return { fetch, calls };
}

test("probe asks the backend once per name and answers from the cache after", async () => {
  const { fetch, calls } = fakeFetch({ "": ["bun"] });
  const cache = createProbeCache(fetch);
  expect(await cache.probe(["rust-analyzer", "bun"])).toEqual([false, true]);
  expect(await cache.probe(["bun", "rust-analyzer"])).toEqual([true, false]);
  expect(calls).toEqual([{ names: ["rust-analyzer", "bun"], tag: "" }]);
});

test("probe only fetches the names it hasn't seen", async () => {
  const { fetch, calls } = fakeFetch({ "": ["bun", "brew"] });
  const cache = createProbeCache(fetch);
  await cache.probe(["bun"]);
  expect(await cache.probe(["bun", "brew"])).toEqual([true, true]);
  expect(calls.map((c) => c.names)).toEqual([["bun"], ["brew"]]);
});

test("probe caches per host: the same binary on another host is another question", async () => {
  const box = { host: "box", user: "dr" };
  const { fetch, calls } = fakeFetch({ "": ["rust-analyzer"], "dr@box:0": ["gopls"] });
  const cache = createProbeCache(fetch);
  expect(await cache.probe(["rust-analyzer", "gopls"])).toEqual([true, false]);
  expect(await cache.probe(["rust-analyzer", "gopls"], box)).toEqual([false, true]);
  expect(calls.map((c) => c.tag)).toEqual(["", "dr@box:0"]);
  // Both hosts are now cached; no further fetches.
  await cache.probe(["gopls"]);
  await cache.probe(["gopls"], box);
  expect(calls.length).toBe(2);
});

test("probeFresh bypasses the cache and refreshes it", async () => {
  const table = { "": [] };
  const { fetch, calls } = fakeFetch(table);
  const cache = createProbeCache(fetch);
  expect(await cache.probe(["gopls"])).toEqual([false]);
  table[""].push("gopls"); // the install landed
  expect(await cache.probe(["gopls"])).toEqual([false]); // still the cached miss
  expect(await cache.probeFresh(["gopls"])).toEqual([true]);
  expect(await cache.probe(["gopls"])).toEqual([true]); // and now the cache knows
  expect(calls.length).toBe(2);
});

test("probeFresh on a remote host refreshes that host only", async () => {
  const box = { host: "box" };
  const table = { "": ["gopls"], "@box:0": [] };
  const { fetch } = fakeFetch(table);
  const cache = createProbeCache(fetch);
  expect(await cache.probe(["gopls"], box)).toEqual([false]);
  table["@box:0"].push("gopls");
  expect(await cache.probeFresh(["gopls"], box)).toEqual([true]);
  expect(await cache.probe(["gopls"])).toEqual([true]);
  expect(await cache.probe(["gopls"], box)).toEqual([true]);
});

test("runnable is: the binary is there, or bun is and the server launches through it", () => {
  expect(runnable(RUST, { hasBin: true, hasBun: false })).toBe(true);
  expect(runnable(RUST, { hasBin: false, hasBun: true })).toBe(false);
  expect(runnable(TS, { hasBin: false, hasBun: true })).toBe(true);
  expect(runnable(WEB, { hasBin: false, hasBun: true })).toBe(false);
});

// --- statusFor ------------------------------------------------------------

test("statusFor: no file is `none` with nothing to show", () => {
  const s = statusFor({ path: null, servers: SERVERS, probe: have(), serverState: null });
  expect(s.kind).toBe("none");
  expect(s.label).toBe("");
});

test("statusFor: servers switched off is `disabled`, and says so", () => {
  const s = statusFor({ path: "/w/a.py", servers: SERVERS, probe: have("pyright-langserver"),
    serverState: null, enabled: false });
  expect(s.kind).toBe("disabled");
  expect(s.label).toBe("servers off");
});

test("statusFor: an extension nobody serves is `unsupported`", () => {
  const s = statusFor({ path: "/w/notes.txt", servers: SERVERS, probe: have(), serverState: null });
  expect(s.kind).toBe("unsupported");
  expect(s.label).toBe("no server");
  expect(s.title).toMatch(/\.txt/);
});

// A remote (ssh) workspace is not a lesser mode: its server runs on the host,
// over the connection, and reports the same kinds. `remote` is the host's
// label, and its only job is the tooltip — so the user can tell which
// machine's rust-analyzer the chip is talking about.
test("statusFor: a remote file's server reports the same kinds as a local one", () => {
  const remote = "dr@box";
  const missing = statusFor({ path: "/srv/a.rs", servers: SERVERS, probe: have(),
    serverState: null, remote });
  expect(missing.kind).toBe("missing");
  expect(missing.action).toBe("install");
  expect(missing.title).toContain("dr@box");

  const starting = statusFor({ path: "/srv/a.rs", servers: SERVERS, probe: have("rust-analyzer"),
    serverState: null, remote });
  expect(starting.kind).toBe("starting");
  expect(starting.label).toBe("rust-analyzer: starting…");
  expect(starting.title).toContain("dr@box");

  const ready = statusFor({ path: "/srv/a.rs", servers: SERVERS, probe: have("rust-analyzer"),
    serverState: { phase: "ready", detail: null }, remote });
  expect(ready.kind).toBe("ready");
  expect(ready.label).toBe("rust-analyzer ✓");
  expect(ready.title).toContain("dr@box");

  const failed = statusFor({ path: "/srv/a.rs", servers: SERVERS, probe: have("rust-analyzer"),
    serverState: { phase: "failed", detail: "crashed" }, remote });
  expect(failed.kind).toBe("failed");
  expect(failed.action).toBe("restart");
});

test("statusFor: the host label stays out of the label, and off local titles", () => {
  const local = statusFor({ path: "/w/a.rs", servers: SERVERS, probe: have("rust-analyzer"),
    serverState: { phase: "ready", detail: null } });
  expect(local.title).not.toMatch(/ on /);
  const remote = statusFor({ path: "/srv/a.rs", servers: SERVERS, probe: have("rust-analyzer"),
    serverState: { phase: "ready", detail: null }, remote: "box" });
  expect(remote.label).toBe(local.label);
  // Files nobody serves don't pretend to have a host-side server.
  const txt = statusFor({ path: "/srv/notes.txt", servers: SERVERS, probe: have(),
    serverState: null, remote: "box" });
  expect(txt.kind).toBe("unsupported");
  expect(txt.title).not.toContain("box");
});

test("statusFor: a known server whose binary isn't there is `missing`, with an install action", () => {
  const s = statusFor({ path: "/w/a.py", servers: SERVERS, probe: have(), serverState: null });
  expect(s.kind).toBe("missing");
  expect(s.label).toBe("pyright: not installed");
  expect(s.action).toBe("install");
  expect(s.server?.id).toBe("python");
});

test("statusFor: a bun-launchable server with bun present is not missing", () => {
  const s = statusFor({ path: "/w/a.ts", servers: SERVERS, probe: have("bun"), serverState: null });
  expect(s.kind).not.toBe("missing");
});

test("statusFor: an install in flight is `installing`", () => {
  const s = statusFor({ path: "/w/a.py", servers: SERVERS, probe: have(),
    serverState: { phase: "installing" } });
  expect(s.kind).toBe("installing");
  expect(s.label).toBe("pyright: installing…");
});

test("statusFor: a runnable server not yet ready is `starting`", () => {
  const probe = have("pyright-langserver");
  for (const serverState of [null, IDLE, { phase: "starting" }, { phase: "exited" }]) {
    const s = statusFor({ path: "/w/a.py", servers: SERVERS, probe, serverState });
    expect(s.kind).toBe("starting");
    expect(s.label).toBe("pyright: starting…");
  }
});

test("statusFor: ready is the name and a tick", () => {
  const s = statusFor({ path: "/w/a.rs", servers: SERVERS, probe: have("rust-analyzer"),
    serverState: { phase: "ready" } });
  expect(s.kind).toBe("ready");
  expect(s.label).toBe("rust-analyzer ✓");
});

test("statusFor: a crash reads `crashed`, any other failure `failed`, with the reason as the title", () => {
  const probe = have("gopls");
  const crashed = statusFor({ path: "/w/a.go", servers: SERVERS, probe,
    serverState: { phase: "failed", detail: "crashed" } });
  expect(crashed.kind).toBe("failed");
  expect(crashed.label).toBe("gopls: crashed");
  expect(crashed.action).toBe("restart");
  const failed = statusFor({ path: "/w/a.go", servers: SERVERS, probe,
    serverState: { phase: "failed", detail: "initialize timed out" } });
  expect(failed.label).toBe("gopls: failed");
  expect(failed.title).toMatch(/initialize timed out/);
});

test("statusFor: a failed server whose binary has since vanished is `missing`, not `failed`", () => {
  const s = statusFor({ path: "/w/a.go", servers: SERVERS, probe: have(),
    serverState: { phase: "failed", detail: "gopls not found" } });
  expect(s.kind).toBe("missing");
});

test("spinnerDue: only while starting or installing, and only after a second", () => {
  expect(spinnerDue("starting", 999)).toBe(false);
  expect(spinnerDue("starting", 1000)).toBe(true);
  expect(spinnerDue("installing", 5000)).toBe(true);
  expect(spinnerDue("ready", 5000)).toBe(false);
  expect(spinnerDue("missing", 5000)).toBe(false);
});

// --- nextState (the event stream reducer) ---------------------------------

const ev = (state, detail) => ({ type: "status", state, detail });

test("nextState: starting → ready", () => {
  const a = nextState(IDLE, ev("starting"));
  expect(a.phase).toBe("starting");
  expect(nextState(a, ev("ready")).phase).toBe("ready");
});

test("nextState: an exit while ready is a crash; a failure after that keeps its reason", () => {
  const ready = nextState(nextState(IDLE, ev("starting")), ev("ready"));
  const exited = nextState(ready, ev("exited"));
  expect(exited.phase).toBe("failed");
  expect(exited.detail).toBe("crashed");
  const failed = nextState(exited, ev("failed", "gopls not found"));
  expect(failed.phase).toBe("failed");
  expect(failed.detail).toBe("gopls not found");
});

test("nextState: an exit while starting is a crash too; one from idle is just `exited`", () => {
  expect(nextState(nextState(IDLE, ev("starting")), ev("exited")).phase).toBe("failed");
  expect(nextState(IDLE, ev("exited")).phase).toBe("exited");
  expect(nextState(null, ev("exited")).phase).toBe("exited");
});

test("nextState: failed → starting on restart, and the reason is dropped", () => {
  const failed = nextState(IDLE, ev("failed", "crashed"));
  const restarted = nextState(failed, { type: "restart" });
  expect(restarted.phase).toBe("starting");
  expect(restarted.detail).toBeNull();
  // The backend's own `starting` for the respawn lands on the same phase.
  expect(nextState(restarted, ev("starting")).phase).toBe("starting");
});

test("nextState: installing stays installing while polls miss, then idle on a hit → ready once started", () => {
  const installing = nextState(IDLE, { type: "install" });
  expect(installing.phase).toBe("installing");
  const still = nextState(installing, { type: "probe", found: false });
  expect(still.phase).toBe("installing");
  const found = nextState(still, { type: "probe", found: true });
  expect(found.phase).toBe("idle");
  const ready = nextState(nextState(found, ev("starting")), ev("ready"));
  expect(ready.phase).toBe("ready");
});

test("nextState: a stale server event doesn't interrupt an install", () => {
  // The old server (killed, or one that never started) may still report
  // while the install runs; the chip is about the install until it's over.
  const installing = nextState(IDLE, { type: "install" });
  expect(nextState(installing, ev("exited")).phase).toBe("installing");
  expect(nextState(installing, ev("failed", "x not found")).phase).toBe("installing");
});

test("nextState: an install that times out goes back to idle with a reason", () => {
  const out = nextState(nextState(IDLE, { type: "install" }), { type: "install-timeout" });
  expect(out.phase).toBe("idle");
  expect(out.detail).toMatch(/timed out/);
});

test("nextState: null and unknown events are harmless", () => {
  expect(nextState(null, { type: "nonsense" })).toEqual(IDLE);
  expect(nextState(IDLE, null)).toEqual(IDLE);
});

// --- install policy -------------------------------------------------------

test("installPlan: brew-only server — the formula; without brew the no-sudo route, never the Homebrew installer", () => {
  expect(installPlan(RUST, { hasBrew: true, hasBun: false })).toEqual(["brew install rust-analyzer"]);
  expect(installPlan(RUST, { hasBrew: true, hasBun: true })).toEqual(["brew install rust-analyzer"]);
  expect(installPlan(RUST, { hasBrew: false, hasBun: true })).toEqual([PORTABLE.rust]);
  expect(installPlan(GO, { hasBrew: false, hasBun: false, mac: false })).toEqual([PORTABLE.go]);
  for (const s of SERVERS.filter((x) => x.brew && !x.bunx)) {
    expect(installPlan(s, { hasBrew: false, hasBun: false, mac: false })).not.toContain(BREW_INSTALL);
  }
});

test("installPlan: bunx-capable server — brew when there, bun when there, nothing when bun already runs it", () => {
  expect(installPlan(TS, { hasBrew: true, hasBun: false }))
    .toEqual(["brew install typescript-language-server"]);
  // bun x runs it on demand: there is nothing to install.
  expect(installPlan(TS, { hasBrew: false, hasBun: true })).toEqual([]);
  expect(installPlan(TS, { hasBrew: true, hasBun: true }))
    .toEqual([]);
  // Neither: bun from its own installer, then the server (and the
  // typescript@5 it drives), in one portable step.
  const [step] = installPlan(TS, { hasBrew: false, hasBun: false });
  expect(step).toMatch(/^sh -c '.*bun\.sh\/install.*bun install -g typescript-language-server typescript@5'$/);
});

test("installPlan: a bunx server bun can't launch by name gets a global bun install", () => {
  // pyright's binary is pyright-langserver, not the package name, so `bun x`
  // can't resolve it; installing the package puts the binary in bun's
  // global bin dir, which the backend asks bun for.
  expect(installPlan(PY, { hasBrew: false, hasBun: true })).toEqual(["bun install -g pyright"]);
  expect(installPlan(PY, { hasBrew: true, hasBun: true })).toEqual(["brew install pyright"]);
});

test("installPlan: the npm-only web servers — bun is the whole route", () => {
  expect(installPlan(WEB, { hasBrew: true, hasBun: true }))
    .toEqual(["bun install -g vscode-langservers-extracted"]);
  expect(installPlan(WEB, { hasBrew: true, hasBun: false }))
    .toEqual(["brew install bun", "bun install -g vscode-langservers-extracted"]);
  const [step, ...rest] = installPlan(WEB, { hasBrew: false, hasBun: false });
  expect(rest).toEqual([]);
  // The installer is fetched before it runs: a failed download stops the
  // install with a reason instead of piping nothing into bash.
  expect(step).toMatch(/s=\$\(curl -fsSL https:\/\/bun\.sh\/install\) \|\| \{ echo "could not download/);
  expect(step).toMatch(/exec bun install -g vscode-langservers-extracted'$/);
});

test("installPlan: the Xcode servers are the toolchain on a Mac, a download or nothing elsewhere", () => {
  for (const s of [CPP, SWIFT]) {
    expect(installPlan(s, { hasBrew: true, hasBun: true })).toEqual(["xcode-select --install"]);
    expect(installPlan(s, { hasBrew: false, hasBun: false, mac: true })).toEqual(["xcode-select --install"]);
  }
  expect(installPlan(CPP, { hasBrew: true, hasBun: true, mac: false })).toEqual([PORTABLE.cpp]);
  // sourcekit-lsp comes with a Swift toolchain; there is no server-only build.
  expect(installPlan(SWIFT, { hasBrew: true, hasBun: true, mac: false })).toEqual([]);
});

test("portable recipes: one sh -c line each, no inner single quotes, no sudo", () => {
  for (const [id, cmd] of Object.entries(PORTABLE)) {
    expect(cmd.startsWith("sh -c '") && cmd.endsWith("'")).toBe(true);
    expect(cmd.slice(7, -1)).not.toContain("'");
    expect(cmd).not.toContain("\n");
    expect(cmd).not.toMatch(/\bsudo\b/);
    expect(id in PORTABLE).toBe(true);
  }
});

test("installOptions keeps the hint bar's alternatives: brew route beside the bun route", () => {
  expect(installOptions(PY, { hasBrew: true, hasBun: false }).map((o) => o.cmd))
    .toEqual(["brew install pyright", "brew install bun"]);
  // No brew on a Mac: bun's own installer first, Homebrew as the fallback.
  const noBrew = installOptions(PY, { hasBrew: false, hasBun: false }).map((o) => o.cmd);
  expect(noBrew[0]).toMatch(/bun install -g pyright'$/);
  expect(noBrew.slice(1)).toEqual([BREW_INSTALL]);
  // Not on Linux, where Homebrew isn't the usual answer.
  expect(installOptions(PY, { hasBrew: false, hasBun: false, mac: false }).map((o) => o.cmd))
    .not.toContain(BREW_INSTALL);
  expect(installOptions(RUST, { hasBrew: false, hasBun: false, mac: false }).map((o) => o.cmd))
    .toEqual([PORTABLE.rust]);
  expect(installOptions(WEB, { hasBrew: false, hasBun: true }).map((o) => o.cmd))
    .toEqual(["bun install -g vscode-langservers-extracted"]);
  expect(installOptions(CPP, { hasBrew: true, hasBun: true }).map((o) => o.cmd))
    .toEqual(["xcode-select --install"]);
  expect(installOptions(CPP, { hasBrew: true, hasBun: true, mac: false }).map((o) => o.cmd))
    .toEqual([PORTABLE.cpp]);
  // Nothing to install when bun already runs it.
  expect(installOptions(TS, { hasBrew: true, hasBun: true })).toEqual([]);
});

test("installCommand chains the steps so a failed one stops the rest", () => {
  expect(installCommand(["a", "b c"])).toBe("a && b c");
  expect(installCommand(["a"])).toBe("a");
  expect(installCommand([])).toBe("");
});

// --- pollUntil ------------------------------------------------------------

/// A clock the poller advances by sleeping: `wait` moves time forward instead
/// of actually waiting, so a ten-minute timeout runs in microseconds.
function fakeClock() {
  let t = 0;
  const waits = [];
  return {
    now: () => t,
    wait: async (ms) => { waits.push(ms); t += ms; },
    waits,
  };
}

test("pollUntil resolves true as soon as the probe hits, sleeping `every` between tries", async () => {
  const clk = fakeClock();
  let calls = 0;
  const probe = async () => ++calls >= 3;
  const ok = await pollUntil(probe, { every: 3000, max: 600_000, now: clk.now, wait: clk.wait });
  expect(ok).toBe(true);
  expect(calls).toBe(3);
  expect(clk.waits).toEqual([3000, 3000]);
});

test("pollUntil gives up after `max` and resolves false", async () => {
  const clk = fakeClock();
  let calls = 0;
  const ok = await pollUntil(async () => { calls++; return false; },
    { every: 3000, max: 10_000, now: clk.now, wait: clk.wait });
  expect(ok).toBe(false);
  // t=0, 3000, 6000, 9000 probed; 12000 is past max.
  expect(calls).toBe(4);
  expect(clk.now()).toBeGreaterThanOrEqual(10_000);
});

test("pollUntil stops early when cancelled", async () => {
  const clk = fakeClock();
  let calls = 0;
  const ok = await pollUntil(async () => { calls++; return false; },
    { every: 3000, max: 600_000, now: clk.now, wait: clk.wait, cancelled: () => calls >= 2 });
  expect(ok).toBe(false);
  expect(calls).toBe(2);
});

test("pollUntil treats a throwing probe as a miss", async () => {
  const clk = fakeClock();
  let calls = 0;
  const ok = await pollUntil(async () => { if (++calls < 2) throw new Error("x"); return true; },
    { every: 3000, max: 600_000, now: clk.now, wait: clk.wait });
  expect(ok).toBe(true);
});

// --- statusMenu -----------------------------------------------------------

const ids = (rows) => rows.map((r) => r.id);

test("statusMenu: a missing server leads with Install and never offers Restart", () => {
  const st = statusFor({ path: "/w/a.py", servers: SERVERS, probe: have(), serverState: null });
  const rows = statusMenu(st, { enabled: true, installable: true });
  expect(ids(rows)[0]).toBe("install");
  expect(rows[0].label).toBe("Install pyright");
  expect(ids(rows)).not.toContain("restart");
  expect(ids(rows)).toContain("show-command");
});

test("statusMenu: a running server offers Restart and the install command, not Install", () => {
  const st = statusFor({ path: "/w/a.rs", servers: SERVERS, probe: have("rust-analyzer"),
    serverState: { phase: "ready" } });
  const rows = statusMenu(st, { enabled: true, installable: true });
  expect(ids(rows)).toContain("restart");
  expect(ids(rows)).not.toContain("install");
});

test("statusMenu: the toggle row reads the setting, and Problems is always last", () => {
  const st = statusFor({ path: "/w/a.rs", servers: SERVERS, probe: have("rust-analyzer"),
    serverState: { phase: "ready" } });
  const on = statusMenu(st, { enabled: true, installable: true });
  expect(on.find((r) => r.id === "toggle").label).toBe("Disable language servers");
  expect(on[on.length - 1]).toMatchObject({ id: "problems", label: "Problems (⌘⇧M)" });
  const off = statusMenu(statusFor({ path: "/w/a.rs", servers: SERVERS, probe: have(),
    serverState: null, enabled: false }), { enabled: false, installable: false });
  expect(off.find((r) => r.id === "toggle").label).toBe("Enable language servers");
  expect(ids(off)).not.toContain("install");
  expect(ids(off)).not.toContain("restart");
});

test("statusMenu: unsupported files get only the toggle and Problems", () => {
  const st = statusFor({ path: "/w/a.txt", servers: SERVERS, probe: have(), serverState: null });
  expect(ids(statusMenu(st, { enabled: true, installable: false }))).toEqual(["toggle", "problems"]);
});

test("statusMenu: an installing server can't be installed again", () => {
  const st = statusFor({ path: "/w/a.py", servers: SERVERS, probe: have(),
    serverState: { phase: "installing" } });
  expect(ids(statusMenu(st, { enabled: true, installable: true }))).not.toContain("install");
});

test("statusMenu: 'Install all for this workspace' follows Install when there is a workspace", () => {
  const st = statusFor({ path: "/w/a.py", servers: SERVERS, probe: have(), serverState: null });
  const rows = statusMenu(st, { enabled: true, installable: true, workspace: true });
  expect(ids(rows).slice(0, 2)).toEqual(["install", "install-all"]);
  expect(rows[1].label).toBe("Install all for this workspace");
  // Outside any workspace there is nothing to scan; a running server still offers it.
  expect(ids(statusMenu(st, { enabled: true, installable: true }))).not.toContain("install-all");
  const ready = statusFor({ path: "/w/a.rs", servers: SERVERS, probe: have("rust-analyzer"),
    serverState: { phase: "ready" } });
  expect(ids(statusMenu(ready, { enabled: true, installable: false, workspace: true }))).toContain("install-all");
});
