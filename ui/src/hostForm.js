// The phone's server form (docs/mobile.md "Host config"), pure: the fields
// read into a server descriptor `{ host, user?, port? }` — the same shape the
// desktop saves (anchors.js `servers`) — and a probe's diagnosis read into
// what the sheet says and which fixes it offers.
//
// The probe loop is the desktop connect dialog's (sshModal.js): probe → one
// named cause → one fix → probe again, with TOFU host keys, a changed key
// refused until the old one is removed on purpose, and the password used once
// to install this device's key, never stored. Only the words change: on a
// phone the key is "this iPhone's", not a file in ~/.ssh.

/// Empty form state. `auth` is the sign-in choice: "key" (this device's key)
/// or "password" (password once: install the key, then forget it).
export function emptyForm() {
  return { host: "", user: "", port: "", name: "", auth: "key" };
}

/// A saved server as form state (editing it).
export function formFromServer(conn, name = "") {
  return {
    host: conn?.host ?? "",
    user: conn?.user ?? "",
    port: conn?.port ? String(conn.port) : "",
    name: name ?? "",
    auth: "key",
  };
}

/// Read the fields. Host carries the `user@host:port` people paste out of
/// habit; it is split so the descriptor never means two things. Returns
/// `{ conn, errors }` — `conn` null while any field is wrong; `errors` maps a
/// field to what is wrong with it.
export function parseForm(form) {
  const errors = {};
  let host = String(form?.host ?? "").trim();
  let user = String(form?.user ?? "").trim();
  let port = String(form?.port ?? "").trim();
  // ssh://user@host:port as copied from a URL bar.
  host = host.replace(/^ssh:\/\//i, "").replace(/\/+$/, "");
  const at = host.lastIndexOf("@");
  if (at > 0) {
    if (!user) user = host.slice(0, at);
    host = host.slice(at + 1);
  }
  // host:port — but not a bare IPv6 address (more than one colon), which is
  // only unambiguous with a port in brackets: [::1]:2222.
  const v6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(host);
  if (v6) {
    host = v6[1];
    if (v6[2] && !port) port = v6[2];
  } else if ((host.match(/:/g) ?? []).length === 1) {
    const [h, p] = host.split(":");
    host = h;
    if (!port) port = p;
  }
  if (!host) errors.host = "Enter a host";
  else if (/\s/.test(host)) errors.host = "A host has no spaces";
  if (/\s/.test(user)) errors.user = "A user name has no spaces";
  let portNum = null;
  if (port) {
    portNum = Number(port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) errors.port = "1–65535";
  }
  if (Object.keys(errors).length) return { conn: null, errors };
  return {
    conn: { host, ...(user ? { user } : {}), ...(portNum && portNum !== 22 ? { port: portNum } : {}) },
    errors,
  };
}

/// What the sheet shows for a probe result (src-tauri/src/ssh.rs ProbeResult)
/// and the fixes on offer, first one primary:
///
///   { tone: ok|warn|bad, title, detail, fixes: [{ id, label, danger? }],
///     secret: null | "password" | "passphrase", done }
///
/// Fix ids: trust, forgetHostKey, keygen, unlock, installKey, copyKey,
/// shareKey. `device` names this device in the copy ("this iPhone").
/// The way in that needs no key on the server: its Tailscale listener (#66),
/// at the host as typed (a MagicDNS name or a 100.x address) and the
/// listener's default port.
export const TAILNET_FIX = { id: "tailnet", label: "Use Tailscale instead" };

export function probeView(probe, { device = "this iPhone" } = {}) {
  const d = probe?.diagnosis;
  const host = probe?.hostname ?? "the server";
  const port = probe?.port ?? 22;
  switch (d?.kind) {
    case "ok":
      return { tone: "ok", title: `Connected using ${d.method}.`, detail: "", fixes: [], secret: null, done: true };
    case "tcp":
      return {
        tone: "bad",
        title: `Couldn't reach ${host}:${port}.`,
        detail: d.detail ?? "",
        // Unreachable the usual way: the server may still be reachable over
        // its Tailscale listener (#66).
        fixes: [{ id: "retry", label: "Try again" }, TAILNET_FIX],
        secret: null,
        done: false,
      };
    case "hostKeyUnknown":
      return {
        tone: "warn",
        title: `First connection to ${host}.`,
        detail: `Its key's fingerprint is\n${d.fingerprint}\nTrust it only if that matches the server you expect.`,
        fixes: [{ id: "trust", label: "Trust and connect" }],
        secret: null,
        done: false,
      };
    case "hostKeyChanged":
      // The one state with no one-tap way through: a rebuilt server and an
      // intercepted connection look the same from here.
      return {
        tone: "bad",
        title: `${host}'s key has CHANGED. Not connecting.`,
        detail:
          `Now offering ${d.fingerprint}\n` +
          "That happens when a server is rebuilt, and it is also what an intercepted " +
          "connection looks like. Check the new fingerprint on the server itself first.",
        fixes: [{ id: "forgetHostKey", label: "Remove the old key…", danger: true }],
        secret: null,
        done: false,
      };
    case "noIdentities":
      return {
        tone: "warn",
        title: `${capitalize(device)} has no key yet.`,
        detail: "One is made on this device and never leaves it.",
        fixes: [{ id: "keygen", label: "Create the key" }],
        secret: null,
        done: false,
      };
    case "keyEncrypted":
      return {
        tone: "warn",
        title: `The key at ${d.path} is locked.`,
        detail: "",
        fixes: [{ id: "unlock", label: "Unlock key" }],
        secret: "passphrase",
        done: false,
      };
    case "authRejected": {
      const who = probe?.user ? `${probe.user}@${host}` : host;
      const fixes = [];
      if (d.offersPassword) fixes.push({ id: "installKey", label: "Install key and connect" });
      fixes.push({ id: "copyKey", label: "Copy key" }, { id: "shareKey", label: "Share key" });
      // No key on the server: its Tailscale listener needs none, only this
      // device signed in to the server owner's tailnet (#66).
      fixes.push(TAILNET_FIX);
      return {
        tone: "warn",
        title: `${who} doesn't know ${device}'s key yet.`,
        detail: d.offersPassword
          ? "Sign in with the password once: it installs the key in ~/.ssh/authorized_keys and is then forgotten, never saved."
          : "This server doesn't take passwords, so add the key to ~/.ssh/authorized_keys on it yourself.",
        fixes,
        secret: d.offersPassword ? "password" : null,
        done: false,
      };
    }
    default:
      return {
        tone: "bad",
        title: d?.kind ? `Unexpected result: ${d.kind}` : "No answer from the probe.",
        detail: "",
        fixes: [{ id: "retry", label: "Try again" }],
        secret: null,
        done: false,
      };
  }
}

/// The fix to run on its own, without another tap: the user chose "Password,
/// once" and typed it, and the server is asking for exactly that.
export function autoFix(probe, { auth, password }) {
  if (auth !== "password" || !password) return null;
  const d = probe?.diagnosis;
  return d?.kind === "authRejected" && d.offersPassword ? "installKey" : null;
}

/// How a server reads in a list: its nickname, else its host.
export function serverTitle(conn, names = {}) {
  return names?.[serverId(conn)] || conn?.host || "";
}

/// The descriptor's identity, spelled as the backend's pool key (anchors.js
/// connKey): user@host:port, defaults spelled out as empty / 0.
export function serverId(conn) {
  return `${conn?.user ?? ""}@${conn?.host ?? ""}:${conn?.port ?? 0}`;
}

/// `user@host:port` as a person reads it, defaults left out.
export function serverAddress(conn) {
  if (!conn) return "";
  return `${conn.user ? conn.user + "@" : ""}${conn.host}${conn.port && conn.port !== 22 ? ":" + conn.port : ""}`;
}

function capitalize(s) {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}
