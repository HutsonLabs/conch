// The demo world behind the clickable app (/app/ on the design site, served by
// `kit trace` through design/routes.ts): the real ui/, in a plain browser,
// talking to this instead of the Rust backend. It answers the browser
// transport's WebSocket (ui/src/tauri.js: invoke and listen ride <base>/ws,
// which routes.ts sends to its side server) the way src-tauri/src/web does.
//
// Files are this repo's, read-only: the term.hut project lists and opens the
// working tree as it is on disk, and a save lands in memory, never on disk.
// The other projects, servers, agents and git changes are made up, after
// ui/e2e/mobileFixture.js. The shell is scripted (a handful of read-only
// commands), not a real one: the page may be open on another device on the LAN.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, normalize, relative } from "node:path";
import { createHash } from "node:crypto";

export const REPO = normalize(join(import.meta.dir, "../.."));

const STUDIO = { host: "studio", user: "hutson" };
const BOX = { host: "build-box", user: "dev", port: 2222 };
const MINI = { host: "m1mini", user: "hutson" };
const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBj5dDyZIuifudksdSIJINr84vd3D1fKpJbMwl8NXmWj demo@term.hut";

const ANCHORS = [
  { id: "p1", path: REPO, lastUsed: 4 },
  { id: "p2", path: "/Users/hutson/code/excali-rust", connection: STUDIO, lastUsed: 1 },
  { id: "p3", path: "/home/dev/code/api", connection: BOX, lastUsed: 2 },
  { id: "p4", path: "/Users/hutson/code/spaces", lastUsed: 3 },
];

const hash = (t: string) => createHash("sha256").update(t, "utf8").digest("hex");
const enc = (s: string) => [...new TextEncoder().encode(s)];
const OSC = (s: string) => `\x1b]133;${s}\x07`;

// Paths outside the repo are the made-up projects' — a few files each.
const FAKE: Record<string, Record<string, string>> = {
  "/Users/hutson/code/excali-rust": {
    "Cargo.toml": '[package]\nname = "excali-rust"\nversion = "0.3.0"\nedition = "2024"\n',
    "README.md": "# excali-rust\n\nExcalidraw scenes, rendered in Rust.\n",
    "src/main.rs": 'fn main() {\n    println!("excali-rust");\n}\n',
  },
  "/home/dev/code/api": {
    "package.json": '{\n  "name": "api",\n  "version": "2.0.0-beta"\n}\n',
    "README.md": "# api\n\nThe v2 API server.\n",
    "server/index.ts": 'Bun.serve({ port: 3000, fetch: () => new Response("ok") });\n',
  },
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

function runCommand(line: string, cwd: string): string {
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
      return CLAUDE;
    case "help":
      return "A demo shell. Try: ls, cat <file>, git status|log|branch|diff, claude, pwd, clear.\r\n";
    default:
      return `${cmd}: not in this demo shell (type help)\r\n`;
  }
}

type Shell = { id: string; cwd: string; line: string; gen: number; seq: number };

/* ---- agent sessions: the sidebar's Sessions view ----
   Made-up tmux windows running agents (the cast of the approved mockup,
   docs/plans/sessions-sidebar.md), each with the screen tmux_capture would
   return: one waiting on a permission prompt, two working with subagents,
   one finished, one idle on this Mac, one errored on build-box. The remote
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
    "⏺ Bash(scripts/smoke-deb.sh)", "  ⎿  Error: dpkg: dependency problems prevent configuration of term-hut",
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
    w("hut_sh_cutrel", "term-hut", "claude", 20, "✳ Cut the 26.10.33 release", REPO),
    w("hut_sh_backoff", "term-hut", "2.1.296", 2, "✶ Fix ssh reconnect backoff", REPO),
    w("hut_sh_cargo", "term-hut", "cargo", 30, null, REPO),
    w("hut_sh_notes", "term-hut", "claude", 240, "✳ Draft 26.10.33 notes", REPO),
    w("hut_sh_spacesci", "spaces", "claude", 3 * 3600, "✳ spaces ci", "/Users/hutson/code/spaces"),
  ];
};
// LIST_FORMAT rows (shellReconcile.parseWindows), scoped to install "demo".
const REMOTE_WINDOWS: Record<string, string> = {
  studio: "@11\thut_demo_sh_flake01\texcali-rust\t0\tclaude\t/Users/hutson/code/excali-rust",
  "build-box": "@21\thut_demo_sh_debsmoke\tapi\t0\tclaude\t/home/dev/code/api",
};

/* ---- the backend ---- */

type Ctx = { emit: (event: string, payload: unknown) => void };

export function backend(ctx: Ctx) {
  const shells = new Map<string, Shell>();
  let gen = 0;
  const out = (sh: Shell, s: string) => {
    const bytes = enc(s);
    ctx.emit(`pty://output/${sh.id}`, { gen: sh.gen, seq: sh.seq, bytes });
    sh.seq += bytes.length;
  };

  const H: Record<string, (a: any) => unknown> = {
    font_faces: () => [],
    font_families: () => [],
    tmux_probe: () => ({ available: true, version: "3.5", install_hint: "", socket: "hut" }),
    tmux_probe_remote: ({ conn }) => ({ available: conn?.host in REMOTE_WINDOWS, install_hint: "", socket: "hut" }),
    tmux_list: () => "",
    tmux_list_remote: ({ conn }) => REMOTE_WINDOWS[conn?.host] ?? "",
    tmux_sessions: () => localWindows(),
    tmux_capture: ({ session }) => SCREENS[session] ?? "",
    tmux_capture_remote: ({ session }) => SCREENS[session] ?? "",
    tmux_kill: () => null,
    tmux_kill_remote: () => null,
    tmux_style: () => null,
    tmux_style_remote: () => null,
    app_version: () => "demo",
    install_id: () => "demo",
    update_check: () => null,
    update_status: () => null,
    cli_status: () => ({ installed: true, path: "/usr/local/bin/th" }),
    claude_trust_status: () => ({ trusted: true }),
    os_reduce_transparency: () => false,
    gui_windows: () => [],
    take_pending_opens: () => [],
    take_pending_spaces_links: () => [],
    ui_heartbeat: () => null,

    anchors_load: () => {
      // The made-up servers are up (all but m1mini), as a connect would report.
      setTimeout(() => {
        for (const conn of [STUDIO, BOX]) ctx.emit("remote://state", { conn, state: "connected" });
      }, 300);
      return { rev: 1, anchors: ANCHORS, activeAnchorId: "p1", servers: [STUDIO, BOX, MINI], location: null };
    },
    anchors_apply: () => null,
    remote_state: ({ conn }) => (conn?.host === "m1mini" ? null : { state: "connected" }),
    host_facts: () => ({ os: "Darwin", distro: "", shell: "/bin/zsh" }),
    ssh_pubkey: () => KEY,
    ssh_config_hosts: () => ["studio", "build-box", "m1mini"],
    resolve_local_dir: ({ path }) => path,
    ssh_realpath: ({ path }) => path,
    agents_list: ({ conn }) =>
      !conn
        ? [{ id: "ag0", live: true, meta: { cwd: REPO } }]
        : conn.host === "studio"
          ? [{ id: "ag1", live: true, meta: { cwd: "/Users/hutson/code/excali-rust" } }]
          : [{ id: "ag3", live: true, meta: { cwd: "/home/dev/code/api/server" } }],

    fs_list: ({ path }) => list(path),
    fs_read_text: ({ path, withHash }) => {
      const text = readText(path);
      return withHash ? { text, hash: hash(text) } : text;
    },
    fs_read_head: ({ path }) => readText(path).slice(0, 4096),
    fs_write_text: ({ path, contents }) => {
      written.set(path, contents);
      return null;
    },
    fs_search: ({ query }) => {
      const q = String(query ?? "").toLowerCase();
      return [...TRACKED].filter((p) => p.toLowerCase().includes(q)).slice(0, 200);
    },
    fs_watch: () => null,
    fs_unwatch: () => null,
    fs_watch_files: () => null,
    watch_worktrees: () => null,
    unwatch_worktrees: () => null,
    list_worktrees: () => [],

    git_status: () => ({ branch: "main", dirty: true, op: null }),
    git_status_watch: ({ root }) => {
      setTimeout(() => ctx.emit("git://status", { root: root ?? REPO, snapshot: snapshot() }), 50);
      return snapshot();
    },
    git_status_poke: () => null,
    git_status_unwatch: () => null,
    git_branches: () => ({ local: [{ name: "main", current: true }, { name: "feat/ios" }, { name: "spaces-runners" }], remote: [] }),
    git_log: ({ limit = 50, skip = 0 }) => logOf(["-n", String(limit), "--skip", String(skip)]),
    git_show: ({ hash: rev, file }) => {
      if (!/^[0-9a-f]{4,40}$/i.test(String(rev))) throw "bad revision";
      const [meta] = logOf(["-1", rev]);
      const body = git("show", "--no-patch", "--format=%b", rev).trim();
      const diff = git("show", "--format=", "--patch", rev, ...(file ? ["--", file] : []));
      return { meta, body, diff };
    },
    git_file_diff: ({ file }) => {
      const rel = String(file ?? "");
      if (!TRACKED.has(rel)) return "";
      return git("diff", "HEAD", "--", rel) || demoDiff(rel);
    },
    git_diff_stat: () => ({ files: DEMO_CHANGES.length, insertions: 24, deletions: 7 }),
    content_search: ({ root, query, isRegex, caseSensitive, wholeWord }) => {
      if (!inRepo(root ?? REPO) || !query) return { matches: [], capped: false };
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

    pty_spawn: ({ termId, cwd }) => {
      const sh: Shell = { id: termId, cwd: cwd || REPO, line: "", gen: ++gen, seq: 0 };
      shells.set(termId, sh);
      setTimeout(() => out(sh, `\x1b[2mterm.hut demo shell · type help\x1b[0m\r\n${PROMPT(sh.cwd)}`), 80);
      return sh.gen;
    },
    pty_write: ({ termId, data }) => {
      const sh = shells.get(termId);
      if (!sh) return null;
      const text = typeof data === "string" ? data : new TextDecoder().decode(new Uint8Array(data ?? []));
      for (const ch of text) {
        if (ch === "\r") {
          const res = runCommand(sh.line, sh.cwd);
          out(sh, `\r\n${OSC("C")}${res}${OSC("D;0")}${PROMPT(sh.cwd)}`);
          sh.line = "";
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
    pty_resize: () => null,
    pty_kill: ({ termId }) => {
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
    history_list: () => ({ entries: [], bytes: 0, cap: 256 * 1024 * 1024, days: 30, dir: "/Users/hutson/.term-hut/history" }),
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
