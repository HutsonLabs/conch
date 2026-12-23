// Pins ui/src/mobileSettingsServerModel.js: Settings' server page and device
// key page as data (design/iphone/settings.html A's pushes). A server's state
// in F3's word (never SSH), its address, its projects, Reconnect when it's
// down and no project rows then (Q14); the key's type, fingerprint, the
// public half and what it's for.
import { test, expect } from "bun:test";
import { serverPage, projectRow, deviceKeyPage } from "../src/mobileSettingsServerModel.js";

const STUDIO = { host: "studio", user: "hutson" };
const PI = { host: "pi.tail3c1e.ts.net", user: "hutson" };
const PI_ERR = { stage: "connect", kind: "transient", retryable: true, remedy: "retry", detail: "pi.tail3c1e.ts.net:22 timed out after 10 s" };
const a = (id, path, connection = STUDIO) => ({ id, path, connection });
const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl hutson@iphone";

test("a connected server: Connected (to conch-server), its address, its projects with their branches; no Reconnect", () => {
  const p = serverPage({
    key: "k", conn: STUDIO, name: "studio", address: "hutson@studio", entry: { state: "connected" },
    projects: [a("termhut", "/Users/hutson/code/term.hut"), a("dotfiles", "/Users/hutson/code/dotfiles/")],
    gitOf: (x) => (x.id === "termhut" ? { branch: "ios-now" } : null),
  });
  expect(p.state).toEqual({ word: "Connected", glyph: "ok", tone: "done", live: false, label: "Status, Connected" });
  expect(p.address).toBe("hutson@studio");
  expect(p.connect).toBe(null);
  expect(p.error).toBe(null);
  expect(p.projects).toEqual([
    { id: "termhut", name: "term.hut", branch: "ios-now", label: "term.hut, branch ios-now" },
    { id: "dotfiles", name: "dotfiles", branch: null, label: "dotfiles" },
  ]);
  expect(p.projectsFoot).toBe(null);
  expect(p.menuLabel).toBe("studio: server actions");
});

test("no word says SSH", () => {
  for (const state of ["connected", "connecting", "reconnecting", "disconnected"]) {
    const p = serverPage({ key: "k", conn: STUDIO, name: "studio", entry: { state } });
    expect(JSON.stringify(p)).not.toMatch(/\bSSH\b/);
  }
});

test("a server that can't be reached: Disconnected, why and the hint, Reconnect, and no project rows (Q14)", () => {
  const p = serverPage({
    key: "k", conn: PI, name: "pi", address: "hutson@pi.tail3c1e.ts.net", entry: { state: "disconnected", error: PI_ERR },
    projects: [a("homelab", "/home/hutson/homelab", PI)],
  });
  expect([p.state.word, p.state.glyph, p.state.tone]).toEqual(["Disconnected", "error", "error"]);
  expect(p.connect).toBe("Reconnect");
  expect(p.error).toEqual({ title: "Can't reach pi", why: "pi.tail3c1e.ts.net:22 timed out after 10 s", hint: "Is Tailscale on?", action: "Reconnect" });
  expect(p.projects).toEqual([]);
  expect(p.projectsFoot).toBe("Its projects show once pi is back.");
});

test("connecting: the ring, live; never connected: Not connected and Connect; no projects says where to add one", () => {
  const c = serverPage({ key: "k", conn: STUDIO, name: "studio", entry: { state: "connecting" } });
  expect([c.state.word, c.state.glyph, c.state.live, c.connect]).toEqual(["Connecting", "working", true, null]);
  const n = serverPage({ key: "k", conn: STUDIO, name: "studio", entry: null });
  expect([n.state.word, n.connect]).toEqual(["Not connected", "Connect"]);
  expect(n.projectsFoot).toBe("No projects on studio yet. Add one from ⋯.");
});

test("projectRow: the folder's name, trailing slashes aside", () => {
  expect(projectRow(a("x", "/srv/app/")).name).toBe("app");
});

test("the device key: its type, fingerprint, comment and public half; what it's for", () => {
  const k = deviceKeyPage({ device: "this iPhone", key: { pubkey: KEY, fp: "SHA256:abc" } });
  expect(k.title).toBe("iPhone's key");
  expect([k.type, k.fingerprint, k.comment, k.pubkey, k.ready]).toEqual(["ED25519", "SHA256:abc", "hutson@iphone", KEY, true]);
  expect(k.keyFoot).toBe("Made on this iPhone; it never leaves it. Only the public half below is ever shown or sent.");
  expect(k.purpose).toMatch(/^This iPhone signs in to your servers with this key\./);
  expect(k.purpose).toContain("~/.ssh/authorized_keys");
});

test("the device key while it's read, and when it can't be", () => {
  expect(deviceKeyPage({ key: null })).toMatchObject({ type: "Reading…", fingerprint: "…", ready: false, pubkey: "" });
  expect(deviceKeyPage({ key: { error: "no key" } })).toMatchObject({ type: "No key", fingerprint: "", ready: false, error: "no key" });
  // No fingerprint without WebCrypto (a plain-http preview): none shown.
  expect(deviceKeyPage({ key: { pubkey: KEY, fp: null } }).fingerprint).toBe("");
});
