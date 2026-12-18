// The iPhone mockups' world (design/iphone/*.html), as data: the servers
// studio, box and pi (pi unreachable), their projects with branches and
// ahead/behind, agents in every state with the mockups' own last lines,
// times and branches, project C's changes, project B's files, the review
// target of review A–D, and the two session transcripts (session A, states F).
//
// Shared by the e2e suites (mobileFixture.js `bootPhone(pw, { world:
// "iphone" })`) and the design site's demo backend (design/app/demo.ts), so
// /view/phone shows what the tests pin. Pure: no DOM, no imports, no IO;
// `iphoneWorld()` builds the backend's answers from the data.
//
// Where the mockups disagree with each other, Now (now A, B) wins for the
// agents, Projects (projects A, B) for the projects; the other screens' own
// rows are kept beside it (PROJECT_SESSIONS for project A) rather than
// bent to fit. Times are as drawn: `ago` is the row's relative time, and the
// clock times (`lastSeen`, `endedAt`) read against the mockups' 9:41 (CLOCK).
//
// The agents are served the way real servers serve them (slice D1): each
// server's pane listing (pane_list_remote, the lines panes.rs list_line
// writes) names every holder there — studio's own desktop's panes, and the
// panes the Mac started on box — with each pane's screen read by
// pane_capture_remote (screenOf: a screen whose last message is the row's
// quote on Now, so the app's own screen reading yields the mockups' words);
// the server's Claude Code state (claude_state, as hut_core::claude_state
// serializes it) says what each claude under a holder is doing, and holds
// one background session no pane shows. The app derives every state and
// last line from those, as it does on a real server. No real shape carries
// when a pane ended (a listing has no time, and an exited claude has left
// claude_state), so the ended card has no end time from them.
//
// Nothing here approves, stops or deletes an agent (noAgentControl.test.js):
// it only answers reads.

/// The status bar's time in every mockup.
export const CLOCK = "9:41";

/// An agent's states, in the brief's vocabulary (states F: Ended is its own).
export const STATES = ["waiting", "working", "done", "ended", "error"];

/// The servers, in the mockups' order. `name` is this device's name for the
/// server (anchors doc `serverNames`); `conn` its SSH descriptor.
export const SERVERS = [
  { name: "studio", conn: { host: "studio", user: "hutson" }, os: "Darwin", state: "connected" },
  { name: "box", conn: { host: "box.tail3c1e.ts.net", user: "dev" }, os: "Linux", state: "connected" },
  {
    name: "pi", conn: { host: "pi.tail3c1e.ts.net", user: "hutson" }, os: "Linux", state: "disconnected",
    // projects B, states D: the inline error row.
    error: { stage: "connect", kind: "transient", retryable: true, remedy: "retry", detail: "pi.tail3c1e.ts.net:22 timed out after 10 s" },
    hint: "Is Tailscale on?",
    lastSeen: "9:12",
  },
];

/// A server's descriptor by name.
export const connOf = (name) => SERVERS.find((s) => s.name === name)?.conn ?? null;

/// The projects per server (projects A, B), newest-used first per the anchors'
/// `lastUsed`.
export const PROJECTS = [
  { id: "termhut", name: "term.hut", server: "studio", path: "/Users/hutson/code/term.hut", branch: "ios-now", upstream: "origin/ios-now", ahead: 2, behind: 1, lastUsed: 7 },
  { id: "hutdocs", name: "hut-docs", server: "studio", path: "/Users/hutson/code/hut-docs", branch: "main", upstream: "origin/main", ahead: 0, behind: 0, lastUsed: 3 },
  { id: "dotfiles", name: "dotfiles", server: "studio", path: "/Users/hutson/code/dotfiles", branch: "main", upstream: "origin/main", ahead: 0, behind: 0, lastUsed: 1 },
  { id: "hutserver", name: "hut-server", server: "box", path: "/home/dev/code/hut-server", branch: "fix/attach-resize", upstream: "origin/fix/attach-resize", ahead: 0, behind: 0, lastUsed: 6 },
  { id: "vtparse", name: "vtparse", server: "box", path: "/home/dev/code/vtparse", branch: "perf/table", upstream: "origin/perf/table", ahead: 0, behind: 0, lastUsed: 5 },
  { id: "homelab", name: "homelab", server: "pi", path: "/home/hutson/homelab", branch: "main", upstream: "origin/main", ahead: 0, behind: 0, lastUsed: 2, lastSeen: "9:12" },
  { id: "sensors", name: "sensors", server: "pi", path: "/home/hutson/sensors", branch: "mqtt-retry", upstream: "origin/mqtt-retry", ahead: 0, behind: 0, lastUsed: 4, lastSeen: "9:12" },
];

/// `ago` as drawn → minutes before now.
const MINUTES = { now: 0, "2m": 2, "6m": 6, "12m": 12, "14m": 14, "25m": 25, "40m": 40, "1h": 60, "2h": 120 };
export const agoMinutes = (ago) => MINUTES[ago] ?? 0;

/// The install that started box's panes: the Mac, which works on box over
/// SSH (shellKeys.js sessionName: `hut_<install>_<paneKey>`). studio is the
/// Mac itself, so its panes are its own desktop's: unscoped `hut_<paneKey>`.
export const MAC_INSTALL = "mac0001";

/// Where each agent runs, as a server reports it:
///   pane        a holder on its server, listed by pane_list_remote; `install`
///               the device that started it (null: the server's own desktop)
///   legacy      a legacy tmux pane whose agent exited, kept on screen
///               (remain-on-exit): listed dead — the only way a listing
///               shows an ended agent
///   background  a Claude session no pane shows (a background job): only
///               the server's claude_state has it
const WHERE = {
  "termhut-wait": { kind: "pane", install: null },
  "hutserver-wait": { kind: "background" },
  "vtparse-work": { kind: "pane", install: MAC_INSTALL },
  "termhut-work": { kind: "pane", install: null },
  "hutserver-ended": { kind: "legacy", install: MAC_INSTALL },
  "vtparse-done": { kind: "pane", install: MAC_INSTALL },
  "termhut-done": { kind: "pane", install: null },
  "sensors-wait": { kind: "pane", install: MAC_INSTALL },
  "homelab-error": { kind: "pane", install: MAC_INSTALL },
};

/// The agents, in Now's order (now A, B), then pi's (states D; collapsed
/// under Q14, so Now never shows them). `lastLine` is the row's quote,
/// `title` the session's title capsule, `session` the pane's holder name on
/// its server (SCREENS keys; null for the background session), `where`
/// how its server reports it (WHERE), `pid` its holder's and `claudePid`
/// the claude under it.
export const AGENTS = [
  { id: "termhut-wait", server: "studio", project: "term.hut", agent: "claude", state: "waiting", branch: "main", ago: "2m",
    lastLine: "Allow edit to src/lib.rs?" },
  { id: "hutserver-wait", server: "box", project: "hut-server", agent: "claude", state: "waiting", branch: "fix/attach-resize", ago: "6m",
    lastLine: "Run cargo test -p hut-proto? (y/n)" },
  { id: "vtparse-work", server: "box", project: "vtparse", agent: "codex", state: "working", branch: "perf/table", ago: "12m",
    lastLine: "Rewriting Parser::advance as a table-driven state machine" },
  { id: "termhut-work", server: "studio", project: "term.hut", agent: "claude", state: "working", branch: "ios-now", ago: "now",
    lastLine: "Reading ui/src/mobileNav.js" },
  { id: "hutserver-ended", server: "box", project: "hut-server", agent: "claude", state: "ended", branch: "wake-reconnect", ago: "25m",
    endedAt: "9:27", lastLine: "Opened PR #212: wake holders on SSH reconnect" },
  { id: "vtparse-done", server: "box", project: "vtparse", agent: "claude", state: "done", branch: "main", ago: "1h",
    lastLine: "All 48 tests pass. Benchmarks in BENCH.md: 2.3× faster on the vttest corpus" },
  { id: "termhut-done", server: "studio", project: "term.hut", agent: "claude", state: "done", branch: "keyrow-dock", ago: "2h",
    lastLine: "Fixed: the key row no longer jumps when the keyboard docks" },
  { id: "sensors-wait", server: "pi", project: "sensors", agent: "claude", state: "waiting", branch: "mqtt-retry", ago: "25m",
    lastKnown: "9:12", lastLine: "Retry MQTT with backoff? (y/n)" },
  // Not in any mockup: the brief's error state needs one. On pi, so the
  // mockups' Now (pi collapsed, Q14) is unchanged.
  { id: "homelab-error", server: "pi", project: "homelab", agent: "claude", state: "error", branch: "main", ago: "40m",
    lastKnown: "9:12", lastLine: "API Error: the run stopped after 3 retries" },
].map((a, i) => {
  const where = WHERE[a.id];
  const session = where.kind === "background" ? null
    : `hut_${where.install ? `${where.install}_` : ""}sh_${a.id.replace(/-/g, "")}`;
  return { ...a, title: `${a.agent} · ${a.project}`, where, session, pid: 4100 + i, claudePid: 5100 + i };
});

/// Project A (Sessions) as drawn for term.hut: its own rows, which differ
/// from Now's (another moment of the same project).
export const PROJECT_SESSIONS = {
  project: "term.hut",
  agents: [
    { agent: "claude", state: "waiting", branch: "ios-now", lastLine: "Allow edit to mobileNav.js?", ago: "2m" },
    { agent: "claude", state: "working", branch: "ios-projects", lastLine: "Writing project.html", ago: "now" },
    { agent: "codex", state: "done", branch: "keyrow-dock", lastLine: "Fixed sticky Ctrl; tests pass", ago: "40m" },
  ],
  shells: [
    { name: "zsh ~/code/term.hut", cwd: "/Users/hutson/code/term.hut", state: "running", lastLine: "$ cargo watch -x test", ago: "14m" },
    { name: "zsh ui/src", cwd: "/Users/hutson/code/term.hut/ui/src", state: "prompt", ago: "1h" },
  ],
};

/// Project D: the branch sheet's worktrees and branches.
export const BRANCHES = {
  project: "term.hut",
  worktrees: [
    { branch: "ios-now", path: "~/code/term.hut", ahead: 2, behind: 1, current: true },
    { branch: "ios-projects", path: ".worktrees/ios-projects", note: "claude working" },
  ],
  branches: [
    { name: "main", upstream: "origin/main", when: "3h ago" },
    { name: "keyrow-dock", note: "merged", when: "2 days ago" },
  ],
};

/// Project C (Changes) for term.hut. Untracked is "U" (worktrees.rs v2_entry).
export const CHANGES = {
  project: "term.hut",
  branch: "ios-now",
  upstream: "origin/ios-now",
  ahead: 2,
  behind: 1,
  action: "Sync",
  actionNote: "Pull 1, then push 2",
  staged: [
    { status: "M", path: "ui/src/mobileNav.js", added: 24, deleted: 8 },
    { status: "A", path: "design/iphone/projects.html", added: 312, deleted: 0 },
  ],
  unstaged: [
    { status: "M", path: "ui/src/keyRow.js", added: 6, deleted: 3 },
    { status: "M", path: "ui/mobile.css", added: 41, deleted: 17 },
    { status: "D", path: "ui/src/mobileTabs.js", added: 0, deleted: 208 },
    { status: "U", path: "design/iphone/project.html", added: 0, deleted: 0 },
  ],
};

const KB = 1024;
const HOUR = 60;
const DAY = 24 * HOUR;
const dir = (name) => ({ name, isDir: true, size: null, ago: 0 });
// `ago` in minutes; `mark` the Files row's git letter (project B).
const file = (name, size = 2 * KB, ago = 3 * DAY, mark = null) => ({ name, isDir: false, size, ago, mark });

/// Project B (Files), and enough of every project to list and search: the
/// directory → its entries, folders first as hut_core sorts them.
export const FILES = {
  "/Users/hutson/code/term.hut": [dir("design"), dir("docs"), dir("src-tauri"), dir("ui"), file("PRODUCT.md", 6 * KB), file("README.md", 4 * KB)],
  "/Users/hutson/code/term.hut/ui": [dir("mobile"), dir("src"), dir("test"), file("index.html", 180 * KB, HOUR), file("mobile.css", 64 * KB, 30)],
  "/Users/hutson/code/term.hut/ui/src": [
    dir("themes"), dir("workers"),
    file("keyRow.js", 11 * KB, 40),
    file("mobileNav.js", 18 * KB, 2, "M"),
    file("mobileStore.js", 6 * KB, DAY + 2 * HOUR, "M"),
    file("mobileUi.js", 52 * KB, DAY + 3 * HOUR),
    file("mobileViewport.js", 4 * KB, 3 * DAY),
  ],
  "/Users/hutson/code/term.hut/ui/src/themes": [
    "catppuccin-frappe", "catppuccin-latte", "catppuccin-macchiato", "catppuccin-mocha", "default", "dracula", "everforest",
    "gruvbox", "kanagawa", "nord", "one-dark", "rose-pine", "solarized-light", "tokyo-night",
  ].map((n) => file(`${n}.json`, 3 * KB, 9 * DAY)),
  "/Users/hutson/code/term.hut/ui/src/workers": [file("grep.worker.js", 5 * KB), file("lsp.worker.js", 9 * KB), file("parse.worker.js", 7 * KB)],
  "/Users/hutson/code/hut-docs": [dir("pages"), file("README.md")],
  "/Users/hutson/code/dotfiles": [file(".zshrc"), file("README.md")],
  "/home/dev/code/hut-server": [dir("crates"), dir("src"), file("Cargo.toml"), file("README.md")],
  "/home/dev/code/hut-server/src": [dir("ssh"), file("main.rs")],
  "/home/dev/code/hut-server/src/ssh": [file("hostkey.rs", 9 * KB, DAY)],
  "/home/dev/code/vtparse": [file("BENCH.md", 3 * KB, HOUR), file("Cargo.toml"), file("README.md")],
  "/home/hutson/homelab": [file("README.md")],
  "/home/hutson/sensors": [file("README.md")],
};

/// Review A–D: what the done term.hut agent on keyrow-dock changed.
/// Line kinds: " " context, "-" removed, "+" added. A hunk without `lines`
/// was drawn folded (its lines aren't in the mockup).
export const REVIEW = {
  agent: "termhut-done",
  project: "term.hut",
  server: "studio",
  branch: "keyrow-dock",
  state: "done",
  ago: "18m ago",
  turns: 3,
  title: "The key row holds its place when the keyboard docks",
  summary: "iOS docks the keyboard in two steps, so the row now waits for the visual viewport's scroll before it moves. Added 6 tests; all 214 pass.",
  added: 89,
  deleted: 8,
  ahead: "3 ahead of main",
  uncommitted: "Nothing uncommitted.",
  files: [
    {
      status: "M", dir: "ui/src", name: "mobileTyping.js", turn: 2, added: 17, deleted: 3, commit: "a1f3c9e",
      hunks: [
        { oldStart: 12, newStart: 12, title: "imports", added: 7, deleted: 0, folded: 7 },
        { oldStart: 84, newStart: 91, title: "placeRow(kb)", added: 8, deleted: 2, lines: [
          [" ", "function placeRow(kb) {"],
          ["-", "  const h = window.innerHeight - kb.height;"],
          ["-", "  row.style.bottom = `${h}px`;"],
          ["+", "  // iOS docks the keyboard in two steps: the visual viewport resizes, then scrolls. Read both, so the row lands once."],
          ["+", "  const vv = window.visualViewport;"],
          ["+", "  const bottom = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);"],
          ["+", "  if (bottom === lastBottom) return;"],
          ["+", "  lastBottom = bottom;"],
          ["+", '  root.style.setProperty("--m-kb", `${bottom}px`);'],
          [" ", "  row.hidden = false;"],
          [" ", "}"],
        ] },
        { oldStart: 140, newStart: 154, title: "mountTyping(host)", added: 2, deleted: 1, lines: [
          [" ", "  const place = () => placeRow(kb);"],
          ["-", '  window.addEventListener("resize", place);'],
          ["+", '  window.visualViewport.addEventListener("resize", queue(place));'],
          ["+", '  window.visualViewport.addEventListener("scroll", queue(place));'],
          [" ", "  return () => {"],
        ] },
      ],
    },
    {
      status: "M", dir: "ui", name: "mobile.css", turn: 2, added: 7, deleted: 2, commit: "a1f3c9e",
      hunks: [
        { oldStart: 515, newStart: 515, title: ".m-kacc", added: 6, deleted: 1, lines: [
          [" ", "html.mobile body[data-mtyping][data-mshort] .m-kacc {"],
          ["-", "  bottom: calc(var(--m-kb) + 4px); gap: 4px; }"],
          ["+", "  bottom: calc(var(--m-kb, 0px) + 4px); gap: 4px;"],
          ["+", "  transition: bottom .25s cubic-bezier(.2, .8, .2, 1);"],
          ["+", "}"],
          ["+", "@media (prefers-reduced-motion: reduce) {"],
          ["+", "  html.mobile .m-kacc { transition: none; }"],
          ["+", "}"],
          [" ", ":is(html.mobile, html.ipad) .m-compose {"],
        ] },
        { oldStart: 523, newStart: 529, title: ".m-keyrow", added: 1, deleted: 1, lines: [
          [" ", ":is(html.mobile, html.ipad) .m-compose[hidden] { display: none; }"],
          ["-", ":is(html.mobile, html.ipad) .m-keyrow { display: flex; gap: 8px; height: 48px; }"],
          ["+", ":is(html.mobile, html.ipad) .m-keyrow { display: flex; gap: 8px; height: 48px; contain: layout; }"],
          [" ", ":is(html.mobile, html.ipad) .m-keys {"],
        ] },
      ],
    },
    { status: "M", dir: "ui/src", name: "mobileUi.js", turn: 1, added: 4, deleted: 2, commit: "a1f3c9e", hunks: [] },
    { status: "A", dir: "ui/test", name: "mobileTyping.test.js", turn: 3, added: 58, deleted: 0, commit: "7be20d4", newFile: true, hunks: [] },
    { status: "M", dir: "docs", name: "mobile.md", turn: 3, added: 3, deleted: 1, commit: "0c91e5a", hunks: [] },
  ],
  commits: [
    { subject: "fix(mobile): key row holds its place when the keyboard docks", hash: "a1f3c9e", files: 3, ago: "22m" },
    { subject: "test(mobile): dock and undock in two steps", hash: "7be20d4", files: 1, ago: "19m" },
    { subject: "docs(mobile): note the two-step dock", hash: "0c91e5a", files: 1, ago: "18m" },
  ],
  notMine: [
    { status: "M", dir: "ui/src", name: "keyRow.js", who: "you, in the editor", at: "09:40", added: 2, deleted: 2 },
  ],
};

/// A review file's path in its repo.
export const reviewPath = (f) => `${f.dir}/${f.name}`;

/// A review file as a unified diff (git diff's shape), from its drawn hunks.
export function unifiedDiff(f) {
  const path = reviewPath(f);
  const head = f.newFile
    ? `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n`
    : `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n`;
  const hunks = (f.hunks ?? []).filter((h) => h.lines).map((h) => {
    const old = h.lines.filter(([k]) => k !== "+").length;
    const neu = h.lines.filter(([k]) => k !== "-").length;
    return `@@ -${h.oldStart},${old} +${h.newStart},${neu} @@ ${h.title}\n` + h.lines.map(([k, t]) => k + t).join("\n") + "\n";
  });
  return head + hunks.join("");
}

const RULE = "─".repeat(62);

/// Session A (claude in term.hut on studio, waiting on an edit) and states F
/// (the ended hut-server session), the transcripts those mockups draw, for
/// the suites that paint a session's terminal. Their words differ from Now's
/// rows for the same agents (Now wins for the agents), so a pane's captured
/// screen is screenOf's, not these.
export const SCREENS = {
  hut_sh_termhutwait: [
    "> the attach resize race: when the phone and",
    "  the mac attach at once, the holder ends up",
    "  at the wrong size. fix it in hut-server",
    "",
    "⏺ I'll look at how attach applies the size",
    "  claim.",
    "",
    "⏺ Read(crates/hut-server/src/attach.rs)",
    "  ⎿  Read 214 lines",
    "",
    '⏺ Search(pattern: "fn resize", path: "crates")',
    "  ⎿  Found 3 files",
    "",
    "⏺ The holder resizes before it records the",
    "  claim, so a second client's claim can land",
    "  between the two and win. I'll record the",
    "  claim first and resize only if it's still",
    "  the latest.",
    "",
    RULE,
    " Edit file",
    " crates/hut-server/src/attach.rs",
    "   88   let size = req.size;",
    "   89 - holder.resize(size)?;",
    "   89 + let seq = holder.claim(client, size);",
    "   90 + if holder.latest_claim() == seq {",
    "   91 +     holder.resize(size)?;",
    "   92 + }",
    "   93   Ok(Attached { pane, size })",
    "",
    " Do you want to make this edit to attach.rs?",
    " ❯ 1. Yes",
    "   2. Yes, allow all edits during this session (shift+tab)",
    "   3. No, and tell Claude what to do differently (esc)",
  ].join("\n"),
  hut_mac0001_sh_hutserverended: [
    "> the attach resize race: when the phone and",
    "  the mac attach at once, the holder ends up",
    "  at the wrong size. fix it in hut-server",
    "",
    "⏺ The holder resizes before it records the",
    "  claim, so a second client's claim can land",
    "  between the two and win. I'll record the",
    "  claim first and resize only if it's still",
    "  the latest.",
    "",
    "⏺ Update(crates/hut-server/src/attach.rs)",
    "  ⎿  Updated attach.rs with 4 additions and 1 removal",
    "",
    "⏺ Bash(cargo test -p hut-server)",
    "  ⎿  test result: ok. 41 passed; 0 failed",
    "",
    "⏺ Bash(gh pr create --fill)",
    "  ⎿  Created pull request #212",
    "",
    "⏺ Done. The holder now records each size",
    "  claim before resizing and drops stale ones,",
    "  so the last device to type wins, as the",
    "  size policy says. Three new tests cover the",
    "  race. PR #212 is open for review.",
    "",
    RULE,
    "> /exit",
    RULE,
    "Total cost: $1.84",
    "Total duration (API): 6m 12s",
    "Total code changes: +61 −9 lines",
    "──────────── ended 9:27 · exit 0 ────────────",
  ].join("\n"),
};

/// The permission dialog a waiting pane is at, where the mockups name it
/// (now A: term.hut's claude asking to edit src/lib.rs); others get the
/// plain one.
const DIALOGS = {
  "termhut-wait": [" Edit file", " src/lib.rs", "   12 - pub mod attach;", "   12 + pub mod attach;", "   13 + pub mod claim;", "",
    " Do you want to make this edit to lib.rs?"],
};

/// An agent pane's screen as pane_capture_remote reads it, its last message
/// Now's quote (agentSessions.readScreen's lastLine), then what its state
/// shows: a permission dialog for waiting, the spinner for working, an API
/// error for error, the prompt for done, and for the ended pane (states F)
/// the exit Claude Code prints, left on screen by remain-on-exit.
export function screenOf(a) {
  const said = `⏺ ${a.lastLine}`;
  switch (a.state) {
    case "waiting":
      return [said, "", RULE, ...(DIALOGS[a.id] ?? [" Do you want to proceed?"]), " ❯ 1. Yes",
        "   2. No, and tell Claude what to do differently (esc)"].join("\n");
    case "working":
      return [said, "", "✶ Working… (esc to interrupt)"].join("\n");
    case "ended":
      return [said, "", RULE, "> /exit", RULE, "Total cost: $1.84", "Total duration (API): 6m 12s",
        "Total code changes: +61 −9 lines"].join("\n");
    case "error":
      return [said, "", "> "].join("\n");
    default:
      return [said, "", "> "].join("\n");
  }
}

const under = (p, root) => p === root || p.startsWith(`${root}/`);

/// The world, with its server states overridable (`states: { pi: "connected" }`
/// for projects A, `{ box: "connecting" }` for projects C), and `nowMs` for
/// the agents' times (default: the moment each answer is made).
export function iphoneWorld({ states = {}, nowMs = null } = {}) {
  const servers = SERVERS.map((s) => ({ ...s, state: states[s.name] ?? s.state }));
  const now = () => nowMs ?? Date.now();
  const key = (c) => (c ? `${c.user ?? ""}@${c.host}:${c.port ?? 0}` : "");
  const serverOf = (conn) => servers.find((s) => key(s.conn) === key(conn)) ?? null;
  const up = (s) => s?.state === "connected";
  const projectAt = (path, conn) => {
    const s = serverOf(conn);
    return PROJECTS.filter((p) => p.server === s?.name && under(String(path ?? ""), p.path)).sort((a, b) => b.path.length - a.path.length)[0] ?? null;
  };
  const projectByName = (name) => PROJECTS.find((p) => p.name === name);
  const unreachable = (s) => `${s.error?.detail ?? `${s.conn.host}: unreachable`}`;

  const anchors = [...PROJECTS]
    .sort((a, b) => SERVERS.findIndex((s) => s.name === a.server) - SERVERS.findIndex((s) => s.name === b.server))
    .map((p) => ({ id: p.id, path: p.path, connection: connOf(p.server), lastUsed: p.lastUsed }));

  const snapshot = (p) => {
    if (p.name === CHANGES.project) {
      const entry = (f, side) => ({
        path: f.path, status: f.status,
        index: side === "staged" ? f.status : "",
        work: side === "unstaged" ? f.status : "",
        conflicted: false, orig: null,
      });
      const all = [...CHANGES.staged.map((f) => entry(f, "staged")), ...CHANGES.unstaged.map((f) => entry(f, "unstaged"))];
      return {
        branch: CHANGES.branch, upstream: CHANGES.upstream, ahead: CHANGES.ahead, behind: CHANGES.behind,
        detached: false, dirty: true, op: null, error: null, entries: all,
        stats: { files: [...CHANGES.staged, ...CHANGES.unstaged].map((f) => ({ path: f.path, added: f.added, deleted: f.deleted })), untracked_total: 1, untracked_capped: false },
      };
    }
    return {
      branch: p.branch, upstream: p.upstream, ahead: p.ahead, behind: p.behind,
      detached: false, dirty: false, op: null, error: null, entries: [], stats: { files: [] },
    };
  };

  const list = (path) => {
    const rows = FILES[String(path ?? "").replace(/\/+$/, "")];
    if (!rows) throw `No such file or directory (os error 2): ${path}`;
    const secs = now() / 1000;
    const entries = rows.map((e) => ({ name: e.name, isDir: e.isDir, size: e.size, mtime: Math.floor(secs - e.ago * 60) }));
    return { entries, capped: false, total: entries.length };
  };
  const filesUnder = (root) => {
    const out = [];
    const walk = (d) => {
      for (const e of FILES[d] ?? []) {
        const p = `${d}/${e.name}`;
        if (e.isDir) walk(p);
        else out.push(p.slice(root.length + 1));
      }
    };
    walk(root);
    return out;
  };

  const onServer = (s) => AGENTS.filter((a) => a.server === s.name);
  /// The project column a pane's listing carries: its folder, as the
  /// spawning app names it (shellKeys.js projectSession).
  const projectCol = (p) => p.path.replace(/\/+$/, "").split("/").pop().replace(/[^A-Za-z0-9_-]+/g, "-");
  /// A pane's listing line (panes.rs list_line; a legacy pane's from
  /// legacy_tmux.rs LIST_FORMAT): `@id  name  project  dead  command  cwd`.
  const listLine = (a) => {
    const p = projectByName(a.project);
    const legacy = a.where.kind === "legacy";
    return [legacy ? `@${a.pid - 4090}` : `@h${a.pid}`, a.session, projectCol(p), legacy ? "1" : "0", a.agent, p.path].join("\t");
  };
  /// A plain shell beside the agents (project A's), which is no agent's.
  const SHELL = { name: "hut_sh_termhutzsh", line: "@h4099\thut_sh_termhutzsh\tterm-hut\t0\tzsh\t/Users/hutson/code/term.hut" };
  /// The Claude session behind a claude agent, as hut_core::claude_state
  /// serializes ClaudeSession. Waiting, it says what for; busy, its call in
  /// flight; a background job, its own line for what it needs.
  const claudeSession = (a) => {
    const p = projectByName(a.project);
    const bg = a.where.kind === "background";
    const status = { waiting: "waiting", working: "busy" }[a.state] ?? "idle";
    const at = now() - agoMinutes(a.ago) * 60_000;
    return {
      pid: a.claudePid, sessionId: `${a.id}-session`, name: bg ? a.project : null, kind: bg ? "bg" : "interactive",
      status, cwd: p.path, updatedAt: at, startedAt: at - 30 * 60_000,
      jobId: bg ? `job-${a.id}` : null, jobState: bg ? (status === "busy" ? "working" : status) : null,
      jobDetail: bg && status === "busy" ? a.lastLine : null,
      repo: p.path, worktree: null, branch: a.branch, workflows: [],
      waitingFor: status === "waiting" ? (bg ? "input needed" : "permission prompt") : null,
      jobNeeds: bg && status === "waiting" ? a.lastLine : null,
      shells: [],
      pending: status === "busy" && a.agent === "claude" && /^Reading /.test(a.lastLine)
        ? { tool: "Read", target: a.lastLine.replace(/^Reading /, ""), question: null, options: [], more: 0 }
        : null,
    };
  };
  /// The claude agents Claude Code's files know of: every live claude pane's
  /// session and the background ones (an exited pane's claude is gone).
  const claudeAgents = (s) => onServer(s).filter((a) => a.agent === "claude" && a.where.kind !== "legacy");

  const handlers = () => ({
    anchors_load: () => ({
      rev: 1, anchors, activeAnchorId: null, servers: servers.map((s) => s.conn), location: null,
      serverNames: Object.fromEntries(servers.map((s) => [key(s.conn), s.name])),
    }),
    remote_state: ({ conn }) => {
      const s = serverOf(conn);
      if (!s) return null;
      return s.state === "disconnected" ? { state: "disconnected", error: s.error ?? null } : { state: s.state };
    },
    host_facts: ({ conn }) => ({ os: serverOf(conn)?.os ?? "Linux", distro: "", shell: "/bin/zsh" }),
    // No detached (`th agent run`) agents on any server.
    agents_list: ({ conn }) => {
      const s = serverOf(conn);
      if (!s) return [];
      if (!up(s)) throw unreachable(s);
      return [];
    },
    // Every holder on the server, whoever started it (remote::holders
    // list_remote: the raw lines).
    pane_list_remote: ({ conn }) => {
      const s = serverOf(conn);
      if (!s) return "";
      if (!up(s)) throw unreachable(s);
      const lines = onServer(s).filter((a) => a.session).map(listLine);
      if (s.name === "studio") lines.push(SHELL.line);
      return lines.join("\n") + "\n";
    },
    pane_capture_remote: ({ conn, session }) => {
      const s = serverOf(conn);
      if (s && !up(s)) throw unreachable(s);
      const a = AGENTS.find((x) => x.session === session && x.server === s?.name);
      if (a) return screenOf(a);
      if (session === SHELL.name && s?.name === "studio") return "~/code/term.hut ❯ ";
      throw `${session} has no holder on ${conn?.host}`;
    },
    // The server's Claude Code, read by its hut-server (hut_core::claude_state):
    // `panePids` are the holders' pids the app asks about.
    claude_state: ({ conn, panePids = [] }) => {
      const s = serverOf(conn);
      if (!s) throw "claude_state: this machine has no Claude here";
      if (!up(s)) throw unreachable(s);
      const agents = claudeAgents(s);
      return {
        sessions: agents.map(claudeSession),
        panes: agents
          .filter((a) => a.where.kind === "pane" && panePids.includes(a.pid))
          .map((a) => ({ panePid: a.pid, pid: a.claudePid, sessionPid: a.claudePid, client: false })),
      };
    },
    git_status: ({ path, conn }) => {
      const p = projectAt(path, conn);
      return p ? { branch: p.branch, dirty: p.name === CHANGES.project, op: null } : null;
    },
    git_status_watch: ({ root, conn }) => {
      const p = projectAt(root, conn);
      return p ? snapshot(p) : null;
    },
    git_branches: ({ path, root, conn }) => {
      const p = projectAt(path ?? root, conn) ?? projectByName(BRANCHES.project);
      const names = p.name === BRANCHES.project
        ? [...BRANCHES.worktrees.map((w) => w.branch), ...BRANCHES.branches.map((b) => b.name)]
        : [p.branch];
      return { local: [...new Set(names)].map((name) => (name === p.branch ? { name, current: true } : { name })), remote: [] };
    },
    git_file_diff: ({ file }) => {
      const f = REVIEW.files.find((x) => reviewPath(x) === file);
      return f ? unifiedDiff(f) : "";
    },
    fs_list: ({ path, conn }) => {
      const s = serverOf(conn);
      if (s && !up(s)) throw unreachable(s);
      return list(path);
    },
    fs_search: ({ root, query, conn }) => {
      const p = projectAt(root, conn);
      const q = String(query ?? "").toLowerCase();
      return p ? filesUnder(p.path).filter((f) => f.toLowerCase().includes(q)) : [];
    },
    fs_read_text: ({ path, withHash }) => {
      const p = PROJECTS.find((x) => under(String(path ?? ""), x.path));
      if (!p) throw `No such file or directory (os error 2): ${path}`;
      const rel = String(path).slice(p.path.length + 1);
      const text = rel === "README.md" ? `# ${p.name}\n\nOn ${p.server}, branch ${p.branch}.\n` : `// ${rel}\n`;
      return withHash ? { text, hash: `h-${rel}` } : text;
    },
  });

  return { servers, projects: PROJECTS, agents: AGENTS, anchors, handlers, serverOf, projectAt, snapshot, screenOf };
}

/// Script a fake backend (harness.js `on(cmd, fn)`) with the world's answers.
export function installWorld(backend, opts = {}) {
  const w = iphoneWorld(opts);
  for (const [cmd, fn] of Object.entries(w.handlers())) backend.on(cmd, fn);
  return w;
}
