// The iPhone's Add server sheet, pure (ui/src/addServerModel.js;
// design/iphone/add-server.html A–D): the form's Connect and its errors in
// words, the four folded stages with "Step x of 4", the changed host key, and
// what Ready says.
import { test, expect, describe } from "bun:test";
import {
  formView, defaultName, stageView, hostKeyView, readyView, projectRows, HOST_KEY_COMMAND,
} from "../src/addServerModel.js";
import { stageRows } from "../src/connectStages.js";

const form = (o = {}) => ({ host: "", user: "", port: "", name: "", auth: "key", ...o });

describe("the form (A)", () => {
  test("Connect is off until there's a host; an untouched empty host says nothing", () => {
    const v = formView(form());
    expect(v.canConnect).toBe(false);
    expect(v.errors).toEqual({});
    expect(formView(form({ host: "box.tail9c2.ts.net", user: "dev" })).canConnect).toBe(true);
  });

  test("errors in words, under the field that's wrong, as soon as it's typed", () => {
    expect(formView(form({ host: "my box" })).errors).toEqual({ host: "A host has no spaces" });
    expect(formView(form({ host: "box", port: "99999" })).errors).toEqual({ port: "1–65535" });
    expect(formView(form({ host: "box", user: "a b" })).errors).toEqual({ user: "A user name has no spaces" });
    expect(formView(form({ host: "box", port: "x" })).canConnect).toBe(false);
  });

  test("an empty host is named once the field has been left", () => {
    expect(formView(form(), { touched: ["host"] }).errors).toEqual({ host: "Enter a host" });
    expect(formView(form(), { showAll: true }).errors).toEqual({ host: "Enter a host" });
  });

  test("Password, once needs the password before Connect", () => {
    expect(formView(form({ host: "box", auth: "password" })).canConnect).toBe(false);
    expect(formView(form({ host: "box", auth: "password" }), { password: "hunter2" }).canConnect).toBe(true);
  });

  test("a pasted user@host:port is split; the descriptor is parseForm's", () => {
    expect(formView(form({ host: "ssh://dev@box:2222" })).conn).toEqual({ host: "box", user: "dev", port: 2222 });
  });

  test("the name defaults to the host's first label", () => {
    expect(defaultName("box.tail9c2.ts.net")).toBe("box");
    expect(defaultName("dev@pi.local:22")).toBe("pi");
    expect(defaultName("10.0.0.4")).toBe("10.0.0.4");
    expect(defaultName("")).toBe("");
  });
});

describe("connecting, in stages (B)", () => {
  const view = (seen, o = {}) => stageView(stageRows(seen, o), { name: "box", device: "iPhone", ...o });

  test("always four stages; only the first names SSH; Step x of 4", () => {
    const v = view(["connecting", "authenticating", "probing", "downloading_server"]);
    expect(v.title).toBe("Setting up box");
    expect(v.step).toEqual({ step: 2, of: 4 });
    expect(v.sub).toBe("Step 2 of 4 · the first time takes about 20 seconds");
    expect(v.stages.map((s) => s.label)).toEqual([
      "Signed in over SSH", "Installing conch-server", "Starting conch-server", "Finding your projects",
    ]);
    expect(v.stages.map((s) => s.glyph)).toEqual(["done", "working", "pending", "pending"]);
    expect(v.stages.map((s) => s.state)).toEqual(["done", "active", "pending", "pending"]);
    expect(v.stages[0].detail).toBe("Signed in with iPhone's key");
    expect(v.stages[1].detail).toBe("Downloading");
    expect(v.stages[2].detail).toBe("Start it and shake hands");
    expect(v.stages[3].detail).toBe("Folders with a repo in them");
  });

  test("the probe under way: Connecting over SSH, step 1", () => {
    const v = view(["connecting"]);
    expect(v.stages[0]).toMatchObject({ label: "Connecting over SSH", glyph: "working", detail: "Connecting" });
    expect(v.step).toEqual({ step: 1, of: 4 });
    expect(view([]).stages.map((s) => s.glyph)).toEqual(["pending", "pending", "pending", "pending"]);
  });

  test("an install that wasn't needed stays a row, done: Already installed", () => {
    const v = view(["connecting", "authenticating", "probing", "starting_proxy"]);
    expect(v.stages[1]).toMatchObject({ label: "Already installed", glyph: "done" });
    expect(v.step).toEqual({ step: 3, of: 4 });
  });

  test("connected: finding projects, then found", () => {
    const seen = ["connecting", "authenticating", "probing", "starting_proxy", "handshaking"];
    const v = view(seen, { done: true });
    expect(v.stages.at(-1)).toMatchObject({ label: "Finding your projects", glyph: "working" });
    const f = view(seen, { done: true, finished: true, found: 3 });
    expect(f.stages.at(-1)).toMatchObject({ label: "Found your projects", glyph: "done", detail: "3 found" });
    expect(f.step).toEqual({ step: 4, of: 4 });
  });

  test("a failure marks its stage with the triangle", () => {
    const v = view(["connecting", "authenticating", "probing"], { error: { stage: "spawn", status: "starting_proxy" } });
    expect(v.stages[2]).toMatchObject({ glyph: "error", state: "failed" });
    expect(v.step).toEqual({ step: 3, of: 4 });
  });

  test("an edited server's sub line has no first-time promise", () => {
    expect(view([], { first: false }).sub).toBe("Step 1 of 4");
  });
});

describe("the host key changed (C)", () => {
  const probe = { user: "hutson", hostname: "pi.tail9c2.ts.net", port: 22, diagnosis: { kind: "hostKeyChanged", fingerprint: "SHA256:wP2v8Hn3" } };

  test("one cause in plain words, where it stopped, and the fix that asks first", () => {
    const v = hostKeyView(probe, { name: "pi" });
    expect(v.title).toBe("pi's host key has changed");
    expect(v.stopped).toBe("Stopped before signing in");
    expect(v.why).toBe(
      "That happens when a server is rebuilt or reinstalled. It's also exactly what an intercepted " +
      "connection looks like, so Conch won't connect until you've checked.");
    expect(v.prints).toEqual([{ label: "Now offering", print: "SHA256:wP2v8Hn3", was: false }]);
    expect(v.check).toBe("Check it on pi itself (at its screen, not remotely):");
    expect(v.command).toBe(HOST_KEY_COMMAND);
    expect(v.fix).toEqual({ id: "forgetHostKey", label: "Remove the old key…", danger: true });
    expect(v.alt).toBe("Not now");
  });

  test("the known key, struck through, when the probe has it", () => {
    const v = hostKeyView({ ...probe, diagnosis: { ...probe.diagnosis, known: "SHA256:Lm4Rk0" } }, { name: "pi" });
    expect(v.prints).toEqual([
      { label: "Known key", print: "SHA256:Lm4Rk0", was: true },
      { label: "Now offering", print: "SHA256:wP2v8Hn3", was: false },
    ]);
  });
});

describe("ready (D)", () => {
  test("says what you got, how long it took, and that next time is fast", () => {
    const v = readyView({ name: "box", device: "iPhone", ms: 19_200, installed: true, projects: 3 });
    expect(v.title).toBe("box is ready");
    expect(v.text).toBe("Set up with iPhone's key in 19 s. Next time it takes under a second.");
    expect(v.found).toBe("Found 3 projects");
    expect(v.open).toBe("Open box");
  });

  test("already set up: no install promise; one project; none", () => {
    expect(readyView({ name: "box", device: "iPhone", ms: 800, installed: false, projects: 1 }))
      .toMatchObject({ text: "Connected with iPhone's key in 1 s.", found: "Found 1 project" });
    expect(readyView({ name: "box", device: "iPhone", ms: 800, projects: 0 }).found).toBe("No projects found yet");
  });

  test("the projects: names, ~ paths, branches, no duplicates, open ones first", () => {
    const rows = projectRows({
      home: "/home/dev",
      open: [{ path: "/home/dev/code/conch-server" }],
      repos: [{ path: "/home/dev/code/vtparse", branch: "perf/table" }, { path: "/home/dev/code/conch-server", branch: "main" }, { path: "/home/dev/dotfiles", branch: "main" }],
    });
    expect(rows).toEqual([
      { name: "conch-server", path: "/home/dev/code/conch-server", shown: "~/code/conch-server", branch: "main" },
      { name: "vtparse", path: "/home/dev/code/vtparse", shown: "~/code/vtparse", branch: "perf/table" },
      { name: "dotfiles", path: "/home/dev/dotfiles", shown: "~/dotfiles", branch: "main" },
    ]);
  });
});
