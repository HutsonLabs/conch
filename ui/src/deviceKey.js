// This device's SSH key (docs/mobile.md "Keys", Phase 0): the one key the
// phone signs in with, shown as OpenSSH text to copy into a server's
// authorized_keys, or installed there with a password used once.
//
// Phase 0 rides the commands the desktop already has: `ssh_pubkey` reads the
// key's public half and `ssh_keygen` creates ~/.ssh/id_ed25519 when there is
// none (the phone shell keeps its one device key itself: see devicePath). Phase 1's
// Secure Enclave key arrives behind the same two commands, so nothing here
// changes when it does.

/// Where `ssh_keygen` writes, and so where the device key lives.
export const DEVICE_KEY_PATH = "~/.ssh/id_ed25519";

/// The path the device key is asked for by. The iOS/Android shell (which sets
/// `window.__HUT_MOBILE__`) keeps one device key of its own and answers
/// `ssh_pubkey("")` with it; everywhere else it is the file ssh_keygen makes.
export const devicePath = (win = globalThis.window) => (win?.__HUT_MOBILE__ ? "" : DEVICE_KEY_PATH);

/// The device's public key, creating the key first when `create` and there
/// is none. Resolves `{ pubkey, path, created }`; rejects with the backend's
/// words when the key can't be read or made.
export async function ensureDeviceKey(invoke, { create = true, path = devicePath() } = {}) {
  try {
    const pubkey = await invoke("ssh_pubkey", { path });
    if (pubkey) return { pubkey: String(pubkey).trim(), path, created: false };
  } catch (e) {
    if (!create) throw e;
  }
  if (!create) throw new Error("no device key yet");
  let made = path;
  try {
    // On the phone shell keygen is idempotent and answers the key's path; the
    // empty path keeps meaning "the device key" either way.
    made = path === "" ? "" : (await invoke("ssh_keygen")) || path;
    if (path === "") await invoke("ssh_keygen");
  } catch (e) {
    // Another call raced us to it: the key exists now, so read it.
    if (!/already exists/i.test(String(e))) throw e;
  }
  const pubkey = await invoke("ssh_pubkey", { path: made });
  return { pubkey: String(pubkey).trim(), path: made, created: true };
}

const TYPE_LABELS = {
  "ssh-ed25519": "ed25519",
  "ecdsa-sha2-nistp256": "ecdsa-sha2-nistp256",
  "ssh-rsa": "rsa",
  "sk-ssh-ed25519@openssh.com": "ed25519-sk",
};

/// The parts of an OpenSSH public key line: `type base64 [comment]`.
/// `null` for anything that isn't one.
export function parsePubkey(line) {
  const parts = String(line ?? "").trim().split(/\s+/);
  // Every key blob starts with its type's length, a 32-bit 0x000000xx: "AAAA".
  if (parts.length < 2 || !/^AAAA[A-Za-z0-9+/]+=*$/.test(parts[1])) return null;
  const [type, body, ...rest] = parts;
  return { type, label: TYPE_LABELS[type] ?? type, body, comment: rest.join(" ") };
}

/// OpenSSH's fingerprint: `SHA256:` and the unpadded base64 of the SHA-256 of
/// the key blob — what `ssh-keygen -lf` prints and a server's auth log shows.
export async function fingerprint(line) {
  const k = parsePubkey(line);
  // WebCrypto needs a secure context: the app's tauri:// origin is one, a
  // plain-http preview isn't, and the fingerprint is only a nicety there.
  if (!k || !globalThis.crypto?.subtle) return null;
  const blob = Uint8Array.from(atob(k.body), (c) => c.charCodeAt(0));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", blob));
  let bin = "";
  for (const b of digest) bin += String.fromCharCode(b);
  return "SHA256:" + btoa(bin).replace(/=+$/, "");
}

/// A fingerprint short enough for a row: `SHA256:Qe4m…7Hc0`.
export function shortFingerprint(fp) {
  if (!fp) return "";
  const body = fp.replace(/^SHA256:/, "");
  return body.length <= 10 ? fp : `SHA256:${body.slice(0, 4)}…${body.slice(-4)}`;
}

/// The one line that installs `pubkey` on a server by hand, for the sheet's
/// "or paste this on the server" hint. Single-quoted: a key line has no quotes.
export function installCommand(pubkey) {
  const line = String(pubkey ?? "").trim();
  return `mkdir -p ~/.ssh && chmod 700 ~/.ssh && echo '${line}' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys`;
}
