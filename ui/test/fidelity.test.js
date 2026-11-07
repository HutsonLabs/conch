// Pins the escape-fidelity harness's pure half (scripts/fidelity/fidelity.js,
// Spaces #38): the backend switch, the fixture's bytes, and the verdicts —
// passed through / rewritten / dropped — it gives each probe. Fast and
// offline: no tmux, no cargo. The live run is `bun scripts/fidelity/run.js`.
import { test, expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PROBES, BURST_LINES, backendFrom, fixtureBytes, fixtureScript, classify, table, show,
} from "../../scripts/fidelity/fidelity.js";
import { ALT_MARK } from "../src/tmuxStream.js";

const enc = new TextEncoder();
const dec = new TextDecoder();
const cat = (...parts) => {
  const n = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const verdicts = (rows) => Object.fromEntries(rows.map((r) => [r.name, r.verdict]));
const burstLines = (n = BURST_LINES) => Array.from({ length: n }, (_, i) => `fid-line-${String(i + 1).padStart(3, "0")}`);

test("the backend is an explicit option: tmux by default, holder not yet, nothing else", () => {
  expect(backendFrom({})).toBe("tmux");
  expect(backendFrom({ HUT_FIDELITY_BACKEND: "tmux" })).toBe("tmux");
  expect(() => backendFrom({ HUT_FIDELITY_BACKEND: "holder" })).toThrow(/not available yet.*#39.*#42/);
  expect(() => backendFrom({ HUT_FIDELITY_BACKEND: "screen" })).toThrow(/tmux\|holder/);
});

test("the probes cover the issue's list", () => {
  const names = PROBES.map((p) => p.name);
  for (const n of [
    "osc9", "osc777", "osc99", "osc9-4", "osc7501", "osc8", "osc52", "kitty-push", "kitty-query",
    "alt-enter", "alt-leave", "mouse-sgr", "sync", "burst",
  ]) expect(names).toContain(n);
  expect(new Set(names).size).toBe(names.length);
});

test("the generated fixture prints exactly the probes' bytes, between markers", () => {
  const dir = mkdtempSync(join(tmpdir(), "fid-"));
  try {
    const path = join(dir, "fixture.sh");
    writeFileSync(path, fixtureScript({ pause: 0 }));
    const out = spawnSync("/bin/sh", [path]);
    expect(out.status).toBe(0);
    expect(Buffer.from(out.stdout).equals(Buffer.from(fixtureBytes()))).toBe(true);
    const text = dec.decode(out.stdout);
    for (const p of PROBES) expect(text).toContain(`[fid:${p.name}]`);
    expect(text).toContain("\x1b]9;fid-osc9\x07");
    expect(text).toContain(burstLines().join("\n"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the program's own bytes: every probe passes through", () => {
  const bytes = fixtureBytes();
  const rows = classify(bytes, { lines: burstLines() });
  expect(rows.every((r) => r.verdict === "passed")).toBe(true);
});

test("a probe that never arrives is dropped, one that arrives changed is rewritten", () => {
  const full = dec.decode(fixtureBytes());
  const changed = full
    .replace("\x1b]9;fid-osc9\x07", "")
    .replace("\x1b]8;;https://example.com/fid-osc8\x1b\\", "\x1b]8;id=1;https://example.com/fid-osc8\x1b\\")
    .replace("\x1b[?1000h\x1b[?1006h", "\x1b[?1000;1006h")
    .replace("\x1b[?2026h", "");
  const rows = classify(enc.encode(changed), { lines: burstLines() });
  const v = verdicts(rows);
  expect(v.osc9).toBe("dropped");
  // A rewritten escape string is shown whole, to its terminator.
  expect(rows.find((r) => r.name === "osc8").seen).toBe("\\e]8;id=1;https://example.com/fid-osc8\\e\\");
  expect(v.osc8).toBe("rewritten");
  expect(v["mouse-sgr"]).toBe("rewritten");
  expect(v.osc777).toBe("passed");
});

test("a mode only counts inside its own probe's window", () => {
  // ?2026h sent while the alt-screen probe is up, not the sync one: dropped.
  const full = dec.decode(fixtureBytes()).replace("\x1b[?2026hfid-sync\x1b[?2026l", "fid-sync");
  const moved = full.replace("[fid:alt-enter]", "[fid:alt-enter]\x1b[?2026h");
  expect(verdicts(classify(enc.encode(moved), { lines: burstLines() })).sync).toBe("dropped");
});

test("a message that arrives late (a tap's) still counts: payload probes search the whole stream", () => {
  const full = dec.decode(fixtureBytes());
  const late = full.replace("\x1b]777;notify;fid-title;fid-osc777\x07", "") + "\x1b]777;notify;fid-title;fid-osc777\x07";
  expect(verdicts(classify(enc.encode(late), { lines: burstLines() })).osc777).toBe("passed");
});

test("the burst: every line in xterm's buffer passes, missing ones drop", () => {
  const bytes = fixtureBytes();
  const some = burstLines().filter((_, i) => i < 50 || i >= 200);
  const r = classify(bytes, { lines: some }).find((x) => x.name === "burst");
  expect(r.verdict).toBe("dropped");
  expect(r.seen).toMatch(/150 of 300/);
  // The stream layer's mark where tmux skipped lines is counted.
  const marked = cat(bytes, enc.encode("\x1b]7769;\x07"));
  expect(classify(marked, { lines: some }).find((x) => x.name === "burst").seen).toMatch(/1 skipped-lines mark \(OSC 7769\)/);
});

test("the burst arrives in order or it is rewritten", () => {
  const r = classify(fixtureBytes(), { lines: burstLines().reverse() }).find((x) => x.name === "burst");
  expect(r.verdict).toBe("rewritten");
});

test("alt screen through a title mark: rewritten in the client's bytes, passed after the stream layer", () => {
  // What tmux sends for ?1049h under render_conf (smcup@): a marked title.
  const full = dec.decode(fixtureBytes());
  const client = full.replace("\x1b[?1049h", `\x1b]2;${ALT_MARK}sh\x07`).replace("\x1b[?1049l", "\x1b]2;sh\x07");
  const v = verdicts(classify(enc.encode(client), { lines: burstLines() }));
  expect(v["alt-enter"]).toBe("rewritten");
  expect(v["alt-leave"]).toBe("rewritten");
});

test("show() makes bytes readable and short", () => {
  expect(show(enc.encode("\x1b]9;x\x07"))).toBe("\\e]9;x\\a");
  expect(show(cat(enc.encode("a"), new Uint8Array([0x01])))).toBe("a\\x01");
  expect(show(enc.encode("x".repeat(100)), 10)).toBe("xxxxxxxxxx…");
});

test("the table has a row per probe and both boundaries", () => {
  const rows = classify(fixtureBytes(), { lines: burstLines() });
  const md = table({ client: rows, written: rows }, { backend: "tmux", version: "tmux 3.7c" });
  expect(md).toContain("| Probe |");
  for (const p of PROBES) expect(md).toContain(p.label);
  expect(md).toMatch(/passed through: \d+ · rewritten: \d+ · dropped: \d+/);
});
