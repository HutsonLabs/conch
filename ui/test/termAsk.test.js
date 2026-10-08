// ⌘I in the terminal, the pure half (ui/src/termAsk.js): the prompt handed to
// the user's own `claude` CLI, the reading of what comes back, and the
// destructive-command check that decides the warning and the Dry run button.
//
// Nothing here touches the DOM or Tauri; termAskUi.js is the popover over it.
import { test, expect } from "bun:test";
import {
  buildAskPrompt, parseAnswer, cleanCommand, detectDestructive, trimOutput, contextChip,
  shellName, tailLines, MAX_BLOCKS, MAX_COMMAND_CHARS,
} from "../src/termAsk.js";

// ---- The prompt ----------------------------------------------------------

test("the prompt carries the host, OS, shell, cwd and the request", () => {
  const p = buildAskPrompt({
    request: "delete rotated logs older than 14 days",
    remote: "deploy@build-01",
    os: "Linux 6.8.0-45-generic x86_64", distro: "Ubuntu 24.04.1 LTS", shell: "/usr/bin/zsh",
    cwd: "/home/deploy/srv/api",
  });
  // Remote is not a lesser mode: the facts are the remote's, and it says so.
  expect(p).toContain("Host: deploy@build-01 (remote, over SSH)");
  expect(p).toContain("OS: Ubuntu 24.04.1 LTS (Linux 6.8.0-45-generic x86_64)");
  expect(p).toContain("Shell: zsh (/usr/bin/zsh)");
  expect(p).toContain("Working directory: /home/deploy/srv/api");
  expect(p.trimEnd().endsWith("Request: delete rotated logs older than 14 days")).toBe(true);
  // The reply format the parser reads.
  expect(p).toContain("<command>");
  expect(p).toContain("<explain>");
  expect(p).toContain("<dryrun>");
});

test("a local anchor says this machine, and missing facts are left out rather than blank", () => {
  const p = buildAskPrompt({ request: "x", os: "Darwin 27.0.0 arm64", distro: "macOS 27.0" });
  expect(p).toContain("Host: this machine");
  expect(p).toContain("OS: macOS 27.0 (Darwin 27.0.0 arm64)");
  expect(p).not.toContain("Shell:");
  expect(p).not.toContain("Working directory:");
});

test("recent blocks go in oldest first, at most MAX_BLOCKS, with exit and the tail of the output", () => {
  const blocks = [
    { command: "ls", exit: 0, output: "a\nb" },
    { command: "make", exit: 2, output: Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n") },
    { command: "", exit: 0, output: "skipped: no command line" },
    { command: "du -sh *", exit: 0, output: "4.1G\tlogs" },
    { command: "git status", exit: null, output: "" },
  ];
  const p = buildAskPrompt({ request: "x", blocks });
  expect(MAX_BLOCKS).toBe(3);
  expect(p).not.toContain("$ ls");
  expect(p).toContain("$ make (exit 2)");
  // The tail: the error is at the end of a failed build.
  expect(p).toContain("line 39");
  expect(p).not.toContain("line 3\n");
  expect(p).toContain("earlier lines)");
  expect(p.indexOf("$ make")).toBeLessThan(p.indexOf("$ du -sh *"));
  expect(p).toContain("$ git status\n\n"); // no exit, no output: just the line
  expect(p).not.toContain("skipped");
});

test("a Refine carries the conversation and asks for the revised command", () => {
  const p = buildAskPrompt({
    request: "only under logs/",
    turns: [{ request: "delete old logs", command: "find . -name '*.log' -delete" }],
  });
  expect(p).toContain("Request: delete old logs\nYou answered: <command>find . -name '*.log' -delete</command>");
  expect(p).toContain("Follow-up (answer with the revised command): only under logs/");
  expect(p).not.toMatch(/\nRequest: only under logs/);
});

test("trimOutput keeps the tail within both budgets and says what it dropped", () => {
  expect(trimOutput("")).toBe("");
  expect(trimOutput("a\nb\n\n")).toBe("a\nb");
  const t = trimOutput("1\n2\n3\n4\n5", { maxLines: 2 });
  expect(t).toBe("… (3 earlier lines)\n4\n5");
  const wide = trimOutput(["x".repeat(50), "y".repeat(50), "z".repeat(50)].join("\n"), { maxLines: 10, maxChars: 120 });
  expect(wide.endsWith("z".repeat(50))).toBe(true);
  expect(wide).not.toContain("x");
  expect(trimOutput("q".repeat(5000), { maxChars: 100 }).length).toBe(100);
  // Lines the caller never read (terminals.js reads only the tail rows) are
  // counted into the marker, with or without a cut of its own.
  expect(trimOutput("4\n5", { maxLines: 2, earlier: 3 })).toBe("… (3 earlier lines)\n4\n5");
  expect(trimOutput("3\n4\n5", { maxLines: 2, earlier: 1 })).toBe("… (2 earlier lines)\n4\n5");
  expect(buildAskPrompt({ request: "x", blocks: [{ command: "make", exit: 2, output: "boom", earlier: 1 }] }))
    .toContain("$ make (exit 2)\n… (1 earlier line)\nboom");
});

test("the context chip names the system, the shell and the cwd", () => {
  expect(contextChip({ os: "Linux 6.8.0 x86_64", distro: "Ubuntu 24.04.1 LTS", shell: "/usr/bin/zsh", cwd: "~/srv/api" }))
    .toBe("Ubuntu · zsh · ~/srv/api");
  expect(contextChip({ os: "Darwin 27.0.0 arm64", distro: "macOS 27.0", shell: "/bin/zsh", cwd: "" })).toBe("macOS · zsh");
  expect(contextChip({ os: "Linux 6.8.0 x86_64", distro: "", shell: "", cwd: "/srv" })).toBe("Linux · /srv");
  expect(shellName("/opt/homebrew/bin/fish")).toBe("fish");
  expect(shellName(null)).toBe("");
});

// ---- Reading the answer --------------------------------------------------

test("a tagged answer yields the command, the one-line explanation and the dry run", () => {
  const a = parseAnswer(
    "<command>find logs -name '*.log.*' -mtime +14 | xargs -r rm --</command>\n" +
    "<explain>Finds rotated logs older\n than 14 days and removes them.</explain>\n" +
    "<dryrun>find logs -name '*.log.*' -mtime +14 | xargs -r ls -l --</dryrun>",
  );
  expect(a.command).toBe("find logs -name '*.log.*' -mtime +14 | xargs -r rm --");
  expect(a.explain).toBe("Finds rotated logs older than 14 days and removes them.");
  expect(a.dryRun).toBe("find logs -name '*.log.*' -mtime +14 | xargs -r ls -l --");
});

test("a command never ends in a newline: Insert must not press Enter by accident", () => {
  const a = parseAnswer("<command>\nls -la\n\n</command><explain>Lists.</explain>");
  expect(a.command).toBe("ls -la");
  expect(cleanCommand("git status\r\n")).toBe("git status");
  // A multi-line command keeps its inner lines (the paste gate looks at those).
  expect(cleanCommand("for f in *; do\n  echo $f\ndone\n")).toBe("for f in *; do\n  echo $f\ndone");
});

test("fences, inline code and a pasted '$ ' prompt are scrubbed off the command", () => {
  expect(cleanCommand("```bash\nls -la\n```")).toBe("ls -la");
  expect(cleanCommand("`ls -la`")).toBe("ls -la");
  expect(cleanCommand("$ ls -la")).toBe("ls -la");
  // Only a leading prompt: a $ inside the command is the shell's.
  expect(cleanCommand("echo $HOME")).toBe("echo $HOME");
  expect(cleanCommand("x".repeat(MAX_COMMAND_CHARS + 50)).length).toBe(MAX_COMMAND_CHARS);
});

test("an answer that ignored the tags still gives up its command", () => {
  const fenced = parseAnswer("Here you go:\n```sh\ndu -sh * | sort -h\n```\nSorts by size.");
  expect(fenced.command).toBe("du -sh * | sort -h");
  expect(fenced.explain).toBe("Here you go: Sorts by size.");
  expect(parseAnswer("du -sh *").command).toBe("du -sh *");
  // Prose only: no command, and the prose is the explanation.
  const prose = parseAnswer("I can't do that from a shell.\nIt needs a GUI.");
  expect(prose.command).toBe("");
  expect(prose.explain).toBe("I can't do that from a shell. It needs a GUI.");
  expect(parseAnswer("   ")).toBeNull();
  expect(parseAnswer(null)).toBeNull();
});

test("an empty <command> is the model declining, with its reason", () => {
  const a = parseAnswer("<command></command><explain>That needs root on another machine.</explain>");
  expect(a.command).toBe("");
  expect(a.explain).toBe("That needs root on another machine.");
  expect(a.dryRun).toBe("");
});

// ---- Destructive commands ------------------------------------------------

const D = (cmd) => detectDestructive(cmd);

test("the obvious destroyers are flagged", () => {
  expect(D("rm -rf build")).toEqual(["deletes files"]);
  expect(D("sudo rm /etc/hosts")).toEqual(["deletes files"]);
  expect(D("/bin/rm x")).toEqual(["deletes files"]);
  expect(D("dd if=disk.img of=/dev/disk4 bs=4m")).toEqual(["writes raw blocks (dd of=)"]);
  expect(D("mkfs.ext4 /dev/sdb1")).toEqual(["formats a filesystem"]);
  expect(D("mkfs -t xfs /dev/sdb1")).toEqual(["formats a filesystem"]);
  expect(D("chmod -R 777 .")).toEqual(["changes permissions recursively"]);
  expect(D("chown -R me:staff ~/x")).toEqual(["changes ownership recursively"]);
  expect(D("shred -u secrets.txt")).toEqual(["destroys file contents"]);
  expect(D("diskutil eraseDisk APFS X disk4")).toEqual(["erases a disk"]);
});

test("rm hiding in a pipeline, a chain, xargs or find is still rm", () => {
  expect(D("find logs -name '*.log.*' -mtime +14 | xargs -r rm --")).toEqual(["deletes files"]);
  expect(D("ls *.tmp | xargs -I {} rm {}")).toEqual(["deletes files"]);
  expect(D("cd build && rm -rf *")).toEqual(["deletes files"]);
  expect(D("find . -name '*.pyc' -delete")).toEqual(["deletes what it finds"]);
  expect(D("find . -name '*.pyc' -exec rm {} +")).toEqual(["deletes what it finds"]);
  expect(D("FOO=1 rm x")).toEqual(["deletes files"]);
  expect(D("echo $(rm x)")).toEqual(["deletes files"]);
});

test("git's history- and worktree-destroying forms are flagged, its everyday ones are not", () => {
  expect(D("git push -f origin main")).toEqual(["force-pushes, rewriting the remote branch"]);
  expect(D("git push --force")).toEqual(["force-pushes, rewriting the remote branch"]);
  expect(D("git push --force-with-lease")).toEqual(["force-pushes, rewriting the remote branch"]);
  expect(D("git push origin +main")).toEqual(["force-pushes, rewriting the remote branch"]);
  expect(D("git reset --hard HEAD~1")).toEqual(["discards uncommitted changes (reset --hard)"]);
  expect(D("git clean -fdx")).toEqual(["deletes untracked files"]);
  expect(D("git checkout -- .")).toEqual(["discards changes to files"]);
  expect(D("git branch -D old")).toEqual(["force-deletes a branch"]);
  expect(D("git stash drop")).toEqual(["drops stashed changes"]);
  for (const ok of ["git push", "git push -u origin feat", "git push --follow-tags", "git reset HEAD~1",
    "git clean -n", "git checkout main", "git restore --staged f", "git branch -d merged", "git stash list"]) {
    expect(D(ok)).toEqual([]);
  }
});

test("SQL that drops or empties is flagged, inside the quotes it lives in", () => {
  expect(D(`psql -c "DROP TABLE users"`)).toEqual(["drops a database object"]);
  expect(D(`mysql -e 'drop database prod'`)).toEqual(["drops a database object"]);
  expect(D(`psql -c "TRUNCATE events"`)).toEqual(["empties a table (TRUNCATE)"]);
  expect(D(`sqlite3 db "DELETE FROM sessions"`)).toEqual(["deletes every row (DELETE without WHERE)"]);
  expect(D(`sqlite3 db "DELETE FROM sessions WHERE expired = 1"`)).toEqual([]);
  // The shell's truncate is about files, not tables.
  expect(D("truncate -s 0 app.log")).toEqual(["truncates files"]);
});

test("a > redirect onto a file is an overwrite; >>, 2>&1 and /dev/null are not", () => {
  expect(D("echo hi > notes.txt")).toEqual(["overwrites notes.txt"]);
  expect(D("sort data.csv >| data.csv")).toEqual(["overwrites data.csv"]);
  expect(D("make 2> errors.log")).toEqual(["overwrites errors.log"]);
  expect(D("echo hi >> notes.txt")).toEqual([]);
  expect(D("make 2>&1 | tee -a build.log")).toEqual([]);
  expect(D("cmd > /dev/null 2>&1")).toEqual([]);
});

test("words inside quotes are not commands, and plain reads are not destructive", () => {
  expect(D(`echo "rm -rf /"`)).toEqual([]);
  expect(D(`grep '>' file.txt`)).toEqual([]);
  expect(D(`git commit -m "remove the > operator and rm calls"`)).toEqual([]);
  for (const ok of ["ls -la", "du -sh * | sort -h | tail -3", "find . -name '*.log'", "rmdir empty",
    "chmod +x run.sh", "docker ps", "kubectl get pods", "", null]) {
    expect(D(ok)).toEqual([]);
  }
});

test("several reasons are each listed once", () => {
  expect(D("rm a && rm b > out.txt")).toEqual(["deletes files", "overwrites out.txt"]);
});

// ---- One tail rule for xterm rows and tmux's copies ---------------------------

const reader = (lines) => {
  let i = lines.length;
  return () => (i > 0 ? lines[--i] : null);
};

test("tailLines keeps the last lines within both caps, the way trimOutput cuts", () => {
  const lines = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`);
  expect(tailLines(reader(lines), { maxLines: 3, maxChars: 1000 })).toEqual({
    lines: ["line 48", "line 49", "line 50"], shifted: 0,
  });
  // The char cap: whole lines from the top go until it fits (and the line
  // read past it is counted as shifted, not lost).
  const r = tailLines(reader(lines), { maxLines: 40, maxChars: 20 });
  expect(r.lines).toEqual(["line 49", "line 50"]);
  expect(r.lines.join("\n").length).toBeLessThanOrEqual(20);
  expect(r.shifted).toBe(1);
  // One line longer than the cap keeps its end.
  expect(tailLines(reader(["x".repeat(50)]), { maxLines: 5, maxChars: 10 }).lines).toEqual(["x".repeat(10)]);
  // Trailing blank lines are not output.
  expect(tailLines(reader(["a", "b", "", ""]), { maxLines: 2, maxChars: 100 }).lines).toEqual(["a", "b"]);
  // Agrees with trimOutput on the same text.
  const text = lines.join("\n");
  const { lines: kept } = tailLines(reader(lines), { maxLines: 15, maxChars: 60 });
  expect(trimOutput(kept.join("\n"), { maxLines: 15, maxChars: 60, earlier: 50 - kept.length }))
    .toBe(trimOutput(text, { maxLines: 15, maxChars: 60 }));
});

test("tailLines keeps room for a note inside the caps", () => {
  const note = "… some lines were skipped";
  const lines = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`);
  const r = tailLines(reader(lines), { maxLines: 5, maxChars: 60, note });
  const out = [...r.lines, note].join("\n");
  expect(out.length).toBeLessThanOrEqual(60);
  expect(r.lines.length + 1).toBeLessThanOrEqual(5);
  expect(r.lines.at(-1)).toBe("line 50");
  // A cap too small for the note still keeps a line, never a negative cut.
  expect(tailLines(reader(lines), { maxLines: 1, maxChars: 5, note }).lines.length).toBe(1);
});
