// Pins ui/src/hostForm.js: the phone's server form and how a probe's
// diagnosis reads there — TOFU, a changed key refused, the password used once.
import { test, expect } from "bun:test";
import {
  emptyForm, formFromServer, parseForm, probeView, autoFix, serverTitle, serverId, serverAddress,
} from "../src/hostForm.js";

const form = (f) => ({ ...emptyForm(), ...f });

test("plain fields read into the saved-server shape, port 22 left out", () => {
  expect(parseForm(form({ host: "build-box", user: "dev" }))).toEqual({
    conn: { host: "build-box", user: "dev" },
    errors: {},
  });
  expect(parseForm(form({ host: "box", port: "22" })).conn).toEqual({ host: "box" });
  expect(parseForm(form({ host: "box", port: "2222" })).conn).toEqual({ host: "box", port: 2222 });
});

test("user@host:port pasted into Host is split; typed fields win", () => {
  expect(parseForm(form({ host: "dev@box.tail9c2.ts.net:2222" })).conn).toEqual({
    host: "box.tail9c2.ts.net", user: "dev", port: 2222,
  });
  expect(parseForm(form({ host: "dev@box", user: "root" })).conn).toEqual({ host: "box", user: "root" });
  expect(parseForm(form({ host: "ssh://dev@box/" })).conn).toEqual({ host: "box", user: "dev" });
  expect(parseForm(form({ host: "[fd7a::1]:2200" })).conn).toEqual({ host: "fd7a::1", port: 2200 });
  expect(parseForm(form({ host: "fd7a::1" })).conn).toEqual({ host: "fd7a::1" });
});

test("bad fields say what is wrong and give no descriptor", () => {
  expect(parseForm(form({ host: "" }))).toEqual({ conn: null, errors: { host: "Enter a host" } });
  expect(parseForm(form({ host: "a b" })).errors.host).toBeDefined();
  expect(parseForm(form({ host: "box", port: "70000" })).errors).toEqual({ port: "1–65535" });
  expect(parseForm(form({ host: "box", port: "x" })).conn).toBeNull();
});

test("a saved server fills the form back in", () => {
  expect(formFromServer({ host: "box", user: "dev", port: 2222 }, "Box")).toEqual({
    host: "box", user: "dev", port: "2222", name: "Box", auth: "key",
  });
  expect(formFromServer({ host: "box" }).port).toBe("");
});

const probe = (diagnosis) => ({ user: "dev", hostname: "box", port: 22, identities: [], fromConfig: false, diagnosis });

test("ok is done; an unknown host key is trusted only on a tap (TOFU)", () => {
  expect(probeView(probe({ kind: "ok", method: "publickey" }))).toMatchObject({ tone: "ok", done: true, fixes: [] });
  const v = probeView(probe({ kind: "hostKeyUnknown", fingerprint: "SHA256:abc" }));
  expect(v.tone).toBe("warn");
  expect(v.detail).toContain("SHA256:abc");
  expect(v.fixes.map((f) => f.id)).toEqual(["trust"]);
});

test("a changed host key is refused, with only the deliberate, dangerous way through", () => {
  const v = probeView(probe({ kind: "hostKeyChanged", fingerprint: "SHA256:new" }));
  expect(v.tone).toBe("bad");
  expect(v.title).toContain("CHANGED");
  expect(v.fixes).toEqual([{ id: "forgetHostKey", label: "Remove the old key…", danger: true }]);
});

test("a rejected key offers the password once when the server takes one, and copy/share always", () => {
  const withPw = probeView(probe({ kind: "authRejected", tried: ["~/.ssh/id_ed25519"], offersPassword: true }));
  expect(withPw.secret).toBe("password");
  expect(withPw.fixes.map((f) => f.id)).toEqual(["installKey", "copyKey", "shareKey", "tailnet"]);
  expect(withPw.title).toBe("dev@box doesn't know this iPhone's key yet.");
  const noPw = probeView(probe({ kind: "authRejected", tried: [], offersPassword: false }));
  expect(noPw.secret).toBeNull();
  expect(noPw.fixes.map((f) => f.id)).toEqual(["copyKey", "shareKey", "tailnet"]);
});

test("the other causes each name one fix", () => {
  expect(probeView(probe({ kind: "tcp", detail: "timed out" })).fixes.map((f) => f.id)).toEqual(["retry", "tailnet"]);
  expect(probeView(probe({ kind: "noIdentities" })).fixes[0].id).toBe("keygen");
  expect(probeView(probe({ kind: "keyEncrypted", path: "~/.ssh/k" })).secret).toBe("passphrase");
  expect(probeView(probe({ kind: "weird" })).tone).toBe("bad");
  expect(probeView(null).tone).toBe("bad");
});

test("Password, once: a typed password installs the key without another tap, only when asked for", () => {
  const rejected = probe({ kind: "authRejected", tried: [], offersPassword: true });
  expect(autoFix(rejected, { auth: "password", password: "pw" })).toBe("installKey");
  expect(autoFix(rejected, { auth: "key", password: "pw" })).toBeNull();
  expect(autoFix(rejected, { auth: "password", password: "" })).toBeNull();
  expect(autoFix(probe({ kind: "ok", method: "x" }), { auth: "password", password: "pw" })).toBeNull();
});

test("servers read as nickname or host; ids match the backend's pool key", () => {
  const c = { host: "box", user: "dev", port: 2222 };
  expect(serverId(c)).toBe("dev@box:2222");
  expect(serverId({ host: "box" })).toBe("@box:0");
  expect(serverTitle(c, { "dev@box:2222": "Build box" })).toBe("Build box");
  expect(serverTitle(c)).toBe("box");
  expect(serverAddress(c)).toBe("dev@box:2222");
  expect(serverAddress({ host: "box", port: 22 })).toBe("box");
});
