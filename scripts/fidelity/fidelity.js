// The escape-fidelity harness's pure half (Spaces #38): what the fixture
// program prints, and what became of each of its probes on the way to
// xterm.js — passed through, rewritten, or dropped.
//
// A probe is one escape sequence a program in a pane may send (a
// notification, a hyperlink, a mode). The fixture prints each one after a
// marker line `[fid:<name>]`, pausing in between so a backend flushes it on
// its own; run.js runs the fixture in a real pane, records the bytes at two
// boundaries (the backend's client output, and what terminals.js hands
// xterm.write after the stream layer), and `classify` judges each:
//
//   passed     the probe's exact bytes are there
//   rewritten  not exactly, but its kin is: the same message or mode in
//              another spelling (a hyperlink given an id, two modes merged,
//              the alternate screen said through a marked title)
//   dropped    neither
//
// Where it looks: a probe with a payload (a message, a link, a clipboard
// write) is unique in the stream, and may come late (osc_tap's re-send
// trails the program), so it is searched for everywhere; a bare mode looks
// only between its marker and the next, so one backend's own mode switches
// elsewhere don't count for it. The burst is judged on the lines that reach
// xterm's buffer — its native scrollback — when the caller has them.
//
// No tmux, no xterm here: ui/test/fidelity.test.js pins it offline.

import { ALT_MARK, DROP_OSC } from "../../ui/src/tmuxStream.js";

const E = "\x1b";
const BEL = "\x07";
const ST = "\x1b\\";

/// The backends a run can go through: tmux, and the per-shell `hut-server
/// hold` (docs/hut-server-next.html) a pane runs under when
/// `terminal.backend = "holder"`, read either of the two ways the app reads
/// one: `hut-server attach` (a local pane's Attachment, a remote pane's own
/// channel) or the session's `term` capability (#47/#48).
export const BACKENDS = ["tmux", "holder-attach", "holder-cap"];

/// Older names: `holder` was the attach path before the cap had one (#45).
const ALIASES = { holder: "holder-attach" };

/// The backend `env.HUT_FIDELITY_BACKEND` names (tmux when unset); throws
/// for one that isn't one.
export function backendFrom(env = process.env) {
  const named = (env.HUT_FIDELITY_BACKEND ?? "").trim() || "tmux";
  const b = ALIASES[named] ?? named;
  if (!BACKENDS.includes(b)) throw new Error(`HUT_FIDELITY_BACKEND=${named}: expected ${[...BACKENDS, ...Object.keys(ALIASES)].join("|")}`);
  return b;
}

/// `hut-server attach --seq-marks`'s marks (hut_proto::attach::seq_mark,
/// `ESC ] 7707 ; seq=N BEL`) taken out of its stdout chunk by chunk, as the
/// app's panes::SeqMarks does before a holder pane's bytes reach the page:
/// a mark split across chunks is held until it is whole, and what is left
/// is the pane's bytes, unchanged.
export function createSeqMarkStrip() {
  const MARK = "\x1b]7707;seq=";
  let held = "";
  return (bytes) => {
    let s = held + Buffer.from(bytes).toString("latin1");
    held = "";
    s = s.replace(/\x1b\]7707;seq=\d+\x07/g, "");
    // A tail that may still become a mark waits for the next chunk.
    const esc = s.lastIndexOf("\x1b");
    if (esc >= 0) {
      const tail = s.slice(esc);
      const partial = tail.length <= MARK.length ? MARK.startsWith(tail) : /^\x1b\]7707;seq=\d*$/.test(tail);
      if (partial) {
        held = tail;
        s = s.slice(0, esc);
      }
    }
    return new Uint8Array(Buffer.from(s, "latin1"));
  };
}

/// How many lines the burst prints: more than a screenful many times over,
/// so a backend that caps its scroll per batch shows it.
export const BURST_LINES = 300;
const burstLine = (i) => `fid-line-${String(i).padStart(3, "0")}`;
const BURST = Array.from({ length: BURST_LINES }, (_, i) => burstLine(i + 1));

/// A payload `token` inside an escape string (OSC, DCS, APC, PM, SOS) —
/// however the backend respelled the rest of it.
const inString = (token) =>
  new RegExp(`\\x1b[\\]P^_X](?:[^\\x07\\x1b]|\\x1b\\x1b|\\x1b\\])*?${token.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}(?![\\w-])`);

/// The probes, in the order the fixture prints them. `bytes` is what is
/// matched exactly, `after` is printed after it (text a mode applies to, the
/// mode's end) and not judged; `kin` is what a rewritten probe looks like;
/// `scope` is "stream" for a payload, "window" for a bare mode.
export const PROBES = [
  {
    name: "osc9", label: "OSC 9 message (iTerm2)",
    bytes: `${E}]9;fid-osc9${BEL}`, kin: inString("fid-osc9"), scope: "stream",
  },
  {
    name: "osc777", label: "OSC 777 notify (urxvt)",
    bytes: `${E}]777;notify;fid-title;fid-osc777${BEL}`, kin: inString("fid-osc777"), scope: "stream",
  },
  {
    name: "osc99", label: "OSC 99 notification (kitty)",
    bytes: `${E}]99;i=fid:d=0;fid-kitty${ST}`, kin: inString("fid-kitty"), scope: "stream",
  },
  {
    name: "osc9-4", label: "OSC 9;4 progress (ConEmu)",
    bytes: `${E}]9;4;1;42${BEL}`, kin: /\x1b\]9;4;1;42(?!\d)/, scope: "stream",
  },
  {
    // Rex's Program Status escape (docs/rex-vs-termhut.html); its exact
    // grammar is not pinned anywhere yet, so this is a state and a token.
    name: "osc7501", label: "OSC 7501 program status",
    bytes: `${E}]7501;blocked;fid-osc7501${BEL}`, kin: inString("fid-osc7501"), scope: "stream",
  },
  {
    name: "osc8", label: "OSC 8 hyperlink",
    bytes: `${E}]8;;https://example.com/fid-osc8${ST}`, after: `fid-link${E}]8;;${ST}`,
    kin: inString("example.com/fid-osc8"), scope: "stream",
  },
  {
    // "fid-clip", base64.
    name: "osc52", label: "OSC 52 clipboard write",
    bytes: `${E}]52;c;ZmlkLWNsaXA=${BEL}`, kin: inString("ZmlkLWNsaXA="), scope: "stream",
  },
  {
    name: "kitty-push", label: "kitty keyboard enable (CSI > 1 u)",
    bytes: `${E}[>1u`, kin: /\x1b\[[>=][\d;]*u/, scope: "window",
  },
  {
    name: "kitty-query", label: "kitty keyboard query (CSI ? u)",
    bytes: `${E}[?u`, kin: /\x1b\[\?[\d;]*u/, scope: "window",
  },
  {
    name: "mouse-sgr", label: "SGR mouse enable (?1000 + ?1006)",
    bytes: `${E}[?1000h${E}[?1006h`, kin: /\x1b\[\?[\d;]*100[0236][\d;]*h/, scope: "window",
  },
  {
    name: "sync", label: "synchronized output (?2026)",
    bytes: `${E}[?2026h`, after: `fid-sync${E}[?2026l`, kin: /\x1b\[\?[\d;]*2026[\d;]*h/, scope: "window",
  },
  {
    name: "alt-enter", label: "alt screen enter (?1049h)",
    bytes: `${E}[?1049h`, after: "fid-alt-screen",
    kin: new RegExp(`\\x1b\\[\\?(?:1049|1047|47)h|\\x1b\\][02];${ALT_MARK}`), scope: "window",
  },
  {
    name: "alt-leave", label: "alt screen leave (?1049l)",
    bytes: `${E}[?1049l`, kin: new RegExp(`\\x1b\\[\\?(?:1049|1047|47)l|\\x1b\\][02];(?!${ALT_MARK})`), scope: "window",
  },
  {
    name: "burst", label: `${BURST_LINES}-line burst (native scrollback)`,
    bytes: BURST.join("\n") + "\n", burst: true, scope: "window",
  },
];

/// After the last probe: put back what the probes switched on, and say the
/// run is over (run.js waits for DONE).
export const DONE = "fid-done";
const TAIL = `[fid:end]\n${E}[?1006l${E}[?1000l${E}[<u${E}]9;4;0${BEL}${DONE}\n`;

const marker = (p) => `[fid:${p.name}]`;

/// The fixture's output, segment by segment: the pauses go between them.
function segments() {
  // A pane title of its own first, so the titles a backend sends (tmux's
  // alternate-screen mark) don't carry the machine's hostname into the table.
  const out = [`${E}]2;fid-pane${BEL}`];
  for (const p of PROBES) {
    out.push(`${marker(p)}\n`);
    out.push(p.bytes + (p.after ?? "") + (p.burst ? "" : "\n"));
  }
  out.push(TAIL);
  return out;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

/// Every byte the fixture prints, in order.
export function fixtureBytes() {
  return enc.encode(segments().join(""));
}

/// `s` as a printf format that prints exactly its bytes.
function printfFormat(s) {
  let f = "";
  for (const b of enc.encode(s)) {
    if (b === 0x25) f += "%%";
    else if (b >= 0x20 && b <= 0x7e && b !== 0x27 && b !== 0x5c) f += String.fromCharCode(b);
    else f += "\\" + b.toString(8).padStart(3, "0");
  }
  return f;
}

/// The fixture program: a /bin/sh script printing the probes, `pause`
/// seconds apart (each segment one printf, so one write).
export function fixtureScript({ pause = 0.3 } = {}) {
  const lines = ["#!/bin/sh", "# term.hut escape-fidelity fixture (scripts/fidelity, Spaces #38). Generated."];
  for (const s of segments()) {
    lines.push(`printf '${printfFormat(s)}'`);
    if (pause > 0) lines.push(`sleep ${pause}`);
  }
  return lines.join("\n") + "\n";
}

/// Bytes (or a string) as readable text: ESC as \e, BEL as \a, other
/// controls as \xNN, cut at `max` characters.
export function show(bytes, max = 60) {
  const s = typeof bytes === "string" ? bytes : dec.decode(bytes);
  let out = "";
  for (const ch of s) {
    const c = ch.codePointAt(0);
    out += c === 0x1b ? "\\e" : c === 0x07 ? "\\a" : c < 0x20 || c === 0x7f ? `\\x${c.toString(16).padStart(2, "0")}` : ch === ALT_MARK ? "⟨ALT_MARK⟩" : ch;
  }
  return out.length > max ? out.slice(0, max) + "…" : out;
}

/// Each probe's verdict in `bytes`, a recording at one boundary.
/// `lines` is the text of every row in xterm's buffer after the write
/// (scrollback and screen), for the burst; without it the burst is judged
/// on the lines' text in the bytes.
export function classify(bytes, { lines } = {}) {
  const s = typeof bytes === "string" ? bytes : dec.decode(bytes);
  const at = PROBES.map((p) => s.indexOf(marker(p)));
  const end = s.indexOf("[fid:end]");
  return PROBES.map((p, i) => {
    const row = { name: p.name, label: p.label, sent: show(p.bytes) };
    if (p.burst) {
      const v = burstVerdict(lines ?? (at[i] < 0 ? [] : s.slice(at[i], end < 0 ? s.length : end).match(/fid-line-\d{3}/g) ?? []));
      // Where the stream layer marked skipped lines (tmuxStream.js).
      const marks = s.split(`\x1b]${DROP_OSC};`).length - 1;
      return { ...row, ...v, seen: v.seen + (marks ? `, ${marks} skipped-lines mark${marks > 1 ? "s" : ""} (OSC ${DROP_OSC})` : "") };
    }
    let hay = s;
    if (p.scope === "window") {
      if (at[i] < 0) return { ...row, verdict: "dropped", seen: "(its marker never arrived)" };
      const next = [...at.slice(i + 1), end].find((x) => x > at[i]);
      hay = s.slice(at[i], next ?? s.length);
    }
    if (hay.includes(p.bytes)) return { ...row, verdict: "passed", seen: show(p.bytes) };
    const m = hay.match(p.kin);
    if (m) return { ...row, verdict: "rewritten", seen: show(whole(hay, m.index, m[0])) };
    return { ...row, verdict: "dropped", seen: "—" };
  });
}

/// A kin match, out to its string's terminator when it is an escape string
/// (the kin regexes stop at the payload they recognise).
function whole(hay, at, match) {
  if (!/^\x1b[\]P^_X]/.test(match)) return match;
  const from = at + match.length;
  const ends = [hay.indexOf("\x07", from), hay.indexOf("\x1b\\", from)].filter((x) => x >= 0);
  if (!ends.length) return match;
  const end = Math.min(...ends);
  return hay.slice(at, end + (hay[end] === "\x07" ? 1 : 2));
}

/// The burst, from the rows that hold its lines.
function burstVerdict(rows) {
  const got = [];
  for (const r of rows) {
    const m = String(r).match(/fid-line-\d{3}/);
    if (m) got.push(m[0]);
  }
  const have = new Set(got);
  const n = BURST.filter((l) => have.has(l)).length;
  if (n < BURST_LINES) return { verdict: "dropped", seen: `${n} of ${BURST_LINES} lines` };
  const inOrder = got.filter((l, i) => i === 0 || got[i - 1] !== l).every((l, i) => l === BURST[i]);
  return inOrder
    ? { verdict: "passed", seen: `${BURST_LINES} of ${BURST_LINES} lines, in order` }
    : { verdict: "rewritten", seen: `${BURST_LINES} of ${BURST_LINES} lines, out of order` };
}

const WORD = { passed: "passed through", rewritten: "rewritten", dropped: "dropped" };

/// The table, as markdown: a row per probe, a column per boundary
/// (`client`: the backend's output; `written`: what xterm.write got). With
/// `stream` (rows for the same bytes put through tmuxStream.js instead), a
/// last column says what that layer would have made of them.
export function table({ client, written, stream }, { backend, version = "", date = "" } = {}) {
  const count = (rows) => {
    const c = { passed: 0, rewritten: 0, dropped: 0 };
    for (const r of rows) c[r.verdict]++;
    return `passed through: ${c.passed} · rewritten: ${c.rewritten} · dropped: ${c.dropped}`;
  };
  const cell = (r) => `${WORD[r.verdict]}${r.verdict === "dropped" && r.seen === "—" ? "" : ` — \`${r.seen.replace(/\|/g, "\\|")}\``}`;
  const out = [
    `Backend: **${backend}**${version ? ` (${version})` : ""}${date ? ` · recorded ${date}` : ""}`,
    "",
    `At xterm.write — ${count(written)}`,
    ...(stream ? ["", `Through tmuxStream.js instead — ${count(stream)}`] : []),
    "",
    `| Probe | Sent | Backend's client output | At xterm.write |${stream ? " Through tmuxStream.js |" : ""}`,
    `| --- | --- | --- | --- |${stream ? " --- |" : ""}`,
  ];
  for (const [i, w] of written.entries()) {
    out.push(`| ${w.label} | \`${w.sent.replace(/\|/g, "\\|")}\` | ${cell(client[i])} | ${cell(w)} |${stream ? ` ${cell(stream[i])} |` : ""}`);
  }
  return out.join("\n") + "\n";
}
