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
import { readFileSync, existsSync } from "fs";
import { join } from "path";
import { SRC, words, stripComments, modules, tokens } from "./support/scan.js";

/// Words that name the paired-device feature and nothing else in ui/src.
const PEER_WORDS = new Set(["peer", "peers", "pairing", "pairings", "paired", "unpair", "unpaired", "mdns"]);

const isPeerName = (name) => words(name).some((w) => PEER_WORDS.has(w));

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
