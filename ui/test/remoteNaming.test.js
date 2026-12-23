// A workspace on another machine is a remote server (owner request
// 2026-09-26, Zed's "Remote Projects" / "Connect to a server"); SSH is only
// the connection method. So the word SSH may reach the user only where it
// names the mechanism they have to act on — a key, ~/.ssh/config, the
// method line in the connect dialog — and every one of those is listed in
// KEPT below with its reason. Everywhere else a workspace, a host tag or a
// chip says "remote".
//
// The scan reads each module's string literals (comments cut out, regex
// literals skipped) and index.html's text and user-facing attributes. It
// counts the standalone word only: `~/.ssh`, `ssh-agent`, `ssh_probe`,
// `ssh://state`, `ssh:@host` keys and `ssh-modal` class names are code or
// paths, not the word. A literal that is one bare token (`"ssh"`) is a value
// — a conn kind, a hostKind — unless it is handed straight to the page as
// text (el(…, "ssh"), textContent = "ssh"), which is how the chips were
// written. Command names, event names, CSS classes and file names keep
// their ssh: renaming them is not this change.
//
// The surfaces themselves are pinned where they render: the newAgent and
// agentContextCard tests here, and the titlebar chip, workspace menu, connect dialog and tree
// delete confirmation in ui/e2e/remoteNaming.test.js.
import { test, expect } from "bun:test";
import { readdirSync, readFileSync } from "fs";
import { join } from "path";

const UI = join(import.meta.dir, "..");
const SRC = join(UI, "src");
const REPO = join(UI, "..");

/// The kept strings: file, a substring of the literal, and why SSH stays.
const KEPT = [
  { file: "sshModal.js", text: "Connects over SSH using your ~/.ssh keys and config",
    why: "the connect dialog's method line: SSH is how it connects, and your keys and config are what it uses" },
  { file: "sshModal.js", text: "No SSH key found on this Mac.",
    why: "the missing thing is an SSH key, which the fix creates in ~/.ssh" },
  { file: "sshModal.js", text: "No SSH key found on this machine.",
    why: "the same note off a Mac (platform.js isMacHere)" },
  { file: "connectStages.js", text: " over SSH",
    why: "the iPhone's first connect stage only (\"Connecting over SSH\", done \"Signed in over SSH\"): SSH is how the connect starts; every later stage and state names conch-server (owner, 2026-12; connectStages.test.js pins that)" },
];

/// The standalone word, either case: not part of a path (~/.ssh), a
/// hyphenated or underscored name (ssh-agent, ssh_probe), a scheme or key
/// prefix (ssh://, ssh:@host) or a file name (ssh.rs).
const WORD = /(?<![\w\-./~:@$])ssh(?![\w\-:/]|\.\w)/i;

/// A literal that is a single bare token: a value, not prose.
const TOKEN = /^[\w\-:.]+$/;

/// A line that hands its literal to the page as text.
const TEXT_SINK =
  /\b(?:el|div|mkBtn)\(|\.(?:textContent|innerText|title|placeholder)\s*=|setAttribute\(\s*["'](?:title|data-tip|aria-label|placeholder)["']/;

/// Every string and template literal in `src` with its line number; comments
/// are skipped, and so are regex literals (a `/` where an expression may
/// start, the usual heuristic).
function literals(src) {
  const out = [];
  let i = 0;
  let line = 1;
  let prev = ""; // the last significant character of code
  let code = ""; // code so far, for the `return /re/` case
  const advance = (to) => {
    for (let k = i; k < to && k < src.length; k++) if (src[k] === "\n") line++;
    i = to;
  };
  while (i < src.length) {
    const c = src[i];
    const two = src.slice(i, i + 2);
    if (two === "//") {
      const end = src.indexOf("\n", i);
      advance(end < 0 ? src.length : end);
    } else if (two === "/*") {
      const end = src.indexOf("*/", i + 2);
      advance(end < 0 ? src.length : end + 2);
    } else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === "\\" ? 2 : 1;
      out.push({ line, text: src.slice(i + 1, j) });
      code += src.slice(i, j + 1);
      advance(j + 1);
      prev = c;
    } else if (c === "/" && regexMayStart(prev, code)) {
      let j = i + 1;
      let inClass = false;
      while (j < src.length && src[j] !== "\n") {
        if (src[j] === "\\") j += 2;
        else if (src[j] === "[") (inClass = true), j++;
        else if (src[j] === "]") (inClass = false), j++;
        else if (src[j] === "/" && !inClass) break;
        else j++;
      }
      code += src.slice(i, j + 1);
      advance(j + 1);
      prev = "/";
    } else {
      code += c;
      if (!/\s/.test(c)) prev = c;
      advance(i + 1);
    }
  }
  return out;
}

const regexMayStart = (prev, code) =>
  prev === "" || "(,=:[!&|?{};+-*%<>~^".includes(prev) || /\b(return|typeof|case)$/.test(code.trimEnd());

/// Every module in ui/src (recursively), as { file, src }.
function modules() {
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".js")) out.push({ file: p.slice(SRC.length + 1), src: readFileSync(p, "utf8") });
    }
  };
  walk(SRC);
  return out;
}

const kept = (file, text) => KEPT.some((k) => k.file === file && text.includes(k.text));

/// The user-facing literals in `file`'s `src` that say SSH, as
/// `file:line: text`: prose with the word in it, and bare `ssh` tokens
/// handed to the page as text.
function sshStrings(file, src) {
  const lines = src.split("\n");
  const found = [];
  for (const { line, text } of literals(src)) {
    if (!WORD.test(text) || kept(file, text)) continue;
    if (TOKEN.test(text) && !TEXT_SINK.test(lines[line - 1])) continue;
    found.push(`${file}:${line}: ${text}`);
  }
  return found;
}

/// index.html's text nodes and user-facing attribute values, with <style>,
/// <script> and comments cut out, as `index.html: text`.
function htmlStrings(html) {
  const body = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<style\b[\s\S]*?<\/style>/gi, "")
    .replace(/<script\b[\s\S]*?<\/script>/gi, "");
  const out = [];
  for (const m of body.matchAll(/>([^<]+)</g)) {
    const t = m[1].trim();
    if (t) out.push(t);
  }
  for (const m of body.matchAll(/\s(?:title|placeholder|aria-label|data-tip|alt)="([^"]*)"/g)) out.push(m[1]);
  return out.filter((t) => WORD.test(t)).map((t) => `index.html: ${t}`);
}

test("the scan tells the word from paths, names and values", () => {
  // Guards the scan below: one that missed these would pass vacuously, and
  // one that flagged the others would fail on code that has nothing to say.
  for (const said of ["ssh", "SSH", "+ SSH into a project", "ssh deck.local", "over SSH.", "Project folder — ssh ${h}"]) {
    expect([said, WORD.test(said)]).toEqual([said, true]);
  }
  for (const code of ["~/.ssh/config", "ssh-agent", "ssh_probe", "ssh://state", "ssh:@deck.local:0", "modal ssh-modal", "ssh.rs", "openSshModal"]) {
    expect([code, WORD.test(code)]).toEqual([code, false]);
  }
  const src = [
    'const k = kind ?? "ssh"; // an ssh conn',
    'chip.textContent = "ssh";',
    'head.appendChild(el("span", "host-chip", "ssh"));',
    "const r = /[\"'`]ssh /g;",
    'toast(`Project folder — ssh ${label}`);',
  ].join("\n");
  expect(sshStrings("x.js", src)).toEqual([
    "x.js:2: ssh",
    "x.js:3: ssh",
    "x.js:5: Project folder — ssh ${label}",
  ]);
  expect(htmlStrings('<style>.ssh-x{}</style><!-- SSH --><span id="c" hidden>ssh</span><b title="via SSH">x</b>'))
    .toEqual(["index.html: ssh", "index.html: via SSH"]);
});

test("no user-facing string in ui/src says SSH outside the kept mechanism strings", () => {
  const found = modules().flatMap(({ file, src }) => sshStrings(file, src));
  expect(found).toEqual([]);
});

test("no text in index.html says SSH", () => {
  expect(htmlStrings(readFileSync(join(UI, "index.html"), "utf8"))).toEqual([]);
});

test("every kept SSH string is still said where it is listed", () => {
  // A kept string that moved or went away would leave a stale exemption.
  const missing = KEPT.filter((k) => !readFileSync(join(SRC, k.file), "utf8").includes(k.text))
    .map((k) => `${k.file}: ${k.text}`);
  expect(missing).toEqual([]);
});

test("the retired wording is gone from ui/src's strings", () => {
  const retired = [
    "SSH into a project",
    "Project connection",
    "Project folder — ssh",
    "no Trash over SSH",
    "remote · ssh",
    "connected SSH host",
    "on SSH hosts",
    "+ Remote project",
    "Reconnect project",
  ];
  const found = modules().flatMap(({ file, src }) =>
    literals(src).flatMap(({ line, text }) =>
      retired.filter((r) => text.includes(r)).map((r) => `${file}:${line}: ${r}`)));
  expect(found).toEqual([]);
});

test("the docs name the entry points the UI shows, and call the host a remote server", () => {
  for (const doc of ["README.md"]) {
    const text = readFileSync(join(REPO, doc), "utf8");
    expect([doc, text.includes("+ Connect a server…")]).toEqual([doc, true]);
    expect([doc, text.includes("Connect to a remote server")]).toEqual([doc, true]);
    const ssh = [...text.matchAll(/\bSSH (?:hosts?|workspaces?|connection dialog|into a project)\b/g)].map((m) => m[0]);
    expect([doc, ssh]).toEqual([doc, []]);
  }
});
