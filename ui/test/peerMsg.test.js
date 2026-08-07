// Pins parsePeerMessage (ui/src/peerMsg.js) against the wrapper the 2.1.224
// CLI puts around cross-session SendMessage turns
// (docs/claude-2.1.224-protocol-notes.md §1). The regexes mirror the CLI's own
// TUI renderer: open tag at the very start, from= / from-name= attributes,
// close tag stripped from the tail. The rule that matters: anything that
// doesn't open with the tag is NOT a peer message — misclassifying a normal
// prompt would strip it out of prompt history and rewind targets.
import { test, expect } from "bun:test";
import { parsePeerMessage } from "../src/peerMsg.js";

test("full wrapper: from, from-name, body", () => {
  const p = parsePeerMessage(
    '<cross-session-message from="uds:/run/user/501/cc-socks/4242.sock" from-name="builder">\n' +
      "The deploy finished; artifacts are in /tmp/out.\n" +
      "</cross-session-message>",
  );
  expect(p).not.toBeNull();
  expect(p.from).toBe("uds:/run/user/501/cc-socks/4242.sock");
  expect(p.name).toBe("builder");
  expect(p.label).toBe("builder"); // claimed name wins over the address
  expect(p.body).toBe("The deploy finished; artifacts are in /tmp/out.");
});

test("no from-name: label is scheme:basename of the address", () => {
  const p = parsePeerMessage(
    '<cross-session-message from="uds:/run/user/501/cc-socks/4242.sock">\nhello\n</cross-session-message>',
  );
  expect(p.name).toBeNull();
  expect(p.label).toBe("uds:4242.sock");
});

test("no attributes at all: label falls back to peer", () => {
  const p = parsePeerMessage("<cross-session-message>\nping\n</cross-session-message>");
  expect(p.from).toBeNull();
  expect(p.label).toBe("peer");
  expect(p.body).toBe("ping");
});

test("unclosed wrapper still parses (close tag optional)", () => {
  const p = parsePeerMessage('<cross-session-message from="uds:/a/b.sock">\nbody only');
  expect(p.body).toBe("body only");
});

test("multi-line body survives intact", () => {
  const body = "line one\n\nline three with <angle> brackets";
  const p = parsePeerMessage(
    `<cross-session-message from-name="x">\n${body}\n</cross-session-message>`,
  );
  expect(p.body).toBe(body);
});

test("ordinary prompts are not peer messages", () => {
  expect(parsePeerMessage("fix the tests")).toBeNull();
  // Tag not at the start = quoted/discussed, not injected.
  expect(parsePeerMessage("look at <cross-session-message> handling")).toBeNull();
  // Other angle-bracket user records keep their own handling.
  expect(parsePeerMessage("<local-command-stdout>ok</local-command-stdout>")).toBeNull();
  expect(parsePeerMessage("")).toBeNull();
  expect(parsePeerMessage(null)).toBeNull();
});

test("close tag with trailing whitespace is stripped", () => {
  const p = parsePeerMessage(
    '<cross-session-message from-name="y">\nhi\n</cross-session-message>\n',
  );
  expect(p.body).toBe("hi");
});
