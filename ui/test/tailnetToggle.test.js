// Pins ui/src/tailnetToggle.js: the Connection… dialog's "Also allow over
// Tailscale" switch (#66). Off by default, on and off through the backend's
// `remote_tailnet`, and plain words when the host is on but nothing answers.
import { test, expect } from "bun:test";
import { TailnetToggle, tailnetNote } from "../src/tailnetToggle.js";

const conn = { host: "box", user: "me" };

function harness(answers) {
  const calls = [];
  const views = [];
  const invoke = async (cmd, args) => {
    calls.push([cmd, args]);
    const a = answers.shift();
    if (a instanceof Error) throw a;
    return a;
  };
  const toggle = new TailnetToggle({ invoke, conn, render: (v) => views.push(v) });
  return { toggle, calls, views, last: () => views[views.length - 1] };
}

test("it is off by default: before the backend answers, and when it says off or fails", async () => {
  const h = harness([{ on: false, name: null, port: null, check: null }]);
  expect(h.views[0]).toEqual({ checked: false, busy: false, note: null });
  await h.toggle.load();
  expect(h.calls).toEqual([["remote_tailnet", { conn, check: true }]]);
  expect(h.last()).toEqual({ checked: false, busy: false, note: null });

  const failing = harness([new Error("no backend")]);
  await failing.toggle.load();
  expect(failing.last().checked).toBe(false);
});

test("turning it on asks the backend, shows busy, then where the host is reached", async () => {
  const on = { on: true, name: "100.64.1.2", port: 7488, owner: "me@example.com", check: { ok: true, reachable: true, admitted: true, text: "answers" } };
  const h = harness([on]);
  await h.toggle.set(true);
  expect(h.calls).toEqual([["remote_tailnet", { conn, on: true }]]);
  expect(h.views.some((v) => v.busy && v.checked)).toBe(true);
  expect(h.last().checked).toBe(true);
  expect(h.last().busy).toBe(false);
  expect(h.last().note.tone).toBe("ok");
  expect(h.last().note.title).toContain("100.64.1.2:7488");
  expect(h.last().note.detail).toContain("me@example.com");
});

test("turning it off asks the backend and clears the note", async () => {
  const h = harness([{ on: true, name: "100.64.1.2", port: 7488 }, { on: false, hostOff: true }]);
  await h.toggle.set(true);
  await h.toggle.set(false);
  expect(h.calls[1]).toEqual(["remote_tailnet", { conn, on: false }]);
  expect(h.last()).toEqual({ checked: false, busy: false, note: null });
});

test("a failure leaves it as it was, with the reason", async () => {
  const h = harness([new Error("Tailscale isn't usable on the host: tailscaled is not reachable")]);
  await h.toggle.set(true);
  expect(h.last().checked).toBe(false);
  expect(h.last().note.tone).toBe("bad");
  expect(h.last().note.detail).toContain("tailscaled is not reachable");
});

test("a name typed by hand is sent along (a device the host can't be asked from)", async () => {
  const h = harness([{ on: true, name: "mac-mini", port: 7488 }]);
  await h.toggle.set(true, { name: "mac-mini" });
  expect(h.calls).toEqual([["remote_tailnet", { conn, on: true, name: "mac-mini" }]]);
});

test("on but nothing listening says so plainly; a refusal says it turned us away", () => {
  const quiet = tailnetNote({
    on: true, name: "100.64.1.2", port: 7488,
    check: { ok: false, reachable: false, admitted: false, text: "nothing is listening on 100.64.1.2:7488" },
  });
  expect(quiet.tone).toBe("warn");
  expect(quiet.title).toContain("nothing answers");
  expect(quiet.detail).toContain("only listens while");
  const refused = tailnetNote({
    on: true, name: "h", port: 1, check: { ok: false, reachable: true, admitted: false, text: "closed" },
  });
  expect(refused.tone).toBe("bad");
  expect(refused.title).toContain("turned this device away");
});

test("a backend that answers nothing reads as off and never throws", async () => {
  const h = harness([null, undefined]);
  await h.toggle.load();
  expect(h.last()).toEqual({ checked: false, busy: false, note: null });
  await h.toggle.set(true);
  expect(h.last().busy).toBe(false);
});
