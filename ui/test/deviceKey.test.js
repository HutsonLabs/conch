// Pins ui/src/deviceKey.js: the phone's own SSH key, read or made on first
// use through the existing ssh_pubkey / ssh_keygen commands.
import { test, expect } from "bun:test";
import {
  DEVICE_KEY_PATH, devicePath, ensureDeviceKey, parsePubkey, fingerprint, shortFingerprint, installCommand,
} from "../src/deviceKey.js";

// A real ed25519 public key line and its `ssh-keygen -lf` fingerprint.
const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBj5dDyZIuifudksdSIJINr84vd3D1fKpJbMwl8NXmWj iphone@term.hut";
const FP = "SHA256:YtcmkaWS7sRybqkP0RNzR8Y67w6DDENmPiJXRoR0W7w";

function fakeInvoke({ has = false, keygenErr = null } = {}) {
  const calls = [];
  let exists = has;
  const fn = async (cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === "ssh_pubkey") {
      if (!exists) throw "could not read the public key";
      return KEY + "\n";
    }
    if (cmd === "ssh_keygen") {
      if (keygenErr) {
        exists = true;
        throw keygenErr;
      }
      exists = true;
      return DEVICE_KEY_PATH;
    }
    throw `unexpected ${cmd}`;
  };
  return { fn, calls };
}

test("an existing key is read, not remade", async () => {
  const { fn, calls } = fakeInvoke({ has: true });
  expect(await ensureDeviceKey(fn)).toEqual({ pubkey: KEY, path: DEVICE_KEY_PATH, created: false });
  expect(calls.map((c) => c[0])).toEqual(["ssh_pubkey"]);
  expect(calls[0][1]).toEqual({ path: "~/.ssh/id_ed25519" });
});

test("no key: it is made with ssh_keygen, then read", async () => {
  const { fn, calls } = fakeInvoke();
  const k = await ensureDeviceKey(fn);
  expect(k.created).toBe(true);
  expect(k.pubkey).toBe(KEY);
  expect(calls.map((c) => c[0])).toEqual(["ssh_pubkey", "ssh_keygen", "ssh_pubkey"]);
});

test("on the phone shell the device key is asked for by the empty path", async () => {
  expect(devicePath({ __HUT_MOBILE__: "ios" })).toBe("");
  expect(devicePath({})).toBe(DEVICE_KEY_PATH);
  expect(devicePath(undefined)).toBe(DEVICE_KEY_PATH);
  const { fn, calls } = fakeInvoke();
  expect((await ensureDeviceKey(fn, { path: "" })).pubkey).toBe(KEY);
  expect(calls).toEqual([["ssh_pubkey", { path: "" }], ["ssh_keygen", undefined], ["ssh_pubkey", { path: "" }]]);
});

test("a keygen that lost a race to an existing key reads that key", async () => {
  const { fn } = fakeInvoke({ keygenErr: "~/.ssh/id_ed25519 already exists" });
  expect((await ensureDeviceKey(fn)).pubkey).toBe(KEY);
});

test("without create, a missing key is an error, and a keygen failure surfaces", async () => {
  await expect(ensureDeviceKey(fakeInvoke().fn, { create: false })).rejects.toBeDefined();
  await expect(ensureDeviceKey(fakeInvoke({ keygenErr: "read-only file system" }).fn)).rejects.toBe(
    "read-only file system",
  );
});

test("a key line parses into type, body and comment; junk does not", () => {
  expect(parsePubkey(KEY)).toEqual({
    type: "ssh-ed25519",
    label: "ed25519",
    body: KEY.split(" ")[1],
    comment: "iphone@term.hut",
  });
  expect(parsePubkey("ecdsa-sha2-nistp256 AAAAE2Vj").label).toBe("ecdsa-sha2-nistp256");
  expect(parsePubkey("not a key")).toBeNull();
  expect(parsePubkey("")).toBeNull();
});

test("the fingerprint is OpenSSH's SHA256, and shortens for a row", async () => {
  expect(await fingerprint(KEY)).toBe(FP);
  expect(shortFingerprint(FP)).toBe("SHA256:Ytcm…0W7w");
  expect(await fingerprint("junk")).toBeNull();
  expect(shortFingerprint("")).toBe("");
});

test("the by-hand install line appends the key to authorized_keys with sane modes", () => {
  const cmd = installCommand(KEY);
  expect(cmd).toContain(`echo '${KEY}' >> ~/.ssh/authorized_keys`);
  expect(cmd).toContain("chmod 700 ~/.ssh");
  expect(cmd).toContain("chmod 600 ~/.ssh/authorized_keys");
});
