// Claude trust (ui/src/claudeTrust.js): asked once per folder, before a
// background agent's launch (newAgent.js), remembered when declined.
import { test, expect } from "bun:test";

// tauri.js reads window.__TAURI__ at load; the seams below replace its invoke.
globalThis.window ??= {};
globalThis.window.__TAURI__ ??= {
  core: { invoke: () => Promise.resolve(null) },
  event: { listen: () => Promise.resolve(() => {}) },
};
globalThis.window.addEventListener ??= () => {};
globalThis.localStorage ??= (() => {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
  };
})();

const { offerTrust, isTrustDeclined } = await import("../src/claudeTrust.js");

function seams({ trusted = false, answer = false, fails = false } = {}) {
  const asked = [];
  const confirms = [];
  return {
    asked,
    confirms,
    ask: async (cmd, args) => {
      asked.push([cmd, args]);
      if (fails) throw new Error("no ~/.claude.json");
      if (cmd === "claude_trust_status") return { trusted, exists: true };
      return null;
    },
    confirm: async (d) => {
      confirms.push(d);
      return answer;
    },
  };
}

test("a trusted folder asks nothing", async () => {
  const s = seams({ trusted: true });
  await offerTrust("/w/trusted", null, s);
  expect(s.confirms).toEqual([]);
});

test("untrusted: asks once; yes grants", async () => {
  const s = seams({ answer: true });
  await offerTrust("/w/yes", null, s);
  expect(s.confirms.length).toBe(1);
  expect(s.confirms[0].body).toMatch(/unattended/);
  expect(s.asked.map(([c]) => c)).toEqual(["claude_trust_status", "claude_trust_grant"]);
});

test("untrusted: no is remembered, and never asked again", async () => {
  const s = seams({ answer: false });
  await offerTrust("/w/no", null, s);
  expect(isTrustDeclined(null, "/w/no")).toBe(true);
  const again = seams({ answer: true });
  await offerTrust("/w/no", null, again);
  expect(again.asked).toEqual([]);
  expect(again.confirms).toEqual([]);
});

test("a status it can't read is no question", async () => {
  const s = seams({ fails: true });
  await offerTrust("/w/broken", null, s);
  expect(s.confirms).toEqual([]);
});
