// Remote saves, pure: the base-hash save flow, conflict resolution and
// offline editing for SSH and paired workspaces (docs/plans/remote-server.md
// §3: "Saves are conflict-checked", "Offline editing").
//
// The editor remembers the hash of what it loaded; every save carries it as
// `baseHash`, and the server refuses to overwrite a file that changed
// underneath (`conflict:` error). The user then chooses keep-mine,
// take-theirs or diff. While the workspace is disconnected buffers stay
// editable; a save is deferred (kept in the local backup) and nothing is
// written on reconnect until the user saves again, after the buffer has been
// re-checked against the remote base hash.

import { remoteKey } from "./remoteStatus.js";
import { backupsUnder } from "./remoteBackup.js";

/// The conflict in a failed save's error, `{ remoteHash }`, or null when the
/// error is anything else.
///
/// Every backend spells the refusal the same way today: hut-core's
/// `CoreError::Conflict` Display, `conflict: <sentence> (now <hex>)` — the
/// local arm returns it as is, and conch-server's handlers carry the same text
/// in `ErrorPayload.message`. The `conflict:{"remoteHash":"<hex>"}` form is a
/// structured spelling no backend sends yet; it is read too so a backend that
/// adopts it needs no UI change.
export function parseConflict(err) {
  const msg = typeof err === "string" ? err : err?.message;
  if (typeof msg !== "string" || !msg.startsWith("conflict:")) return null;
  const rest = msg.slice("conflict:".length).trim();
  if (rest.startsWith("{")) {
    try {
      const { remoteHash } = JSON.parse(rest);
      return typeof remoteHash === "string" ? { remoteHash } : null;
    } catch {
      return null;
    }
  }
  const m = /\(now ([0-9a-f]+)\)\s*$/.exec(rest);
  return m ? { remoteHash: m[1] } : null;
}

/// Whether a failed read says the host doesn't have the file (hut-core's
/// `NotFound`, "No such file or directory (os error 2)", or a legacy arm's
/// "not found"), as opposed to a host that couldn't be asked. Only the first
/// is a reason to offer dropping a backup of it.
export function missingOnHost(err) {
  const msg = typeof err === "string" ? err : err?.message;
  return typeof msg === "string" && /no such file|not found/i.test(msg);
}

/// Lowercase hex SHA-256 of a string's UTF-8 bytes (hut-core's content_hash).
///
/// WebCrypto when the page has it; the pure-JS digest below when it doesn't —
/// `crypto.subtle` exists only in secure contexts, and the browser UI can be
/// served over plain http to another machine on the LAN.
export async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = globalThis.crypto?.subtle
    ? new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes))
    : sha256(bytes);
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

// FIPS 180-4 round constants.
const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/// SHA-256 of `bytes`, for pages without WebCrypto.
function sha256(bytes) {
  const len = bytes.length;
  const blocks = Math.ceil((len + 9) / 64);
  const msg = new Uint8Array(blocks * 64);
  msg.set(bytes);
  msg[len] = 0x80;
  const view = new DataView(msg.buffer);
  view.setUint32(msg.length - 8, Math.floor(len / 0x20000000));
  view.setUint32(msg.length - 4, (len << 3) >>> 0);
  const H = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const W = new Uint32Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < msg.length; off += 64) {
    for (let i = 0; i < 16; i++) W[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(W[i - 15], 7) ^ rotr(W[i - 15], 18) ^ (W[i - 15] >>> 3);
      const s1 = rotr(W[i - 2], 17) ^ rotr(W[i - 2], 19) ^ (W[i - 2] >>> 10);
      W[i] = W[i - 16] + s0 + W[i - 7] + s1;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const t1 = h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + W[i];
      const t2 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c));
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    H[0] += a; H[1] += b; H[2] += c; H[3] += d; H[4] += e; H[5] += f; H[6] += g; H[7] += h;
  }
  const out = new Uint8Array(32);
  const ov = new DataView(out.buffer);
  H.forEach((w, i) => ov.setUint32(i * 4, w));
  return out;
}

/// The conflict dialog's choices, in order: `[{ id, label }]`.
export const CONFLICT_CHOICES = [
  { id: "keep_mine", label: "Keep mine" },
  { id: "take_theirs", label: "Take theirs" },
  { id: "diff", label: "Show diff" },
];

/// The status line for a save result on `host`. A landed save says nothing
/// (the editor's own "saved" dot covers it). A result whose local backup
/// didn't land (`backedUp: false`, a full localStorage) says the text exists
/// only in this window, rather than promising it is kept.
export function saveStatusText(result, host) {
  const unsafe = result?.backedUp === false;
  switch (result?.status) {
    case "deferred":
      return unsafe
        ? `${host} is offline and the local backup is full — your edits exist only in this window; save again once it's back`
        : `${host} is offline — kept locally, save again once it's back`;
    case "conflict":
      return unsafe
        ? `Changed on ${host} since you opened it — pick which version to keep (your edits exist only in this window)`
        : `Changed on ${host} since you opened it — pick which version to keep`;
    default:
      return "";
  }
}

/// `text` with CRLF (and lone CR) line breaks as LF: what CodeMirror's
/// `doc.toString()` gives back for any file, so the host's text must be
/// compared in this form to tell whether a buffer still matches it.
const lf = (text) => text.replace(/\r\n?/g, "\n");

/// Past this many line pairs the save-conflict diff stops aligning lines and
/// shows the two versions whole: the LCS table is rows × columns.
const DIFF_CELLS = 4_000_000;

/// A unified-style diff from `from` to `to` (whole files, one hunk), for the
/// save-conflict dialog's "Show diff". Rendered by diff.js like any diff tab.
///
/// Both sides are compared LF-normalized: the editor's side is CodeMirror
/// text, always LF, so a CRLF file on the host would otherwise differ on
/// every line by its trailing `\r`.
export function conflictDiffText(from, to) {
  const a = lf(from).split("\n");
  const b = lf(to).split("\n");
  const out = ["@@ the host's version → yours @@"];
  if (a.length * b.length > DIFF_CELLS) {
    for (const l of a) out.push("-" + l);
    for (const l of b) out.push("+" + l);
    return out.join("\n");
  }
  // lcs[i][j]: common lines between a[i..] and b[j..], filled back to front.
  const w = b.length + 1;
  const lcs = new Uint32Array((a.length + 1) * w);
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      lcs[i * w + j] = a[i] === b[j]
        ? lcs[(i + 1) * w + j + 1] + 1
        : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1]);
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      out.push(" " + a[i++]);
      j++;
    } else if (i < a.length && (j === b.length || lcs[(i + 1) * w + j] >= lcs[i * w + j + 1])) {
      out.push("-" + a[i++]); // removals first, as git prints them
    } else {
      out.push("+" + b[j++]);
    }
  }
  return out.join("\n");
}

/// The save flow. `fx`: `{ invoke, backups, isOffline(conn) }`.
///
/// Per (connection, path) it tracks the base hash (what the host held when
/// the buffer last agreed with it), the text at that base, LF-normalized as
/// the editor holds it (so editing back to it reads clean), and a state:
/// `clean`, `dirty`, `deferred` (saved while disconnected, kept in the
/// backup) or `conflict` (the host moved on; the user must choose). Local
/// files (conn null) get the reads and writes but none of the bookkeeping:
/// no backup, and no base hash sent.
export function createRemoteSaver({ invoke, backups, isOffline }) {
  const bufs = new Map(); // `${remoteKey}\0${path}` -> { conn, path, base, baseText, state, remoteHash }
  const keyOf = (path, conn) => `${remoteKey(conn)}\u0000${path}`;
  const buf = (path, conn) => bufs.get(keyOf(path, conn)) ?? null;
  const track = (path, conn, fields) => {
    const b = { conn, path, base: null, baseText: null, state: "clean", remoteHash: null, ...fields };
    bufs.set(keyOf(path, conn), b);
    return b;
  };

  /// The host's text and hash. A backend that answers `withHash` with the
  /// bare text (the legacy arms) is hashed here, so the base is always known.
  async function read(path, conn) {
    const r = await invoke("fs_read_text", { path, conn, withHash: true });
    if (typeof r === "string") return { text: r, hash: await sha256Hex(r) };
    return { text: r.text, hash: r.hash ?? (await sha256Hex(r.text)) };
  }

  /// Back `text` up; true when the backup landed (a full localStorage
  /// refuses it, and the save's result must then say so).
  const backup = (b, text) => backups.put(b.conn, b.path, { text, baseHash: b.base });
  /// `result`, marked when its text couldn't be backed up.
  const held = (result, backedUp) => (backedUp ? result : { ...result, backedUp: false });

  /// The buffer now agrees with the host at `hash`.
  function settle(b, text, hash) {
    Object.assign(b, { base: hash, baseText: lf(text), state: "clean", remoteHash: null });
    backups.remove(b.conn, b.path);
  }

  /// One write against `baseHash`: `saved`, or `conflict` (flagging the
  /// buffer and keeping the text backed up). Any other failure leaves the
  /// buffer dirty and backed up, and is rethrown for the caller to report.
  async function write(b, text, baseHash) {
    let r;
    try {
      r = await invoke("fs_write_text", { path: b.path, contents: text, conn: b.conn, baseHash });
    } catch (e) {
      const c = parseConflict(e);
      const backedUp = backup(b, text);
      if (!c) {
        b.state = "dirty";
        throw e;
      }
      Object.assign(b, { state: "conflict", remoteHash: c.remoteHash });
      return held({ status: "conflict", remoteHash: c.remoteHash }, backedUp);
    }
    const hash = r?.hash ?? (await sha256Hex(text));
    settle(b, text, hash);
    return { status: "saved", hash };
  }

  /// A save with no base to check a write against (a buffer saved before the
  /// saver ever read it, a backup written by one): the host's version is
  /// read first. A host that already holds `text` settles without a write;
  /// anything else is a conflict at the host's hash, for the user to settle —
  /// never a blind overwrite. A failed read leaves the buffer dirty and
  /// backed up, and is rethrown for the caller to report.
  async function checkUnbased(b, text) {
    let r;
    try {
      r = await read(b.path, b.conn);
    } catch (e) {
      b.state = "dirty";
      backup(b, text);
      throw e;
    }
    if (lf(r.text) === lf(text)) {
      settle(b, r.text, r.hash);
      return { status: "saved", hash: r.hash };
    }
    const backedUp = backup(b, text);
    Object.assign(b, { state: "conflict", remoteHash: r.hash });
    return held({ status: "conflict", remoteHash: r.hash }, backedUp);
  }

  return {
    /// Read `path` for the editor and remember its hash as the save base.
    ///
    /// A file with a pending backup (a launch while the host was down, a tab
    /// closed on a dead link) is never opened as if it had none: the result
    /// carries the backed-up text as `backup`, for the editor to put in the
    /// buffer unsaved, and the buffer is tracked dirty at the base the edits
    /// were made on — so saving it is still conflict-checked against that
    /// base, not against whatever the host holds now. A backup that already
    /// matches the host's text has nothing to restore and is dropped.
    async open(path, conn) {
      const r = await read(path, conn);
      if (!remoteKey(conn)) return r;
      const text = lf(r.text);
      const kept = backups.get(conn, path);
      if (kept && lf(kept.text) !== text) {
        // The text at the backup's base is only known when that base is the
        // host's current version; editing back to it then reads clean.
        const baseText = kept.baseHash === r.hash ? text : null;
        track(path, conn, { base: kept.baseHash, baseText, state: "dirty" });
        return { ...r, backup: kept.text };
      }
      if (kept) backups.remove(conn, path);
      track(path, conn, { base: r.hash, baseText: text });
      return r;
    },

    baseHash: (path, conn) => buf(path, conn)?.base ?? null,
    state: (path, conn) => buf(path, conn)?.state ?? "clean",

    /// The buffer changed: back it up while it differs from the base, drop
    /// the backup once it's back to what the host holds (line endings aside:
    /// the editor's text is always LF).
    edit(path, conn, text) {
      const b = buf(path, conn);
      if (!b) return;
      if (b.baseText !== null && lf(text) === b.baseText && b.state !== "conflict") {
        b.state = "clean";
        backups.remove(conn, path);
        return;
      }
      if (b.state === "clean") b.state = "dirty";
      backup(b, text);
    },

    /// Save `text`. Remote saves carry the base hash; a flagged buffer gets
    /// its conflict back without a write (only `resolve` settles it); while
    /// disconnected the save is deferred into the backup and nothing is sent.
    /// A buffer with no base is checked against the host's version first
    /// (checkUnbased), since a write without one would be unconditional.
    async save(path, conn, text) {
      if (!remoteKey(conn)) {
        await invoke("fs_write_text", { path, contents: text, conn });
        return { status: "saved", hash: await sha256Hex(text) };
      }
      const b = buf(path, conn) ?? track(path, conn, { state: "dirty" });
      if (b.state === "conflict") return { status: "conflict", remoteHash: b.remoteHash };
      if (isOffline(conn)) {
        b.state = "deferred";
        return held({ status: "deferred" }, backup(b, text));
      }
      if (b.base === null) return checkUnbased(b, text);
      return write(b, text, b.base);
    },

    /// Settle a conflict. `keep_mine` writes `mine` over exactly the version
    /// the conflict reported (another change since is another conflict);
    /// `take_theirs` adopts the host's text and drops the backup; `diff`
    /// fetches both sides and changes nothing.
    async resolve(path, conn, choice, mine) {
      const b = buf(path, conn);
      if (!b) throw new Error(`no remote buffer for ${path}`);
      if (choice === "keep_mine") return write(b, mine, b.remoteHash ?? b.base);
      const theirs = await read(path, conn);
      if (choice === "take_theirs") {
        settle(b, theirs.text, theirs.hash);
        return { status: "replaced", text: theirs.text };
      }
      return { status: "diff", mine, theirs: theirs.text };
    },

    /// Unsaved buffers `conn` left in the backup (a previous launch, a dead
    /// link) — only those under `root` when given — re-tracked at the base
    /// they were loaded at so their eventual save is still conflict-checked,
    /// and the re-check after a reconnect covers them even before a tab
    /// holds them. A buffer this saver already tracks keeps its own
    /// tracking: a loaded buffer (clean, or carrying a flagged conflict or a
    /// deferred save) is newer than any backup of it.
    restore(conn, root) {
      const all = backups.list(conn);
      return (root === undefined ? all : backupsUnder(all, root)).map((e) => {
        if (!buf(e.path, e.conn)) track(e.path, e.conn, { base: e.baseHash, state: "dirty" });
        return { path: e.path, text: e.text, baseHash: e.baseHash };
      });
    },

    /// Forget `path` on `conn`: its tracking and its backup. The user's
    /// answer to a backup of a file the host no longer has.
    discard(path, conn) {
      bufs.delete(keyOf(path, conn));
      backups.remove(conn, path);
    },

    /// After a reconnect: read (never write) every unsaved buffer on `conn`
    /// and flag those whose file changed on the host meanwhile. Nothing is
    /// saved until the user saves.
    ///
    /// A buffer with no base can't tell whether the host moved on: when the
    /// host already holds its backed-up text there is nothing to save and it
    /// settles clean; otherwise it is flagged, for the user to choose.
    async recheck(conn) {
      const key = remoteKey(conn);
      const out = [];
      for (const b of bufs.values()) {
        if (remoteKey(b.conn) !== key || b.state === "clean") continue;
        let r;
        try {
          r = await read(b.path, b.conn);
        } catch (e) {
          out.push({ path: b.path, error: e });
          continue;
        }
        if (b.base === null) {
          const kept = backups.get(b.conn, b.path);
          if (kept && lf(kept.text) === lf(r.text)) {
            settle(b, r.text, r.hash);
            out.push({ path: b.path, changed: false });
            continue;
          }
        }
        const changed = r.hash !== b.base;
        if (changed) Object.assign(b, { state: "conflict", remoteHash: r.hash });
        else if (b.state === "deferred") b.state = "dirty";
        out.push({ path: b.path, changed });
      }
      return out;
    },
  };
}
