// The phone layout's fake world, shared by ui/e2e/mobile.test.js and the
// screenshot run (bun ui/e2e/mobileShots.js): an iPhone-sized page on
// `?mobile=1`, two connected servers and one that isn't, three projects, a
// device key, and a shell whose prompt announces itself (OSC 133), as a
// held shell on a host does with shell integration on (conch-server hold
// --shell-integration). `bootPhone(pw, { world: "iphone" })` boots on the
// iPhone mockups' world instead (iphoneWorld.js: studio, box and pi down, their
// projects and agents in every state), the world the redesign's suites pin.
import { openUi } from "./harness.js";
import { installWorld, PROJECTS } from "./iphoneWorld.js";

export const IPHONE = {
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 2,
  isMobile: true,
  hasTouch: true,
  userAgent:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
};

export const STUDIO = { host: "studio", user: "hutson" };
export const BOX = { host: "build-box", user: "dev", port: 2222 };
export const MINI = { host: "m1mini", user: "hutson" };
/// The phone's install id in the iPhone world.
export const PHONE_INSTALL = "iphone1";

export const KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBj5dDyZIuifudksdSIJINr84vd3D1fKpJbMwl8NXmWj iphone@conch";

export const ANCHORS = [
  { id: "p1", path: "/Users/hutson/code/conch", connection: STUDIO, lastUsed: 3 },
  { id: "p2", path: "/Users/hutson/code/excali-rust", connection: STUDIO, lastUsed: 1 },
  { id: "p3", path: "/home/dev/code/api", connection: BOX, lastUsed: 2 },
];

// Commands a phone has no business calling: they are about the machine the
// app runs on, and on iOS there is no such machine to ask (docs/mobile.md
// "Local-only code"). Shared by every suite that drives the touch app.
export const LOCAL_ONLY = [
  "cli_install", "cli_status", "lsp_install_probe", "lsp_install_start", "lsp_workspace_langs",
  "update_check", "update_status", "update_install", "font_faces", "serve_status",
  "quick_terminal_configure", "secure_input", "open_new_window", "ports_scan", "ports_list",
  "take_pending_opens", "pane_list", "pane_sessions", "pane_kill", "resolve_local_dir",
];

const dir = (name) => ({ name, isDir: true, size: null, mtime: 0 });
const file = (name) => ({ name, isDir: false, size: 120, mtime: 0 });
const TREE = {
  "/Users/hutson/code/conch": [dir("docs"), dir("src-tauri"), dir("ui"), file("README.md"), file("PRODUCT.md")],
};

const enc = (s) => [...new TextEncoder().encode(s)];
export const OSC = (s) => `\x1b]133;${s}\x07`;

const script = (fn, arg) => `(${fn})(${JSON.stringify(arg)});\n`;

/// In the page, before its scripts: one saved shell per project path, unless
/// an earlier launch (or the test's own `init`) saved its tabs.
function savedShells(paths) {
  if (window !== window.top) return;
  const key = "termhut.ui.v1";
  const blob = JSON.parse(localStorage.getItem(key) || "{}");
  if (blob.termSplits) return;
  blob.termSplits = Object.fromEntries(paths.map((p, i) => [p, [`sh_saved0${i}`]]));
  localStorage.setItem(key, JSON.stringify(blob));
}

/// Boot the phone page. `doc` overrides the anchors doc; `extra(b)` scripts
/// more of the backend; `init` seeds the page before its scripts run.
/// `world: "iphone"` answers from iphoneWorld.js instead of the fixture's own
/// servers (`worldOpts` goes to iphoneWorld(), e.g. `{ states: { pi:
/// "connected" } }`); the result then carries the built world as `world`.
/// Every project opens with one saved shell (`term:tab1` for the first one
/// opened), as a phone used before has: the phone starts none by itself.
/// `shells: false` boots without.
export async function bootPhone(pw, { doc = {}, extra = null, init = null, scale = 1, world = null, worldOpts = {}, shells = true } = {}) {
  if (world && world !== "iphone") throw new Error(`bootPhone: unknown world ${world}`);
  let built = null;
  const paths = [...ANCHORS, ...PROJECTS].map((a) => a.path);
  const ui = await openUi(
    pw,
    (b) => {
      if (world) {
        built = phoneWorld(b, doc, worldOpts);
        extra?.(b);
        return;
      }
      b.on("font_families", () => []);
      b.on("anchors_load", () => ({
        rev: 1, anchors: ANCHORS, activeAnchorId: null, servers: [STUDIO, BOX, MINI], location: null, ...doc,
      }));
      b.on("anchors_apply", ({ ops }) => {
        b.applied = [...(b.applied ?? []), ...ops];
        return null;
      });
      b.on("git_status", ({ path }) => ({ branch: path.endsWith("api") ? "feat/v2" : "main", dirty: false, op: null }));
      b.on("remote_state", ({ conn }) => (conn.host === "m1mini" ? null : { state: "connected" }));
      // Mid-turn agents work; one that exited long ago is history (agentModel.js).
      b.on("agents_list", ({ conn }) =>
        conn.host === "studio"
          ? [{ id: "ag1", live: true, midTurn: true, turns: 1, mtime: Math.floor(Date.now() / 1000), meta: { cwd: "/Users/hutson/code/conch" } },
             { id: "ag2", live: false, mtime: 1, meta: { cwd: "/Users/hutson/code/excali-rust" } }]
          : [{ id: "ag3", live: true, midTurn: true, turns: 2, mtime: Math.floor(Date.now() / 1000), meta: { cwd: "/home/dev/code/api/server" } }]);
      b.on("ssh_pubkey", () => KEY);
      b.on("fs_list", ({ path }) => {
        const entries = TREE[path] ?? [];
        return { entries, capped: false, total: entries.length };
      });
      b.on("fs_search", ({ query }) =>
        ["ui/src/termLigatures.js", "ui/src/terminals.js", "ui/src/termAsk.js", "ui/src/main.js", "claude-mods/shared/conch.ts"]
          .filter((p) => p.toLowerCase().includes(query.toLowerCase())));
      b.on("fs_read_text", ({ path, withHash }) => {
        const text = path.endsWith(".md")
          ? "# conch\n\nA terminal for agents, on every machine you work on.\n\n## Mobile\n\nConnects over SSH straight to each server.\n"
          : "";
        return withHash ? { text, hash: "h" } : text;
      });
      b.on("git_branches", () => ({ local: [{ name: "main", current: true }, { name: "feat/ios" }], remote: [] }));
      b.on("pty_spawn", () => 1);
      b.on("host_facts", () => ({ os: "Darwin", distro: "", shell: "/bin/zsh" }));
      extra?.(b);
    },
    shells ? [{ content: `${init ? script(...init) : ""}${script(savedShells, paths)}` }] : init,
    { device: { ...IPHONE, deviceScaleFactor: scale }, query: "?mobile=1" },
  );
  ui.page.setDefaultTimeout(8000);
  const connect = (conn, state = "connected") => ui.backend.emit("remote://state", { conn, state });
  const out = (id, s) => ui.backend.emit(`pty://output/${id}`, { gen: 1, bytes: enc(s) });
  const ids = () => ui.backend.callsOf("pty_spawn").map((a) => a.termId);
  await ui.page.waitForSelector(".m-app");
  // The world's servers report where they stand, as each server's session
  // does once the app has tried it: studio and box up, pi down with its cause.
  for (const s of built?.servers ?? []) ui.backend.emit("remote://state", { conn: s.conn, state: s.state, error: s.error ?? null });
  return { ...ui, connect, out, ids, world: built };
}

/// The iPhone world's backend, plus what every phone boot needs answered.
function phoneWorld(b, doc, opts) {
  const w = installWorld(b, opts);
  const load = w.handlers().anchors_load;
  b.on("anchors_load", () => ({ ...load({}), ...doc }));
  b.on("font_families", () => []);
  b.on("anchors_apply", ({ ops }) => {
    b.applied = [...(b.applied ?? []), ...ops];
    return null;
  });
  b.on("ssh_pubkey", () => KEY);
  b.on("pty_spawn", () => 1);
  // The phone's own install id, as every install has one: the world's panes
  // were all started by other devices (iphoneWorld.js MAC_INSTALL, studio's
  // own desktop), so none of them is this phone's.
  b.on("install_id", () => PHONE_INSTALL);
  return w;
}

/// Pretend the safe-area insets a real iPhone has (the status bar and the
/// home indicator), which a desktop Chromium reports as zero.
export async function phoneInsets(page) {
  await page.addStyleTag({ content: "html.mobile { --m-sat: 47px; --m-sab: 34px; }" });
}

export const IPAD = {
  viewport: { width: 1180, height: 820 },
  deviceScaleFactor: 1,
  isMobile: false,
  hasTouch: true,
  // An iPad in desktop-class browsing says Macintosh; its touch screen says iPad.
  userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Safari/605.1.15",
};

/// Boot the iPad page: the same fake world, an iPad's window, studio's
/// conch the active project. `desk`: the desktop page in the same world
/// and window size, to hold the iPad against (the parity test). `trackpad`:
/// one is attached, as far as the page's scripts can tell. `saved`: the
/// layout state an earlier launch left (uistate.js).
export async function bootIpad(pw, { extra = null, desk = false, trackpad = false, saved = null } = {}) {
  const touch = ({ trackpad, saved }) => {
    if (saved) localStorage.setItem("termhut.ui.v1", JSON.stringify(saved));
    Object.defineProperty(navigator, "maxTouchPoints", { get: () => 5 });
    if (!trackpad) return;
    const ask = window.matchMedia.bind(window);
    window.matchMedia = (q) => ask(q === "(any-pointer: fine)" ? "all" : q);
  };
  const ui = await openUi(
    pw,
    (b) => {
      b.on("font_families", () => []);
      b.on("anchors_load", () => ({ rev: 1, anchors: ANCHORS, activeAnchorId: "p1", servers: [STUDIO, BOX, MINI], location: null }));
      b.on("anchors_apply", ({ ops }) => {
        b.applied = [...(b.applied ?? []), ...ops];
        return null;
      });
      b.on("git_status", () => ({ branch: "main", dirty: false, op: null }));
      b.on("remote_state", ({ conn }) => (conn.host === "m1mini" ? null : { state: "connected" }));
      b.on("fs_list", ({ path }) => {
        const entries = TREE[path] ?? [];
        return { entries, capped: false, total: entries.length };
      });
      b.on("pty_spawn", () => 1);
      b.on("host_facts", () => ({ os: "Darwin", distro: "", shell: "/bin/zsh" }));
      extra?.(b);
    },
    desk ? null : [touch, { trackpad, saved }],
    desk ? { device: { viewport: IPAD.viewport }, query: "?mobile=0" } : { device: IPAD, query: "?mobile=1" },
  );
  ui.page.setDefaultTimeout(8000);
  const connect = (conn, state = "connected") => ui.backend.emit("remote://state", { conn, state });
  await ui.page.waitForSelector("#titlebar");
  return { ...ui, connect };
}

/// A Claude Code session waiting on you: its idle-framed title (✳) and a
/// permission prompt.
export const claudeSession =
  "\x1b]0;✳ Claude Code\x07" +
  "\x1b[38;5;209m⏺\x1b[0m Updating the glass tokens\r\n  \x1b[2m⎿ ui/index.html  +18 −6\x1b[0m\r\n\r\n" +
  "\x1b[38;5;209m⏺\x1b[0m Bash command\r\n  bun test ui/test ui/e2e\r\n  \x1b[2mRun the unit and e2e suites\x1b[0m\r\n" +
  " Do you want to proceed?\r\n \x1b[35m❯ 1. Yes\x1b[0m\r\n   2. Yes, and don't ask again for bun test commands\r\n" +
  "   3. No, and tell Claude what to do differently \x1b[2m(esc)\x1b[0m\r\n";

/// The project's working tree, as the status service reports it.
export function gitSnapshot(ui, { root = "/Users/hutson/code/conch", ahead = 2 } = {}) {
  ui.backend.emit("git://status", {
    root,
    snapshot: {
      branch: "main", upstream: "origin/main", ahead, behind: 0,
      entries: [
        { path: "ui/mobile.css", status: "A", index: "A" },
        { path: "ui/src/titlebar.js", status: "M", work: "M" },
        { path: "ui/src/mobileNav.js", status: "M", work: "M" },
      ],
    },
  });
}
