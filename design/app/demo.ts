// The demo world behind the clickable app (/app/ on the design site, served by
// `kit trace` through design/routes.ts): the real ui/, in a plain browser,
// talking to this instead of the Rust backend. It answers the browser
// transport's WebSocket (ui/src/tauri.js: invoke and listen ride <base>/ws,
// which routes.ts sends to its side server) the way src-tauri/src/web does.
//
// Files are this repo's, read-only: the local conch project lists and
// opens the working tree as it is on disk, and a save lands in memory, never
// on disk. The servers, their projects, agents and git changes are the iPhone
// mockups' world (ui/e2e/iphoneWorld.js, shared with the e2e suites): studio,
// box and pi (pi unreachable), so /view/phone shows what the mockups draw and
// the tests pin. Every call that names a server (`conn`) is answered from it.
// The shell is scripted (a handful of read-only commands), not a real one:
// the page may be open on another device on the LAN. Its `claude mod <n>`
// plays a Claude Code mod's scene (mods.ts): all of it drawn inside Claude
// Code's TUI in this one pane, only what Claude Code 2.1.353's mod API can
// draw (where a mod's own pane sits follows the terminal's width: mods.ts
// seat()), with the light touches a mod gives the app's
// chrome (the tab's title, progress and marks, program status) and a
// detached agent in the agents list; the scene shows in the Sessions view.
// Settings › Claude mods turns the mods on and off here (claude_mods_list /
// claude_mods_set, in memory, the shape src-tauri's answers), and the
// shell's `claude mods` and `claude mod <n>` go by the same switches. Its
// host picker lists This Mac and the connected servers (studio, box), each
// with mods of its own. `claude mods live` plays one session with every mod
// that's on running together (1–9 and 0 turn them on and off as it plays), in
// this Mac's Claude Code look (deviceLook: ~/.claude's theme, status line,
// mode, output style).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, normalize, relative } from "node:path";
import { createHash } from "node:crypto";
import { iphoneWorld, SERVERS } from "../../ui/e2e/iphoneWorld.js";
import { homedir } from "node:os";
import { idleReports, isLiveCommand, type Look, type ModReport, MODS, modOff, modsMenu, parseModCommand, playLive, playMods, type Player, SNAPSHOT } from "./mods.ts";
import { DemoChat } from "./chat.ts";

export const REPO = normalize(join(import.meta.dir, "../.."));

const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBj5dDyZIuifudksdSIJINr84vd3D1fKpJbMwl8NXmWj demo@conch";

const WORLD = iphoneWorld();
const W = WORLD.handlers();
const [STUDIO, BOX] = SERVERS.map((s) => s.conn);

// This Mac's projects (the desktop's; the phone lists only the servers'),
// then the world's.
const ANCHORS = [
  { id: "p1", path: REPO, lastUsed: 4 },
  { id: "p4", path: "/Users/hutson/code/spaces", lastUsed: 3 },
  ...WORLD.anchors,
];

const hash = (t: string) => createHash("sha256").update(t, "utf8").digest("hex");
const enc = (s: string) => [...new TextEncoder().encode(s)];
const OSC = (s: string) => `\x1b]133;${s}\x07`;

// Local paths outside the repo are a made-up project's — a few files.
const FAKE: Record<string, Record<string, string>> = {
  "/Users/hutson/code/spaces": {
    "README.md": "# spaces\n\nA forge for a small team.\n",
    "go.mod": "module spaces\n\ngo 1.24\n",
  },
};
const fakeRoot = (p: string) => Object.keys(FAKE).find((r) => p === r || p.startsWith(r + "/"));

// Only what git tracks is shown or read: never an untracked .env, a signing
// key, a build directory. The tracked set is read once, at startup.
const TRACKED = new Set(
  Bun.spawnSync(["git", "ls-files", "-z"], { cwd: REPO }).stdout.toString().split("\0").filter(Boolean),
);
const TRACKED_DIRS = new Set<string>([""]);
for (const f of TRACKED) {
  const parts = f.split("/");
  for (let i = 1; i < parts.length; i++) TRACKED_DIRS.add(parts.slice(0, i).join("/"));
}
const inRepo = (p: string) => {
  const n = normalize(p);
  return n === REPO || n.startsWith(REPO + "/");
};
const relOf = (p: string) => relative(REPO, normalize(p));

// hut_core::fs::sort_entries: folders first, then by name, ignoring case.
const byName = (a: { name: string; isDir: boolean }, b: { name: string; isDir: boolean }) =>
  Number(b.isDir) - Number(a.isDir) || a.name.toLowerCase().localeCompare(b.name.toLowerCase());

// Saves land here, keyed by path; reads prefer them.
const written = new Map<string, string>();

function list(path: string) {
  const root = fakeRoot(path);
  if (root) {
    const rel = path === root ? "" : path.slice(root.length + 1) + "/";
    const names = new Map<string, boolean>();
    for (const f of Object.keys(FAKE[root])) {
      if (!f.startsWith(rel)) continue;
      const [head, ...rest] = f.slice(rel.length).split("/");
      names.set(head, rest.length > 0);
    }
    const entries = [...names].map(([name, isDir]) => ({ name, isDir, size: isDir ? null : 120, mtime: Date.now() / 1000 - 3600 })).sort(byName);
    return { entries, capped: false, total: entries.length };
  }
  const dir = relOf(path);
  if (!inRepo(path) || !TRACKED_DIRS.has(dir)) throw `No such file or directory (os error 2): ${path}`;
  const entries = readdirSync(path, { withFileTypes: true })
    .filter((e) => {
      const rel = dir ? `${dir}/${e.name}` : e.name;
      return TRACKED.has(rel) || TRACKED_DIRS.has(rel);
    })
    .map((e) => {
      let st = null;
      try {
        st = statSync(join(path, e.name));
      } catch {}
      return { name: e.name, isDir: !!st?.isDirectory(), size: st?.isDirectory() ? null : st?.size ?? 0, mtime: (st?.mtimeMs ?? 0) / 1000 };
    })
    .sort(byName);
  return { entries, capped: false, total: entries.length };
}

function readText(path: string) {
  if (written.has(path)) return written.get(path)!;
  const root = fakeRoot(path);
  if (root) {
    const t = FAKE[root][path.slice(root.length + 1)];
    if (t === undefined) throw `No such file or directory (os error 2): ${path}`;
    return t;
  }
  if (!inRepo(path) || !TRACKED.has(relOf(path)) || !existsSync(path)) throw `No such file or directory (os error 2): ${path}`;
  return readFileSync(path, "utf8");
}


function git(...args: string[]) {
  return Bun.spawnSync(["git", ...args], { cwd: REPO }).stdout.toString();
}

// The working tree as the status service reports it: the real one, plus a
// few made-up changes so the Changes view has something to show.
const DEMO_CHANGES = [
  { path: "ui/mobile.css", status: "M", work: "M" },
  { path: "ui/src/titlebar.js", status: "M", work: "M" },
  { path: "README.md", status: "M", index: "M" },
];
function snapshot() {
  const branch = git("rev-parse", "--abbrev-ref", "HEAD").trim() || "main";
  return { branch, upstream: `origin/${branch}`, ahead: 2, behind: 0, entries: DEMO_CHANGES };
}

// git log as worktrees.rs LOG_FIELDS parses it.
function logOf(args: string[]) {
  return git("log", "--format=%H%x1f%h%x1f%an%x1f%at%x1f%s%x1f%D", ...args)
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [hash, shortHash, author, at, subject, refs] = l.split("\x1f");
      return { hash, shortHash, author, date: Number(at), subject, refs: refs ? refs.split(", ") : [] };
    });
}

// The made-up changes' diff: a line added near the top of the real file.
function demoDiff(rel: string) {
  const lines = readText(join(REPO, rel)).split("\n").slice(0, 3);
  const ctx = lines.map((l) => " " + l).join("\n");
  return `diff --git a/${rel} b/${rel}\n--- a/${rel}\n+++ b/${rel}\n@@ -1,${lines.length} +1,${lines.length + 1} @@\n` +
    `+${rel.endsWith(".css") ? "/* demo: an unsaved tweak */" : "// demo: an unsaved tweak"}\n${ctx}\n`;
}

/* ---- the scripted shell ---- */

const PROMPT = (cwd: string) => {
  const short = cwd.replace(/^\/Users\/hutson/, "~").replace(/^(~?\/[^/]+\/)(.*\/)?([^/]+)$/, (_, a, _m, c) => `${a[0] === "~" ? "~/c/" : a}${c}`);
  return `${OSC("A")}\x1b[35m${short}\x1b[0m \x1b[34mmain\x1b[0m ❯ ${OSC("B")}`;
};

const CLAUDE =
  "\x1b]0;✳ Claude Code\x07" +
  "\x1b[38;5;209m⏺\x1b[0m Updating the glass tokens\r\n  \x1b[2m⎿ ui/index.html  +18 −6\x1b[0m\r\n\r\n" +
  "\x1b[38;5;209m⏺\x1b[0m Bash command\r\n  bun test ui/test ui/e2e\r\n  \x1b[2mRun the unit and e2e suites\x1b[0m\r\n" +
  " Do you want to proceed?\r\n \x1b[35m❯ 1. Yes\x1b[0m\r\n   2. Yes, and don't ask again for bun test commands\r\n" +
  "   3. No, and tell Claude what to do differently \x1b[2m(esc)\x1b[0m\r\n";

function runCommand(line: string, cwd: string, off: Set<string> = new Set()): string {
  const [cmd, ...args] = line.trim().split(/\s+/);
  const nl = (s: string) => s.replace(/\r?\n/g, "\r\n");
  const here = inRepo(cwd) ? cwd : null;
  switch (cmd) {
    case undefined:
    case "":
      return "";
    case "pwd":
      return cwd + "\r\n";
    case "echo":
      return args.join(" ") + "\r\n";
    case "clear":
      return "\x1b[H\x1b[2J";
    case "date":
      return new Date().toString() + "\r\n";
    case "whoami":
      return "hutson\r\n";
    case "ls": {
      try {
        const { entries } = list(cwd);
        return entries.map((e) => (e.isDir ? `\x1b[1;34m${e.name}\x1b[0m` : e.name)).join("  ") + "\r\n";
      } catch (e) {
        return `ls: ${e}\r\n`;
      }
    }
    case "cat": {
      try {
        return nl(readText(join(cwd, args[0] ?? ""))).slice(0, 8000);
      } catch (e) {
        return `cat: ${args[0]}: No such file or directory\r\n`;
      }
    }
    case "git": {
      if (!here) return "fatal: not a git repository\r\n";
      const sub = args[0];
      if (sub === "status") return nl(git("-c", "color.status=always", "status", "-sb"));
      if (sub === "log") return nl(git("-c", "color.ui=always", "log", "--oneline", "-15"));
      if (sub === "branch") return nl(git("-c", "color.ui=always", "branch"));
      if (sub === "diff") return nl(git("-c", "color.ui=always", "diff", "--stat"));
      return `git ${sub}: not in this demo (try status, log, branch, diff)\r\n`;
    }
    case "claude":
      if (args[0] === "mods") return modsMenu(off);
      if (args[0] === "mod") return `usage: claude mod <1-${MODS.length}> | claude mod all (claude mods lists them)\r\n`;
      return CLAUDE;
    case "help":
      return "A demo shell. Try: ls, cat <file>, git status|log|branch|diff, claude, pwd, clear.\r\n" +
        "Claude Code mods for Conch: claude mods lists them, claude mod <n> plays one, claude mod all plays every one that's on, claude mods live runs them together.\r\n";
    default:
      return `${cmd}: not in this demo shell (type help)\r\n`;
  }
}

type Shell = {
  id: string; cwd: string; line: string; gen: number; seq: number;
  cols: number; rows: number;
  /// The host it runs on (pty_spawn's `conn`; null: this Mac): whose mod
  /// switches its `claude` goes by.
  conn: { host: string } | null;
  /// A mods scene playing in the pane (mods.ts): it takes the keys until it ends.
  player?: Player | null;
  /// The mods the page draws a card for here (claude_mods_shown).
  cards?: string[] | null;
  /// What its mods last reported to Conch's chrome (`pty://mods/<id>`), and
  /// that as sent, to send only a change; `skew` how far its clock (a
  /// scene's fast-forward) ran from the wall's when last sent.
  reports?: ModReport[];
  sent?: string;
  skew?: number;
  /// Its chat, once a chat view opened on it (chat.ts).
  chat?: DemoChat;
};

/* ---- agent sessions: the sidebar's Sessions view ----
   Made-up tmux windows running agents (the cast of the approved mockup,
   docs/plans/sessions-sidebar.md), each with the screen tmux_capture would
   return: one waiting on a permission prompt, two working with subagents,
   one finished, one idle on this Mac, one errored on box. The remote
   ones list once their host has been reached (open its project), as in the
   app. Nothing here answers anything: the view only reads. */
const RULE = "─".repeat(52);
const SCREENS: Record<string, string> = {
  hut_sh_cutrel: [
    "✻ Cut the 26.10.33 release", "",
    "⏺ Update(src-tauri/Cargo.toml)", '  ⎿  version = "26.10.32" → "26.10.33"',
    "⏺ Bash(bun test ui/test)", "  ⎿  1688 pass, 0 fail", "",
    RULE, " Bash command", "", "   scripts/publish-release.sh 26.10.33", "   Publish the signed dmg to Spaces", "",
    " Do you want to proceed?", " ❯ 1. Yes", "   2. Yes, and don't ask again for scripts/publish-release.sh commands",
    "   3. No, and tell Claude what to do differently (esc)",
  ].join("\n"),
  hut_sh_backoff: [
    "✻ Fix ssh reconnect backoff", "",
    "⏺ Read src-tauri/src/sessions.rs (412 lines)",
    "⏺ Task(Explore: find every reconnect call site)", "  ⎿  Searching… (14 tool uses)",
    "⏺ Task(Check keepalive defaults on Linux)", "  ⎿  Reading ssh_config(5)…", "",
    "✶ Waiting on 2 subagents… (4m 12s · esc to interrupt)",
  ].join("\n"),
  hut_sh_notes: [
    "✻ Draft 26.10.33 notes", "", "⏺ Write(CHANGELOG.md)", "  ⎿  Wrote 41 lines",
    "⏺ Drafted the 26.10.33 notes in CHANGELOG.md. Ready for your read.", "", "> ",
  ].join("\n"),
  hut_sh_spacesci: ["⏺ Moved the nightly to the linux runners.", "", "> "].join("\n"),
  hut_demo_sh_flake01: [
    "⏺ Read the last 14 nightly runs from Spaces", "  ⎿  3 failures, all in ui/e2e/minimap.test.js",
    "⏺ Task(Bisect the minimap flake)", "  ⎿  Running…", "⏺ Task(Replay run 1183)", "  ⎿  Running…",
    "⏺ Task(Read the runner logs)", "  ⎿  Running…", "", "✶ Waiting on 3 subagents… (esc to interrupt)",
  ].join("\n"),
  hut_demo_sh_debsmoke: [
    "⏺ Bash(scripts/smoke-deb.sh)", "  ⎿  Error: dpkg: dependency problems prevent configuration of conch",
    "⏺ API Error: the run stopped after the failing step.", "", "> ",
  ].join("\n"),
};
const ago = (s: number) => Math.floor(Date.now() / 1000) - s;
const localWindows = () => {
  const w = (session: string, project: string, command: string, secs: number, title: string | null, cwd: string) => ({
    window: `@${session}`, session, project, dead: false, pid: 4000 + session.length, activity: ago(secs),
    clients: 0, command, title, cwd,
  });
  return [
    w("hut_sh_cutrel", "conch", "claude", 20, "✳ Cut the 26.10.33 release", REPO),
    w("hut_sh_backoff", "conch", "2.1.296", 2, "✶ Fix ssh reconnect backoff", REPO),
    w("hut_sh_cargo", "conch", "cargo", 30, null, REPO),
    w("hut_sh_notes", "conch", "claude", 240, "✳ Draft 26.10.33 notes", REPO),
    w("hut_sh_spacesci", "spaces", "claude", 3 * 3600, "✳ spaces ci", "/Users/hutson/code/spaces"),
  ];
};
// LIST_FORMAT rows (shellReconcile.parseWindows), scoped to install "demo".
const REMOTE_WINDOWS: Record<string, string> = {
  [STUDIO.host]: "@11\thut_demo_sh_flake01\tconch\t0\tclaude\t/Users/hutson/code/conch",
  [BOX.host]: "@21\thut_demo_sh_debsmoke\thut-server\t0\tclaude\t/home/dev/code/hut-server",
};

/* ---- the backend ---- */

/// How Claude Code looks on this Mac, for `claude mods live`: the theme
/// settings.json names (a custom one's overrides from ~/.claude/themes), the
/// status line command's own output for this repo, the permission mode,
/// output style, spinner tips, and whether settings.json runs kit's hooks.
/// SNAPSHOT where there's no ~/.claude to read.
export function deviceLook(home = homedir()): Look {
  let s: any;
  try {
    s = JSON.parse(readFileSync(join(home, ".claude/settings.json"), "utf8"));
  } catch {
    return SNAPSHOT;
  }
  let themeName = s.theme ?? "dark", theme: Record<string, string> = {};
  const custom = /^custom:(.+)$/.exec(themeName);
  if (custom) {
    try {
      const t = JSON.parse(readFileSync(join(home, ".claude/themes", `${custom[1]}.json`), "utf8"));
      themeName = t.name ?? custom[1];
      theme = t.overrides ?? {};
    } catch {}
  }
  let statusLine: string | null = null;
  if (s.statusLine?.type === "command" && s.statusLine.command) {
    const input = JSON.stringify({ cwd: REPO, workspace: { current_dir: REPO, project_dir: REPO }, model: { display_name: SNAPSHOT.model } });
    try {
      const r = Bun.spawnSync(["sh", "-c", s.statusLine.command], { cwd: REPO, stdin: new TextEncoder().encode(input), timeout: 3000 });
      statusLine = new TextDecoder().decode(r.stdout).split("\n")[0] || null;
    } catch {}
  }
  return {
    source: "~/.claude/settings.json",
    model: SNAPSHOT.model,
    version: SNAPSHOT.version,
    themeName,
    theme,
    statusLine,
    outputStyle: s.outputStyle ?? "Default",
    mode: s.permissions?.defaultMode ?? "default",
    spinnerTips: s.spinnerTipsEnabled !== false,
    kitHooks: /kit'? hook guard/.test(JSON.stringify(s.hooks ?? {})),
  };
}

/// `speed` scales the mods scenes' waits (0: no waiting, for tests); `look`
/// is `claude mods live`'s (deviceLook when not given).
type Ctx = { emit: (event: string, payload: unknown) => void; speed?: number; look?: Look };

// The mods scene's card in the Sessions view, as a window of this Mac's.
const LIVE_SESSION = "hut_sh_mods";

export function backend(ctx: Ctx) {
  const shells = new Map<string, Shell>();
  let gen = 0;
  const out = (sh: Shell, s: string) => {
    const bytes = enc(s);
    ctx.emit(`pty://output/${sh.id}`, { gen: sh.gen, seq: sh.seq, bytes });
    sh.seq += bytes.length;
  };

  /* -- what the mods scenes reach (mods.ts ModIO) -- */
  const speed = ctx.speed ?? 1;
  const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms * speed));
  // The scene's screen, for pane_sessions / pane_capture.
  let live: { title: string | null; screen: string; at: number } | null = null;
  // Detached agents a scene started (/detach), for agents_list.
  const detached: unknown[] = [];
  // Settings › Claude mods: which of the mods are on (each starts at its
  // defaultEnabled, as a first install does), in memory.
  const modOn = new Map(MODS.map((m) => [m.id, m.defaultEnabled]));
  // Installed in Claude Code: the ones a first install turned on, and any
  // turned on since (turning one off disables it, installed still).
  const installed = new Set(MODS.filter((m) => m.defaultEnabled).map((m) => m.id));
  // A switch since the demo started: running sessions would need /reload-plugins.
  let reload = false;
  // The hosts whose Claude agent view is off (null: this Mac).
  const agentViewOff = new Set<string | null>();
  const modsState = () => ({
    claude: { installed: true, path: "/usr/local/bin/claude", version: "2.1.353" },
    dir: "/Users/hutson/.conch/claude-mods",
    bundled: true,
    reload,
    mods: MODS.map((m) => ({
      name: m.id, title: m.name, description: m.description, defaultEnabled: m.defaultEnabled,
      enabled: !!modOn.get(m.id), installed: installed.has(m.id),
    })),
    agentView: { off: agentViewOff.has(null), elsewhere: null },
    error: null,
  });
  // A server's own mods (`conn`): each connected server's Claude Code has
  // its own, starting at the defaults as a server's first sync leaves them;
  // a switch there changes only that host's (the scenes play this Mac's).
  const serverMods = new Map<string, { on: Map<string, boolean>; installed: Set<string>; reload: boolean }>();
  const serverOf = (conn: { host: string }) => {
    let m = serverMods.get(conn.host);
    if (!m) {
      m = {
        on: new Map(MODS.map((x) => [x.id, x.defaultEnabled])),
        installed: new Set(MODS.filter((x) => x.defaultEnabled).map((x) => x.id)),
        reload: false,
      };
      serverMods.set(conn.host, m);
    }
    return m;
  };
  const serverModsState = (conn: { host: string }) => {
    const m = serverOf(conn);
    return {
      claude: { installed: true, path: "/home/dev/.local/bin/claude", version: "2.1.353" },
      dir: "~/.conch/claude-mods",
      bundled: true,
      reload: m.reload,
      mods: MODS.map((x) => ({
        name: x.id, title: x.name, description: x.description, defaultEnabled: x.defaultEnabled,
        enabled: !!m.on.get(x.id), installed: m.installed.has(x.id),
      })),
      agentView: { off: agentViewOff.has(conn.host), elsewhere: null },
      error: null,
    };
  };
  // A shell's mod switches: its host's (this Mac's, or the server's).
  const switchesOf = (sh: Shell) => (sh.conn ? serverOf(sh.conn).on : modOn);
  const onIn = (sh: Shell) => (id: string) => !!switchesOf(sh).get(id);
  const offIn = (sh: Shell) => new Set(MODS.filter((m) => !onIn(sh)(m.id)).map((m) => m.id));
  /// The pane's mods report to Conch's chrome: `pty://mods/<id>`, the whole
  /// set, sent when it changed. What the app's Claude button and card
  /// sidebar draw (ui/src/claudeModsBar.js), as each mod's `conch mod link`
  /// has a real host send it (claudeModsModel.js).
  const report = (sh: Shell, mods: ModReport[], now = Date.now()) => {
    sh.reports = mods;
    const text = JSON.stringify(mods);
    const skew = now - Date.now();
    if (text === sh.sent && Math.abs(skew - (sh.skew ?? 0)) < 1000) return;
    sh.sent = text;
    sh.skew = skew;
    ctx.emit(`pty://mods/${sh.id}`, { gen: sh.gen, now, mods });
  };
  /// A switch changed: a shell with no session running has its mods
  /// report again (one turned on says its at-rest state, one turned off is
  /// gone); a running session's next draw does it there.
  const resettle = (conn: { host: string } | null) => {
    for (const sh of shells.values()) {
      if (!sh.reports || sh.player || (sh.conn?.host ?? null) !== (conn?.host ?? null)) continue;
      const on = onIn(sh);
      const had = new Map(sh.reports.map((r) => [r.id, r]));
      report(sh, idleReports(on).map((r) => had.get(r.id) ?? r));
    }
  };
  function play(sh: Shell, from: number, auto: boolean | "live") {
    const on = onIn(sh);
    // A single scene's mods say their at-rest state; status bridge follows
    // the scene's own 7501 records. The live session reports for itself.
    if (auto !== "live") report(sh, idleReports(on));
    const io = {
      cols: () => sh.cols,
      rows: () => sh.rows,
      write: (s: string) => out(sh, s),
      delay,
      status: (records: unknown[]) => {
        ctx.emit(`pty://status/${sh.id}`, { gen: sh.gen, records });
        const rec = (records as { state: string; title: string | null; msg: string | null }[])[0];
        if (auto === "live" || !rec || !sh.reports) return;
        report(sh, sh.reports.map((r) => (r.id === "conch-status-bridge" ? { ...r, state: rec.state, title: rec.title, detail: rec.msg, since: Date.now() } : r)));
      },
      mods: (mods: ModReport[], now: number) => report(sh, mods, now),
      detach: (row: unknown) => detached.push(row),
      live: (title: string | null, screen: string | null) => {
        live = screen == null ? null : { title, screen, at: Math.floor(Date.now() / 1000) };
      },
    };
    const isOnHere = (n: number) => on(MODS[n - 1]?.id ?? "");
    const player = auto === "live"
      ? playLive(io, ctx.look ?? deviceLook(), isOnHere, (n) => void H.claude_mods_set({ name: MODS[n - 1].id, enabled: !isOnHere(n), conn: sh.conn ?? undefined }), (id) => !!sh.cards?.includes(id))
      : playMods(io, from, auto, isOnHere);
    sh.player = player;
    player.done
      .catch((e) => console.error("demo: mods scene failed", e))
      .finally(() => {
        sh.player = null;
        out(sh, `${OSC("D;0")}${PROMPT(sh.cwd)}`);
      });
  }
  const sessions = () => {
    const rows: any[] = localWindows();
    if (live)
      rows.push({
        window: `@${LIVE_SESSION}`, session: LIVE_SESSION, project: "conch", dead: false, pid: 4100, activity: live.at,
        clients: 0, command: "claude", title: live.title, cwd: REPO,
      });
    return rows;
  };
  const capture = ({ session }: { session: string }) => (session === LIVE_SESSION ? live?.screen ?? "" : SCREENS[session] ?? "");

  const H: Record<string, (a: any) => unknown> = {
    font_faces: () => [],
    font_families: () => [],
    tmux_probe: () => ({ available: true, version: "3.5", install_hint: "", socket: "hut" }),
    tmux_probe_remote: ({ conn }) => ({ available: conn?.host in REMOTE_WINDOWS, install_hint: "", socket: "hut" }),
    tmux_list: () => "",
    tmux_list_remote: ({ conn }) => REMOTE_WINDOWS[conn?.host] ?? "",
    tmux_sessions: () => sessions(),
    tmux_capture: capture,
    tmux_capture_remote: ({ session }) => SCREENS[session] ?? "",
    // The same, as the app asks today (holders, shellPersist.js).
    pane_sessions: () => sessions(),
    pane_list: () => "",
    pane_capture: capture,
    pane_kill: () => null,
    pane_kill_remote: () => null,
    tmux_kill: () => null,
    tmux_kill_remote: () => null,
    tmux_style: () => null,
    tmux_style_remote: () => null,
    app_version: () => "demo",
    install_id: () => "demo",
    update_check: () => null,
    update_status: () => null,
    cli_status: () => ({ installed: true, path: "/usr/local/bin/conch" }),
    claude_trust_status: () => ({ trusted: true }),
    claude_mods_list: ({ conn } = {}) => {
      if (!conn) return modsState();
      if (WORLD.serverOf(conn)?.state !== "connected") throw `${conn.host} is reached through its conch-server session, and it isn't connected`;
      return serverModsState(conn);
    },
    claude_mods_set: ({ name, enabled, conn }) => {
      if (!modOn.has(name)) throw `no mod ${name}`;
      if (conn) {
        if (WORLD.serverOf(conn)?.state !== "connected") throw `${conn.host} is reached through its conch-server session, and it isn't connected`;
        const m = serverOf(conn);
        m.on.set(name, !!enabled);
        m.reload = true;
        if (enabled) m.installed.add(name);
        resettle(conn);
        return serverModsState(conn);
      }
      modOn.set(name, !!enabled);
      reload = true;
      if (enabled) installed.add(name);
      resettle(null);
      return modsState();
    },
    claude_agent_view_set: ({ off, conn }) => {
      if (conn && WORLD.serverOf(conn)?.state !== "connected") throw `${conn.host} is reached through its conch-server session, and it isn't connected`;
      agentViewOff[off ? "add" : "delete"](conn?.host ?? null);
      return conn ? serverModsState(conn) : modsState();
    },
    // No scene plays `claude agents`, so no pane shows another session.
    claude_mods_viewing: ({ job }) => job === null,
    // A card's button (ui/src/claudeModsBar.js), back to the mod: the
    // running session takes it, else the pane's last reports change as the
    // mod would make them.
    claude_mod_action: ({ termId, mod, action, target = null }) => {
      const sh = shells.get(termId);
      if (!sh?.reports) throw `no mods report in ${termId}`;
      if (!onIn(sh)(mod)) throw `${mod} is off`;
      const change = (fn: (r: any) => ModReport) => report(sh, sh.reports!.map((r) => (r.id === mod ? fn(r) : r)));
      if (mod === "conch-chat") {
        sh.chat ??= new DemoChat((r) => sh.reports && report(sh, sh.reports.map((x) => (x.id === mod ? { id: mod, ...r } : x))), delay);
        return sh.chat.act(action, target ?? "");
      }
      if (sh.player?.act?.(mod, action, target)) return true;
      if (mod === "conch-process-dock") {
        const status = action === "stop" ? "stopped" : "ready";
        change((r) => ({ ...r, procs: (r.procs ?? []).map((p: any) => (p.id === target ? { ...p, status, since: Date.now(), pid: status === "ready" ? p.pid + 7 : p.pid } : p)) }));
      } else if (mod === "conch-collision-guard" && (action === "allow" || action === "deny")) {
        change((r) => (r.pending ? { ...r, pending: null, last: { verdict: action, path: r.pending.path, by: r.pending.by, at: Date.now() } } : r));
      } else if (mod === "conch-kit-guard") change((r) => ({ ...r, deny: null }));
      else if (mod === "conch-kit-desk") change((r) => ({ ...r, pins: r.pins.map((p: any) => (p.id === target ? { ...p, isNew: false } : p)) }));
      else if (mod === "conch-handoff" && (action === "on" || action === "off")) change((r) => ({ ...r, isOff: action === "off" }));
      else return false;
      return true;
    },
    // The mods the page draws cards for: the live session leaves those out
    // of its terminal, as the mods themselves do.
    claude_mods_shown: ({ termId, mods }) => {
      const sh = shells.get(termId);
      const was = JSON.stringify(sh?.cards ?? null);
      if (sh) sh.cards = mods;
      if (sh && JSON.stringify(mods) !== was) sh.player?.redraw();
      return null;
    },
    os_reduce_transparency: () => false,
    gui_windows: () => [],
    take_pending_opens: () => [],
    take_pending_spaces_links: () => [],
    ui_heartbeat: () => null,

    anchors_load: () => {
      // The world's servers report where they stand, as a connect would:
      // studio and box up, pi down with its cause.
      setTimeout(() => {
        for (const s of WORLD.servers) ctx.emit("remote://state", { conn: s.conn, state: s.state, error: s.error ?? null });
      }, 300);
      return { ...W.anchors_load({}), anchors: ANCHORS, activeAnchorId: "p1" };
    },
    anchors_apply: () => null,
    remote_state: (a) => W.remote_state(a),
    host_facts: (a) => (a.conn ? W.host_facts(a) : { os: "Darwin", distro: "", shell: "/bin/zsh" }),
    ssh_pubkey: () => KEY,
    ssh_config_hosts: () => WORLD.servers.map((s) => s.conn.host),
    resolve_local_dir: ({ path }) => path,
    ssh_realpath: ({ path }) => path,
    agents_list: (a) => (!a.conn ? [{ id: "ag0", live: true, meta: { cwd: REPO } }, ...detached] : W.agents_list(a)),
    // The agents read (ui/src/agentStore.js) on a server, the world's: every
    // holder there, each pane's screen, and its Claude Code — so the phone
    // (/app/?mobile=1) shows the mockups' agents. (REMOTE_WINDOWS' legacy
    // tmux cast stays the desktop's, behind tmux_list_remote.) This Mac has
    // no claude_state to read.
    holders_probe_remote: ({ conn }) => ({ available: WORLD.serverOf(conn)?.state === "connected" }),
    pane_list_remote: (a) => W.pane_list_remote(a),
    pane_capture_remote: (a) => W.pane_capture_remote(a),
    claude_state: (a) => (a.conn ? W.claude_state(a) : null),

    fs_list: (a) => (a.conn ? W.fs_list(a) : list(a.path)),
    fs_read_text: (a) => {
      if (a.conn) return W.fs_read_text(a);
      const text = readText(a.path);
      return a.withHash ? { text, hash: hash(text) } : text;
    },
    fs_read_head: (a) => (a.conn ? String(W.fs_read_text({ path: a.path })).slice(0, 4096) : readText(a.path).slice(0, 4096)),
    fs_write_text: ({ path, contents }) => {
      written.set(path, contents);
      return null;
    },
    fs_search: ({ query, root, conn }) => {
      if (conn) return W.fs_search({ query, root, conn });
      const q = String(query ?? "").toLowerCase();
      return [...TRACKED].filter((p) => p.toLowerCase().includes(q)).slice(0, 200);
    },
    fs_watch: () => null,
    fs_unwatch: () => null,
    fs_watch_files: () => null,
    watch_worktrees: () => null,
    unwatch_worktrees: () => null,
    list_worktrees: () => [],

    git_status: (a) => (a.conn ? W.git_status(a) : { branch: "main", dirty: true, op: null }),
    git_status_watch: ({ root, conn }) => {
      const snap = conn ? W.git_status_watch({ root, conn }) : snapshot();
      setTimeout(() => ctx.emit("git://status", { root: root ?? REPO, snapshot: snap }), 50);
      return snap;
    },
    git_status_poke: () => null,
    git_status_unwatch: () => null,
    git_branches: (a) => a.conn ? W.git_branches(a) : ({ local: [{ name: "main", current: true }, { name: "feat/ios" }, { name: "spaces-runners" }], remote: [] }),
    git_log: ({ limit = 50, skip = 0 }) => logOf(["-n", String(limit), "--skip", String(skip)]),
    git_show: ({ hash: rev, file }) => {
      if (!/^[0-9a-f]{4,40}$/i.test(String(rev))) throw "bad revision";
      const [meta] = logOf(["-1", rev]);
      const body = git("show", "--no-patch", "--format=%b", rev).trim();
      const diff = git("show", "--format=", "--patch", rev, ...(file ? ["--", file] : []));
      return { meta, body, diff };
    },
    git_file_diff: ({ file, conn }) => {
      if (conn) return W.git_file_diff({ file });
      const rel = String(file ?? "");
      if (!TRACKED.has(rel)) return "";
      return git("diff", "HEAD", "--", rel) || demoDiff(rel);
    },
    git_diff_stat: () => ({ files: DEMO_CHANGES.length, insertions: 24, deletions: 7 }),
    content_search: ({ root, query, isRegex, caseSensitive, wholeWord, conn }) => {
      if (conn || !inRepo(root ?? REPO) || !query) return { matches: [], capped: false };
      const args = ["grep", "-n", "-I", "--column", "--max-count=20", isRegex ? "-E" : "-F"];
      if (!caseSensitive) args.push("-i");
      if (wholeWord) args.push("-w");
      const out = git(...args, "-e", String(query)).split("\n").filter(Boolean).slice(0, 500);
      const matches = out.flatMap((l) => {
        const m = /^(.*?):(\d+):(\d+):(.*)$/.exec(l);
        if (!m) return [];
        const lineText = m[4].slice(0, 400);
        const at = caseSensitive ? lineText.indexOf(query) : lineText.toLowerCase().indexOf(String(query).toLowerCase());
        return [{ path: m[1], lineNumber: Number(m[2]), lineText, ranges: at >= 0 && !isRegex ? [[at, at + query.length]] : [] }];
      });
      return { matches, capped: out.length >= 500 };
    },

    pty_spawn: ({ termId, cwd, cols, rows, conn }) => {
      const sh: Shell = { id: termId, cwd: cwd || REPO, line: "", gen: ++gen, seq: 0, cols: cols || 100, rows: rows || 30, conn: conn?.host ? conn : null };
      shells.set(termId, sh);
      setTimeout(() => out(sh, `\x1b[2mConch demo shell · type help\x1b[0m\r\n${PROMPT(sh.cwd)}`), 80);
      return sh.gen;
    },
    pty_write: ({ termId, data }) => {
      const sh = shells.get(termId);
      if (!sh) return null;
      const text = typeof data === "string" ? data : new TextDecoder().decode(new Uint8Array(data ?? []));
      if (sh.chat?.typed(text)) return null;
      for (const ch of text) {
        const player = sh.player;
        if (player) {
          player.key(ch);
        } else if (ch === "\r") {
          const line = sh.line;
          sh.line = "";
          if (isLiveCommand(line)) {
            out(sh, `\r\n${OSC("C")}`);
            play(sh, 1, "live");
            continue;
          }
          const mod = parseModCommand(line);
          const off = offIn(sh);
          const isOn = (n: number) => onIn(sh)(MODS[n - 1]?.id ?? "");
          // An off mod isn't played: it says where to turn it on. `all`
          // passes over the off ones, and says which.
          const refusal =
            mod && mod !== "usage" && !mod.auto && !isOn(mod.from) ? modOff(mod.from)
            : mod && mod !== "usage" && mod.auto && off.size === MODS.length ? "Every mod is off. Turn some on in Settings → Claude mods.\r\n"
            : null;
          if (mod && mod !== "usage" && !refusal) {
            const skipped = mod.auto ? MODS.filter((m) => off.has(m.id)).map((m) => m.name) : [];
            if (skipped.length) {
              out(sh, `\r\n\x1b[2mSkipping what's off: ${skipped.join(", ")} (Settings → Claude mods)\x1b[0m`);
              // A moment to read it before the alternate screen covers it.
              const at = sh;
              setTimeout(() => { out(at, `\r\n${OSC("C")}`); play(at, mod.from, mod.auto); }, 1200 * (ctx.speed ?? 1));
              continue;
            }
            out(sh, `\r\n${OSC("C")}`);
            play(sh, mod.from, mod.auto);
            continue;
          }
          out(sh, `\r\n${OSC("C")}${refusal ?? runCommand(line, sh.cwd, off)}${OSC("D;0")}${PROMPT(sh.cwd)}`);
          // `claude mods`: the host's Claude Code and its mods, at rest, in
          // Conch's chrome (the Claude button, the card sidebar).
          if (!refusal && /^claude mods$/.test(line.trim().replace(/\s+/g, " "))) report(sh, idleReports(onIn(sh)));
        } else if (ch === "\x7f") {
          if (sh.line) {
            sh.line = sh.line.slice(0, -1);
            out(sh, "\b \b");
          }
        } else if (ch === "\x03") {
          sh.line = "";
          out(sh, `^C\r\n${PROMPT(sh.cwd)}`);
        } else if (ch === "\x0c") {
          out(sh, `\x1b[H\x1b[2J${PROMPT(sh.cwd)}${sh.line}`);
        } else if (ch >= " ") {
          sh.line += ch;
          out(sh, ch);
        }
      }
      return null;
    },
    pty_resize: ({ termId, cols, rows }) => {
      const sh = shells.get(termId);
      if (!sh || !cols || !rows) return null;
      sh.cols = cols;
      sh.rows = rows;
      sh.player?.redraw();
      return null;
    },
    pty_kill: ({ termId }) => {
      shells.get(termId)?.player?.key("\x03");
      shells.delete(termId);
      return null;
    },
    pty_live_ids: () => [...shells.keys()],
    pty_replay: ({ termId }) => {
      const sh = shells.get(termId);
      return { gen: sh?.gen ?? 0, seq: sh?.seq ?? 0, nextSeq: sh?.seq ?? 0, truncated: false, bytes: [] };
    },

    ports_list: () => [],
    ports_scan: () => [],
    history_list: () => ({ entries: [], bytes: 0, cap: 256 * 1024 * 1024, days: 30, dir: "/Users/hutson/.conch/history" }),
    lsp_status: () => [],
    lsp_workspace_langs: () => [],
  };

  const unknown = new Set<string>();
  return {
    async invoke(cmd: string, args: any) {
      const fn = H[cmd];
      if (!fn) {
        if (!unknown.has(cmd)) {
          unknown.add(cmd);
          if (process.env.DEMO_DEBUG) console.log(`demo: unscripted ${cmd} ${JSON.stringify(args).slice(0, 160)}`);
        }
        return null;
      }
      return await fn(args ?? {});
    },
  };
}
