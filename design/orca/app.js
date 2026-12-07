/* The Orca mockup's behaviour: one state object, render() redraws from it.
 * Screens are hash routes (ROUTES below); everything is made up and stays in the page. */

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const h = (html) => { const t = document.createElement("template"); t.innerHTML = html.trim(); return t.content.firstElementChild; };
const ORCA = (what) => `<span class="otag" title="New, from Orca: ${esc(what)}">Orca</span>`;

/* ---------- more icons (Tabler, outline) ---------- */
const tb = (d, w = 2) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
Object.assign(I, {
  // Spaces' mark: three stacked rounded rectangles, offset (a space, then another)
  spaces: tb('<rect x="3" y="4" width="14" height="6" rx="2"/><rect x="7" y="14" width="14" height="6" rx="2"/><path d="M10 10v4"/>'),
  issue: tb('<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="1" fill="currentColor"/>'),
  issueDone: tb('<circle cx="12" cy="12" r="9"/><path d="M9 12l2 2l4 -4"/>'),
  pr: tb('<circle cx="6" cy="18" r="2"/><circle cx="6" cy="6" r="2"/><circle cx="18" cy="18" r="2"/><path d="M6 8v8"/><path d="M11 6h5a2 2 0 0 1 2 2v8"/><path d="M14 9l-3 -3l3 -3"/>'),
  merged: tb('<circle cx="7" cy="18" r="2"/><circle cx="7" cy="6" r="2"/><circle cx="17" cy="12" r="2"/><path d="M7 8v8"/><path d="M7 8a4 4 0 0 0 4 4h4"/>'),
  play: tb('<path d="M7 4v16l13 -8z"/>'),
  bell: tb('<path d="M10 5a2 2 0 1 1 4 0a7 7 0 0 1 4 6v3a4 4 0 0 0 2 3h-16a4 4 0 0 0 2 -3v-3a7 7 0 0 1 4 -6"/><path d="M9 17v1a3 3 0 0 0 6 0v-1"/>'),
  gauge: tb('<circle cx="12" cy="12" r="9"/><path d="M13.41 10.59l2.59 -2.59"/><circle cx="12" cy="12" r="2"/><path d="M7 12a5 5 0 0 1 5 -5"/>'),
  globe: tb('<circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8M3.6 15h16.8M11.5 3a17 17 0 0 0 0 18M12.5 3a17 17 0 0 1 0 18"/>'),
  target: tb('<circle cx="12" cy="12" r="1"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="9"/>'),
  reload: tb('<path d="M20 11a8.1 8.1 0 0 0 -15.5 -2m-.5 -4v4h4"/><path d="M4 13a8.1 8.1 0 0 0 15.5 2m.5 4v-4h-4"/>'),
  flag: tb('<path d="M5 5a5 5 0 0 1 7 0a5 5 0 0 0 7 0v9a5 5 0 0 1 -7 0a5 5 0 0 0 -7 0v-9z"/><path d="M5 21v-7"/>'),
  clock: tb('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 3"/>'),
  phone: tb('<rect x="6" y="3" width="12" height="18" rx="2"/><path d="M11 4h2M12 17v.01"/>'),
  term: tb('<path d="M5 7l5 5l-5 5"/><path d="M12 19l7 0"/>'),
  diff: tb('<path d="M12 3v14M5 10h14M5 21h14"/>'),
  fan: tb('<path d="M12 3v6"/><path d="M12 9l-6 6v6M12 9l6 6v6M12 9v12"/>'),
  ext: tb('<path d="M12 6h-6a2 2 0 0 0 -2 2v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2 -2v-6"/><path d="M11 13l9 -9M15 4h5v5"/>'),
  moon: tb('<path d="M12 3c.132 0 .263 0 .393 0a7.5 7.5 0 0 0 7.92 12.446a9 9 0 1 1 -8.313 -12.454z"/>'),
  send: tb('<path d="M10 14l11 -11"/><path d="M21 3l-6.5 18a.55 .55 0 0 1 -1 0l-3.5 -7l-7 -3.5a.55 .55 0 0 1 0 -1l18 -6.5"/>'),
  user: tb('<circle cx="12" cy="7" r="4"/><path d="M6 21v-2a4 4 0 0 1 4 -4h4a4 4 0 0 1 4 4v2"/>'),
  codex: tb('<path d="M12 3l7.794 4.5v9L12 21l-7.794 -4.5v-9z"/><path d="M12 8v8M8.5 10l7 4M15.5 10l-7 4"/>', 1.6),
});
const agentMark = (a) => a === "codex" ? `<span style="color:var(--codex);display:inline-flex;width:13px;height:13px">${I.codex}</span>`
  : a ? `<span style="color:var(--claude,#d97757);display:inline-flex;width:15px;height:10px">${I.claude}</span>` : "";

/* ---------- the world ---------- */
const NOW = Date.now();
const REPOS = [
  { id: "term.hut", host: "This Mac", path: "~/code/term.hut", sp: "HutsonLabs/term.hut" },
  { id: "spaces", host: "m4mini", path: "~/code/spaces", sp: "HutsonLabs/spaces" },
];
const WT = [
  { id: "main", repo: "term.hut", name: "main", branch: "main", state: "idle", agent: null, add: 0, del: 0 },
  { id: "ssh", repo: "term.hut", name: "Reconnect keeps the tmux pane", branch: "hut/212-ssh-drop", state: "working", agent: "claude", add: 142, del: 38, issue: 212, pr: 88, ci: "run", turn: "Editing src-tauri/src/reconnect.rs" },
  { id: "r1", repo: "term.hut", race: 219, name: "Group sessions by host · A", branch: "hut/219-sessions-host-a", state: "done", agent: "claude", add: 211, del: 44, issue: 219, tests: "48/48", time: "6m 12s", cost: "41k tok", files: 6 },
  { id: "r2", repo: "term.hut", race: 219, name: "Group sessions by host · B", branch: "hut/219-sessions-host-b", state: "working", agent: "codex", add: 96, del: 12, issue: 219, tests: "—", time: "7m 40s", cost: "28k tok", files: 3, turn: "Running bun test ui/test" },
  { id: "r3", repo: "term.hut", race: 219, name: "Group sessions by host · C", branch: "hut/219-sessions-host-c", state: "waiting", agent: "claude", mode: "plan", add: 0, del: 0, issue: 219, tests: "—", time: "2m 03s", cost: "9k tok", files: 0, unread: true },
  { id: "hero", repo: "term.hut", name: "Landing hero spacing", branch: "hut/231-landing-hero", state: "waiting", agent: "claude", add: 18, del: 9, issue: 231, unread: true },
  { id: "sp1", repo: "spaces", host: "m4mini", name: "Runner label matching", branch: "hut/77-runner-labels", state: "working", agent: "claude", add: 64, del: 20, issue: 77, turn: "Reading crates/actions/src/labels.rs", ci: "ok" },
  { id: "sp2", repo: "spaces", host: "m4mini", name: "Wiki search ranking", branch: "hut/81-wiki-search", state: "idle", ended: true, agent: "claude", add: 31, del: 2, issue: 81 },
];
const ISSUES = {
  "term.hut": [
    { n: 231, t: "Landing hero spacing is off on narrow windows", labels: [["ui", "var(--ctp-blue)"], ["design", "var(--ctp-pink)"]], by: "hutson", age: "2h", wt: "hero", cm: 1 },
    { n: 230, t: "Inbox for agents that need attention", labels: [["feature", "var(--green)"]], by: "hutson", age: "1d", ms: "26.11", cm: 3 },
    { n: 227, t: "iPad key row overlaps the editor on rotate", labels: [["bug", "var(--red)"], ["ios", "var(--ctp-peach)"]], by: "hutson", age: "2d", cm: 0 },
    { n: 224, t: "Release notes drafted from CHANGELOG.md", labels: [["chore", "var(--ctp-overlay2)"]], by: "hutson", age: "3d", ms: "26.11", cm: 0 },
    { n: 219, t: "Sessions sidebar: group by host", labels: [["feature", "var(--green)"], ["sidebar", "var(--ctp-teal)"]], by: "hutson", age: "4d", ms: "26.11", race: true, cm: 2 },
    { n: 212, t: "An SSH drop loses the tmux pane until reopen", labels: [["bug", "var(--red)"], ["remote", "var(--ctp-mauve)"]], by: "hutson", age: "5d", wt: "ssh", pr: 88, cm: 4 },
    { n: 205, t: "Gogh themes: derive the selection colour", labels: [["ui", "var(--ctp-blue)"]], by: "hutson", age: "9d", closed: true, cm: 2 },
  ],
  spaces: [
    { n: 81, t: "Wiki search: rank title matches first", labels: [["wiki", "var(--ctp-teal)"]], by: "hutson", age: "1d", wt: "sp2", cm: 0 },
    { n: 77, t: "Runner labels: linux-arm64 jobs land on amd64", labels: [["actions", "var(--ctp-yellow)"], ["bug", "var(--red)"]], by: "hutson", age: "2d", wt: "sp1", cm: 1 },
  ],
};
const PULLS = {
  "term.hut": [
    { n: 88, t: "fix(remote): reattach the tmux pane after an SSH drop", head: "hut/212-ssh-drop", state: "open", ci: "run", age: "40m", issue: 212, wt: "ssh", review: "requested" },
    { n: 86, t: "feat(sidebar): Sessions — one card per shell running an agent", head: "hut/sessions", state: "merged", ci: "ok", age: "2d" },
    { n: 84, t: "docs(mockups): trace with a Comments page", head: "hut/trace", state: "closed", ci: "ok", age: "3d" },
  ],
  spaces: [{ n: 41, t: "fix(actions): match runner labels exactly", head: "hut/77-runner-labels", state: "open", ci: "ok", age: "3h", issue: 77, wt: "sp1" }],
};
const RUNS = [
  { id: 1290, t: "ci · !88 fix(remote): reattach the tmux pane", wf: "ci.yml", ci: "run", age: "running 4m", jobs: [["macos-arm64", "m4mini", "ok", "2m 51s"], ["linux-amd64", "dev", "run", "3m 58s"], ["linux-arm64", "m4mini-linux", "queued", "—"]] },
  { id: 1288, t: "nightly · 26.10.42-nightly", wf: "nightly.yml", ci: "ok", age: "6h ago", jobs: [["macos-arm64", "m4mini", "ok", "14m 2s"], ["linux-amd64", "dev", "ok", "9m 40s"], ["linux-arm64", "m4mini-linux", "ok", "11m 3s"], ["publish", "dev", "ok", "1m 12s"]] },
  { id: 1281, t: "release · 26.10.41", wf: "release.yml", ci: "ok", age: "1d ago", jobs: [["macos-arm64", "m4mini", "ok", "15m 30s"], ["publish", "dev", "ok", "1m 4s"]] },
  { id: 1279, t: "ci · main 9a83d06", wf: "ci.yml", ci: "bad", age: "1d ago", jobs: [["macos-arm64", "m4mini", "ok", "2m 40s"], ["linux-amd64", "dev", "bad", "1m 12s"]] },
];
const INBOX = [
  { id: "n1", wt: "r3", st: "waiting", t: "Plan ready for approval", s: "Group sessions by host · C — plan mode", when: "1m", read: false, go: "r3" },
  { id: "n2", wt: "hero", st: "waiting", t: "Asks: which breakpoint?", s: "Landing hero spacing — 3 options", when: "4m", read: false, go: "hero" },
  { id: "n3", wt: "r1", st: "done", t: "Finished · 48/48 tests pass", s: "Group sessions by host · A", when: "9m", read: false, go: "r1" },
  { id: "n4", st: "sp", t: "CI running on !88", s: "Spaces · linux-arm64 queued on m4mini-linux", when: "12m", read: true, go: "pr88" },
  { id: "n5", wt: "sp1", st: "working", t: "Turn 6 started", s: "Runner label matching · m4mini", when: "20m", read: true, go: "sp1" },
];
const TREE = ["docs/", ["mockups/", ["orca/", ["index.html", "app.js"], "serve.ts"], "plans/", ["remote-server.md"]],
  "src-tauri/", ["src/", ["main.rs", "pty.rs", "reconnect.rs", "sessions.rs"], "Cargo.toml"],
  "ui/", ["src/", ["agentSessions.js", "spacesLink.js", "titlebar.js"], "index.html"], "PRODUCT.md", "README.md"];

/* ---------- state ---------- */
const S = {
  view: "sessions", spTab: "issues", spRepo: "term.hut", sel: "ssh",
  tabs: {}, active: {}, open: { "term.hut": true, spaces: true }, notes: [], design: false, pick: null,
  prompt: {}, acct: "personal", tags: true, guide: false, mobileAns: null, merged: false,
};
const wt = (id) => WT.find((w) => w.id === id);
const repoOf = (w) => REPOS.find((r) => r.id === w.repo);
const issue = (repo, n) => ISSUES[repo]?.find((i) => i.n === n);
const pull = (repo, n) => PULLS[repo]?.find((p) => p.n === n);
function tabsOf(id) {
  if (!S.tabs[id]) {
    const w = wt(id);
    S.tabs[id] = w.agent ? [{ id: "agent", kind: "agent", title: w.name }] : [{ id: "shell", kind: "shell", title: "zsh" }];
    S.active[id] = S.tabs[id][0].id;
  }
  return S.tabs[id];
}
function openTab(id, tab, wtId = S.sel) {
  const tabs = tabsOf(wtId);
  if (!tabs.find((t) => t.id === id)) tabs.push({ id, ...tab });
  S.active[wtId] = id;
}
function select(id) { S.sel = id; const w = wt(id); if (w.unread) w.unread = false; INBOX.filter((n) => n.wt === id).forEach((n) => (n.read = true)); }

/* ---------- title bar + lead ---------- */
function renderLead() {
  $("#sb-lead").innerHTML = `
    <button id="files-toggle" title="Hide sidebar (⌘B)" data-act="sb">${I.files.replace('class="icon', 'style="display:none" class="icon')}<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6a2 2 0 0 1 2 -2h12a2 2 0 0 1 2 2v12a2 2 0 0 1 -2 2h-12a2 2 0 0 1 -2 -2z"/><path d="M9 4v16"/><path d="M5.5 8h1.5M5.5 11h1.5"/></svg></button><button id="palette-btn" title="Quick open (⌘K)" data-act="palette"><svg viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 10a7 7 0 1 0 14 0a7 7 0 1 0-14 0m18 11l-6-6"/></svg></button><button id="settings-btn" title="Automations (⌘,)" data-act="automations"><svg viewBox="0 0 24 24"><g fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2"><path d="M19.875 6.27A2.23 2.23 0 0 1 21 8.218v7.284c0 .809-.443 1.555-1.158 1.948l-6.75 4.27a2.27 2.27 0 0 1-2.184 0l-6.75-4.27A2.23 2.23 0 0 1 3 15.502V8.217c0-.809.443-1.554 1.158-1.947l6.75-3.98a2.33 2.33 0 0 1 2.25 0l6.75 3.98z"/><path d="M9 12a3 3 0 1 0 6 0a3 3 0 1 0-6 0"/></g></svg></button>`;
}
function renderTitle() {
  const w = wt(S.sel), r = repoOf(w), host = w.host || r.host;
  const local = host === "This Mac";
  $("#session-status").innerHTML = `
    <button class="crumb" id="status-server" title="${esc(host)}">${local ? `<span class="loc-mark">${I.laptop}</span>` : `<span class="srv-mark" data-tone="ok">${I.server}<span class="srv-badge"></span></span>`}<span>${esc(host)}</span></button>
    <span class="crumb-sep">›</span>
    <button class="crumb" id="status-path">${I.folderCrumb}<span id="status-path-text">${esc(r.id)}</span></button>
    <span class="crumb-sep">›</span>
    <button class="crumb" id="status-git" style="display:flex">${I.branchCrumb}<span id="status-branch">${esc(w.branch)}</span>${w.add || w.del ? `<span id="status-diff"><span class="dadd">+${w.add}</span><span class="ddel">−${w.del}</span></span>` : ""}</button>
    ${w.issue ? `<span class="crumb-sep">›</span><button class="crumb" data-act="issue" data-n="${w.issue}" data-repo="${r.id}" title="Open the Spaces issue"><span style="color:var(--spaces);display:inline-flex;width:13px">${I.spaces}</span><span>#${w.issue}</span>${ORCA("worktree linked to its issue")}</button>` : ""}`;
  const unread = INBOX.filter((n) => !n.read).length;
  const pct = S.acct === "personal" ? 62 : 23;
  $("#tb-right").innerHTML = `
    <button id="usage-btn" data-act="usage" title="Usage and accounts">${agentMark("claude")}<span class="meter"><i class="${pct > 75 ? "hot" : pct > 55 ? "warn" : ""}" style="width:${pct}%"></i></span><span style="font:11px var(--font-mono)">${pct}% · 1h 48m</span>${ORCA("usage & rate-limit tracking")}</button>
    <button id="inbox-btn" class="bell" data-act="inbox" title="Inbox (⌘I)">${I.bell}${unread ? `<span class="bn">${unread}</span>` : ""}</button>`;
}

/* ---------- sidebar ---------- */
function renderSidebar() {
  const sb = $("#sidebar");
  sb.dataset.view = S.view;
  const waiting = WT.filter((w) => w.state === "waiting").length;
  const openIssues = ISSUES[S.spRepo].filter((i) => !i.closed).length;
  sb.innerHTML = `<div id="sb-top"></div>
  <div id="tree-toolbar"><div id="tree-tabs" class="four">
    <button id="files-view" class="${S.view === "files" ? "active" : ""}" data-view="files" title="Files">${I.files}<span class="seg-label">Files</span></button>
    <button id="git-toggle" class="${S.view === "git" ? "active" : ""}" data-view="git" title="Git">${I.git}<span class="seg-label">Git</span><span class="seg-count">${changes().length}</span></button>
    <button id="sessions-view" class="${S.view === "sessions" ? "active" : ""}" data-view="sessions" title="Sessions — worktrees and their agents">${I.sessions}<span class="seg-label">Sessions</span>${waiting ? `<span class="seg-count ask">${waiting}</span>` : ""}</button>
    <button id="spaces-view" class="${S.view === "spaces" ? "active" : ""}" data-view="spaces" title="Spaces — issues, pull requests, Actions">${I.spaces}<span class="seg-label">Spaces</span><span class="seg-count sp">${openIssues}</span></button>
  </div></div>
  <div class="sb-body" id="sb-body"></div>
  <div id="sb-foot"><label id="tree-filter">${I.filter}<input placeholder="${S.view === "spaces" ? "Filter issues, is:open label:bug" : "Filter"}" id="sb-filter"></label>
    <button title="New worktree from a task (⌘⇧N)" data-act="fanout">${I.plus16}</button><button title="Options" data-act="sbmore">${I.dots16}</button></div>`;
  const body = $("#sb-body");
  if (S.view === "sessions") body.innerHTML = sessionsView();
  else if (S.view === "spaces") body.innerHTML = spacesView();
  else if (S.view === "files") body.innerHTML = filesView();
  else body.innerHTML = gitView();
}

function card(w) {
  const r = repoOf(w);
  const iss = w.issue ? issue(w.repo, w.issue) : null;
  const pr = w.pr ? pull(w.repo, w.pr) : null;
  const st = { working: "working", waiting: w.mode === "plan" ? "plan ready" : "needs you", done: "done", idle: "idle", sleep: "hibernated", error: "error" }[w.state];
  return `<div class="wt ${w.id === S.sel ? "sel" : ""} ${w.state} ${w.unread ? "unread" : ""}" data-wt="${w.id}" draggable="false">
    <div class="l1"><span class="ab ${w.state}"></span><span class="nm">${esc(w.name)}</span>${w.unread ? '<span class="udot" title="Unread"></span>' : ""}${w.agent ? agentMark(w.agent) : ""}<button class="more" data-act="wtmenu" data-wt="${w.id}" style="opacity:.0;border:0;background:none;color:var(--ctp-overlay2);cursor:pointer;padding:0 2px">${I.more}</button></div>
    <div class="l2"><span class="br">${esc(w.branch)}</span><span class="sp"></span>${w.add || w.del ? `<span class="add">+${w.add}</span><span class="del">−${w.del}</span>` : ""}</div>
    ${w.state !== "idle" ? `<div class="l2" style="font-family:var(--font-ui)"><span class="chip ${w.state}">${st}</span>${w.turn && w.state === "working" ? `<span class="br">${esc(w.turn)}</span>` : ""}</div>` : ""}
    ${iss || pr ? `<div class="l3">${iss ? `<span class="ref" data-act="issue" data-repo="${r.id}" data-n="${iss.n}" title="${esc(iss.t)}">${I.issue}#${iss.n}</span>` : ""}${pr ? `<span class="ref" data-act="pr" data-repo="${r.id}" data-n="${pr.n}">${I.pr}!${pr.n}<span class="ci ${pr.ci}"></span></span>` : ""}</div>` : ""}
  </div>`;
}
function sessionsView() {
  return REPOS.map((r) => {
    const list = WT.filter((w) => w.repo === r.id);
    const races = [...new Set(list.filter((w) => w.race).map((w) => w.race))];
    const solo = list.filter((w) => !w.race);
    const raceHtml = races.map((n) => {
      const ws = list.filter((w) => w.race === n);
      return `<div class="race"><div class="rh">${I.fan.replace("<svg", '<svg style="width:12px;height:12px"')}<span>#${n} · ${ws.length} agents racing</span>${ORCA("parallel worktrees: one prompt, up to five agents")}<span class="sp"></span><button data-act="compare" data-race="${n}">Compare</button></div>${ws.map(card).join("")}</div>`;
    }).join("");
    return `<div class="grp ${S.open[r.id] ? "open" : ""}" data-grp="${r.id}"><span class="chev">${I.chev}</span><span>${esc(r.id)}</span><span class="host">${esc(r.host)}</span><span class="n">${list.length}</span><button class="plus" data-act="fanout" data-repo="${r.id}" title="New worktree">${I.plus16.replace('width="16" height="16"', 'width="13" height="13"')}</button></div>
      ${S.open[r.id] ? solo.slice(0, 2).map(card).join("") + raceHtml + solo.slice(2).map(card).join("") : ""}`;
  }).join("");
}
function spacesView() {
  const r = REPOS.find((x) => x.id === S.spRepo);
  const head = `<div class="sp-head">${I.spaces}<b>${esc(r.sp)}</b><span class="sp"></span><button class="mini" data-act="sprepo">${esc(S.spRepo)} ▾</button></div>
  <div class="sb-sub">${[["issues", "Issues", ISSUES[S.spRepo].filter((i) => !i.closed).length], ["pulls", "Pulls", PULLS[S.spRepo].filter((p) => p.state === "open").length], ["actions", "Actions", ""]]
    .map(([k, l, n]) => `<button class="${S.spTab === k ? "on" : ""}" data-sptab="${k}">${l}${n !== "" ? `<span class="n">${n}</span>` : ""}</button>`).join("")}</div>`;
  if (S.spTab === "issues") {
    return head + ISSUES[S.spRepo].map((i) => `<div class="it ${S.cur === "i" + i.n ? "sel" : ""}" data-act="issue" data-repo="${S.spRepo}" data-n="${i.n}">
      <span class="ic ${i.closed ? "closed" : ""}">${i.closed ? I.issueDone : I.issue}</span>
      <div class="bd"><div class="t">${esc(i.t)}</div><div class="m">#${i.n} · ${i.age}${i.labels.map(([l, c]) => `<span class="lbl" style="--c:${c}">${l}</span>`).join("")}${i.ms ? `<span>⚑ ${i.ms}</span>` : ""}</div>
      ${i.wt || i.race ? `<div class="m" style="margin-top:4px">${i.race ? `<span class="chip working">3 agents racing</span>` : `<span class="chip ${wt(i.wt).state}">${esc(wt(i.wt).branch)}</span>`}</div>` : ""}</div>
      ${!i.wt && !i.race && !i.closed ? `<button class="mini pri go" data-act="start" data-repo="${S.spRepo}" data-n="${i.n}" title="Start a worktree from this issue">Start</button>` : ""}</div>`).join("");
  }
  if (S.spTab === "pulls") {
    return head + PULLS[S.spRepo].map((p) => `<div class="it" data-act="pr" data-repo="${S.spRepo}" data-n="${p.n}">
      <span class="ic ${p.state}">${p.state === "merged" ? I.merged : I.pr}</span>
      <div class="bd"><div class="t">${esc(p.t)}</div><div class="m">!${p.n} · ${p.age} · <span class="chip ${p.state}">${p.state}</span><span class="ci ${p.ci}" style="width:7px;height:7px;border-radius:50%;display:inline-block"></span>${p.review ? `<span class="chip waiting">review requested</span>` : ""}</div></div></div>`).join("");
  }
  return head + RUNS.map((x) => `<div class="arun" data-act="run" data-id="${x.id}"><span class="ci ${x.ci === "queued" ? "" : x.ci}" style="width:8px;height:8px;border-radius:50%;flex:none;${x.ci === "queued" ? "background:var(--ctp-overlay0)" : ""}"></span><div style="flex:1;min-width:0"><div class="t">${esc(x.t)}</div><div class="m">${x.wf} · ${x.age}</div></div></div>`).join("") +
    `<div class="sb-sec" style="margin:14px .5rem 4px">Runners</div>${[["m4mini", "macos-arm64", "busy"], ["m4mini-linux", "linux-arm64", "idle"], ["dev", "linux-amd64", "busy"]].map(([n, l, s]) => `<div class="arun"><span class="ab ${s === "busy" ? "working" : "idle"}"></span><span class="t">${n}</span><span class="m">${l}</span></div>`).join("")}`;
}
function treeHtml(list, depth = 0, path = "") {
  let out = "";
  for (let i = 0; i < list.length; i++) {
    const n = list[i];
    if (Array.isArray(n)) continue;
    if (n.endsWith("/")) {
      const name = n.slice(0, -1), kids = list[i + 1];
      out += `<div class="tree-item dir" aria-expanded="true"><span class="tchev">${I.chev}</span><span class="ficon">${dirIcon(name, true)}</span><span class="fname">${name}</span></div><div class="tree-children">${treeHtml(kids, depth + 1, path + n)}</div>`;
    } else out += `<div class="tree-item" draggable="true" data-file="${path + n}" title="Drag onto an agent to attach"><span class="tchev"></span><span class="ficon">${fileIcon(n)}</span><span class="fname">${n}</span></div>`;
  }
  return out;
}
function filesView() {
  return `<div class="tree-note" style="padding:0 .5rem .4rem">Drag a file onto an agent to attach it ${ORCA("drag files and images into an agent prompt")}</div>` + treeHtml(TREE);
}
function changes() {
  const w = wt(S.sel);
  if (!w.add && !w.del) return [];
  return w.id === "r1" ? [["ui/src/agentSessions.js", "m"], ["ui/src/agentSessionsUi.js", "m"], ["ui/src/hostGroups.js", "a"], ["ui/test/hostGroups.test.js", "a"], ["ui/index.html", "m"], ["ui/agent-cards.css", "m"]]
    : w.id === "ssh" ? [["src-tauri/src/reconnect.rs", "m"], ["src-tauri/src/tmux.rs", "m"], ["ui/src/remoteStatus.js", "m"]]
    : [["docs/site/index.html", "m"], ["docs/site/site.css", "m"]];
}
function gitView() {
  const w = wt(S.sel), ch = changes();
  return `<div id="git-root" style="display:block;padding:0">
    <div class="git-section"><span>Changes</span><span class="sp"></span></div>
    ${ch.map(([p, s]) => `<div class="tree-item gitem" data-act="diff"><span class="ficon">${fileIcon(p.split("/").pop())}</span><span class="gname">${p.split("/").pop()}</span><span class="gpath">${p.split("/").slice(0, -1).join("/")}</span><span class="gstat ${s}">${s.toUpperCase()}</span></div>`).join("") || '<div class="tree-note">No changes.</div>'}
    <div class="git-section" style="margin-top:14px"><span>Checkpoints</span>${ORCA("worktree checkpoints")}<span class="sp"></span></div>
    <div class="tree-item" data-act="checkpoints"><span class="ficon">${I.flag.replace("<svg", '<svg style="width:14px;height:14px"')}</span><span class="fname">${w.agent ? "7 checkpoints · last 2m ago" : "none yet"}</span></div>
  </div>
  ${ch.length ? `<div id="git-commit" style="display:flex"><textarea id="git-commit-msg" placeholder="Message (⌘↵ to commit)"></textarea>
    <div id="git-commit-row"><button id="git-commit-btn">Commit</button><button id="git-push-btn" title="Push">${I.push}</button></div>
    <button class="btn sp" data-act="openpr" style="height:26px;font-size:12px">${I.spaces.replace("<svg", '<svg style="width:12px;height:12px;vertical-align:-2px;color:var(--spaces)"')} Open pull request on Spaces ${ORCA("hosted review")}</button></div>` : ""}`;
}

/* ---------- the panel ---------- */
const KIND_IC = { agent: () => agentMark(wt(S.sel).agent), shell: () => I.term, diff: () => I.diff, browser: () => I.globe, issue: () => I.issue, pr: () => I.pr, compare: () => I.fan, cli: () => I.term, checkpoints: () => I.flag, automations: () => I.clock, mobile: () => I.phone, run: () => I.play };
function renderPanel() {
  const tabs = tabsOf(S.sel), act = S.active[S.sel];
  const tab = tabs.find((t) => t.id === act) || tabs[0];
  const p = $("#panel");
  p.innerHTML = `<div class="pane-header panel-header"><div class="pane-tabs" data-count="${tabs.length}">${tabs.map((t) => `<div class="pane-tab ${t.id === tab.id ? "active" : ""}" data-tab="${t.id}"><span class="tab-ic" style="color:${t.kind === "issue" || t.kind === "pr" || t.kind === "run" ? "var(--spaces)" : "inherit"}">${KIND_IC[t.kind]?.() || ""}</span><span class="tab-name">${esc(t.title)}</span>${t.id !== "agent" && t.id !== "shell" ? `<button class="tab-x" data-close="${t.id}">${I.x}</button>` : ""}</div>`).join("")}</div>
    <button class="pane-btn" data-act="newtab" title="New tab">${I.paneNew}</button><span style="flex:1"></span>
    <button class="pane-btn" data-act="browser" title="Browser for this worktree">${I.globe}</button><button class="pane-btn" data-act="diff" title="Review the diff">${I.diff}</button></div>
  <div class="panel-body mk-body" id="pbody"></div>`;
  const body = $("#pbody");
  ({ agent: agentBody, shell: shellBody, diff: diffBody, browser: browserBody, issue: issueBody, pr: prBody, compare: compareBody, cli: cliBody, checkpoints: checkpointsBody, automations: automationsBody, mobile: mobileBody, run: runBody })[tab.kind](body, tab);
}

/* agent TUI (Claude Code's, as it draws itself in an ordinary terminal tab) */
function agentBody(body) {
  const w = wt(S.sel);
  const att = (S.prompt[w.id] || []).map((f) => `<span class="att">${f.endsWith(".png") ? "🖼" : "📄"} ${esc(f)}</span>`).join("");
  let screen = `<span class="c">✻</span> <span class="w">Claude Code</span> <span class="dim">· ${esc(repoOf(w).path)}${w.branch !== "main" ? "/.worktrees/" + esc(w.branch.split("/")[1]) : ""}</span>\n\n`;
  const T = {
    ssh: `<span class="dim">&gt;</span> Fix #212: after an SSH drop the tmux pane is lost until reopen. Spaces issue attached.\n\n<span class="c">●</span> Read <span class="w">src-tauri/src/reconnect.rs</span> <span class="dim">(312 lines)</span>\n<span class="c">●</span> The reattach path calls <span class="w">tmux attach -t</span> before the remote socket is back. I'll wait on <span class="w">hut-server ping</span> first.\n<span class="c">●</span> Update(<span class="w">src-tauri/src/reconnect.rs</span>)\n  <span class="ok">+  wait_for_socket(&amp;conn, Duration::from_secs(8)).await?;</span>\n  <span class="ok">+  tmux::reattach(&amp;conn, &amp;pane.session, pane.window).await?;</span>\n<span class="c">●</span> Bash(<span class="w">cargo test -p hut-core reconnect</span>)\n  <span class="ok">test reconnect::reattaches_after_drop ... ok</span>\n<span class="c">●</span> Pushed <span class="w">hut/212-ssh-drop</span>, opened <span class="b">!88</span> on Spaces. CI is running on the spacer runners.\n\n<span class="y">✶ Waiting for linux-arm64…</span> <span class="dim">(4m · esc to interrupt)</span>`,
    r1: `<span class="dim">&gt;</span> #219 Sessions sidebar: group by host. (fan-out A of 3)\n\n<span class="c">●</span> Added <span class="w">ui/src/hostGroups.js</span> — pure, groups cards by connection, This Mac first.\n<span class="c">●</span> Bash(<span class="w">bun test ui/test</span>)  <span class="ok">48 pass · 0 fail</span>\n<span class="c">●</span> Done. 6 files, +211 −44. Ready for review.\n\n<span class="dim">Review the diff (⌘⇧Y) or compare the three attempts.</span>`,
    r2: `<span class="t">codex</span> <span class="dim">· hut/219-sessions-host-b</span>\n\n<span class="dim">&gt;</span> #219 Sessions sidebar: group by host. (fan-out B of 3)\n\n• Edited ui/src/agentSessionsUi.js (+96 −12)\n• Running <span class="w">bun test ui/test</span> …`,
    r3: `<span class="dim">&gt;</span> #219 Sessions sidebar: group by host. (fan-out C of 3, plan mode)\n\n<span class="c">●</span> Here is my plan:\n  1. Keep grouping in <span class="w">agentSessions.js</span>'s model, not the DOM.\n  2. Groups are servers from <span class="w">servers.js</span>; This Mac first, offline last.\n  3. Persist collapsed groups in uistate.\n  4. Tests in ui/test/agentSessions.test.js.\n\n<span class="pbox"><span class="w">Would you like to proceed?</span>\n<span class="choice" data-choice="1">❯ 1. Yes, and auto-accept edits</span>\n<span class="choice" data-choice="2">  2. Yes, and manually approve edits</span>\n<span class="choice" data-choice="3">  3. No, keep planning</span></span>`,
    hero: `<span class="dim">&gt;</span> #231 the landing hero is cramped on narrow windows.\n\n<span class="c">●</span> The hero's padding is fixed at 42px. Which breakpoint should it collapse at?\n<span class="pbox"><span class="choice" data-choice="1">❯ 1. 720px (the docs' breakpoint)</span>\n<span class="choice" data-choice="2">  2. 600px</span>\n<span class="choice" data-choice="3">  3. Use clamp() and no breakpoint</span></span>\n<span class="dim">Tip: open the worktree's browser and pick the element in Design mode.</span>`,
    sp1: `<span class="dim">&gt;</span> Spaces #77 runner labels: linux-arm64 jobs land on amd64.\n\n<span class="c">●</span> Read <span class="w">crates/actions/src/labels.rs</span>\n<span class="c">●</span> Matching is by prefix: <span class="w">linux</span> matches <span class="w">linux-arm64</span>. Switching to exact set match.\n\n<span class="y">✶ Thinking…</span>`,
    sp2: `<span class="dim">&gt;</span> Spaces #81 wiki search: rank title matches first.\n\n<span class="c">●</span> Done — title matches boosted ×3, tests pass.\n\n<span class="dim">Session ended 3h ago (you typed /exit). The worktree and its session id stay; resume it in a new tab.</span>`,
  };
  screen += T[w.id] || "";
  if (S.answered?.[w.id]) screen += `\n\n<span class="ok">✓</span> ${esc(S.answered[w.id])}\n<span class="y">✶ Working…</span>`;
  const pasted = S.pasted?.[w.id] ? `<span class="w">${esc(S.pasted[w.id])}</span> ` : "";
  screen += `\n\n<span class="pbox"><span class="p">&gt;</span> ${att}${pasted}<span class="cur"></span></span><span class="dim">  ${pasted || att ? "pasted, not sent — review it and press ↵ yourself" : "? for shortcuts · drop files here to attach"}</span>`;
  body.innerHTML = `<div class="term" tabindex="0">${screen}</div><div class="drop">Drop to attach to ${esc(w.name)} ${ORCA("drag files to agents")}</div>
   ${w.ended ? `<div class="tray"><span>Session ended · <code style="font:11px var(--font-mono)">claude --resume 7f3a…</code></span><button class="btn pri" data-act="resume">Resume in a new tab</button></div>` : ""}`;
  body.addEventListener("dragover", (e) => { e.preventDefault(); body.classList.add("dragover"); });
  body.addEventListener("dragleave", () => body.classList.remove("dragover"));
  body.addEventListener("drop", (e) => {
    e.preventDefault(); body.classList.remove("dragover");
    const f = e.dataTransfer.getData("text/plain") || [...e.dataTransfer.files].map((x) => x.name)[0];
    if (f) { (S.prompt[w.id] ||= []).push(f); render(); toast(`Attached ${f} to the prompt — @path for files, the image itself for images`); }
  });
}
function shellBody(body) {
  body.innerHTML = `<div class="term"><span class="p">~/code/term.hut</span> <span class="dim">main</span> <span class="p">❯</span> git worktree list\n/Users/hutson/code/term.hut                         9a83d06 [main]\n/Users/hutson/code/term.hut/.worktrees/212-ssh-drop   4c1e9a2 [hut/212-ssh-drop]\n/Users/hutson/code/term.hut/.worktrees/219-sessions-host-a  b17d0e3 [hut/219-sessions-host-a]\n/Users/hutson/code/term.hut/.worktrees/219-sessions-host-b  b17d0e3 [hut/219-sessions-host-b]\n/Users/hutson/code/term.hut/.worktrees/219-sessions-host-c  9a83d06 [hut/219-sessions-host-c]\n/Users/hutson/code/term.hut/.worktrees/231-landing-hero  e0aa1f4 [hut/231-landing-hero]\n\n<span class="dim">Real git worktrees: plain git works in every one of them.</span>\n\n<span class="p">~/code/term.hut</span> <span class="dim">main</span> <span class="p">❯</span> <span class="cur"></span>\n\n<span class="dim">Try the CLI tab:</span> <span class="choice" data-act="cli">th worktree …</span></div>`;
}

/* review: the worktree's diff, each line annotatable, sent to the agent or posted to the PR */
const DIFF = [
  { f: "ui/src/hostGroups.js", add: 58, del: 0, lines: [["h", "@@ -0,0 +1,58 @@"], ["a", 1, "// Sessions grouped by the host that owns them: This Mac first,"], ["a", 2, "// then servers by name, offline ones last. DOM-free so bun can test it."], ["a", 3, "export function groupByHost(cards, servers) {"], ["a", 4, "  const by = new Map();"], ["a", 5, "  for (const c of cards) {"], ["a", 6, "    const key = c.conn ?? \"local\";"], ["a", 7, "    if (!by.has(key)) by.set(key, []);"], ["a", 8, "    by.get(key).push(c);"], ["a", 9, "  }"], ["a", 10, "  return [...by].sort(([a], [b]) => rank(a, servers) - rank(b, servers));"], ["a", 11, "}"]] },
  { f: "ui/src/agentSessionsUi.js", add: 31, del: 18, lines: [["h", "@@ -120,14 +120,27 @@ function renderCards(list) {"], [" ", 120, "  const root = $(\"#sessions-root\");"], ["d", 121, "  root.replaceChildren(...list.map(cardEl));"], ["a", 121, "  const groups = groupByHost(list, servers.all());"], ["a", 122, "  root.replaceChildren(...groups.flatMap(([host, cards]) =>"], ["a", 123, "    [groupHeader(host, cards), ...(collapsed.has(host) ? [] : cards.map(cardEl))]));"], [" ", 124, "}"]] },
];
function diffBody(body) {
  const w = wt(S.sel);
  const notes = S.notes.filter((n) => n.wt === w.id);
  const html = DIFF.map((f) => `<div class="dfile"><div class="fh"><span class="ficon" style="width:14px;display:inline-flex">${fileIcon(f.f.split("/").pop())}</span>${f.f}<span class="sp"></span><span class="add">+${f.add}</span><span class="del">−${f.del}</span></div>
    ${f.lines.map((l) => {
      if (l[0] === "h") return `<div class="dl h"><span class="n"></span><span class="gut"></span><span class="tx">${esc(l[1])}</span></div>`;
      const key = f.f + ":" + l[0] + l[1];
      const ns = notes.filter((n) => n.key === key);
      return `<div class="dl ${l[0] === " " ? "" : l[0]} ${ns.length ? "marked" : ""}" data-key="${esc(key)}" data-line="${l[1]}" data-file="${f.f}"><span class="n">${l[1]}</span><span class="gut" title="Comment on this line">+</span><span class="tx">${l[0] === "a" ? "+" : l[0] === "d" ? "−" : " "} ${esc(l[2])}</span></div>` +
        ns.map((n) => n.draft ? `<div class="note" data-note="${n.id}"><textarea placeholder="Comment for the agent… (⌘↵ to save)">${esc(n.text)}</textarea><div class="row"><button class="mini" data-act="note-cancel" data-note="${n.id}">Cancel</button><button class="mini pri" data-act="note-save" data-note="${n.id}">Save</button></div></div>`
          : `<div class="note"><div class="who"><b>you</b><span>${esc(f.f.split("/").pop())}:${l[1]}</span><span class="sp"></span><button data-act="note-del" data-note="${n.id}">delete</button></div>${esc(n.text)}</div>`).join("");
    }).join("")}</div>`).join("");
  const saved = notes.filter((n) => !n.draft);
  body.innerHTML = `<div class="dhead">${agentMark(w.agent)}<b style="color:var(--text)">${esc(w.name)}</b><span>· ${w.files || DIFF.length} files · <span style="color:var(--green)">+${w.add}</span> <span style="color:var(--red)">−${w.del}</span></span>${ORCA("annotate AI diff")}<span class="sp"></span><span class="dim" style="font-size:11.5px;color:var(--ctp-overlay1)">Hover a line, click + to comment</span></div>
    <div style="flex:1;min-height:0;overflow:auto;padding-bottom:70px">${html}</div>
    ${saved.length ? `<div class="tray"><span><b>${saved.length}</b> comment${saved.length > 1 ? "s" : ""} on this diff</span><button class="btn" data-act="notes-copy">Copy as prompt</button><button class="btn" data-act="notes-pr" title="Post them as a review on the Spaces pull request">Post as Spaces review</button><button class="btn pri" data-act="notes-send" title="Pastes into the agent's terminal without pressing Enter">Paste into terminal</button></div>` : ""}`;
  const ta = $(".note textarea", body); if (ta) ta.focus();
}

/* the worktree's browser and Design mode */
function browserBody(body) {
  const w = wt(S.sel);
  body.innerHTML = `<div class="bbar"><button class="pb">${I.back}</button><button class="pb">${I.reload}</button><div class="url">${I.globe.replace("<svg", '<svg style="width:12px;height:12px"')}http://localhost:5173/<span style="margin-left:auto;color:var(--ctp-overlay1)">${esc(w.branch)} · port 5173</span></div>
    <button class="dm ${S.design ? "on" : ""}" data-act="design">${I.target.replace("<svg", '<svg style="width:13px;height:13px"')} Design${S.design ? " · click an element" : ""}</button>${ORCA("Design Mode")}</div>
    <div class="page ${S.design ? "design" : ""}" id="page">
      <div class="pnav" data-el="nav.top"><b>term.hut</b><span>Docs</span><span>Download</span><span>Changelog</span></div>
      <div class="hero" data-el="section.hero"><h1 data-el="h1.hero-title">A terminal that keeps your agents.</h1><p data-el="p.hero-lead">Detached agents that outlive the window, anchored workspaces, local or over SSH.</p><span class="cta" data-el="a.cta">Download for macOS</span><span class="cta2" data-el="a.cta-secondary">Read the docs</span></div>
      <div class="cards" data-el="div.features">${["Detached agents", "Anchored workspaces", "Remote is not lesser"].map((t, i) => `<div class="card" data-el="div.card:nth-child(${i + 1})"><b>${t}</b>Lorem ipsum dolor sit amet, consectetur adipiscing elit.</div>`).join("")}</div>
    </div>
    ${S.pick ? `<div class="dm-card"><div style="display:flex;align-items:center;gap:8px"><b>${esc(S.pick)}</b><span style="flex:1"></span><button class="mini" data-act="unpick">×</button></div>
      <pre>&lt;${esc(S.pick.split(".")[0])} class="${esc(S.pick.split(".")[1] || "")}"&gt;…\n\npadding: 42px 22px 26px;\nfont-size: ${S.pick.startsWith("h1") ? "30px" : "14px"}; max-width: 460px;</pre>
      <div class="shot">cropped screenshot · 412 × 96</div>
      <textarea class="in" id="dm-ask" placeholder="What should change? e.g. tighten on narrow windows" style="min-height:48px"></textarea>
      <div style="display:flex;gap:6px;justify-content:flex-end;margin-top:8px"><button class="btn" data-act="toast" data-msg="Copied the element's HTML, CSS and screenshot path">Copy</button><button class="btn pri" data-act="dm-send" title="Pastes into the agent's terminal without pressing Enter">Paste into terminal</button></div></div>` : ""}`;
  if (S.design) {
    const page = $("#page");
    page.addEventListener("mouseover", (e) => { const el = e.target.closest("[data-el]"); $$(".dm-hover", page).forEach((x) => x.classList.remove("dm-hover")); if (el) el.classList.add("dm-hover"); });
    page.addEventListener("click", (e) => { const el = e.target.closest("[data-el]"); if (!el) return; e.stopPropagation(); S.pick = el.dataset.el; render(); $(`[data-el="${CSS.escape(S.pick)}"]`)?.classList.add("dm-pick"); });
  }
  if (S.pick) $(`[data-el="${CSS.escape(S.pick)}"]`)?.classList.add("dm-pick");
}

/* Spaces issue and pull request, in a tab */
function issueBody(body, tab) {
  const i = issue(tab.repo, tab.n), r = REPOS.find((x) => x.id === tab.repo);
  const linked = WT.filter((w) => w.issue === i.n && w.repo === tab.repo);
  body.innerHTML = `<div class="doc"><div class="two-col"><div>
    <h1>${esc(i.t)} <span class="num">#${i.n}</span></h1>
    <div class="meta"><span class="chip ${i.closed ? "closed" : "open"}">${i.closed ? "closed" : "open"}</span><span>${esc(r.sp)} · opened ${i.age} ago by ${i.by}</span>${ORCA("Spaces-native issues (replaces GitHub/Linear)")}</div>
    <div class="acts">${linked.length ? `<button class="btn pri" data-act="goto" data-wt="${linked[0].id}">Open worktree${linked.length > 1 ? "s" : ""} (${linked.length})</button>` : `<button class="btn pri" data-act="start" data-repo="${tab.repo}" data-n="${i.n}">Start worktree</button>`}
      <button class="btn" data-act="fanout" data-repo="${tab.repo}" data-n="${i.n}">${I.fan.replace("<svg", '<svg style="width:12px;height:12px;vertical-align:-2px"')} Fan out to agents…</button>
      <button class="btn" data-act="spaces-web">Open on Spaces ↗</button></div>
    <div class="box"><p>${i.n === 212 ? "After the network drops and term.hut reconnects, the tmux-backed shell comes back as a fresh pane; the old one is still running on the host (<code>tmux -L hut ls</code> shows it). Expected: the panel reattaches to the same pane." : i.n === 219 ? "With more than one server connected the Sessions list mixes hosts. Group cards under a header per host (This Mac first, offline last), collapsible, counts in the header." : i.n === 231 ? "Below ~700px the hero's fixed 42px padding leaves the title wrapping in three lines and the CTA buttons stacking badly." : "Details in the Spaces issue."}</p></div>
    <h2>Activity</h2>
    <div class="cmt"><span class="av" style="--c:var(--ctp-mauve)">H</span><div class="bd"><div class="hd"><b>hutson</b> · ${i.age} ago</div>Repro: pull the cable on the M4 mini for 10s with a <code>claude</code> TUI open.</div></div>
    ${linked.map((w) => `<div class="cmt"><span class="av" style="--c:var(--claude,#d97757)">✻</span><div class="bd"><div class="hd"><b>term.hut</b> · linked worktree</div><span class="chip ${w.state}">${w.state}</span> <code>${esc(w.branch)}</code> on ${esc(w.host || repoOf(w).host)} — ${agentMark(w.agent)}</div></div>`).join("")}
    <label style="display:block;font-size:11.5px;color:var(--ctp-overlay2);margin:14px 0 5px">Comment</label><textarea class="in" placeholder="Write a comment — posted to Spaces as you"></textarea>
    <div class="acts" style="justify-content:flex-end"><button class="btn" data-act="toast" data-msg="Commented on #${i.n} on Spaces">Comment</button></div>
  </div><div class="side">
    <h4>Labels</h4><div>${i.labels.map(([l, c]) => `<span class="lbl" style="--c:${c}">${l}</span>`).join(" ")}</div>
    <h4>Milestone</h4><div>${i.ms || "—"}</div>
    <h4>Worktrees</h4><div>${linked.map((w) => `<div class="ref" style="margin:2px 0" data-act="goto" data-wt="${w.id}">${esc(w.branch)}</div>`).join("") || "none"}</div>
    <h4>Pull request</h4><div>${i.pr ? `<span class="ref" data-act="pr" data-repo="${tab.repo}" data-n="${i.pr}">${I.pr}!${i.pr}</span>` : "—"}</div>
  </div></div></div>`;
}
function prBody(body, tab) {
  const p = pull(tab.repo, tab.n), r = REPOS.find((x) => x.id === tab.repo);
  const run = RUNS[0], sec = tab.sec || "conversation";
  const green = p.ci === "ok";
  body.innerHTML = `<div class="doc">
    <h1>${esc(p.t)} <span class="num">!${p.n}</span></h1>
    <div class="meta"><span class="chip ${S.merged && p.n === 88 ? "merged" : p.state}">${S.merged && p.n === 88 ? "merged" : p.state}</span><code>${esc(p.head)}</code> → <code>main</code><span>· ${esc(r.sp)}</span>${ORCA("hosted reviews & Actions, on Spaces")}</div>
    <div class="seg3" style="margin:4px 0 6px">${["conversation", "files", "checks"].map((k) => `<button class="${sec === k ? "on" : ""}" data-prsec="${k}">${k[0].toUpperCase() + k.slice(1)}${k === "checks" ? ` <span class="ci ${p.ci}" style="display:inline-block;width:6px;height:6px;border-radius:50%"></span>` : ""}</button>`).join("")}</div>
    ${sec === "conversation" ? `
      <div class="cmt"><span class="av" style="--c:var(--claude,#d97757)">✻</span><div class="bd"><div class="hd"><b>hutson</b> via term.hut · ${p.age} ago</div>Fixes #${p.issue}. Waits for the remote socket before <code>tmux attach</code>; adds a reconnect test. Attribution: written by Claude Code in <code>${esc(p.head)}</code>.</div></div>
      <div class="cmt"><span class="av" style="--c:var(--ctp-teal)">R</span><div class="bd"><div class="hd"><b>reviewer</b> commented on <code>reconnect.rs:88</code></div>8s is long on a LAN — make it a setting or back off?</div></div>
      <div class="box" style="display:flex;align-items:center;gap:10px"><span class="ci ${p.ci}" style="width:9px;height:9px;border-radius:50%"></span><div style="flex:1">${green ? "All checks passed on the spacer runners" : "Checks running: 1 passed, 1 running, 1 queued"}</div>
        <select class="in" style="width:auto;padding:5px 8px"><option>Squash</option><option>Rebase</option><option>Merge commit</option></select><button class="btn pri" data-act="merge" ${green || S.merged ? "" : "disabled"} title="${green ? "" : "Waits for CI"}">${S.merged && p.n === 88 ? "Merged" : "Merge"}</button></div>
      <div class="acts"><button class="btn" data-act="review-to-agent" data-wt="${p.wt}" title="Pastes into the agent's terminal without pressing Enter">Paste review into the terminal</button><button class="btn" data-act="toast" data-msg="Approved !${p.n} on Spaces">Approve</button><button class="btn" data-act="toast" data-msg="Requested changes on !${p.n}">Request changes</button></div>`
    : sec === "files" ? `<p style="color:var(--ctp-overlay1);font-size:12px">The same diff as the worktree's review tab; Spaces review comments show inline.</p>${DIFF.slice(1).map((f) => `<div class="dfile" style="margin:0 0 12px">${`<div class="fh">${f.f}</div>`}${f.lines.map((l) => l[0] === "h" ? `<div class="dl h"><span class="n"></span><span class="tx">${esc(l[1])}</span></div>` : `<div class="dl ${l[0] === " " ? "" : l[0]}"><span class="n">${l[1]}</span><span class="tx">${esc(l[2])}</span></div>`).join("")}<div class="note"><div class="who"><b>reviewer</b></div>Name the 8s.</div></div>`).join("")}`
    : `${run.jobs.map(([j, rn, st, d]) => `<div class="chk" data-act="run" data-id="${run.id}"><span class="ci ${st === "queued" ? "" : st}" style="width:8px;height:8px;border-radius:50%;${st === "queued" ? "background:var(--ctp-overlay0)" : ""}"></span><span class="t">${j}</span><span class="m">${rn}</span><span class="m">${d}</span></div>`).join("")}<p style="font-size:12px;color:var(--ctp-overlay1)">.workflows/ci.yml on the Spaces runners — m4mini (macos-arm64, linux-arm64 in Apple container) and dev (linux-amd64).</p>`}
  </div>`;
}
function runBody(body, tab) {
  const x = RUNS.find((r) => r.id === tab.rid);
  body.innerHTML = `<div class="doc"><h1>${esc(x.t)} <span class="num">run ${x.id}</span></h1><div class="meta">${x.wf} · ${x.age}${ORCA("Actions in-app")}</div>
    ${x.jobs.map(([j, rn, st, d]) => `<div class="chk"><span class="ci ${st === "queued" ? "" : st}" style="width:8px;height:8px;border-radius:50%;${st === "queued" ? "background:var(--ctp-overlay0)" : ""}"></span><span class="t">${j}</span><span class="m">${rn}</span><span class="m">${d}</span></div>`).join("")}
    <h2>linux-amd64 · log</h2><div class="term" style="padding:10px;border-radius:10px;background:color-mix(in srgb,var(--bg) 50%,transparent)">${x.ci === "bad" ? `<span class="dim">$</span> bun test ui/test\n<span class="r">✗ remoteStatus › an unreachable host names the incident</span>\n  expected "ssh: connect timed out" got "retrying"\n\n<span class="r">1 fail</span> · 611 pass` : `<span class="dim">$</span> cargo test --workspace\n   Compiling hut-core v26.10.41\n<span class="ok">test result: ok. 214 passed</span>\n<span class="dim">$</span> bun test ui/test\n<span class="ok">612 pass</span>`}</div>
    ${x.ci === "bad" ? `<div class="acts"><button class="btn pri" data-act="fix-ci">Fix in a new worktree</button><button class="btn" data-act="toast" data-msg="Re-ran job linux-amd64">Re-run</button></div>` : ""}</div>`;
}

/* fan-out compare: the race's lanes side by side; pick the winner */
function compareBody(body, tab) {
  const ws = WT.filter((w) => w.race === tab.race);
  body.innerHTML = `<div class="dhead"><b style="color:var(--text)">#${tab.race} · ${esc(issue("term.hut", tab.race).t)}</b>${ORCA("compare parallel attempts, merge the winner")}<span class="sp"></span><span style="font-size:11.5px;color:var(--ctp-overlay1)">same prompt · base main@9a83d06</span></div>
  <div class="cmp">${ws.map((w) => `<div class="lane ${S.winner === w.id ? "win" : ""}"><div class="lh"><span class="ab ${w.state}"></span>${agentMark(w.agent)}<b>${w.agent === "codex" ? "Codex" : "Claude Code"}${w.mode ? " · plan" : ""}</b><span class="sp"></span><span class="chip ${w.state}">${w.state}</span></div>
    <div class="stats"><span>files <b>${w.files}</b></span><span>diff <b style="color:var(--green)">+${w.add}</b> <b style="color:var(--red)">−${w.del}</b></span><span>tests <b>${w.tests}</b></span><span>time <b>${w.time}</b></span><span>cost <b>${w.cost}</b></span><span>branch <b style="font-weight:400;font-size:10px">${w.branch.slice(-5)}</b></span></div>
    <div class="lt">${w.id === "r1" ? "+ ui/src/hostGroups.js (new, pure)\n~ agentSessionsUi.js renders groups\n~ agent-cards.css: .grp header\n+ ui/test/hostGroups.test.js (9 tests)\n~ uistate: collapsed hosts persist" : w.id === "r2" ? "~ agentSessionsUi.js: groups inline in render\n  (no separate model; harder to test)\n… running tests" : "Plan only — waiting for approval.\nGroups in the model, servers.js as source."}</div>
    <div class="la"><button class="btn" data-act="goto" data-wt="${w.id}">Open</button><button class="btn" data-act="goto-diff" data-wt="${w.id}" ${w.add ? "" : "disabled"}>Diff</button><span style="flex:1"></span><button class="btn pri" data-act="winner" data-wt="${w.id}" ${w.state === "done" ? "" : "disabled"}>Keep</button></div></div>`).join("")}</div>`;
}

/* the th CLI: scriptable worktrees, browser and notifications */
const CLI = [
  ["th worktree create --from spaces#224 --agent claude", `<span class="ok">✓</span> worktree <span class="w">hut/224-release-notes</span> at .worktrees/224-release-notes\n<span class="ok">✓</span> claude started in a new tab (accept edits)\n<span class="dim">  linked to HutsonLabs/term.hut#224</span>`],
  ["th wt ls", `ID     BRANCH                       AGENT   STATE    ISSUE\nssh    hut/212-ssh-drop             claude  working  #212 !88\nr1     hut/219-sessions-host-a      claude  done     #219\nr2     hut/219-sessions-host-b      codex   working  #219\nr3     hut/219-sessions-host-c      claude  waiting  #219\nhero   hut/231-landing-hero         claude  waiting  #231`],
  ["th fanout spaces#219 --agents claude:2,codex:1", `<span class="ok">✓</span> 3 worktrees from main@9a83d06, one prompt\n  a claude  b codex  c claude (plan)\n<span class="dim">  th compare 219 · th pick 219 a</span>`],
  ["th browser snapshot hero --selector 'section.hero'", `<span class="ok">✓</span> wrote .term-hut/snapshots/hero-section.png (412×96) and its HTML/CSS`],
  ["th browser click hero 'a.cta' && th browser fill hero '#email' a@b.c", `<span class="ok">✓</span> clicked a.cta · filled #email`],
  ["th notify --wait r1 && th pick 219 r1 --pr", `<span class="dim">waiting for r1…</span> done\n<span class="ok">✓</span> pushed hut/219-sessions-host-a · opened <span class="b">!89</span> on Spaces · b, c removed when their sessions end`],
  ["th checkpoint ssh 'before backoff change'", `<span class="ok">✓</span> checkpoint #8 on hut/212-ssh-drop (refs/hut/checkpoints/ssh/8)`],
];
function cliBody(body) {
  const shown = S.cliN ?? 2;
  body.innerHTML = `<div class="term">${CLI.slice(0, shown).map(([c, o]) => `<span class="p">~/code/term.hut</span> <span class="p">❯</span> <span class="w">${esc(c)}</span>\n${o}\n\n`).join("")}<span class="p">~/code/term.hut</span> <span class="p">❯</span> ${shown < CLI.length ? `<span class="choice" data-act="cli-next" title="Run it">${esc(CLI[shown][0])}</span> <span class="dim">← click to run</span>` : '<span class="cur"></span>'}
<span class="dim">\n\`th\` is the same binary as \`th web\`; agents call it too (skills: th-worktree, th-browser). ${S.tags ? "" : ""}</span></div>
  <div class="tray"><span>Orca CLI → <code style="font:11px var(--font-mono)">th</code> ${ORCA("Orca CLI & orchestration")}</span><button class="btn" data-act="cli-reset">Reset</button></div>`;
}
function checkpointsBody(body) {
  const w = wt(S.sel);
  const cps = [["now", "Working tree", "uncommitted · +142 −38", "now"], ["", "Before turn 7 · Update reconnect.rs", "auto · after Bash(cargo test)", "2m"], ["auto", "Before turn 6 · Read tmux.rs", "auto", "6m"], ["", "before backoff change", "manual · th checkpoint", "11m"], ["auto", "Before turn 4", "auto", "18m"], ["auto", "Worktree created from main@9a83d06", "auto", "41m"]];
  body.innerHTML = `<div class="doc"><h1>Checkpoints <span class="num">${esc(w.branch)}</span></h1><div class="meta">A snapshot before each agent turn, as a ref under <code>refs/hut/checkpoints/</code> — no commits on the branch. ${ORCA("worktree checkpoints")}</div>
  <div class="tl">${cps.map(([k, t, m, when], i) => `<div class="cp ${k}"><div class="t">${esc(t)}<span class="sp"></span>${i ? `<button class="mini" data-act="toast" data-msg="Showing diff to checkpoint">Diff</button><button class="mini" data-act="toast" data-msg="Restored ${esc(t)} — the current tree was checkpointed first">Restore</button><button class="mini" data-act="toast" data-msg="Branched hut/212-ssh-drop-cp${i}">Branch</button>` : ""}</div><div class="m">${esc(m)} · ${when}</div></div>`).join("")}</div>
  <div class="acts"><button class="btn pri" data-act="toast" data-msg="Checkpoint #8 saved">Checkpoint now</button></div></div>`;
}
function automationsBody(body) {
  const A = S.autos ||= [
    { on: true, t: "Triage new Spaces issues", s: "Labels and sizes each new issue in HutsonLabs/term.hut; comments a plan; never opens a worktree", c: "0 7 * * 1-5", where: "m4mini", last: "ok · today 07:00" },
    { on: true, t: "When CI fails on main", s: "Trigger: a Spaces Actions run on main fails → worktree from the failing commit, claude with the job log attached", c: "on: actions.failure", where: "This Mac", last: "ran 1d ago → hut/ci-fix-1279" },
    { on: false, t: "Weekly cargo update", s: "cargo update + test in a worktree; opens a draft PR on Spaces if green", c: "0 9 * * 1", where: "dev", last: "never" },
  ];
  body.innerHTML = `<div class="doc"><h1>Automations</h1><div class="meta">Scheduled or triggered agent runs. Each runs detached on its host, like any agent — the app needn't be open. ${ORCA("scheduled automations")}</div>
  ${A.map((a, i) => `<div class="au"><button class="sw ${a.on ? "on" : ""}" data-act="auto-toggle" data-i="${i}"></button><div class="bd"><b>${esc(a.t)}</b><span>${esc(a.s)}</span></div><div class="cron">${esc(a.c)}<br>${esc(a.where)} · ${esc(a.last)}</div></div>`).join("")}
  <div class="acts"><button class="btn pri" data-act="auto-new">New automation…</button></div></div>`;
}
function mobileBody(body) {
  const ans = S.mobileAns;
  body.innerHTML = `<div class="dhead"><b style="color:var(--text)">term.hut on iPhone</b>${ORCA("mobile companion: notified, answer from the phone")}<span class="sp"></span><span style="font-size:11.5px;color:var(--ctp-overlay1)">the iOS app already exists; this adds the inbox and answering</span></div>
  <div class="phone-wrap"><div class="lock">
    <div class="bubble"><div class="app">term.hut · now</div><b>Plan ready · Group sessions by host · C</b>4 steps. Approve to start editing.</div>
    <div class="bubble"><div class="app">term.hut · 4m</div><b>Landing hero spacing asks</b>Which breakpoint should it collapse at?</div>
    <div class="bubble"><div class="app">Spaces · 12m</div><b>CI running on !88</b>linux-arm64 queued on m4mini-linux</div></div>
    <div class="phone"><div class="ps"><span>9:41</span><span>●●● ▮</span></div><div class="ph">Inbox</div><div class="pl">
      <div class="pc"><div class="t"><span class="ab ${ans ? "working" : "waiting"}"></span>Group sessions by host · C</div><div class="s">term.hut · plan mode · 2m</div>
        ${ans ? `<div class="ask" style="font:11px/1.5 var(--font-mono)">❯ 1. Yes, and auto-accept edits<br><span style="color:var(--green)">✓ typed 1 in the terminal</span> — working</div>` : `<div class="ask">Would you like to proceed with the plan?<div style="font-size:10.5px;color:#999;margin-top:4px">Answer it in the session's terminal</div><div class="bs"><button class="y" data-act="m-ans" data-a="1">Open terminal</button></div></div>`}</div>
      <div class="pc"><div class="t"><span class="ab waiting"></span>Landing hero spacing</div><div class="s">term.hut · asks · 4m</div></div>
      <div class="pc"><div class="t"><span class="ab done"></span>Group sessions by host · A</div><div class="s">done · 48/48 tests</div></div>
      <div class="pc"><div class="t"><span class="ab working"></span>Runner label matching</div><div class="s">spaces · m4mini · turn 6</div></div>
    </div><div class="pin"><input placeholder="Follow up…"></div></div></div>`;
}

/* ---------- overlays ---------- */
const layer = () => $("#layer");
function closeAll() { layer().innerHTML = ""; $$("[aria-expanded=true]").forEach((b) => b.setAttribute("aria-expanded", "false")); }
function popAt(btn, html, w = 340) {
  closeAll();
  const r = btn.getBoundingClientRect();
  const el = h(`<div class="pop" style="width:${w}px;top:${r.bottom + 6}px;left:${Math.min(innerWidth - w - 10, Math.max(10, r.right - w))}px">${html}</div>`);
  layer().append(el); btn.setAttribute("aria-expanded", "true");
  return el;
}
function inboxPop() {
  const btn = $("#inbox-btn");
  popAt(btn, `<h3>Inbox${ORCA("notifications & unread state")}<span class="sp"></span><button data-act="read-all">Mark all read</button></h3>
    ${INBOX.map((n) => `<div class="nt ${n.read ? "read" : ""}" data-act="nt" data-id="${n.id}"><span class="ab ${n.st === "sp" ? "idle" : n.st}" ${n.st === "sp" ? 'style="box-shadow:none;background:var(--spaces)"' : ""}></span><div class="bd"><div class="t">${esc(n.t)}</div><div class="s">${esc(n.s)}</div></div><span class="when">${n.when}</span><button class="mk" data-act="nt-toggle" data-id="${n.id}" title="${n.read ? "Mark unread" : "Mark read"}">${n.read ? "●" : "○"}</button></div>`).join("")}
    <div style="padding:6px 8px;font-size:11px;color:var(--ctp-overlay1)">Also as macOS notifications and on the phone. Rules: notify on <b>needs you</b>, <b>done</b>, and <b>Spaces CI / review</b>.</div>`, 360);
}
function usagePop() {
  const btn = $("#usage-btn");
  popAt(btn, `<h3>Usage${ORCA("usage & rate-limit tracking, account switcher")}</h3>
    <div class="bar"><div class="row"><span>Claude · 5-hour window</span><span>${S.acct === "personal" ? "62% · resets 1h 48m" : "23% · resets 3h 10m"}</span></div><div class="tr"><i class="warn" style="width:${S.acct === "personal" ? 62 : 23}%"></i></div></div>
    <div class="bar"><div class="row"><span>Claude · weekly</span><span>41% · resets Tue 09:00</span></div><div class="tr"><i style="width:41%"></i></div></div>
    <div class="bar"><div class="row"><span>Codex · 5-hour window</span><span>18% · resets 4h 02m</span></div><div class="tr"><i style="width:18%"></i></div></div>
    <h3 style="margin-top:12px">Accounts</h3>
    ${[["personal", "hutsona@me.com", "Claude Max · ~/.claude"], ["labs", "HutsonLabs team", "Claude Team · ~/.claude-labs"]].map(([id, n, d]) => `<div class="acct click" data-act="acct" data-id="${id}"><span class="ck">${S.acct === id ? "✓" : ""}</span><span class="av" style="--c:${id === "personal" ? "var(--ctp-mauve)" : "var(--ctp-teal)"}">${n[0].toUpperCase()}</span><div class="who"><b>${esc(n)}</b><span>${esc(d)}</span></div></div>`).join("")}
    <div style="padding:6px 8px;font-size:11px;color:var(--ctp-overlay1)">Switching picks which CLAUDE_CONFIG_DIR new agents start with; the CLI keeps its own credentials. Running agents keep theirs.</div>`, 330);
}
function wtMenu(btn, id) {
  const w = wt(id);
  closeAll();
  const r = btn.getBoundingClientRect();
  layer().append(h(`<div class="menu" style="top:${r.bottom + 4}px;left:${r.left - 180}px">
    <button data-act="goto" data-wt="${id}">Open</button><button data-act="mark-unread" data-wt="${id}">Mark as unread ${ORCA("unread state")}</button>
    <button data-act="checkpoints" data-wt="${id}">Checkpoints…</button><hr>
    ${w.issue ? `<button data-act="issue" data-repo="${w.repo}" data-n="${w.issue}">Spaces issue #${w.issue}</button>` : ""}<button data-act="openpr" data-wt="${id}">Open pull request on Spaces</button><hr>
    <button class="danger" data-act="toast" data-msg="Removes the worktree once its session has ended; the branch stays">Remove worktree</button></div>`));
}

/* quick open across worktrees, files, agents, Spaces and commands */
function palette() {
  closeAll();
  const items = [
    ...WT.map((w) => ({ k: "worktree", t: w.name, sub: w.branch, go: () => { select(w.id); S.view = "sessions"; } })),
    ...["reconnect.rs", "agentSessionsUi.js", "hostGroups.js", "PRODUCT.md", "spacesLink.js"].map((f) => ({ k: "file", t: f, sub: "term.hut", go: () => openTab("diff", { kind: "diff", title: "Review" }) })),
    ...ISSUES["term.hut"].map((i) => ({ k: "spaces", t: `#${i.n} ${i.t}`, sub: "issue", go: () => openIssue("term.hut", i.n) })),
    ...PULLS["term.hut"].map((p) => ({ k: "spaces", t: `!${p.n} ${p.t}`, sub: "pull", go: () => openPr("term.hut", p.n) })),
    { k: "command", t: "Fan out an issue to agents…", sub: "⌘⇧N", go: () => fanoutSheet() },
    { k: "command", t: "Open the worktree's browser", sub: "", go: () => openTab("browser", { kind: "browser", title: "localhost:5173" }) },
    { k: "command", t: "Automations", sub: "⌘,", go: () => openTab("automations", { kind: "automations", title: "Automations" }) },
    { k: "agent", t: "Claude Code — waiting: plan ready", sub: "r3", go: () => select("r3") },
  ];
  let scope = "all", q = "", on = 0;
  const el = h(`<div class="scrim"><div class="palette"><input placeholder="Search worktrees, files, agents, Spaces, commands…" autofocus>
    <div class="scopes">${["all", "worktree", "file", "agent", "spaces", "command"].map((s) => `<button data-scope="${s}" class="${s === "all" ? "on" : ""}">${s === "all" ? "All" : s[0].toUpperCase() + s.slice(1) + (s === "spaces" ? "" : "s")}</button>`).join("")}${ORCA("quick open across worktrees")}</div>
    <div class="list"></div><div class="foot"><span>↑↓ move</span><span>↵ open</span><span>⇥ next scope</span><span style="margin-left:auto">⌘K</span></div></div></div>`);
  layer().append(el);
  const list = $(".list", el), input = $("input", el);
  const vis = () => items.filter((i) => (scope === "all" || i.k === scope) && (i.t + " " + i.sub).toLowerCase().includes(q));
  const draw = () => { const v = vis(); on = Math.min(on, v.length - 1); list.innerHTML = v.map((i, n) => `<div class="pi ${n === on ? "on" : ""}" data-n="${n}"><span class="kind">${i.k}</span><span>${esc(i.t)}</span><span class="sub">${esc(i.sub)}</span></div>`).join("") || '<div style="padding:14px;color:var(--ctp-overlay1)">Nothing matches</div>'; };
  const pick = (n) => { const i = vis()[n]; if (!i) return; closeAll(); i.go(); render(); };
  draw(); input.focus();
  input.oninput = () => { q = input.value.toLowerCase(); on = 0; draw(); };
  input.onkeydown = (e) => {
    if (e.key === "ArrowDown") { on++; draw(); e.preventDefault(); } else if (e.key === "ArrowUp") { on = Math.max(0, on - 1); draw(); e.preventDefault(); }
    else if (e.key === "Enter") pick(on); else if (e.key === "Escape") closeAll();
    else if (e.key === "Tab") { e.preventDefault(); const ss = ["all", "worktree", "file", "agent", "spaces", "command"]; scope = ss[(ss.indexOf(scope) + 1) % ss.length]; $$("[data-scope]", el).forEach((b) => b.classList.toggle("on", b.dataset.scope === scope)); draw(); }
  };
  el.onclick = (e) => { const s = e.target.closest("[data-scope]"); if (s) { scope = s.dataset.scope; $$("[data-scope]", el).forEach((b) => b.classList.toggle("on", b === s)); draw(); input.focus(); return; } const p = e.target.closest(".pi"); if (p) pick(+p.dataset.n); else if (e.target === el) closeAll(); };
}

/* fan-out / start: a Spaces issue → one or more worktrees with agents */
function fanoutSheet(repo = "term.hut", n = 224, single = false) {
  closeAll();
  const i = issue(repo, n) || ISSUES[repo][0];
  const counts = { claude: single ? 1 : 2, codex: single ? 0 : 1, cursor: 0, opencode: 0 };
  const el = h(`<div class="scrim"><div class="sheet"><h2>${single ? "Start a worktree" : `${I.fan.replace("<svg", '<svg style="width:16px;height:16px"')} Fan out to agents`} ${ORCA(single ? "worktree from a task" : "parallel worktrees")}</h2>
    <p class="lead">${single ? "One worktree, one agent, linked to the issue." : "One prompt, up to five agents, each in its own worktree from the same base. Compare, then merge the winner."}</p>
    <label>Task from Spaces</label><select class="in" id="fo-issue">${ISSUES[repo].filter((x) => !x.closed).map((x) => `<option value="${x.n}" ${x.n === i.n ? "selected" : ""}>#${x.n} ${esc(x.t)}</option>`).join("")}</select>
    <label>Prompt</label><textarea class="in" id="fo-prompt">Fix ${esc(repo)}#${i.n}: ${esc(i.t)}. The issue and its comments are attached. Run the tests before you finish.</textarea>
    <div class="two"><div><label>Base</label><select class="in"><option>main @ 9a83d06</option><option>hut/212-ssh-drop</option></select></div><div><label>Where</label><select class="in"><option>This Mac</option><option>m4mini (SSH)</option><option>dev (SSH)</option></select></div></div>
    <label>Agents</label><div class="agents">${[["claude", "Claude Code", "claude"], ["codex", "Codex", "codex"], ["cursor", "Cursor CLI", "cursor-agent"], ["opencode", "OpenCode", "opencode"]].map(([k, nm, bin]) => `<div class="arow">${k === "claude" ? agentMark("claude") : k === "codex" ? agentMark("codex") : '<span style="width:15px"></span>'}<span class="nm">${nm}<span>${bin}</span></span><div class="step"><button data-d="-1" data-k="${k}">−</button><b data-c="${k}">${counts[k]}</b><button data-d="1" data-k="${k}">+</button></div></div>`).join("")}</div>
    <div class="two"><div><label>Permission mode</label><select class="in"><option>Accept edits</option><option>Plan</option><option>Default</option><option>Bypass</option></select></div><div><label>Branches</label><input class="in" value="hut/${i.n}-${i.t.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 22)}-{a,b,c}" title="hut/&lt;n&gt;-… links the branch to issue n on Spaces when pushed" style="font:11.5px var(--font-mono)"></div></div>
    <div class="acts"><span class="hint" id="fo-hint"></span><button class="btn" data-x>Cancel</button><button class="btn pri" id="fo-go"></button></div></div></div>`);
  layer().append(el);
  const sum = () => Object.values(counts).reduce((a, b) => a + b, 0);
  const upd = () => { for (const k in counts) $(`[data-c="${k}"]`, el).textContent = counts[k]; const s = sum(); $("#fo-go", el).textContent = s === 1 ? "Create worktree" : `Create ${s} worktrees`; $("#fo-go", el).disabled = !s; $("#fo-hint", el).textContent = s >= 5 ? "Five is the most at once" : "⌘↵ to create"; };
  upd();
  el.onclick = (e) => {
    const b = e.target.closest("[data-d]");
    if (b) { const k = b.dataset.k, d = +b.dataset.d; if (d > 0 && sum() >= 5) return; counts[k] = Math.max(0, counts[k] + d); upd(); return; }
    if (e.target.closest("[data-x]") || e.target === el) return closeAll();
    if (e.target.closest("#fo-go")) {
      const num = +$("#fo-issue", el).value, iss = issue(repo, num), s = sum();
      const slug = iss.t.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 18);
      const made = [];
      Object.entries(counts).forEach(([k, c]) => { for (let j = 0; j < c; j++) made.push(k); });
      const letters = "abcde";
      made.forEach((a, j) => {
        const id = `n${num}${j}`;
        if (wt(id)) return;
        WT.push({ id, repo, race: s > 1 ? num : undefined, name: s > 1 ? `${iss.t.split(" ").slice(0, 4).join(" ")} · ${letters[j].toUpperCase()}` : iss.t, branch: `hut/${num}-${slug}${s > 1 ? "-" + letters[j] : ""}`, state: "working", agent: a === "codex" ? "codex" : "claude", add: 0, del: 0, issue: num, tests: "—", time: "0s", cost: "0 tok", files: 0, turn: "Reading the issue" });
      });
      iss.wt = s === 1 ? `n${num}0` : undefined; if (s > 1) iss.race = true;
      closeAll(); select(made.length ? `n${num}0` : S.sel); S.view = "sessions"; render();
      toast(`${s} worktree${s > 1 ? "s" : ""} from main · linked to #${num} on Spaces`);
      setTimeout(() => { WT.filter((w) => w.issue === num && w.state === "working").forEach((w, j) => { w.add = 40 + j * 31; w.del = 6 + j * 4; w.files = 2 + j; w.turn = "Editing"; }); render(); }, 4000);
      setTimeout(() => { const f = WT.find((w) => w.issue === num && w.state === "working"); if (f) { f.state = "done"; f.tests = "all pass"; f.unread = true; INBOX.unshift({ id: "x" + num, wt: f.id, st: "done", t: "Finished", s: f.name, when: "now", read: false, go: f.id }); render(); toast(`${f.name} finished`); } }, 9000);
    }
  };
  el.onkeydown = (e) => { if (e.key === "Enter" && e.metaKey) $("#fo-go", el).click(); };
}

function toast(msg, act) {
  $$(".toast").forEach((t) => t.remove());
  const t = h(`<div class="toast">${esc(msg)}${act ? `<button>${act[0]}</button>` : ""}</div>`);
  if (act) $("button", t).onclick = () => { t.remove(); act[1](); };
  document.body.append(t); setTimeout(() => t.remove(), 3800);
}

/* ---------- actions ---------- */
function openIssue(repo, n) { openTab("i" + repo + n, { kind: "issue", title: `#${n}`, repo, n }); S.cur = "i" + n; }
function openPr(repo, n) { openTab("p" + repo + n, { kind: "pr", title: `!${n}`, repo, n }); }
function act(name, d, el) {
  const A = {
    sb: () => { document.body.dataset.files = document.body.dataset.files === "on" ? "off" : "on"; },
    palette, automations: () => openTab("automations", { kind: "automations", title: "Automations" }),
    usage: () => usagePop(), inbox: () => inboxPop(),
    fanout: () => fanoutSheet(d.repo || "term.hut", +d.n || 224, false),
    start: () => fanoutSheet(d.repo, +d.n, true),
    issue: () => openIssue(d.repo, +d.n), pr: () => openPr(d.repo, +d.n),
    run: () => openTab("run" + d.id, { kind: "run", title: `run ${d.id}`, rid: +d.id }),
    compare: () => { const first = WT.find((w) => w.race === +d.race); select(first.id); openTab("cmp" + d.race, { kind: "compare", title: `Compare #${d.race}`, race: +d.race }); },
    goto: () => { select(d.wt); S.view = "sessions"; },
    "goto-diff": () => { select(d.wt); openTab("diff", { kind: "diff", title: "Review" }); },
    diff: () => openTab("diff", { kind: "diff", title: "Review" }),
    browser: () => openTab("browser", { kind: "browser", title: "localhost:5173" }),
    checkpoints: () => { if (d.wt) select(d.wt); openTab("cp", { kind: "checkpoints", title: "Checkpoints" }); },
    cli: () => openTab("cli", { kind: "cli", title: "th" }),
    "cli-next": () => { S.cliN = (S.cliN ?? 2) + 1; },
    "cli-reset": () => { S.cliN = 2; },
    newtab: () => { const m = h(`<div class="menu" style="top:${el.getBoundingClientRect().bottom + 4}px;left:${el.getBoundingClientRect().left}px"><button data-act="cli">Terminal</button><button data-act="browser">Browser ${ORCA("per-worktree browser")}</button><button data-act="diff">Review diff <kbd>⌘⇧Y</kbd></button><button data-act="checkpoints">Checkpoints</button><button data-act="mobile">iPhone companion</button></div>`); closeAll(); layer().append(m); return false; },
    mobile: () => openTab("mobile", { kind: "mobile", title: "iPhone" }),
    wtmenu: () => { wtMenu(el, d.wt); return false; },
    "mark-unread": () => { wt(d.wt).unread = true; INBOX.filter((n) => n.wt === d.wt).forEach((n) => (n.read = false)); toast("Marked unread — it stays bold until you open it"); },
    resume: () => { const w = wt(S.sel); w.ended = false; w.state = "working"; w.turn = "Resumed"; toast("Opened a tab running claude --resume in " + w.branch); },
    design: () => { S.design = !S.design; if (!S.design) S.pick = null; },
    unpick: () => { S.pick = null; },
    "dm-send": () => { const w = wt(S.sel); (S.prompt[w.id] ||= []).push(`${S.pick}.html`, `${S.pick}.png`); const ask = $("#dm-ask")?.value || "tighten on narrow windows"; S.pasted = { ...S.pasted, [w.id]: `${S.pick}: ${ask}` }; S.pick = null; S.design = false; S.active[w.id] = "agent"; toast("Pasted the element into the terminal — not sent"); },
    "note-save": () => { const n = S.notes.find((x) => x.id === +d.note); n.text = $(`[data-note="${d.note}"] textarea`).value || "(empty)"; n.draft = false; },
    "note-cancel": () => { S.notes = S.notes.filter((x) => x.id !== +d.note); },
    "note-del": () => { S.notes = S.notes.filter((x) => x.id !== +d.note); },
    "notes-send": () => { const w = wt(S.sel), ns = S.notes.filter((n) => n.wt === w.id && !n.draft); S.pasted = { ...S.pasted, [w.id]: `Review notes: ${ns.map((n) => `${n.key.split(":")[0].split("/").pop()}:${n.key.match(/\d+$/)[0]} — ${n.text}`).join("; ")}` }; S.active[w.id] = "agent"; toast(`Pasted ${ns.length} note${ns.length > 1 ? "s" : ""} into the terminal — not sent; press ↵ there`); },
    "notes-copy": () => { const ns = S.notes.filter((n) => n.wt === S.sel && !n.draft); toast(`Copied ${ns.length} note${ns.length > 1 ? "s" : ""} as a prompt`); },
    "notes-pr": () => { const ns = S.notes.filter((n) => n.wt === S.sel && !n.draft); toast(`Posted ${ns.length} comments as a pending review on Spaces`); },
    "review-to-agent": () => { const w = wt(d.wt); select(w.id); S.pasted = { ...S.pasted, [w.id]: "Spaces review on !88 — reconnect.rs:88: 8s is long on a LAN, make it a setting or back off?" }; S.active[w.id] = "agent"; toast("Pasted the Spaces review into the terminal — not sent"); },
    merge: () => { S.merged = true; toast("Squash-merged !88 on Spaces · closes #212 · worktree can be archived", ["Archive", () => toast("Archived hut/212-ssh-drop")]); },
    winner: () => { S.winner = d.wt; const w = wt(d.wt); toast(`Keep ${w.branch.slice(-1).toUpperCase()}: push and open a PR on Spaces; remove the other worktrees once their sessions end?`, ["Do it", () => { PULLS["term.hut"].unshift({ n: 89, t: "feat(sidebar): group sessions by host", head: w.branch, state: "open", ci: "run", age: "now", issue: 219, wt: w.id }); w.pr = 89; w.ci = "run"; render(); toast("Opened !89 on Spaces · B and C are removed when their sessions end"); }]); },
    openpr: () => { toast("Pushed and opened a pull request on Spaces — title and body from the agent's summary"); },
    "spaces-web": () => toast("Would open spaces.hutson.cloud in the browser"),
    "fix-ci": () => { fanoutSheet("term.hut", 224, true); },
    "auto-toggle": () => { S.autos[+d.i].on = !S.autos[+d.i].on; },
    "auto-new": () => toast("New automation: trigger (schedule / Spaces event), prompt, host, permission mode"),
    acct: () => { S.acct = d.id; closeAll(); toast(`New agents start as ${d.id === "personal" ? "hutsona@me.com" : "HutsonLabs team"}; running ones keep theirs`); },
    nt: () => { const n = INBOX.find((x) => x.id === d.id); n.read = true; closeAll(); if (n.go === "pr88") openPr("term.hut", 88); else select(n.go); },
    "nt-toggle": () => { const n = INBOX.find((x) => x.id === d.id); n.read = !n.read; render(); inboxPop(); return false; },
    "read-all": () => { INBOX.forEach((n) => (n.read = true)); WT.forEach((w) => (w.unread = false)); render(); inboxPop(); return false; },
    "m-ans": () => { S.mobileAns = d.a; const w = wt("r3"); w.state = "working"; w.turn = "Editing agentSessions.js"; S.answered = { ...S.answered, r3: "Yes, and auto-accept edits (typed 1 from the iPhone's terminal)" }; toast("On the phone: the session's terminal opens; 1 on the key row answers it"); },
    sprepo: () => { S.spRepo = S.spRepo === "term.hut" ? "spaces" : "term.hut"; },
    toast: () => toast(d.msg),
  };
  const r = A[name]?.();
  if (r !== false) { if (!["usage", "inbox", "palette", "fanout", "start", "fix-ci"].includes(name)) closeAll(); render(); }
}

document.addEventListener("click", (e) => {
  if (e.target.closest("#guide")) return;
  const choice = e.target.closest("[data-choice]");
  if (choice) { const w = wt(S.sel); S.answered = { ...S.answered, [w.id]: choice.textContent.replace(/^[❯\s\d.]+/, "") + ` (typed ${choice.dataset.choice} in the terminal)` }; w.state = "working"; w.turn = "Working"; w.unread = false; render(); return; }
  const a = e.target.closest("[data-act]");
  if (a) { e.stopPropagation(); return act(a.dataset.act, a.dataset, a); }
  const v = e.target.closest("[data-view]"); if (v) { S.view = v.dataset.view; return render(); }
  const st = e.target.closest("[data-sptab]"); if (st) { S.spTab = st.dataset.sptab; return render(); }
  const ps = e.target.closest("[data-prsec]"); if (ps) { const t = tabsOf(S.sel).find((x) => x.id === S.active[S.sel]); t.sec = ps.dataset.prsec; return render(); }
  const x = e.target.closest("[data-close]"); if (x) { const tabs = tabsOf(S.sel); S.tabs[S.sel] = tabs.filter((t) => t.id !== x.dataset.close); if (S.active[S.sel] === x.dataset.close) S.active[S.sel] = S.tabs[S.sel][0].id; return render(); }
  const t = e.target.closest("[data-tab]"); if (t) { S.active[S.sel] = t.dataset.tab; return render(); }
  const g = e.target.closest("[data-grp]"); if (g) { S.open[g.dataset.grp] = !S.open[g.dataset.grp]; return render(); }
  const c = e.target.closest(".wt[data-wt]"); if (c) { select(c.dataset.wt); return render(); }
  const gut = e.target.closest(".gut"); if (gut) { const l = gut.closest(".dl"); S.notes.push({ id: Date.now(), wt: S.sel, key: l.dataset.key, text: "", draft: true }); return render(); }
  if (!e.target.closest(".pop,.menu,.scrim")) closeAll();
});
document.addEventListener("contextmenu", (e) => { const c = e.target.closest(".wt[data-wt]"); if (c) { e.preventDefault(); wtMenu({ getBoundingClientRect: () => ({ bottom: e.clientY, left: e.clientX + 180 }) }, c.dataset.wt); } });
document.addEventListener("dragstart", (e) => { const f = e.target.closest("[data-file]"); if (f) e.dataTransfer.setData("text/plain", f.dataset.file); });
document.addEventListener("keydown", (e) => {
  if (e.target.matches?.(".note textarea") && e.key === "Enter" && e.metaKey) { const id = e.target.closest("[data-note]").dataset.note; return act("note-save", { note: id }); }
  if (e.metaKey && e.key.toLowerCase() === "k") { e.preventDefault(); palette(); }
  else if (e.metaKey && e.shiftKey && e.key.toLowerCase() === "n") { e.preventDefault(); fanoutSheet(); }
  else if (e.metaKey && e.key.toLowerCase() === "i") { e.preventDefault(); inboxPop(); }
  else if (e.metaKey && e.shiftKey && e.key.toLowerCase() === "y") { e.preventDefault(); act("diff", {}); }
  else if (e.key === "Escape" && layer().children.length) closeAll();
  else if (/^[123]$/.test(e.key) && !e.target.matches("input,textarea") && $(".term [data-choice]")) $(`.term [data-choice="${e.key}"]`)?.click();
});

/* ---------- routes: one per Orca idea ---------- */
const ROUTES = {
  worktrees: ["Worktree sessions", "each task its own worktree, agent and issue", () => { S.view = "sessions"; select("ssh"); S.active.ssh = "agent"; }],
  fanout: ["Fan out to agents", "one prompt → up to 5 worktrees; compare", () => { S.view = "sessions"; select("r1"); openTab("cmp219", { kind: "compare", title: "Compare #219", race: 219 }); setTimeout(() => fanoutSheet("term.hut", 224), 60); }],
  "spaces-issues": ["Spaces issues", "browse, start a worktree from an issue", () => { S.view = "spaces"; S.spTab = "issues"; select("ssh"); openIssue("term.hut", 212); }],
  "spaces-pr": ["Spaces pull request", "review, checks on spacer runners, merge", () => { S.view = "spaces"; S.spTab = "pulls"; select("ssh"); openPr("term.hut", 88); }],
  "annotate-diff": ["Annotate the AI diff", "comment lines, send to agent or Spaces", () => { S.view = "git"; select("r1"); if (!S.notes.length) S.notes.push({ id: 1, wt: "r1", key: "ui/src/hostGroups.js:a10", text: "Offline servers last — rank() doesn't know about offline yet." }); openTab("diff", { kind: "diff", title: "Review" }); }],
  "design-mode": ["Design mode", "pick an element in the browser → agent", () => { S.view = "sessions"; select("hero"); S.design = true; openTab("browser", { kind: "browser", title: "localhost:5173" }); }],
  inbox: ["Inbox & unread", "who needs you, done, CI", () => { S.view = "sessions"; setTimeout(inboxPop, 60); }],
  usage: ["Usage & accounts", "rate-limit windows, switch account", () => setTimeout(usagePop, 60)],
  "quick-open": ["Quick open", "worktrees, files, agents, Spaces, commands", () => setTimeout(palette, 60)],
  cli: ["th CLI", "script worktrees, browser, notify", () => { select("main"); openTab("cli", { kind: "cli", title: "th" }); }],
  checkpoints: ["Checkpoints", "a snapshot per agent turn; restore", () => { S.view = "git"; select("ssh"); openTab("cp", { kind: "checkpoints", title: "Checkpoints" }); }],
  automations: ["Automations", "scheduled / Spaces-triggered agents", () => { select("main"); openTab("automations", { kind: "automations", title: "Automations" }); }],
  mobile: ["Mobile companion", "notified; answer from the phone", () => { select("r3"); openTab("mobile", { kind: "mobile", title: "iPhone" }); }],
};
function route() {
  const k = location.hash.slice(1);
  closeAll();
  if (ROUTES[k]) ROUTES[k][2]();
  render();
}
function renderGuide() {
  const k = location.hash.slice(1);
  $("#guide").innerHTML = `<button data-g="toggle" title="The mockup's screens (not app UI)">◆ Orca ideas${k && ROUTES[k] ? ` · ${ROUTES[k][0]}` : ""}</button>${S.guide ? `<div class="gp">${Object.entries(ROUTES).map(([id, [t, s]]) => `<a href="#${id}" class="${k === id ? "on" : ""}">${t}<i>${s}</i></a>`).join("")}
    <div class="row"><a href="evaluation.html">Evaluation ↗</a><a href="/comments" target="_blank">Comments</a><label><input type="checkbox" data-g="tags" ${S.tags ? "checked" : ""}> Orca tags</label></div></div>` : ""}`;
}
$("#guide").addEventListener("click", (e) => {
  const g = e.target.closest("[data-g]");
  if (g?.dataset.g === "toggle") { S.guide = !S.guide; renderGuide(); }
  else if (g?.dataset.g === "tags") { S.tags = g.checked; document.documentElement.classList.toggle("notags", !S.tags); }
  else if (e.target.closest("a[href^='#']")) { S.guide = false; setTimeout(renderGuide); }
});

function render() { renderLead(); renderTitle(); renderSidebar(); renderPanel(); renderGuide(); }
addEventListener("hashchange", route);

/* a little life: working agents tick along */
setInterval(() => {
  const w = wt("r2");
  if (w.state === "working" && Math.random() < .25) { w.state = "done"; w.tests = "45/48"; w.add = 104; w.unread = true; INBOX.unshift({ id: "r2d", wt: "r2", st: "done", t: "Finished · 45/48 tests", s: w.name, when: "now", read: false, go: "r2" }); if (!layer().children.length && !document.activeElement?.matches("input,textarea")) render(); }
}, 15000);

route();
