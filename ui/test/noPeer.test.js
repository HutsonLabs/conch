// Device pairing is gone from the UI (owner decision 2026-09-26; the Rust
// side is pinned by src-tauri/tests/no_peer.rs). SSH is the only remote
// transport, so nothing in ui/src may still offer, render or talk about a
// paired device: no peerPair.js or pairingChip.js, no Pairing pane or
// titlebar pill, no "+ Project on a device", no peer badges, no mirrored
// device workspaces, no `{kind: "peer"}` conns, no `peer_*`/`pairing_*`
// commands and no `peer://` events.
//
// The scan reads each module's code with its comments cut out, and splits
// identifiers and string literals into words (`addPeerFolder` → add, peer,
// folder; `"peer://anchors"` → peer, anchors), so a word only counts where
// it is code. That keeps it precise: gitHunks.js's "paired added line" and
// hints.js's "a peer looking over their shoulder" are comments, and `pair`
// (a -/+ line pair) is not one of the words.
//
// What a user who paired devices had is handled in the backend: their
// device anchors are dropped when the workspace document loads
// (src-tauri/src/anchors.rs), so the UI never sees one.
import { test, expect } from "bun:test";
import { readdirSync, readFileSync, existsSync } from "fs";
import { join } from "path";

const SRC = join(import.meta.dir, "../src");

/// Words that name the paired-device feature and nothing else in ui/src.
const PEER_WORDS = new Set(["peer", "peers", "pairing", "pairings", "paired", "unpair", "unpaired", "mdns"]);

/// `ident` split into lowercase words: at non-alphanumerics and CamelCase
/// humps.
function words(ident) {
  return ident
    .split(/[^A-Za-z0-9]+/)
    .flatMap((part) => part.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/))
    .filter(Boolean)
    .map((w) => w.toLowerCase());
}

const isPeerName = (name) => words(name).some((w) => PEER_WORDS.has(w));

/// `src` split in two at the same offsets: `code`, with every comment
/// blanked, and `comments`, with everything but the comments blanked
/// (newlines kept in both, so line numbers hold). Strings, template literals
/// and regex literals are code; a `/` starts a regex where an expression may
/// start, the usual heuristic.
function split(src) {
  let out = "";
  let notes = "";
  let i = 0;
  let prev = ""; // the last significant character of code
  const blank = (s) => s.replace(/[^\n]/g, " ");
  while (i < src.length) {
    const c = src[i];
    const two = src.slice(i, i + 2);
    if (two === "//") {
      const end = src.indexOf("\n", i);
      const stop = end < 0 ? src.length : end;
      out += blank(src.slice(i, stop));
      notes += src.slice(i, stop);
      i = stop;
    } else if (two === "/*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end < 0 ? src.length : end + 2;
      out += blank(src.slice(i, stop));
      notes += src.slice(i, stop);
      i = stop;
    } else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === "\\" ? 2 : 1;
      out += src.slice(i, j + 1);
      notes += blank(src.slice(i, j + 1));
      i = j + 1;
      prev = c;
    } else if (c === "/" && regexMayStart(prev, out)) {
      let j = i + 1;
      let inClass = false;
      while (j < src.length && src[j] !== "\n") {
        if (src[j] === "\\") j += 2;
        else if (src[j] === "[") (inClass = true), j++;
        else if (src[j] === "]") (inClass = false), j++;
        else if (src[j] === "/" && !inClass) break;
        else j++;
      }
      out += src.slice(i, j + 1);
      notes += blank(src.slice(i, j + 1));
      i = j + 1;
      prev = "/";
    } else {
      out += c;
      notes += blank(c);
      if (!/\s/.test(c)) prev = c;
      i++;
    }
  }
  return { code: out, comments: notes };
}

const stripComments = (src) => split(src).code;

/// Whether a `/` after `prev` (the last code character) and `out` (the code
/// so far) starts a regex literal rather than dividing.
const regexMayStart = (prev, out) =>
  prev === "" || "(,=:[!&|?{};+-*%<>~^".includes(prev) || /\b(return|typeof|case)$/.test(out.trimEnd());

/// Every module in ui/src (recursively), as { file, code, comments }.
function modules() {
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".js")) out.push({ file: p.slice(SRC.length + 1), ...split(readFileSync(p, "utf8")) });
    }
  };
  walk(SRC);
  return out;
}

/// Every word-bearing token in `code`, with its line number.
function tokens(code) {
  const out = [];
  code.split("\n").forEach((line, n) => {
    for (const tok of line.match(/[A-Za-z0-9_$]+/g) ?? []) out.push({ line: n + 1, tok });
  });
  return out;
}

test("the word split and the comment strip are precise", () => {
  // Guards the scans below: a split that missed these would pass vacuously,
  // and one that flagged the others would fail on code that has nothing to
  // do with pairing.
  const flaggedNames = ["addPeerFolder", "peerBadge", "initPairingChip", "peer_list", "workspace_peers", "expPairing"];
  for (const flagged of [...flaggedNames, "unpairDevice"]) {
    expect([flagged, isPeerName(flagged)]).toEqual([flagged, true]);
  }
  for (const fine of ["pairChanges", "pair", "repair", "compare", "PAIR"]) {
    expect([fine, isPeerName(fine)]).toEqual([fine, false]);
  }
  const code = stripComments('const a = "peer://x"; // a paired device\nconst r = /["\']/g; /* peer */ const b = `x${1}`;');
  expect(code).toContain('"peer://x"');
  expect(code).not.toContain("paired");
  expect(code).not.toContain("/* peer */");
  expect(code).toContain("/[\"']/g");
});

test("the pairing modules are gone", () => {
  for (const gone of ["peerPair.js", "pairingChip.js"]) {
    expect([gone, existsSync(join(SRC, gone))]).toEqual([gone, false]);
  }
});

test("no module imports a pairing module", () => {
  const found = [];
  for (const { file, code } of modules()) {
    for (const m of code.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["'`]([^"'`]+)["'`]/g)) {
      if (isPeerName(m[1])) found.push(`${file}: ${m[1]}`);
    }
  }
  expect(found).toEqual([]);
});

test("no module invokes a pairing command or listens for a pairing event", () => {
  const found = [];
  for (const { file, code } of modules()) {
    for (const m of code.matchAll(/\b(invoke|listen)\(\s*["'`]([^"'`]+)["'`]/g)) {
      if (isPeerName(m[2])) found.push(`${file}: ${m[1]}("${m[2]}")`);
    }
  }
  expect(found).toEqual([]);
});

test("no module builds or reads a paired device's conn", () => {
  const found = [];
  for (const { file, code } of modules()) {
    code.split("\n").forEach((line, n) => {
      if (/kind\s*(?::|===|!==|==|!=)\s*["'`]peer["'`]/.test(line) || /["'`]peer:/.test(line)) {
        found.push(`${file}:${n + 1}: ${line.trim()}`);
      }
    });
  }
  expect(found).toEqual([]);
});

test("no module names a peer or a pairing anywhere in its code", () => {
  const found = [];
  for (const { file, code } of modules()) {
    for (const { line, tok } of tokens(code)) {
      if (isPeerName(tok)) found.push(`${file}:${line}: ${tok}`);
    }
  }
  const files = [...new Set(found.map((f) => f.split(":")[0]))];
  expect({ files, found }).toEqual({ files: [], found: [] });
});

/// Phrases that describe pairing as a feature the UI has. Plain words stay
/// legal in comments: diff.js's "paired changed lines", layout.js's "paired
/// pane", and shellKeys.js's tmux session "pairing" are not about devices.
const PEER_PHRASES = [
  "paired device", "paired peer", "paired machine", "paired host", "paired workstation",
  "device pairing", "pairing pane", "settings ▸ pairing", "peer conn", "peer anchor",
  "peer agent", "peer host", "peer://", "peer_invoke", "peerpair", "pairingchip",
];

test("no comment describes pairing as a feature the UI has", () => {
  const found = [];
  for (const { file, comments } of modules()) {
    comments.split("\n").forEach((line, n) => {
      const lower = line.toLowerCase();
      const hit = PEER_PHRASES.find((p) => lower.includes(p));
      if (hit) found.push(`${file}:${n + 1}: [${hit}] ${line.trim()}`);
    });
  }
  const files = [...new Set(found.map((f) => f.split(":")[0]))];
  expect({ files, found }).toEqual({ files: [], found: [] });
});

test("the page has no pairing markup: no titlebar pill, no pairing styles", () => {
  const html = readFileSync(join(import.meta.dir, "../index.html"), "utf8");
  const found = tokens(html).filter(({ tok }) => isPeerName(tok)).map(({ line, tok }) => `index.html:${line}: ${tok}`);
  expect(found).toEqual([]);
});
