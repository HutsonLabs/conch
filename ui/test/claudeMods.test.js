// Settings › Claude mods (claudeMods.js): the status line, the rows and the
// note, from the state claude_mods_list / claude_mods_set answer
// (src-tauri/src/claude_mods.rs, and the demo backend's design/app/demo.ts).
import { describe, expect, test } from "bun:test";
import { agentViewRow, RELOAD_NOTE, claudeLine, footer, forHost, modHosts, modHostsNow, modRows, needsKit, onModHosts, setModHostSource } from "../src/claudeMods.js";

const mods = [
  { name: "conch-status-bridge", title: "Status bridge", description: "Claude's turn drives the tab",
    defaultEnabled: true, enabled: true, installed: true },
  { name: "conch-kit-guard", title: "kit-in-a-mod", description: "kit's guard in-process",
    defaultEnabled: false, enabled: false, installed: false },
];
const state = (extra = {}) => ({
  claude: { installed: true, path: "/usr/local/bin/claude", version: "2.1.353" },
  dir: "/Users/u/.conch/claude-mods",
  bundled: true,
  reload: false,
  mods,
  error: null,
  ...extra,
});

describe("claudeLine", () => {
  test("says it is checking before the state lands", () => {
    expect(claudeLine(null)).toEqual({ text: "Checking Claude Code…", tone: null });
  });
  test("names the version and where the mods live", () => {
    expect(claudeLine(state())).toEqual({
      text: "Claude Code 2.1.353 · the mods are in /Users/u/.conch/claude-mods", tone: null,
    });
  });
  test("is a clear warning when Claude Code isn't installed", () => {
    const line = claudeLine(state({ claude: { installed: false, path: null, version: null } }));
    expect(line.tone).toBe("warn");
    expect(line.text).toContain("Claude Code isn't installed");
  });
  test("warns when the build ships no mods", () => {
    expect(claudeLine(state({ bundled: false, mods: [] })).tone).toBe("warn");
  });
});

describe("modRows", () => {
  test("a row per mod: title, description, its switch", () => {
    expect(modRows(state())).toEqual([
      { name: "conch-status-bridge", title: "Status bridge", description: "Claude's turn drives the tab",
        checked: true, disabled: false, defaultEnabled: true },
      { name: "conch-kit-guard", title: "kit-in-a-mod", description: "kit's guard in-process",
        checked: false, disabled: false, defaultEnabled: false },
    ]);
  });
  test("a title falls back to the name", () => {
    expect(modRows(state({ mods: [{ ...mods[0], title: "" }] }))[0].title).toBe("conch-status-bridge");
  });
  test("a switch in flight shows where it's going, and holds every switch", () => {
    const rows = modRows(state(), { name: "conch-kit-guard", enabled: true });
    expect(rows[1]).toMatchObject({ checked: true, description: "Turning on…", disabled: true });
    expect(rows[0]).toMatchObject({ checked: true, disabled: true, description: "Claude's turn drives the tab" });
    expect(modRows(state(), { name: "conch-status-bridge", enabled: false })[0])
      .toMatchObject({ checked: false, description: "Turning off…" });
  });
  test("without Claude Code every switch is off and disabled", () => {
    const rows = modRows(state({ claude: { installed: false } }));
    expect(rows.every((r) => !r.checked && r.disabled)).toBe(true);
  });
  test("no state, no rows", () => {
    expect(modRows(null)).toEqual([]);
  });
});

describe("footer", () => {
  test("is the reload note, louder after a change", () => {
    expect(RELOAD_NOTE).toBe("Running Claude sessions pick this up after /reload-plugins or a restart.");
    expect(footer(state())).toEqual({ text: RELOAD_NOTE, tone: null });
    expect(footer(state({ reload: true }))).toEqual({ text: RELOAD_NOTE, tone: "accent" });
  });
  test("is gone without Claude Code", () => {
    expect(footer(state({ claude: { installed: false } }))).toBe(null);
    expect(footer(null)).toBe(null);
  });
});

describe("needsKit", () => {
  test("only a definite no: not an older server, nor a host that can't tell", () => {
    for (const s of [null, state(), state({ kit: null }), state({ kit: true })]) expect(needsKit(s)).toBe(null);
  });
  test("one line naming the host, and a button for this machine alone", () => {
    const s = state({ kit: false });
    expect(needsKit(s, { host: "This Mac" })).toEqual({ text: "The mods need kit, which isn't set up on this Mac.", button: true });
    expect(needsKit(s, { host: "Local" }).text).toContain("on this machine.");
    expect(needsKit(s, { host: "studio", local: false })).toEqual({ text: "The mods need kit, which isn't set up on studio.", button: false });
  });
  test("every switch is off and held, and no reload note", () => {
    const s = state({ kit: false });
    expect(modRows(s).every((r) => !r.checked && r.disabled)).toBe(true);
    expect(footer(s)).toBe(null);
    expect(claudeLine(s).text).toBe("Claude Code 2.1.353");
  });
});

describe("modHosts", () => {
  const studio = { host: "studio", user: "hutson" };
  const box = { host: "box", user: "dev", port: 2222 };
  const pi = { host: "pi" };
  const anchors = [
    { id: "l", connection: null },
    { id: "s1", connection: studio },
    { id: "s2", connection: { ...studio } },
    { id: "b", connection: box },
    { id: "p", connection: pi },
  ];
  const connected = (c) => c.host !== "pi";
  test("this machine, then each connected server once, in project order", () => {
    const { hosts, selected } = modHosts({ anchors, connected, label: (c) => c.host.toUpperCase(), localLabel: "This Mac" });
    expect(hosts).toEqual([
      { key: "local", conn: null, label: "This Mac" },
      { key: "hutson@studio:0", conn: studio, label: "STUDIO" },
      { key: "dev@box:2222", conn: box, label: "BOX" },
    ]);
    expect(selected).toBe("local");
  });
  test("opens on the active project's host when it can answer, else this machine", () => {
    expect(modHosts({ anchors, connected, activeConn: box }).selected).toBe("dev@box:2222");
    expect(modHosts({ anchors, connected, activeConn: pi }).selected).toBe("local");
    expect(modHosts({ anchors, connected, activeConn: null }).selected).toBe("local");
  });
  test("with nothing to go on it is this machine alone", () => {
    expect(modHosts()).toEqual({ hosts: [{ key: "local", conn: null, label: "This Mac" }], selected: "local" });
  });
  test("with no Claude Code of its own (a phone), the servers alone: the active project's, else the first, else none", () => {
    const at = (activeConn, up = connected) => modHosts({ anchors, connected: up, activeConn, local: false });
    expect(at(null).hosts.map((h) => h.key)).toEqual(["hutson@studio:0", "dev@box:2222"]);
    expect(at(null).selected).toBe("hutson@studio:0");
    expect(at(box).selected).toBe("dev@box:2222");
    expect(at(pi).selected).toBe("hutson@studio:0");
    expect(at(box, () => false)).toEqual({ hosts: [], selected: null });
  });
  test("the source's watch is heard until it's let go; without one nothing is", () => {
    const heard = new Set();
    setModHostSource(() => ({ local: false }), (fn) => (heard.add(fn), () => heard.delete(fn)));
    try {
      expect(modHostsNow().hosts).toEqual([]);
      const end = onModHosts(() => {});
      expect(heard.size).toBe(1);
      end();
      expect(heard.size).toBe(0);
    } finally {
      setModHostSource(null);
    }
    onModHosts(() => {})();
  });
  test("a host's args carry its conn; this machine's none", () => {
    expect(forHost({ name: "x" }, null)).toEqual({ name: "x" });
    expect(forHost({ name: "x" }, box)).toEqual({ name: "x", conn: box });
  });
});

describe("claudeLine on a server", () => {
  test("names the server Claude Code is missing on", () => {
    const line = claudeLine(state({ claude: { installed: false } }), "studio");
    expect(line.tone).toBe("warn");
    expect(line.text).toContain("isn't installed on studio");
    expect(claudeLine(state({ claude: { installed: false } })).text).toContain("on this machine");
  });
});

describe("Claude's agent view", () => {
  const host = (agentView, installed = true) => ({ claude: { installed }, mods: [], ...(agentView ? { agentView } : {}) });
  test("on unless the host's settings turn it off", () => {
    expect(agentViewRow(host({ off: false, elsewhere: null }))).toMatchObject({ checked: true, disabled: false });
    expect(agentViewRow(host({ off: true, elsewhere: null }))).toMatchObject({ checked: false, disabled: false });
  });
  test("set by something else, it says by what and can't be switched", () => {
    const r = agentViewRow(host({ off: true, elsewhere: "CLAUDE_CODE_DISABLE_AGENT_VIEW" }));
    expect(r).toMatchObject({ checked: false, disabled: true });
    expect(r.description).toContain("Turned off by CLAUDE_CODE_DISABLE_AGENT_VIEW");
  });
  test("no row from an older server or without Claude Code; in flight it shows where it is going", () => {
    expect(agentViewRow(host(null))).toBeNull();
    expect(agentViewRow(host({ off: false }, false))).toBeNull();
    expect(agentViewRow(host({ off: false }), { agentView: false })).toMatchObject({ checked: false, disabled: true });
    expect(agentViewRow(host({ off: true }), { name: "conch-a", enabled: true })).toMatchObject({ checked: false, disabled: true });
  });
});
