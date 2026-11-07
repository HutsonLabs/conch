#!/usr/bin/env bun
// The escape-fidelity harness (Spaces #38): run the fixture in a real pane,
// record what reaches xterm.js, and print the table (fidelity.js).
//
//   bun scripts/fidelity/run.js [--write docs/fidelity-tmux-baseline.md]
//   HUT_FIDELITY_BACKEND=holder-attach bun scripts/fidelity/run.js [--write docs/fidelity-holder.md]
//   HUT_FIDELITY_BACKEND=holder-cap bun scripts/fidelity/run.js [--write docs/fidelity-holder.md]
//   HUT_FIDELITY_BACKEND=tmux|holder-attach|holder-cap   (tmux by default;
//   holder is holder-attach)
//
// tmux: hut-core's fidelity_capture example (cargo, built on first run)
// runs the fixture through hut_core::pty::Ptys on a scratch tmux server with
// render_conf's config and the OSC tap — the app's local path — and streams
// the client's pty reads.
//
// holder-attach: the fixture runs under a real `hut-server hold` (built on
// first run) in a scratch holders dir, and is read through the attach path a
// remote holder pane's channel runs, `hut-server attach <pane> --escape
// none --seq-marks`, its seq marks taken out as panes::SeqMarks does (a
// local pane's in-process Attachment hands the page the same Output
// bytes). The fixture waits for a key sent through attach, so every byte
// it prints is live output, not a Snapshot repaint.
//
// holder-cap: hut-server's fidelity_term_cap example runs the daemon's
// `Terms` in-process, starts the same holder with `term.spawn`, and shows
// the pane as the app's remote::term TermPane does over the `term` cap
// (snapshot painted, `term.attach` from its seq, `term.output` painted from
// the rendered seq on); the key goes in as `term.write`.
//
// tmux reads go through tmuxStream.js the way terminals.js does for a tmux
// pane (the repaint key goes back to the client). Holder reads go to
// xterm.write as they are, as terminals.js does for a holder pane once #50
// stops routing holder panes through tmuxStream; the same reads are also
// put through tmuxStream.js into a second xterm, for the table's last
// column: what the older routing would have made of them. Into the vendored
// xterm.js; what `term.write` is handed is the second boundary.
//
// A backend is a function (fixturePath, { onChunk(bytes, send), onStatusRows(n) })
// resolving to { version, holes? } once the fixture is done.

import { createRequire } from "node:module";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { backendFrom, classify, createSeqMarkStrip, fixtureBytes, fixtureScript, table, DONE } from "./fidelity.js";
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
  const bin = buildServer();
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

/// `hut-server`, built (debug) if it needs to be; its path.
function buildServer() {
  const manifest = join(ROOT, "src-tauri/Cargo.toml");
  const build = Bun.spawnSync(["cargo", "build", "-q", "--manifest-path", manifest, "-p", "hut-server", "--bin", "hut-server"],
    { stdout: "inherit", stderr: "inherit" });
  if (build.exitCode !== 0) throw new Error(`building hut-server exited ${build.exitCode}`);
  return join(process.env.CARGO_TARGET_DIR ?? join(ROOT, "src-tauri/target"), "debug/hut-server");
}

/// The holder over the `term` cap: the fidelity_term_cap example's JSON
/// lines, its paints fed to `onChunk`; the first is the snapshot, after
/// which the key starts the fixture.
async function captureHolderCap(fixture, { onChunk }) {
  const bin = buildServer();
  const proc = Bun.spawn(
    ["cargo", "run", "-q", "--manifest-path", join(ROOT, "src-tauri/Cargo.toml"), "-p", "hut-server",
      "--example", "fidelity_term_cap", "--", bin, fixture, DONE],
    { stdin: "pipe", stdout: "pipe", stderr: "inherit" },
  );
  const send = (bytes) => {
    proc.stdin.write(Buffer.from(bytes).toString("hex") + "\n");
    proc.stdin.flush();
  };
  let server = "", ended = null, rest = "", started = false;
  const holes = [];
  const dec = new TextDecoder();
  const guard = setTimeout(() => proc.kill(), 120_000);
  try {
    for await (const part of proc.stdout) {
      rest += dec.decode(part, { stream: true });
      let nl;
      while ((nl = rest.indexOf("\n")) >= 0) {
        const line = rest.slice(0, nl);
        rest = rest.slice(nl + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.chunk) {
          await onChunk(new Uint8Array(msg.chunk), send);
          if (!started) {
            started = true;
            send(new TextEncoder().encode("\n"));
          }
        } else if ("server" in msg) server = msg.server;
        else if ("hole" in msg) holes.push(msg.hole);
        else if ("end" in msg) ended = msg.end;
      }
    }
    proc.stdin.end();
    const code = await proc.exited;
    if (code !== 0 || !ended) throw new Error(`fidelity_term_cap exited ${code}${ended === false ? " (the fixture never finished)" : ""}`);
  } finally {
    clearTimeout(guard);
  }
  return { version: `hut-server ${server}, holder protocol v1, term cap (in-process Terms)`, holes };
}

const CAPTURE = { tmux: captureTmux, "holder-attach": captureHolder, "holder-cap": captureHolderCap };

async function main() {
  const backend = backendFrom();
  const outPath = (() => {
    const i = process.argv.indexOf("--write");
    return i > 0 ? resolve(process.argv[i + 1] ?? "") : null;
  })();
  const require = createRequire(import.meta.url);
  const { Terminal } = require("../../ui/vendor/xterm/xterm.js");
  const newTerm = () => new Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true, scrollback: 10000 });
  const term = newTerm();
  // A holder pane bypasses tmuxStream (#50); this second terminal shows
  // what routing it through tmuxStream anyway would hand xterm.
  const holder = backend !== "tmux";
  const shadow = holder ? newTerm() : null;

  const client = [], written = [], viaStream = [];
  let statusRows = 1; // render_conf's default, until the backend's config says
  let sendKey = null, refreshes = 0;
  const streamFor = (onRefresh) => createTmuxStream({ rows: () => term.rows, statusRows: () => statusRows, onRefresh });
  // tmux's repaint key goes back to the client; the shadow only counts
  // them (in a holder pane the key would be typed into the shell).
  const stream = holder ? null : streamFor(() => sendKey?.(new TextEncoder().encode(REFRESH_KEY)));
  const shadowStream = holder ? streamFor(() => refreshes++) : null;
  const dir = mkdtempSync(join(tmpdir(), "hut-fidelity-"));
  try {
    const fixture = join(dir, "fixture.sh");
    writeFileSync(fixture, fixtureScript());
    const facts = await CAPTURE[backend](fixture, {
      onStatusRows: (n) => (statusRows = n),
      onChunk: async (bytes, send) => {
        sendKey = send;
        client.push(bytes);
        const out = stream ? stream.feed(bytes) : bytes;
        written.push(out);
        await new Promise((r) => term.write(out, r));
        if (shadow) {
          const via = shadowStream.feed(bytes);
          viaStream.push(via);
          await new Promise((r) => shadow.write(via, r));
        }
      },
    });
    const join_ = (parts) => Buffer.concat(parts.map((p) => Buffer.from(p)));
    const rowsOf = (t) => {
      const buf = t.buffer.normal, lines = [];
      for (let i = 0; i < buf.length; i++) lines.push(buf.getLine(i)?.translateToString(true) ?? "");
      return lines;
    };
    let md = table(
      {
        client: classify(join_(client)),
        written: classify(join_(written), { lines: rowsOf(term) }),
        stream: shadow ? classify(join_(viaStream), { lines: rowsOf(shadow) }) : undefined,
      },
      { backend, version: facts.version, date: new Date().toISOString().slice(0, 10) },
    );
    if (holder) {
      // Byte-identical as a whole, not only probe by probe: everything the
      // fixture printed (each \n a \r\n, the pty's onlcr), in one run.
      const want = Buffer.from(Buffer.from(fixtureBytes()).toString("latin1").replace(/\n/g, "\r\n"), "latin1");
      const whole = (parts) => (join_(parts).includes(want) ? "byte-identical" : "NOT byte-identical");
      md += `\nThe fixture's ${want.length} bytes as a whole (\\n as \\r\\n): at xterm.write ${whole(written)}; through tmuxStream.js ${whole(viaStream)}.\n`;
    }
    if (shadow) md += `\ntmuxStream.js asked for ${refreshes} tmux repaint${refreshes === 1 ? "" : "s"} (REFRESH_KEY) on these bytes.\n`;
    if (facts.holes?.length) md += `\nHoles the app would have repainted over with a snapshot: ${facts.holes.join("; ")}.\n`;
    process.stdout.write(md);
    if (outPath) {
      const doc = (await Bun.file(outPath).exists()) ? await Bun.file(outPath).text() : "";
      // A doc with a table per backend marks each with the backend's name.
      const named = doc.includes(`<!-- fidelity:table:${backend} -->`);
      const BEGIN = named ? `<!-- fidelity:table:${backend} -->` : "<!-- fidelity:table -->";
      const END = named ? `<!-- /fidelity:table:${backend} -->` : "<!-- /fidelity:table -->";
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
