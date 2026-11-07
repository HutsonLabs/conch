#!/usr/bin/env bun
// The escape-fidelity harness (Spaces #38): run the fixture in a real pane,
// record what reaches xterm.js, and print the table (fidelity.js).
//
//   bun scripts/fidelity/run.js [--write docs/fidelity-tmux-baseline.md]
//   HUT_FIDELITY_BACKEND=holder bun scripts/fidelity/run.js [--write docs/fidelity-holder.md]
//   HUT_FIDELITY_BACKEND=tmux|holder   (tmux by default)
//
// tmux: hut-core's fidelity_capture example (cargo, built on first run)
// runs the fixture through hut_core::pty::Ptys on a scratch tmux server with
// render_conf's config and the OSC tap — the app's local path — and streams
// the client's pty reads.
//
// holder: the fixture runs under a real `hut-server hold` (built on first
// run) in a scratch holders dir, and is read through the attach path a
// remote holder pane's channel runs, `hut-server attach <pane> --escape
// none --seq-marks`, its seq marks taken out as panes::SeqMarks does (a
// local pane's in-process Attachment hands the page the same Output
// bytes). The fixture waits for a key sent through attach, so every byte
// it prints is live output, not a Snapshot repaint.
//
// Either way each read goes through tmuxStream.js the way terminals.js does
// (it routes every persistent pane through it, tmux or holder; the repaint
// key goes back to the client) into the vendored xterm.js; what
// `term.write` is handed is the second boundary.
//
// A backend is a function (fixturePath, { onChunk(bytes, send), onStatusRows(n) })
// resolving to { version } once the fixture is done.

import { createRequire } from "node:module";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { backendFrom, classify, createSeqMarkStrip, fixtureScript, table, DONE } from "./fidelity.js";
import { createTmuxStream, REFRESH_KEY } from "../../ui/src/tmuxStream.js";

const ROOT = resolve(import.meta.dir, "../..");
const COLS = 80, ROWS = 24;

/// The tmux backend: the capture example's JSON lines, fed to `onChunk` as
/// they arrive. Resolves with the run's facts once the fixture is done.
async function captureTmux(fixture, { onChunk, onStatusRows }) {
  const proc = Bun.spawn(
    ["cargo", "run", "-q", "--manifest-path", join(ROOT, "src-tauri/Cargo.toml"), "-p", "hut-core",
      "--example", "fidelity_capture", "--", fixture, DONE],
    { stdin: "pipe", stdout: "pipe", stderr: "inherit" },
  );
  const send = (bytes) => {
    proc.stdin.write(Buffer.from(bytes).toString("hex") + "\n");
    proc.stdin.flush();
  };
  let meta = {}, ended = null, rest = "";
  const dec = new TextDecoder();
  for await (const part of proc.stdout) {
    rest += dec.decode(part, { stream: true });
    let nl;
    while ((nl = rest.indexOf("\n")) >= 0) {
      const line = rest.slice(0, nl);
      rest = rest.slice(nl + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.chunk) await onChunk(new Uint8Array(msg.chunk), send);
      else if ("tmux" in msg) {
        meta = msg;
        onStatusRows(/^set -g status on$/m.test(msg.conf ?? "") ? 1 : 0);
      }
      else if ("end" in msg) ended = msg.end;
    }
  }
  proc.stdin.end();
  const code = await proc.exited;
  if (code !== 0 || !ended) throw new Error(`fidelity_capture exited ${code}${ended === false ? " (the fixture never finished)" : ""}`);
  return { version: `tmux ${meta.tmux}` };
}

/// The holder backend: `hut-server hold` running the fixture, read through
/// `hut-server attach`. Resolves once the fixture's shell has exited.
async function captureHolder(fixture, { onChunk }) {
  const manifest = join(ROOT, "src-tauri/Cargo.toml");
  const build = Bun.spawnSync(["cargo", "build", "-q", "--manifest-path", manifest, "-p", "hut-server", "--bin", "hut-server"],
    { stdout: "inherit", stderr: "inherit" });
  if (build.exitCode !== 0) throw new Error(`building hut-server exited ${build.exitCode}`);
  const bin = join(process.env.CARGO_TARGET_DIR ?? join(ROOT, "src-tauri/target"), "debug/hut-server");
  const version = Bun.spawnSync([bin, "version"]).stdout.toString().trim();

  // Under /tmp: the holder's socket path must stay short.
  const scratch = mkdtempSync("/tmp/hutfid-");
  const dir = join(scratch, "holders");
  const pane = "hut_fidelity";
  const hold = Bun.spawn(
    [bin, "hold", "--pane", pane, "--cwd", scratch, "--dir", dir, "--cols", String(COLS), "--rows", String(ROWS),
      "--linger-ms", "500", "--", "/bin/sh", "-c", 'read _ && exec /bin/sh "$0"', fixture],
    { stdin: "ignore", stdout: "ignore", stderr: "inherit" },
  );
  let attach = null;
  const guard = setTimeout(() => { attach?.kill(); hold.kill(); }, 120_000);
  try {
    for (let i = 0; ; i++) {
      const listed = Bun.spawnSync([bin, "holders", "--json", "--dir", dir]).stdout.toString();
      if (listed.includes(`"${pane}"`)) break;
      if (i > 100 || hold.exitCode !== null) throw new Error("the holder never came up");
      await Bun.sleep(50);
    }
    attach = Bun.spawn([bin, "attach", pane, "--escape", "none", "--seq-marks", "--dir", dir],
      { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    const send = (bytes) => {
      attach.stdin.write(bytes);
      attach.stdin.flush();
    };
    const strip = createSeqMarkStrip();
    let started = false, seen = "";
    for await (const part of attach.stdout) {
      // The first bytes are the (blank) screen's Snapshot: attached, so
      // the fixture may start.
      if (!started) {
        started = true;
        send(new TextEncoder().encode("\n"));
      }
      const bytes = strip(part);
      if (!bytes.length) continue;
      seen = (seen + Buffer.from(bytes).toString("latin1")).slice(-64);
      await onChunk(bytes, send);
    }
    const code = await attach.exited;
    if (code !== 0 || !seen.includes(DONE)) throw new Error(`hut-server attach exited ${code}${seen.includes(DONE) ? "" : " (the fixture never finished)"}`);
    return { version: `hut-server ${version}, holder protocol v1, attach --seq-marks` };
  } finally {
    clearTimeout(guard);
    attach?.kill();
    hold.kill();
    await hold.exited;
    rmSync(scratch, { recursive: true, force: true });
  }
}

const CAPTURE = { tmux: captureTmux, holder: captureHolder };

async function main() {
  const backend = backendFrom();
  const outPath = (() => {
    const i = process.argv.indexOf("--write");
    return i > 0 ? resolve(process.argv[i + 1] ?? "") : null;
  })();
  const require = createRequire(import.meta.url);
  const { Terminal } = require("../../ui/vendor/xterm/xterm.js");
  const term = new Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true, scrollback: 10000 });

  const client = [], written = [];
  let statusRows = 1; // render_conf's default, until the backend's config says
  let sendKey = null;
  const stream = createTmuxStream({
    rows: () => term.rows,
    statusRows: () => statusRows,
    onRefresh: () => sendKey?.(new TextEncoder().encode(REFRESH_KEY)),
  });
  const dir = mkdtempSync(join(tmpdir(), "hut-fidelity-"));
  try {
    const fixture = join(dir, "fixture.sh");
    writeFileSync(fixture, fixtureScript());
    const facts = await CAPTURE[backend](fixture, {
      onStatusRows: (n) => (statusRows = n),
      onChunk: async (bytes, send) => {
        sendKey = send;
        client.push(bytes);
        const out = stream.feed(bytes);
        written.push(out);
        await new Promise((r) => term.write(out, r));
      },
    });
    const join_ = (parts) => Buffer.concat(parts.map((p) => Buffer.from(p)));
    const buf = term.buffer.normal;
    const lines = [];
    for (let i = 0; i < buf.length; i++) lines.push(buf.getLine(i)?.translateToString(true) ?? "");
    const md = table(
      { client: classify(join_(client)), written: classify(join_(written), { lines }) },
      { backend, version: facts.version, date: new Date().toISOString().slice(0, 10) },
    );
    process.stdout.write(md);
    if (outPath) {
      const doc = (await Bun.file(outPath).exists()) ? await Bun.file(outPath).text() : "";
      const BEGIN = "<!-- fidelity:table -->", END = "<!-- /fidelity:table -->";
      const a = doc.indexOf(BEGIN), b = doc.indexOf(END);
      if (a < 0 || b < a) throw new Error(`${outPath}: no ${BEGIN} … ${END} block to put the table in`);
      writeFileSync(outPath, doc.slice(0, a + BEGIN.length) + "\n" + md + doc.slice(b));
      console.error(`wrote ${outPath}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Exit outright: the vendored xterm's timers keep the event loop alive.
main().then(
  () => process.exit(0),
  (e) => {
    console.error(`fidelity: ${e.message}`);
    process.exit(1);
  },
);
