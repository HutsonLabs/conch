// Pins ui/src/editorTerminal.js: the editor→terminal rules — what "run this"
// sends and how it is framed so the shell gets it in one piece, how a path is
// spelled for a shell, and which shell a file may be sent to at all (only one
// on the file's own host).
import { test, expect } from "bun:test";
import {
  textToRun,
  wrapForShell,
  shellQuote,
  cdCommand,
  dirOf,
  pathForTerminal,
  terminalForFile,
} from "../src/editorTerminal.js";

const SSH = { host: "box", user: "dev", port: 22 };
const SSH_OTHER = { host: "other", user: "dev", port: 22 };

// --- textToRun ------------------------------------------------------------

test("textToRun prefers the selection over the current line", () => {
  expect(textToRun("ls -la", "echo line")).toBe("ls -la");
});

test("textToRun falls back to the current line when nothing is selected", () => {
  expect(textToRun("", "echo line")).toBe("echo line");
  expect(textToRun(null, "echo line")).toBe("echo line");
  expect(textToRun(undefined, "echo line")).toBe("echo line");
});

test("textToRun trims one trailing newline but keeps inner ones", () => {
  expect(textToRun("ls\n", "")).toBe("ls");
  expect(textToRun("ls\r\n", "")).toBe("ls");
  expect(textToRun("a\nb\n", "")).toBe("a\nb");
  // Only one: a deliberate blank last line is still the user's.
  expect(textToRun("a\n\n", "")).toBe("a\n");
});

test("textToRun is empty when there is nothing to run", () => {
  expect(textToRun("", "")).toBe("");
  expect(textToRun("", "   ")).toBe("");
  expect(textToRun(null, null)).toBe("");
});

// --- wrapForShell ---------------------------------------------------------

test("wrapForShell leaves a single line bare and ends it with Enter", () => {
  // \r, not \n: that is the byte runCommandInShell writes for Enter, and it
  // is what a PTY in cooked mode reads as end-of-line.
  expect(wrapForShell("ls -la")).toBe("ls -la\r");
});

test("wrapForShell brackets a multi-line selection so the shell inserts, not runs, each line", () => {
  expect(wrapForShell("a\nb")).toBe("\x1b[200~a\nb\x1b[201~\r");
});

test("wrapForShell strips a single trailing newline before wrapping", () => {
  expect(wrapForShell("ls\n")).toBe("ls\r");
  expect(wrapForShell("a\nb\n")).toBe("\x1b[200~a\nb\x1b[201~\r");
  expect(wrapForShell("a\nb\r\n")).toBe("\x1b[200~a\nb\x1b[201~\r");
});

test("wrapForShell always ends with exactly one Enter", () => {
  for (const s of ["x", "x\n", "a\nb", "a\nb\n"]) {
    const out = wrapForShell(s);
    expect(out.endsWith("\r")).toBe(true);
    expect(out.endsWith("\r\r")).toBe(false);
  }
});

test("wrapForShell without bracketed paste falls back to Enter between lines", () => {
  // A receiver that never turned DECSET 2004 on would echo the markers as
  // keystrokes; the honest fallback is the line-by-line send xterm's own
  // paste() makes (\n → \r).
  expect(wrapForShell("a\nb", { bracketed: false })).toBe("a\rb\r");
  expect(wrapForShell("a\r\nb", { bracketed: false })).toBe("a\rb\r");
});

test("wrapForShell of nothing is nothing", () => {
  expect(wrapForShell("")).toBe("");
  expect(wrapForShell(null)).toBe("");
});

// --- shellQuote / cdCommand -----------------------------------------------

test("shellQuote leaves a plain path bare", () => {
  expect(shellQuote("/Users/dev/repos/app/src/main.rs")).toBe("/Users/dev/repos/app/src/main.rs");
  expect(shellQuote("src/a-b_c.d")).toBe("src/a-b_c.d");
});

test("shellQuote single-quotes spaces and shell metacharacters", () => {
  expect(shellQuote("/Users/dev/My Docs/x.txt")).toBe("'/Users/dev/My Docs/x.txt'");
  expect(shellQuote("/tmp/$HOME/x")).toBe("'/tmp/$HOME/x'");
  expect(shellQuote("/tmp/`id`/x")).toBe("'/tmp/`id`/x'");
  expect(shellQuote("/tmp/a;rm -rf b")).toBe("'/tmp/a;rm -rf b'");
  expect(shellQuote("/tmp/a\"b")).toBe("'/tmp/a\"b'");
  expect(shellQuote("/tmp/a*b")).toBe("'/tmp/a*b'");
});

test("shellQuote escapes a single quote as '\\''", () => {
  expect(shellQuote("/tmp/it's here")).toBe("'/tmp/it'\\''s here'");
});

test("shellQuote of the empty string is an empty pair of quotes", () => {
  expect(shellQuote("")).toBe("''");
});

test("cdCommand goes through shellQuote", () => {
  expect(cdCommand("/Users/dev/repos/app")).toBe("cd /Users/dev/repos/app");
  expect(cdCommand("/Users/dev/My Docs")).toBe("cd '/Users/dev/My Docs'");
  expect(cdCommand("/tmp/it's")).toBe("cd '/tmp/it'\\''s'");
});

test("dirOf is the file's directory, and the root stays the root", () => {
  expect(dirOf("/a/b/c.txt")).toBe("/a/b");
  expect(dirOf("/c.txt")).toBe("/");
  expect(dirOf("/a/b/")).toBe("/a/b");
  expect(dirOf("")).toBe("");
});

// --- pathForTerminal ------------------------------------------------------

test("pathForTerminal is relative when the file is inside the terminal's cwd", () => {
  expect(pathForTerminal("/a/b/src/main.rs", "/a/b")).toBe("src/main.rs");
  expect(pathForTerminal("/a/b/README", "/a/b")).toBe("README");
});

test("pathForTerminal tolerates a trailing slash on the cwd", () => {
  expect(pathForTerminal("/a/b/src/main.rs", "/a/b/")).toBe("src/main.rs");
});

test("pathForTerminal is '.' when the file is the cwd itself", () => {
  expect(pathForTerminal("/a/b", "/a/b")).toBe(".");
  expect(pathForTerminal("/a/b/", "/a/b")).toBe(".");
});

test("pathForTerminal is absolute for a prefix that is not a directory boundary", () => {
  expect(pathForTerminal("/a/bc/x", "/a/b")).toBe("/a/bc/x");
  expect(pathForTerminal("/a/b", "/a/bc")).toBe("/a/b");
});

test("pathForTerminal is absolute outside the cwd, or when the cwd is unknown", () => {
  expect(pathForTerminal("/etc/hosts", "/a/b")).toBe("/etc/hosts");
  expect(pathForTerminal("/a/b/x", null)).toBe("/a/b/x");
  expect(pathForTerminal("/a/b/x", "")).toBe("/a/b/x");
  expect(pathForTerminal("/a/b/x", undefined)).toBe("/a/b/x");
});

test("pathForTerminal is relative at the filesystem root too", () => {
  expect(pathForTerminal("/etc/hosts", "/")).toBe("etc/hosts");
});

// --- terminalForFile ------------------------------------------------------

test("terminalForFile picks a shell on the file's host, the focused one first", () => {
  const shells = [
    { termId: "t1", conn: SSH, focused: false },
    { termId: "t2", conn: SSH, focused: true },
    { termId: "t3", conn: null, focused: false },
  ];
  expect(terminalForFile(SSH, shells)?.termId).toBe("t2");
  expect(terminalForFile(null, shells)?.termId).toBe("t3");
});

test("terminalForFile falls back to the first shell on that host when none is focused", () => {
  const shells = [
    { termId: "t1", conn: null, focused: true },
    { termId: "t2", conn: SSH, focused: false },
    { termId: "t3", conn: SSH, focused: false },
  ];
  expect(terminalForFile(SSH, shells)?.termId).toBe("t2");
});

test("terminalForFile never crosses hosts: null when no shell is on the file's host", () => {
  const shells = [{ termId: "t1", conn: SSH, focused: true }];
  expect(terminalForFile(null, shells)).toBeNull();
  expect(terminalForFile(SSH_OTHER, shells)).toBeNull();
  expect(terminalForFile(SSH, [])).toBeNull();
});

test("terminalForFile treats an undefined file conn as local", () => {
  const shells = [{ termId: "t1", conn: null, focused: true }];
  expect(terminalForFile(undefined, shells)?.termId).toBe("t1");
});

test("terminalForFile matches an SSH host on its key, not object identity", () => {
  const shells = [{ termId: "t1", conn: { ...SSH }, focused: true }];
  expect(terminalForFile({ ...SSH }, shells)?.termId).toBe("t1");
  // A different port is a different pool key, hence a different host.
  expect(terminalForFile({ ...SSH, port: 2222 }, shells)).toBeNull();
});
