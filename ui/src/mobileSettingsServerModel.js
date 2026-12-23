// Settings' two pushed pages, pure (ui/test/mobileSettingsServerModel.test.js;
// design/iphone/settings.html A's pushes — neither page is drawn, so both
// follow settings A/B's grouped list). mobileSettingsServer.js and
// mobileDeviceKey.js draw them.
//
// A server's page: its state in F3's word (mobileStates.js: SSH only starts
// a connection, so a connected server reads "Connected", to conch-server), the
// address it signs in as, its projects (a tap pushes the project), and the
// server's ⋯ — PRJ1's menu (mobileProjectsModel.js serverMenu: Add project,
// Edit server, Install key, Forget server). A server that can't be reached
// says why and offers Reconnect, and lists no projects (Q14, as Projects).
//
// The device key's page: the key's type, its fingerprint, the public half to
// copy or share, and what it's for in a sentence (today's page, restyled).
//
// Nothing here answers, stops or removes an agent.
import { stateOf, NOT_CONNECTED } from "./mobileStates.js";
import { errorRow } from "./mobileProjectsModel.js";
import { parsePubkey } from "./deviceKey.js";

const baseName = (p) => String(p ?? "").replace(/\/+$/, "").split("/").pop() || String(p ?? "");

/// A project's row: its name and branch, read as one sentence.
export function projectRow(a, git = null) {
  const name = baseName(a.path);
  const branch = git?.branch || null;
  return { id: a.id, name, branch, label: branch ? `${name}, branch ${branch}` : name };
}

/// A server's page. `entry` is its remote status entry (remoteStatus.js) or
/// null when it was never connected; `projects` its anchors; `gitOf(anchor)`
/// its `{ branch }` or null.
export function serverPage({ key, conn, name, address = "", entry = null, projects = [], gitOf = () => null }) {
  const st = entry ? stateOf(entry) : NOT_CONNECTED;
  const down = entry?.state === "disconnected";
  // A ring while it connects (or comes back from the background): the word
  // changes on its own, so the row is a polite status region.
  const live = st.kind === "working";
  const state = {
    word: st.word, glyph: st.glyph, tone: st.tone, live,
    label: `Status, ${st.word}`,
  };
  const error = down ? errorRow(entry?.error ?? null, { name, conn }) : null;
  const rows = down ? [] : projects.map((a) => projectRow(a, gitOf(a)));
  let projectsFoot = null;
  if (down) projectsFoot = `Its projects show once ${name} is back.`;
  else if (!rows.length) projectsFoot = `No projects on ${name} yet. Add one from ⋯.`;
  return {
    key, conn, name, address, state, error,
    // Reconnect when it's down; Connect when it never was.
    connect: down ? "Reconnect" : entry ? null : "Connect",
    menuLabel: `${name}: server actions`,
    projects: rows,
    projectsFoot,
  };
}

const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);

/// The device key's page. `device` is "this iPhone" (mobileStore.js
/// deviceName); `key` is `{ pubkey, fp }` once read, `{ error }` when it
/// can't be, null while it's read.
export function deviceKeyPage({ device = "this iPhone", key = null }) {
  const bare = String(device).replace(/^this /, "");
  const title = `${bare}'s key`;
  const p = key?.pubkey ? parsePubkey(key.pubkey) : null;
  const type = key?.error ? "No key" : p ? p.label.toUpperCase() : "Reading…";
  return {
    title,
    type,
    fingerprint: key?.fp ?? (key?.error ? "" : p ? "" : "…"),
    comment: p?.comment ?? "",
    pubkey: key?.pubkey ?? "",
    error: key?.error ?? null,
    ready: !!key?.pubkey,
    keyFoot: `Made on ${device}; it never leaves it. Only the public half below is ever shown or sent.`,
    purpose: `${cap(device)} signs in to your servers with this key. Add it to a server's ~/.ssh/authorized_keys, or install it there with the server's password, once.`,
  };
}
