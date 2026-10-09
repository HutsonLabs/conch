// Pins secure keyboard entry's decisions (ui/src/secureInput.js): which rows
// are password prompts, and when the controller asks the backend to turn
// secure input on and off — always in pairs, never for a pane without the
// keyboard or a window in the background.
import { test, expect } from "bun:test";
import { isPasswordPrompt, createSecureInput } from "../src/secureInput.js";

test("the prompts that ask for a secret", () => {
  for (const p of [
    "Password:",
    "Password: ",
    "[sudo] password for hutson: ",
    "hutson@m4.local's password: ",
    "Enter passphrase for key '/Users/h/.ssh/id_ed25519': ",
    "Enter PIN for 'PIV Card Holder pin (PIV_II)': ",
    "Passphrase (empty for no passphrase): ",
    "Enter password for keychain \"login\": ",
    "Vault password: ",
  ]) expect([p, isPasswordPrompt(p)]).toEqual([p, true]);
});

test("rows that only mention a password, or have something after the colon", () => {
  for (const p of [
    "",
    "$ ",
    "Password: hunter2",
    "$ echo password:x",
    "Your password was changed.",
    "Spinning up pinball:",
    "x".repeat(300) + " password:",
  ]) expect([p, isPasswordPrompt(p)]).toEqual([p, false]);
});

function rig({ text = "$ ", windowFocused = true } = {}) {
  const calls = [];
  const painted = [];
  const a = { id: "a", text };
  const b = { id: "b", text: "$ " };
  const st = { focused: a, windowFocused };
  const sec = createSecureInput({
    setSecure: (on) => calls.push(on),
    promptText: (p) => p.text,
    focused: () => st.focused,
    windowFocused: () => st.windowFocused,
    paint: (p, on) => painted.push([p.id, on]),
  });
  const flush = () => new Promise((r) => setTimeout(r, 0));
  return { sec, calls, painted, a, b, st, flush };
}

test("on at the prompt, off on Return — once each", async () => {
  const r = rig();
  r.sec.output(r.a);
  r.a.text = "[sudo] password for me: ";
  r.sec.output(r.a);
  r.sec.output(r.a); // still at it
  r.sec.typed(r.a, "s3cr");
  r.sec.typed(r.a, "et\r");
  r.sec.typed(r.a, "\r");
  await r.flush();
  expect(r.calls).toEqual([true, false]);
  expect(r.painted).toEqual([["a", true], ["a", false]]);
});

test("⌃C abandons the prompt; a retry prompt secures again", async () => {
  const r = rig({ text: "Password: " });
  r.sec.output(r.a);
  r.sec.typed(r.a, "\x03");
  r.a.text = "Sorry, try again.";
  r.sec.output(r.a);
  r.a.text = "Password: ";
  r.sec.output(r.a);
  await r.flush();
  expect(r.calls).toEqual([true, false, true]);
});

test("only the pane with the keyboard, only in the key window", async () => {
  const r = rig({ text: "Password: ", windowFocused: false });
  r.sec.output(r.a);
  r.b.text = "Password: ";
  r.st.windowFocused = true;
  r.sec.output(r.b); // b is at a prompt but a has the keyboard
  await r.flush();
  expect(r.calls).toEqual([]);
  r.sec.check(); // the window came forward: a is at its prompt
  r.st.focused = r.b; // the caret moves to b, also at a prompt
  r.sec.check();
  r.st.focused = null; // the editor took the keyboard
  r.sec.check();
  await r.flush();
  expect(r.calls).toEqual([true, false]);
  expect(r.painted).toEqual([["a", true], ["a", false], ["b", true], ["b", false]]);
});

test("a closed pane never leaves it on", async () => {
  const r = rig({ text: "Password: " });
  r.sec.check();
  r.sec.closed(r.a);
  await r.flush();
  expect(r.calls).toEqual([true, false]);
});

test("the manual switch holds it on through Return until switched off", async () => {
  const r = rig();
  expect(r.sec.toggleManual()).toBe(true);
  r.sec.typed(r.a, "ls\r");
  r.sec.output(r.a);
  expect(r.sec.active).toBe(r.a);
  r.st.windowFocused = false; // still never in the background
  r.sec.check();
  r.st.windowFocused = true;
  r.sec.check();
  expect(r.sec.toggleManual()).toBe(false);
  await r.flush();
  expect(r.calls).toEqual([true, false, true, false]);
});

test("a backend that rejects costs nothing", async () => {
  const sec = createSecureInput({
    setSecure: () => Promise.reject(new Error("no")),
    promptText: () => "Password: ",
    focused: () => ({}),
    windowFocused: () => true,
    paint: () => {},
  });
  sec.check();
  await new Promise((r) => setTimeout(r, 0));
  expect(sec.active).toBeTruthy();
});
