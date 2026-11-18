import { test, expect } from "bun:test";
import {
  splitAddr, normAddr, targetHost, startedBy, parseScan, localUrlPorts, freshUrlPorts, diffPorts,
  autoForward, agentListener, ignoreEntry, isIgnored, browserUrl, paneBusy, dueHosts, localPortOf, rewriteLink, ownerLabel, ago, portRows,
  portsSummary,
} from "../src/ports.js";

// What each tool really prints (ss from Ubuntu 24.04, lsof and netstat from
// macOS and a Debian box), trimmed.
const PS = `#ps
    1     0 /sbin/init
  900     1 sshd
  901   900 sshd
  902   901 -zsh
 1200   902 tmux: server
 1201  1200 zsh
31877  1201 node
 3000     1 claude
 3001  3000 bash
30112  3001 node
 5432     1 postgres
`;

const SS = `#ss
State  Recv-Q Send-Q Local Address:Port  Peer Address:PortProcess
LISTEN 0      4096   127.0.0.53%lo:53         0.0.0.0:*
LISTEN 0      128          0.0.0.0:22         0.0.0.0:*
LISTEN 0      511        127.0.0.1:5173       0.0.0.0:*    users:(("node",pid=31877,fd=21))
LISTEN 0      511                *:8080             *:*    users:(("node",pid=30112,fd=19))
LISTEN 0      244        127.0.0.1:5432       0.0.0.0:*
LISTEN 0      244            [::1]:5432          [::]:*
LISTEN 0      128             [::]:22            [::]:*
${PS}`;

test("addresses split the way each tool prints them", () => {
  expect(splitAddr("127.0.0.1:5173")).toEqual({ addr: "lo", port: 5173 });
  expect(splitAddr("[::1]:5173")).toEqual({ addr: "lo", port: 5173 });
  expect(splitAddr("*:8080")).toEqual({ addr: "*", port: 8080 });
  expect(splitAddr(":::8080")).toEqual({ addr: "*", port: 8080 });
  expect(splitAddr("[::]:22")).toEqual({ addr: "*", port: 22 });
  expect(splitAddr("127.0.0.53%lo:53")).toEqual({ addr: "lo", port: 53 });
  expect(splitAddr("10.0.0.5:9000")).toEqual({ addr: "10.0.0.5", port: 9000 });
  // macOS netstat: the port after the last dot.
  expect(splitAddr("127.0.0.1.5173")).toEqual({ addr: "lo", port: 5173 });
  expect(splitAddr("*.5181")).toEqual({ addr: "*", port: 5181 });
  expect(splitAddr("0.0.0.0:*")).toBe(null);
  expect(splitAddr("users:((")).toBe(null);
  expect(normAddr("::ffff:127.0.0.1")).toBe("lo");
});

test("the far end is the host's localhost unless the bind is one interface", () => {
  expect(targetHost("*")).toBe("localhost");
  expect(targetHost("lo")).toBe("localhost");
  expect(targetHost("10.0.0.5")).toBe("10.0.0.5");
});

test("ss: one listener per port, owners where ss shows them, sorted", () => {
  const { tool, listeners } = parseScan(SS);
  expect(tool).toBe("ss");
  expect(listeners.map((l) => l.port)).toEqual([22, 53, 5173, 5432, 8080]);
  const vite = listeners.find((l) => l.port === 5173);
  expect(vite).toMatchObject({ addr: "lo", pid: 31877, process: "node",
    startedBy: { kind: "shell", name: "zsh" } });
  // Spawned by an agent's shell: the agent wins over the shell under it.
  expect(listeners.find((l) => l.port === 8080).startedBy).toEqual({ kind: "agent", name: "claude" });
  // Another user's socket: no owner, nobody to name.
  expect(listeners.find((l) => l.port === 5432)).toMatchObject({ pid: null, process: null, startedBy: null });
  expect(listeners.find((l) => l.port === 22).addr).toBe("*");
});

test("lsof (macOS hosts): command, pid, the address before (LISTEN)", () => {
  const text = `#lsof
COMMAND     PID   USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME
rapportd   1172 hutson   11u  IPv4 0x7a953fd2ac4f4538      0t0  TCP *:49152 (LISTEN)
rapportd   1172 hutson   12u  IPv6 0x373929113e2e2a34      0t0  TCP *:49152 (LISTEN)
node      31877 hutson   21u  IPv6 0x1111111111111111      0t0  TCP [::1]:5173 (LISTEN)
Google\\x20  4410 hutson   30u  IPv4 0x2222222222222222      0t0  TCP 127.0.0.1:9222 (LISTEN)
#ps
31877   902 /opt/homebrew/bin/node
  902     1 /bin/zsh
`;
  const { tool, listeners } = parseScan(text);
  expect(tool).toBe("lsof");
  expect(listeners.map((l) => [l.port, l.process, l.pid])).toEqual([
    [5173, "node", 31877], [9222, "Google ", 4410], [49152, "rapportd", 1172],
  ]);
  expect(listeners[0].startedBy).toEqual({ kind: "shell", name: "zsh" });
});

test("netstat: Linux's -p column, and macOS's owner-less form", () => {
  const linux = `#netstat
Active Internet connections (only servers)
Proto Recv-Q Send-Q Local Address           Foreign Address         State       PID/Program name
tcp        0      0 0.0.0.0:22              0.0.0.0:*               LISTEN      -
tcp6       0      0 :::8080                 :::*                    LISTEN      30112/node
`;
  expect(parseScan(linux).listeners).toEqual([
    { port: 22, addr: "*", pid: null, process: null, startedBy: null },
    { port: 8080, addr: "*", pid: 30112, process: "node", startedBy: null },
  ]);
  const mac = `#netstat
tcp4       0      0  127.0.0.1.5173         *.*                    LISTEN
tcp4       0      0  10.0.0.2.50000         10.0.0.9.443           ESTABLISHED
`;
  expect(parseScan(mac).listeners.map((l) => l.port)).toEqual([5173]);
});

test("a host with no tool, and text that isn't a scan", () => {
  expect(parseScan("#none\n#ps\n1 0 init\n")).toEqual({ tool: "none", listeners: [] });
  expect(parseScan("")).toEqual({ tool: null, listeners: [] });
});

test("started-by survives a loop and a missing parent", () => {
  const procs = new Map([[10, { ppid: 11, comm: "node" }], [11, { ppid: 10, comm: "node" }]]);
  expect(startedBy(10, procs)).toBe(null);
  expect(startedBy(99, procs)).toBe(null);
  expect(startedBy(null, procs)).toBe(null);
});

test("localhost URLs in output, through colour and OSC 8", () => {
  // Vite colours the port in the middle of the URL.
  const vite = "  \x1b[32m➜\x1b[39m  \x1b[1mLocal\x1b[22m:   \x1b[36mhttp://localhost:\x1b[1m5173\x1b[22m/\x1b[39m\r\n";
  expect(localUrlPorts(vite)).toEqual([5173]);
  const osc8 = "\x1b]8;;http://127.0.0.1:8080/docs\x07open the docs\x1b]8;;\x07";
  expect(localUrlPorts(osc8)).toEqual([8080]);
  expect(localUrlPorts("on http://0.0.0.0:3000 and http://[::1]:3001 and http://localhost:3000"))
    .toEqual([3000, 3001]);
  // No port, another host, a port glued to more digits: nothing.
  expect(localUrlPorts("http://localhost/ https://example.com:8443 http://localhost:123456")).toEqual([]);
});

test("freshUrlPorts: only URLs the new frame completes, never one already whole in the tail", () => {
  const url = "  ➜  Local:   http://localhost:5173/\r\n";
  expect(freshUrlPorts("", url)).toEqual([5173]);
  // The URL is still in the tail; a frame without one (a keystroke, a
  // prompt) brings nothing back.
  expect(freshUrlPorts(url, "\x1b[32m✓\x1b[0m built")).toEqual([]);
  expect(freshUrlPorts(url, "")).toEqual([]);
  // Split across two frames: seen when the second completes it, whether the
  // cut falls in the host or mid-port.
  expect(freshUrlPorts("ready on http://local", "host:3000/")).toEqual([3000]);
  expect(freshUrlPorts("ready on http://localhost:51", "73/")).toEqual([5173]);
  // Printed again (a restart's banner) while the old one is in the tail: new.
  expect(freshUrlPorts(url, url)).toEqual([5173]);
  // A second server in the new frame counts; the old one in the tail doesn't.
  expect(freshUrlPorts(url, "api on http://127.0.0.1:8080")).toEqual([8080]);
  expect(freshUrlPorts(null, null)).toEqual([]);
});

test("diffPorts says what opened and what closed", () => {
  const p = (...ports) => ports.map((port) => ({ port }));
  expect(diffPorts(p(22, 5173), p(22, 8080))).toEqual({ opened: p(8080), closed: p(5173) });
  expect(diffPorts(null, p(1))).toEqual({ opened: p(1), closed: [] });
});

test("auto-forward: new and ours, or printed — never the furniture, never dismissed", () => {
  const l = (port, pid = 1) => ({ port, pid });
  const ctx = { baseline: new Set([5432, 7000]), hinted: new Set([7000]), dismissed: new Set([9000]), forwarded: new Set([3000]) };
  expect(autoForward(l(5173), ctx)).toBe(true);
  expect(autoForward(l(5173, null), ctx)).toBe(false); // nobody we can see
  expect(autoForward(l(5432), ctx)).toBe(false); // already there on the first look
  expect(autoForward(l(7000), ctx)).toBe(true); // …unless the terminal printed it
  expect(autoForward(l(9000), ctx)).toBe(false);
  expect(autoForward(l(3000), ctx)).toBe(false);
  expect(autoForward(l(80), { hinted: new Set([80]) })).toBe(false);
});

test("auto-forward: never an agent's own port, but what an agent starts still counts", () => {
  const agent = { name: "claude", kind: "agent" };
  expect(autoForward({ port: 54321, pid: 7, process: "claude", startedBy: agent }, {})).toBe(false);
  expect(autoForward({ port: 54321, pid: 7, process: "Claude" }, { hinted: new Set([54321]) })).toBe(false);
  expect(autoForward({ port: 5173, pid: 8, process: "node", startedBy: agent }, {})).toBe(true);
  expect(agentListener({ process: "codex" })).toBe(true);
  expect(agentListener({ process: "vite" })).toBe(false);
  expect(agentListener({ process: null })).toBe(false);
});

test("ignored: by process name on every port, by :port when the owner is unknown", () => {
  expect(ignoreEntry({ port: 51234, process: "rapportd" })).toBe("rapportd");
  expect(ignoreEntry({ port: 5173, process: null })).toBe(":5173");
  const ignored = ["rapportd", ":7000"];
  expect(isIgnored({ port: 60001, process: "rapportd" }, ignored)).toBe(true);
  expect(isIgnored({ port: 7000, process: null }, ignored)).toBe(true);
  expect(isIgnored({ port: 5173, process: "node" }, ignored)).toBe(false);
  expect(isIgnored({ port: 5173, process: "node" }, undefined)).toBe(false);
  // Never forwarded, even when printed.
  const l = { port: 60001, pid: 9, process: "rapportd" };
  expect(autoForward(l, { hinted: new Set([60001]), ignored })).toBe(false);
  expect(autoForward(l, {})).toBe(true);
});

test("Open goes to the host's address unless the server is on its loopback", () => {
  const f = { remotePort: 8080, localPort: 8081 };
  expect(browserUrl(f, { addr: "*" }, "10.0.0.7")).toBe("http://10.0.0.7:8080/");
  expect(browserUrl(f, null, "10.0.0.7")).toBe("http://10.0.0.7:8080/");
  expect(browserUrl(f, { addr: "192.168.1.4" }, "10.0.0.7")).toBe("http://192.168.1.4:8080/");
  expect(browserUrl(f, { addr: "*" }, "fe80::1")).toBe("http://[fe80::1]:8080/");
  expect(browserUrl(f, { addr: "lo" }, "10.0.0.7")).toBe("http://localhost:8081/");
  expect(browserUrl(f, { addr: "*" }, null)).toBe("http://localhost:8081/");
});

test("a pane is busy when OSC 133 says so, else when its title isn't a prompt", () => {
  expect(paneBusy({ running: true, integrated: true })).toBe(true);
  expect(paneBusy({ integrated: true, title: "vite" })).toBe(false);
  for (const idle of ["", "zsh", "-bash", "/bin/zsh", "Shell 2", "dev@build-01: ~/srv/api", "screen"]) {
    expect(paneBusy({ title: idle })).toBe(false);
  }
  expect(paneBusy({ title: "npm run dev" })).toBe(true);
  expect(paneBusy({ title: "✳ Claude Code" })).toBe(true);
});

test("dueHosts: busy, or kicked within the linger, and not already asked", () => {
  const hosts = [{ key: "a", busy: true }, { key: "b", busy: false }, { key: "c", busy: false }];
  const kicks = new Map([["b", 1000], ["c", 0]]);
  expect(dueHosts(hosts, kicks, 5000, { linger: 4500 }).map((h) => h.key)).toEqual(["a", "b"]);
  expect(dueHosts(hosts, kicks, 5000, { linger: 4500, inFlight: new Set(["a"]) }).map((h) => h.key)).toEqual(["b"]);
  expect(dueHosts(hosts, new Map(), 5000).map((h) => h.key)).toEqual(["a"]);
});

test("links: a remote localhost link goes to the forwarded port, everything else as is", () => {
  const fw = [{ remotePort: 5173, localPort: 5174 }];
  expect(rewriteLink("http://localhost:5173/src/app.tsx?x=1#top", fw)).toBe("http://localhost:5174/src/app.tsx?x=1#top");
  expect(rewriteLink("http://0.0.0.0:5173/", fw)).toBe("http://localhost:5174/");
  expect(rewriteLink("http://[::1]:5173/", fw)).toBe("http://localhost:5174/");
  expect(rewriteLink("http://localhost:8080/", fw)).toBe("http://localhost:8080/");
  expect(rewriteLink("https://example.com:5173/", fw)).toBe("https://example.com:5173/");
  expect(rewriteLink("not a url", fw)).toBe("not a url");
  expect(localPortOf("http://127.0.0.1:9000/x")).toBe(9000);
  expect(localPortOf("http://localhost/")).toBe(null);
  expect(localPortOf("file:///etc/passwd")).toBe(null);
});

test("owner and age words", () => {
  expect(ownerLabel({ kind: "agent", name: "claude" })).toBe("agent · claude");
  expect(ownerLabel({ kind: "shell", name: "zsh" })).toBe("you · zsh");
  expect(ownerLabel(null)).toBe("system");
  expect(ago(0, 30_000)).toBe("just now");
  expect(ago(0, 4 * 60_000)).toBe("4m ago");
  expect(ago(0, 2 * 3600_000)).toBe("2h ago");
});

test("the panel: forwards (live and closed) and what else is listening, by host", () => {
  const A = { host: "build-01", user: "dev" };
  const B = { host: "pi-lab" };
  const key = (c) => `${c.user ?? ""}@${c.host}:${c.port ?? 0}`;
  const vite = { port: 5173, addr: "lo", pid: 1, process: "vite", startedBy: { kind: "agent", name: "claude" } };
  const pg = { port: 5432, addr: "*", pid: null, process: null, startedBy: null };
  const api = { port: 9000, addr: "*", pid: 2, process: "api", startedBy: null };
  const sshd = { port: 22, addr: "*", pid: null, process: null, startedBy: null };
  const hosts = new Map([
    [key(A), { label: "build-01", listeners: [sshd, vite, pg, api], baseline: new Set([22, 5432]), closedAt: new Map() }],
    [key(B), { label: "pi-lab", listeners: [], baseline: new Set(), closedAt: new Map([[3000, 0]]) }],
  ]);
  const forwards = [
    { id: 1, conn: A, remotePort: 5173, localPort: 5173 },
    { id: 2, conn: B, remotePort: 3000, localPort: 3001 },
  ];
  const rows = portRows(forwards, hosts, key, 4 * 60_000);
  expect(rows.map((r) => [r.host, r.remotePort, r.state, r.localPort, r.owner])).toEqual([
    ["build-01", 5173, "forwarded", 5173, "agent · claude"],
    // New since the first look, no shell or agent above it: listed as system.
    ["build-01", 9000, "available", null, "system"],
    ["pi-lab", 3000, "closed", 3001, null],
  ]);
  expect(rows[2].since).toBe(0);
  expect(portsSummary(rows)).toBe("1 forward · build-01 · 1 on pi-lab");
  expect(portsSummary([])).toBe("no forwards");
  // A forward on a host never scanned reads as live.
  expect(portRows(forwards.slice(0, 1), new Map(), key)[0].state).toBe("forwarded");
});
