// Pins the escape-fidelity harness's pure half (scripts/fidelity/fidelity.js,
// Spaces #38, holder backend #45, both holder paths #51): the backend switch, attach's seq-mark strip, the fixture's bytes, and the verdicts —
// passed through / rewritten / dropped — it gives each probe. Fast and
// offline: no tmux, no cargo. The live run is `bun scripts/fidelity/run.js`.
import { test, expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PROBES, BURST_LINES, backendFrom, createSeqMarkStrip, fixtureBytes, fixtureScript, classify, table, show,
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

test("the backend is an explicit option: tmux by default, or a holder path, nothing else", () => {
  expect(backendFrom({})).toBe("tmux");
  expect(backendFrom({ HUT_FIDELITY_BACKEND: "tmux" })).toBe("tmux");
  expect(backendFrom({ HUT_FIDELITY_BACKEND: "holder-attach" })).toBe("holder-attach");
  expect(backendFrom({ HUT_FIDELITY_BACKEND: "holder-cap" })).toBe("holder-cap");
  // #45's name for the attach path still works.
  expect(backendFrom({ HUT_FIDELITY_BACKEND: " holder " })).toBe("holder-attach");
  expect(() => backendFrom({ HUT_FIDELITY_BACKEND: "screen" })).toThrow(/tmux\|holder-attach\|holder-cap\|holder/);
});

test("holder: attach's seq marks come out, split or whole, and nothing else does", () => {
  const strip = createSeqMarkStrip();
  const text = (b) => dec.decode(b);
  expect(text(strip(enc.encode("\x1b]7707;seq=0\x07hello")))).toBe("hello");
  // A mark cut across reads is held until it is whole.
  expect(text(strip(enc.encode("a\x1b]77")))).toBe("a");
  expect(text(strip(enc.encode("07;seq=12")))).toBe("");
  expect(text(strip(enc.encode("34\x07b")))).toBe("b");
  // Another OSC, even one that starts like a mark, is the pane's own.
  expect(text(strip(enc.encode("\x1b]9;fid-osc9\x07")))).toBe("\x1b]9;fid-osc9\x07");
  expect(text(strip(enc.encode("\x1b]7")))).toBe("");
  expect(text(strip(enc.encode("501;blocked\x07")))).toBe("\x1b]7501;blocked\x07");
  // Every byte value survives (not just UTF-8 text).
  const raw = Uint8Array.from({ length: 256 }, (_, i) => i).filter((b) => b !== 0x1b);
  expect(Buffer.from(strip(raw)).equals(Buffer.from(raw))).toBe(true);
  // The fixture's bytes with marks between every segment: exactly the fixture's bytes.
  const s2 = createSeqMarkStrip();
  const fb = fixtureBytes();
  const out = [];
  for (let i = 0; i < fb.length; i += 97) out.push(s2(cat(enc.encode(`\x1b]7707;seq=${i}\x07`), fb.subarray(i, i + 97))));
  expect(Buffer.from(cat(...out)).equals(Buffer.from(fb))).toBe(true);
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

test("the table can carry a tmuxStream column beside the real path", () => {
  const rows = classify(fixtureBytes(), { lines: burstLines() });
  const via = rows.map((r) => (r.name === "osc9" ? { ...r, verdict: "dropped", seen: "—" } : r));
  const md = table({ client: rows, written: rows, stream: via }, { backend: "holder-cap" });
  expect(md).toContain("| Through tmuxStream.js |");
  expect(md).toContain("Through tmuxStream.js instead — passed through: 13 · rewritten: 0 · dropped: 1");
  expect(md).toMatch(/\| OSC 9 message \(iTerm2\) .*\| passed through — .* \| dropped \|\n/);
  // Without it, the baseline's four columns.
  expect(table({ client: rows, written: rows }, { backend: "tmux" })).not.toContain("tmuxStream");
});
