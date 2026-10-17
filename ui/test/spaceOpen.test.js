// Open in term.hut from Spaces (ui/src/spaceOpen.js): what a redeemed launch
// becomes — the saved server, the connection, the panel's words and steps,
// and what opens at the end (docs/plans/spaces-open.md, "term.hut").
import { test, expect } from "bun:test";
import {
  SPACE_STEPS,
  stepRows,
  repoName,
  panelTitle,
  forgeHost,
  trustQuestion,
  spaceConn,
  spaceServer,
  openTarget,
  probeFailure,
  isSpace,
  serverName,
  spaceMarkSvg,
} from "../src/spaceOpen.js";

const RESP = {
  user: { id: 1, login: "homelab" },
  launch: {
    action: "open", clone_url: "https://spaces.hutson.cloud/HutsonLabs/spaces.git", ref: "main",
    path: null, line: null, fetch: null, worktree: null, cmd: null,
  },
  space: {
    name: "homelab's space", host: "spaces.hutson.cloud", port: 22001, user: "space",
    host_key: "ssh-ed25519 AAAA", workdir: "~/code/HutsonLabs/spaces",
  },
  key: { id: 7, fingerprint: "SHA256:x", added: true },
  forge: {
    name: "Spaces", root_url: "https://spaces.hutson.cloud/",
    api_url: "https://spaces.hutson.cloud/api/v1/", icon_url: "https://spaces.hutson.cloud/assets/logo.svg",
  },
};
const FORGE = "https://spaces.hutson.cloud/";

test("the Spaces mark is the three-face triangle, with gradient ids of its own", () => {
  const a = spaceMarkSvg(1);
  const b = spaceMarkSvg(2);
  expect(a).toContain('viewBox="20 22 560 560"');
  expect(a.match(/<path /g).length).toBe(3);
  expect(a).toContain('d="M80 32 Q300 150 365 260 Q330 430 128 570 A540 540 0 0 1 80 32Z"');
  expect(a).toContain('d="M80 32 A540 540 0 0 1 570 260 L365 260 Q300 150 80 32Z"');
  expect(a).toContain('d="M365 260 L570 260 A540 540 0 0 1 128 570 Q330 430 365 260Z"');
  for (const c of ["hsl(217,92%,45%)", "hsl(217,92%,70%)", "hsl(232,97%,40%)", "hsl(232,97%,60%)", "hsl(267,84%,25%)", "hsl(267,84%,40%)"]) {
    expect(a).toContain(c);
  }
  const ids = (s) => [...s.matchAll(/id="([^"]+)"/g)].map((m) => m[1]);
  expect(ids(a).length).toBe(3);
  for (const id of ids(a)) {
    expect(a).toContain(`url(#${id})`);
    expect(ids(b)).not.toContain(id);
  }
});

test("the steps are the contract's five, in order", () => {
  expect(SPACE_STEPS.map((s) => s.label)).toEqual([
    "Setting up your key", "Starting your space", "Connecting", "Cloning", "Opening",
  ]);
});

test("rows before the current step are done, after it pending; a failure marks its row", () => {
  const states = (rows) => rows.map((r) => r.state);
  expect(states(stepRows(0))).toEqual(["active", "pending", "pending", "pending", "pending"]);
  expect(states(stepRows(2))).toEqual(["done", "done", "active", "pending", "pending"]);
  expect(states(stepRows(3, true))).toEqual(["done", "done", "done", "failed", "pending"]);
  expect(states(stepRows(SPACE_STEPS.length))).toEqual(["done", "done", "done", "done", "done"]);
});

test("the panel names the repository from its clone URL", () => {
  expect(repoName("https://spaces.hutson.cloud/HutsonLabs/spaces.git")).toBe("HutsonLabs/spaces");
  expect(repoName("https://s.example/sub/path/Org/repo")).toBe("Org/repo");
  expect(repoName("https://s.example/Org/repo/")).toBe("Org/repo");
  expect(repoName("")).toBe("");
  expect(panelTitle(RESP.launch)).toBe("Opening HutsonLabs/spaces from Spaces");
  expect(panelTitle(null)).toBe("Opening from Spaces");
});

test("a forge is asked about by its host", () => {
  expect(forgeHost(FORGE)).toBe("spaces.hutson.cloud");
  expect(forgeHost("http://localhost:3000/")).toBe("localhost:3000");
  expect(trustQuestion(FORGE)).toBe("Open repositories from Spaces at spaces.hutson.cloud?");
});

test("the space is a server of kind space, keyed by its connection alone", () => {
  expect(spaceConn(RESP.space)).toEqual({ host: "spaces.hutson.cloud", user: "space", port: 22001 });
  expect(spaceServer(RESP, FORGE)).toEqual({
    host: "spaces.hutson.cloud", user: "space", port: 22001, kind: "space",
    forge: FORGE, label: "homelab's space", icon_url: "https://spaces.hutson.cloud/assets/logo.svg",
  });
  // No icon from the forge: none saved.
  const bare = spaceServer({ ...RESP, forge: null }, FORGE);
  expect("icon_url" in bare).toBe(false);
  expect(isSpace(bare)).toBe(true);
  expect(isSpace({ host: "box" })).toBe(false);
  expect(isSpace(null)).toBe(false);
});

test("a space reads as its label, any other server as its host", () => {
  expect(serverName(spaceServer(RESP, FORGE))).toBe("homelab's space");
  expect(serverName({ host: "box", user: "dev" })).toBe("box");
  expect(serverName({ host: "s.example", kind: "space" })).toBe("s.example");
});

test("open opens the folder; edit_file opens the file at its line too", () => {
  const root = "/home/space/code/HutsonLabs/spaces";
  expect(openTarget(RESP.launch, root)).toEqual({ folder: root, file: null, line: null });
  const edit = { ...RESP.launch, action: "edit_file", path: "src/main.rs", line: 42 };
  expect(openTarget(edit, root)).toEqual({ folder: root, file: `${root}/src/main.rs`, line: 42 });
  expect(openTarget({ ...edit, path: "/src/x.rs", line: null }, root + "/")).toEqual({
    folder: root, file: `${root}/src/x.rs`, line: null,
  });
  // Other actions, and an edit_file with no path, open the repository.
  expect(openTarget({ ...edit, action: "fetch" }, root).file).toBe(null);
  expect(openTarget({ ...edit, path: null }, root).file).toBe(null);
});

test("a probe that didn't get in says why in one sentence", () => {
  const p = (diagnosis) => ({ hostname: "s.example", port: 22001, user: "space", diagnosis });
  expect(probeFailure(p({ kind: "ok", method: "key" }))).toBe(null);
  expect(probeFailure(p({ kind: "tcp", detail: "refused" }))).toBe("Couldn't reach s.example:22001: refused");
  expect(probeFailure(p({ kind: "hostKeyChanged", fingerprint: "SHA256:x" }))).toContain("host key changed");
  expect(probeFailure(p({ kind: "authRejected", tried: [] }))).toContain("didn't accept");
  expect(probeFailure(p({ kind: "keyEncrypted", path: "~/.ssh/id_ed25519" }))).toContain("~/.ssh/id_ed25519");
  expect(probeFailure(p({ kind: "something" }))).toContain("something");
});
