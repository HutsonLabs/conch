// A chat's Allow / Deny goes through the notch's feed (ui/src/notchSync.js):
// only the ask of its own session on its own host, answered with the notch's
// own command. In a process of its own, since the feed runs only in the
// desktop app's main window, which the test stands in for.
import { expect, test } from "bun:test";
import { join } from "path";

const RUN = `
const calls = [], on = new Map(), store = new Map();
globalThis.window = globalThis;
globalThis.addEventListener ??= () => {};
globalThis.CustomEvent ??= class extends Event { constructor(t, o) { super(t); this.detail = o?.detail; } };
const events = new EventTarget();
globalThis.addEventListener = events.addEventListener.bind(events);
globalThis.dispatchEvent = events.dispatchEvent.bind(events);
const node = () => new Proxy(function () {}, { get: (_, k) => (k === Symbol.toPrimitive ? () => "" : node()), apply: () => node(), set: () => true });
globalThis.document = node();
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });
globalThis.__TAURI__ = {
  core: { invoke: async (cmd, args) => (calls.push([cmd, args]), cmd === "notch_decide" ? true : null) },
  event: { listen: async (name, cb) => (on.set(name, cb), () => {}), emitTo: async () => {} },
  window: { getCurrentWindow: () => ({ label: "main" }) },
  webviewWindow: { getCurrentWebviewWindow: () => ({ label: "main" }) },
};
const settings = await import("./src/settings.js");
const n = await import("./src/notchSync.js");
const out = { before: n.notchAnswers() };
settings.setSettings({ notch: true });
n.initNotch();
await new Promise((r) => setTimeout(r, 0));
let told = 0;
addEventListener("notch-asks", () => told++);
const conn = { host: "box", user: "dev", port: 22 };
on.get("notch://ask")({ payload: { id: "1", sessionId: "s1", tool: "Bash", target: "ls", at: 1 } });
on.get("notch://ask")({ payload: { id: "2", sessionId: "s2", tool: "Edit", at: 2, conn } });
out.told = told;
out.on = n.notchAnswers();
out.mine = n.notchAskOf("s1", null)?.id;
out.otherSession = n.notchAskOf("s9", null);
out.otherHost = n.notchAskOf("s1", conn);
out.remote = n.notchAskOf("s2", conn)?.id;
out.none = n.notchAskOf(undefined, null);
out.said = await n.decideAsk(n.notchAskOf("s2", conn), false);
out.after = n.notchAskOf("s2", conn);
out.calls = calls.filter(([c]) => c === "notch_decide");
settings.setSettings({ notchApprovals: false });
out.off = n.notchAskOf("s1", null);
console.log("OUT" + JSON.stringify(out));
process.exit(0);
`;

test("a chat answers only its own session's ask on its own host, by the notch's command", () => {
  const p = Bun.spawnSync([process.execPath, "-e", RUN], { cwd: join(import.meta.dir, "..") });
  const line = p.stdout.toString().split("\n").find((l) => l.startsWith("OUT"));
  if (!line) throw new Error(p.stderr.toString());
  const conn = { host: "box", user: "dev", port: 22 };
  expect(JSON.parse(line.slice(3))).toEqual({
    before: false, told: 2, on: true, mine: "1", otherSession: null, otherHost: null, remote: "2", none: null,
    said: true, after: null, calls: [["notch_decide", { id: "2", allow: false, conn }]], off: null,
  });
});
