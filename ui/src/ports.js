// Remote ports, the pure half (portsUi.js draws; src-tauri/src/ports.rs scans
// and forwards). Everything here is a function of its arguments, so bun pins
// it (ui/test/ports.test.js):
//
//   parseScan       ports_scan's raw text → the host's listeners, each with
//                   the process that owns it and who started that process
//   localUrlPorts   ports named by localhost URLs in terminal output (printed
//   freshUrlPorts   or OSC 8), the "vite says it's on :5173" signal — fresh:
//                   only those a newly arrived frame completes
//   diffPorts       what opened and what closed between two scans
//   autoForward     whether a listener gets forwarded without being asked
//   paneBusy /      whether a host's shells are doing anything, which is the
//   dueHosts        only time its listeners are polled
//   rewriteLink     a remote-localhost link → the forwarded local port
//   portRows        the Ports panel's table
import { AGENT_NAMES } from "./broadcast.js";
import { cleanTitle } from "./termTitle.js";

/// How often a busy host's listeners are read, and how long after the last
/// sign of life (Return in one of its shells, a localhost URL in their
/// output) the polling keeps going when no shell integration says what is
/// running. Long enough for a dev server's first build.
export const SCAN_MS = 3000;
export const LINGER_MS = 45_000;

/// Below this a port is the system's (ssh, http, a database on its standard
/// port is above it but has no owner we can see — see autoForward).
const PRIVILEGED = 1024;

// --- the scan -----------------------------------------------------------------

/// Split `addr:port` the way each tool prints it: `127.0.0.1:5173`,
/// `[::1]:5173`, `*:5173`, `:::8080` (netstat), `0.0.0.0%lo:53` (ss, with a
/// scope), and macOS netstat's `127.0.0.1.5173` / `*.5173`.
export function splitAddr(token) {
  const t = String(token ?? "");
  let m = /^\[([^\]]*)\]:(\d+)$/.exec(t);
  if (!m) m = /^(.*):(\d+)$/.exec(t);
  if (!m) m = /^(.*)\.(\d+)$/.exec(t); // macOS netstat
  if (!m) return null;
  const port = Number(m[2]);
  if (!(port > 0 && port < 65536)) return null;
  return { addr: normAddr(m[1]), port };
}

/// Wildcards to "*", loopbacks to "lo", scope suffixes off; anything else is
/// a specific interface address, kept as printed.
export function normAddr(a) {
  const s = String(a ?? "").replace(/%.*$/, "").replace(/^\[|\]$/g, "");
  if (s === "" || s === "*" || s === "0.0.0.0" || s === "::" || s === "[::]") return "*";
  if (s === "::1" || s === "localhost" || /^127\./.test(s) || s === "::ffff:127.0.0.1") return "lo";
  return s;
}

/// What the host's sshd should connect to for a listener on `addr`: its own
/// localhost for a loopback or wildcard bind (sshd tries every address
/// `localhost` resolves to, so a `::1`-only Vite and a `0.0.0.0` server both
/// answer), the address itself for one bound to a specific interface.
export const targetHost = (addr) => (addr === "*" || addr === "lo" || addr == null ? "localhost" : addr);

const base = (s) => String(s ?? "").replace(/^.*\//, "");

function parseSs(lines) {
  const out = [];
  for (const line of lines) {
    const toks = line.trim().split(/\s+/);
    if (!toks.length || toks[0] === "State" || toks[0] === "Netid") continue;
    const local = toks.map(splitAddr).find(Boolean);
    if (!local) continue;
    const u = /users:\(\("((?:[^"\\]|\\.)*)",pid=(\d+)/.exec(line);
    out.push({ ...local, pid: u ? Number(u[2]) : null, process: u ? u[1] : null });
  }
  return out;
}

function parseLsof(lines) {
  const out = [];
  for (const line of lines) {
    const toks = line.trim().split(/\s+/);
    if (toks[0] === "COMMAND" || toks.length < 9) continue;
    const at = toks.indexOf("(LISTEN)");
    const local = splitAddr(toks[at > 0 ? at - 1 : toks.length - 1]);
    if (!local) continue;
    const pid = Number(toks[1]);
    out.push({ ...local, pid: Number.isFinite(pid) ? pid : null,
      process: toks[0].replace(/\\x20/g, " ") });
  }
  return out;
}

function parseNetstat(lines) {
  const out = [];
  for (const line of lines) {
    const toks = line.trim().split(/\s+/);
    if (!/^tcp/.test(toks[0] ?? "") || !line.includes("LISTEN")) continue;
    const local = splitAddr(toks[3]);
    if (!local) continue;
    // Linux's -p column: "1234/node", or "-" for a socket that isn't ours.
    const p = /^(\d+)\/(.+)$/.exec(toks[toks.length - 1] ?? "");
    out.push({ ...local, pid: p ? Number(p[1]) : null, process: p ? p[2] : null });
  }
  return out;
}

function parsePs(lines) {
  const procs = new Map();
  for (const line of lines) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (m) procs.set(Number(m[1]), { ppid: Number(m[2]), comm: base(m[3]).replace(/^-/, "") });
  }
  return procs;
}

/// Shells, and the multiplexer a person may run them under: a listener with
/// one of these among its ancestors (and no agent) was started by a person
/// at a prompt.
export const SHELLS = new Set(["zsh", "bash", "fish", "sh", "dash", "ksh", "tcsh", "csh", "nu", "elvish", "xonsh", "screen"]);

/// Who started `pid`: walk its ancestors. An agent anywhere above wins (an
/// agent's `npm run dev` runs under a shell the agent spawned); otherwise
/// the nearest shell; otherwise nobody we can name — a service, a daemon.
export function startedBy(pid, procs) {
  if (pid == null || !procs?.size) return null;
  let shell = null;
  const seen = new Set();
  for (let p = pid; p > 1 && !seen.has(p) && procs.has(p); p = procs.get(p).ppid) {
    seen.add(p);
    const comm = procs.get(p).comm.toLowerCase();
    if (AGENT_NAMES.has(comm)) return { kind: "agent", name: comm };
    if (!shell && SHELLS.has(comm)) shell = comm;
  }
  return shell ? { kind: "shell", name: shell } : null;
}

/// ports_scan's text → `{ tool, listeners: [{ port, addr, pid, process,
/// startedBy }] }`, one per port (a server on both 0.0.0.0 and :: is one
/// listener), sorted by port. `tool` is "ss", "lsof", "netstat" or "none"
/// (null for text that isn't a scan at all).
export function parseScan(text) {
  const sections = new Map();
  let cur = null;
  for (const line of String(text ?? "").split("\n")) {
    const tag = /^#(ss|lsof|netstat|none|ps)\s*$/.exec(line);
    if (tag) {
      cur = tag[1];
      sections.set(cur, []);
    } else if (cur && line.trim()) {
      sections.get(cur).push(line);
    }
  }
  const tool = ["ss", "lsof", "netstat", "none"].find((t) => sections.has(t)) ?? null;
  const raw = tool === "ss" ? parseSs(sections.get("ss"))
    : tool === "lsof" ? parseLsof(sections.get("lsof"))
    : tool === "netstat" ? parseNetstat(sections.get("netstat"))
    : [];
  const procs = parsePs(sections.get("ps") ?? []);
  const byPort = new Map();
  for (const l of raw) {
    const had = byPort.get(l.port);
    // Keep the entry that names an owner, and the widest bind.
    if (!had || (had.pid == null && l.pid != null) || (had.addr !== "*" && l.addr === "*" && (l.pid != null || had.pid == null))) {
      byPort.set(l.port, { ...l, pid: l.pid ?? had?.pid ?? null, process: l.process ?? had?.process ?? null });
    }
  }
  const listeners = [...byPort.values()]
    .map((l) => ({ ...l, startedBy: startedBy(l.pid, procs) }))
    .sort((a, b) => a.port - b.port);
  return { tool, listeners };
}

// --- localhost URLs in output -------------------------------------------------

// CSI sequences (colours: Vite prints the port in bold, mid-URL) go; OSC 8's
// framing goes but its URI stays, as text, which is where the regex finds it.
const CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const OSC8_OPEN = /\x1b\]8;[^;\x07\x1b]*;/g;
const ST = /\x07|\x1b\\/g;
const LOCAL_URL = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{1,5})(?![\d])/gi;

/// Every port a `http(s)://localhost:N` (or 127.0.0.1, 0.0.0.0, [::1]) in
/// `text` names, deduplicated, in order of appearance. A URL without a port
/// is :80 and the system's; not ours to forward.
export function localUrlPorts(text) {
  return [...new Set(localUrlHits(text))];
}

/// Every localhost-URL port in `text`, once per occurrence.
function localUrlHits(text) {
  const clean = String(text ?? "").replace(OSC8_OPEN, " ").replace(ST, " ").replace(CSI, "");
  const out = [];
  for (const m of clean.matchAll(LOCAL_URL)) {
    const port = Number(m[1]);
    if (port > 0 && port < 65536) out.push(port);
  }
  return out;
}

/// The ports named by URLs that `chunk` (a frame of output just arrived)
/// completes, given `tail`, the end of what came before it. A URL split
/// across the two counts; one already whole in `tail` doesn't — the tail is
/// kept only to see across frame edges, never to re-announce what was
/// already seen. A URL printed again counts again (each occurrence of a port
/// in `tail + chunk` beyond those in `tail` alone is a new one).
export function freshUrlPorts(tail, chunk) {
  const count = (hits) => hits.reduce((m, p) => m.set(p, (m.get(p) ?? 0) + 1), new Map());
  const before = count(localUrlHits(tail));
  const after = count(localUrlHits(String(tail ?? "") + String(chunk ?? "")));
  return [...after].filter(([p, n]) => n > (before.get(p) ?? 0)).map(([p]) => p);
}

// --- deciding ---------------------------------------------------------------------

/// Ports in `next` that `prev` didn't have, and the reverse. Both are lists
/// of listeners (or anything with a `port`).
export function diffPorts(prev, next) {
  const a = new Set((prev ?? []).map((l) => l.port));
  const b = new Set((next ?? []).map((l) => l.port));
  return {
    opened: (next ?? []).filter((l) => !a.has(l.port)),
    closed: (prev ?? []).filter((l) => !b.has(l.port)),
  };
}

/// Whether a listener is forwarded without anyone asking. Never a privileged
/// port, never one the user said not to forward. Otherwise: a port the
/// terminal printed as a localhost URL, or one that appeared since term.hut
/// started watching the host and belongs to a process we can see (the
/// user's own — `ss` shows other users' owners only to root). What was
/// already listening on the first look (`baseline`) is listed, not
/// forwarded: that's the host's furniture, not something just started.
/// `ignored` is the host's "Ignore" list (ignoreEntry), kept across restarts:
/// those never forward or announce themselves, however they started.
/// Never a port an agent CLI itself listens on (agentListener): Claude Code
/// opens its own (IDE bridge, OAuth callback, MCP) all the time, and none is
/// something to browse to. What an agent *starts* (its `npm run dev`) still
/// counts.
export function autoForward(l, { baseline, hinted, dismissed, forwarded, ignored } = {}) {
  if (!l || l.port < PRIVILEGED || agentListener(l)) return false;
  if (dismissed?.has(l.port) || forwarded?.has(l.port) || isIgnored(l, ignored)) return false;
  if (hinted?.has(l.port)) return true;
  return !baseline?.has(l.port) && l.pid != null;
}

/// Whether the listener's own process is an agent CLI (AGENT_NAMES), as
/// opposed to a child it started — a vite under claude is the user's server.
export const agentListener = (l) => !!l?.process && AGENT_NAMES.has(String(l.process).toLowerCase());

/// A pane's busy-ness, from what terminals.js knows about it: OSC 133's
/// running command when the shell is integrated (the sure signal), else its
/// title — a shell at its prompt titles itself `zsh`, `user@host: ~/dir` or
/// nothing; anything else is a program running.
export function paneBusy({ running = false, integrated = false, title = "" } = {}) {
  if (running) return true;
  if (integrated) return false;
  const t = cleanTitle(title);
  if (!t || /^Shell \d+$/.test(t) || /^[^\s@]+@[^\s:]+:/.test(t)) return false;
  const word = base(t.split(/\s+/)[0]).replace(/^-/, "").toLowerCase();
  return !SHELLS.has(word);
}

/// The hosts whose listeners are due a read: those with a busy shell, or a
/// sign of life within `linger` (`kicks`: hostKey → ms). `hosts` is
/// `[{ key, busy }]`, one per host however many shells it has; `inFlight`
/// keys are skipped (a slow host isn't asked twice at once).
export function dueHosts(hosts, kicks, now, { linger = LINGER_MS, inFlight } = {}) {
  return (hosts ?? []).filter((h) =>
    !inFlight?.has(h.key) && (h.busy || now - (kicks?.get(h.key) ?? -Infinity) < linger));
}

// --- links --------------------------------------------------------------------------

/// The port of a URL that points at the remote's own localhost, else null.
export function localPortOf(uri) {
  let u;
  try {
    u = new URL(uri);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(u.protocol)) return null;
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (!["localhost", "127.0.0.1", "0.0.0.0", "::1"].includes(host)) return null;
  return u.port ? Number(u.port) : null;
}

/// A link clicked in a remote terminal: if it names the remote's localhost on
/// a forwarded port, the same URL on this machine's forwarded port (path,
/// query and fragment kept); otherwise the link unchanged. `forwards` are
/// that host's.
export function rewriteLink(uri, forwards) {
  const port = localPortOf(uri);
  if (port == null) return uri;
  const f = (forwards ?? []).find((x) => x.remotePort === port);
  if (!f) return uri;
  const u = new URL(uri);
  u.hostname = "localhost";
  u.port = String(f.localPort);
  return u.toString();
}

/// What "Ignore" remembers for a listener: its process name, so a daemon
/// that rebinds a fresh port every time (macOS's rapportd) stays quiet on
/// all of them; `:port` when the host can't name the owner.
export const ignoreEntry = (l) => (l?.process ? l.process : `:${l?.port}`);

export function isIgnored(l, ignored) {
  if (!l || !ignored?.length) return false;
  return ignored.includes(`:${l.port}`) || (!!l.process && ignored.includes(l.process));
}

/// The URL "Open" sends the browser to: the server itself at the host's
/// address when it listens on the network (a wildcard or a specific
/// interface), so the page sees its real origin; the forward on this
/// machine's localhost when it's bound to the host's loopback only, or the
/// address isn't known — nothing else could reach it.
export function browserUrl(f, l, address) {
  const addr = l?.addr;
  const host = addr === "lo" || !address && (addr == null || addr === "*") ? null
    : addr == null || addr === "*" ? address : addr;
  if (!host) return `http://localhost:${f.localPort}/`;
  return `http://${host.includes(":") ? `[${host}]` : host}:${f.remotePort}/`;
}

// --- the panel ------------------------------------------------------------------------

/// "started by" in words: `agent · claude`, `you · zsh`, `system`.
export function ownerLabel(by) {
  if (!by) return "system";
  return by.kind === "agent" ? `agent · ${by.name}` : `you · ${by.name}`;
}

/// "4m ago" for the panel's closed rows.
export function ago(ms, now) {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  return `${Math.floor(s / 3600)}h ago`;
}

/// The Ports panel's rows, every host together, sorted by host then port.
///
///   forwards  ports_list: `[{ id, conn, remotePort, localPort, ... }]`
///   hosts     hostKey → `{ label, listeners, baseline, closedAt: Map(port
///             → ms) }`,
///             what portsUi.js has seen; a host never scanned has no
///             listeners and its forwards read as live
///   keyOf     conn → hostKey (anchors.js connKey)
///
/// Each row: `{ key, hostKey, host, remotePort, localPort, process, owner,
/// state, forward }` where state is "forwarded", "closed" (the forward is up
/// but nothing listens behind it — with `since`) or "available" (listening,
/// not forwarded). An available listener is listed when a shell or an agent
/// started it, or when it appeared after the first look: what a host was
/// already serving from launchd or systemd (sshd, rapportd, a print server)
/// is the host's furniture, and privileged ports never list at all.
export function portRows(forwards, hosts, keyOf, now = Date.now()) {
  const rows = [];
  const covered = new Set();
  for (const f of forwards ?? []) {
    const hostKey = keyOf(f.conn);
    const h = hosts?.get(hostKey);
    const l = h?.listeners?.find((x) => x.port === f.remotePort) ?? null;
    const closed = h?.closedAt?.get(f.remotePort);
    covered.add(`${hostKey}|${f.remotePort}`);
    rows.push({
      key: `f${f.id}`, hostKey, host: h?.label ?? f.conn.host,
      remotePort: f.remotePort, localPort: f.localPort,
      process: l?.process ?? null, pid: l?.pid ?? null, owner: l ? ownerLabel(l.startedBy) : null,
      state: closed != null && !l ? "closed" : "forwarded",
      since: closed ?? null, forward: f,
    });
  }
  for (const [hostKey, h] of hosts ?? []) {
    for (const l of h.listeners ?? []) {
      if (covered.has(`${hostKey}|${l.port}`) || l.port < PRIVILEGED) continue;
      if (!l.startedBy && h.baseline?.has(l.port)) continue;
      rows.push({
        key: `l${hostKey}|${l.port}`, hostKey, host: h.label,
        remotePort: l.port, localPort: null,
        process: l.process, pid: l.pid, owner: ownerLabel(l.startedBy),
        state: "available", since: null, forward: null, listener: l,
      });
    }
  }
  rows.sort((a, b) => a.host.localeCompare(b.host) || a.remotePort - b.remotePort);
  return rows;
}

/// The panel's footer: "2 forwards · build-01 · 1 on pi-lab" — the busiest
/// host first, by name, and the rest as counts.
export function portsSummary(rows) {
  const by = new Map();
  for (const r of rows) if (r.state !== "available") by.set(r.host, (by.get(r.host) ?? 0) + 1);
  if (!by.size) return "no forwards";
  const [first, ...rest] = [...by].sort((a, b) => b[1] - a[1]);
  return [`${first[1]} forward${first[1] === 1 ? "" : "s"} · ${first[0]}`,
    ...rest.map(([h, c]) => `${c} on ${h}`)].join(" · ");
}
