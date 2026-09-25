// The incident message, pure: one plain-language message per workspace per
// incident, built from the backend's structured `RemoteError`
// (docs/plans/remote-server.md, "Failure handling and forgiveness" §4–§5).
//
// The message says what failed and where ("Couldn't start term.hut's server
// on build-box"), what was already tried (collapsed), and offers the remedy
// buttons. It never shows a raw error string as the headline, and it never
// repeats per command: every request that fails inside one incident is
// covered by the one message already on screen.
//
// No DOM and no Tauri: the remedy runner takes its effects injected.

/// Button text per `Remedy` id (hut-proto's snake_case spelling).
export const REMEDY_LABELS = {
  retry: "Retry",
  reinstall_server: "Reinstall server",
  upload_instead_of_download: "Upload instead of download",
  set_server_directory: "Set server directory…",
  open_terminal_on_host: "Open terminal on host",
  show_server_log: "Show server log",
  copy_diagnostics: "Copy diagnostics",
  copy_install_command: "Copy install command",
};

/// One sentence per `RemoteError` stage: what failed, and where.
const HEADLINES = {
  connect: (h) => `Couldn't reach ${h}`,
  auth: (h) => `Couldn't sign in to ${h}`,
  host_key: (h) => `Couldn't verify ${h}'s identity`,
  probe: (h) => `Couldn't detect ${h}'s platform`,
  download: (h) => `Couldn't download term.hut's server on ${h}`,
  upload: (h) => `Couldn't upload term.hut's server to ${h}`,
  verify: (h) => `Couldn't verify term.hut's server on ${h}`,
  install: (h) => `Couldn't install term.hut's server on ${h}`,
  spawn: (h) => `Couldn't start term.hut's server on ${h}`,
  handshake: (h) => `Couldn't talk to term.hut's server on ${h}`,
  session: (h) => `Lost the connection to ${h}`,
  command: (h) => `A request to ${h} failed`,
};

/// The plain-language headline for a `RemoteError` on `host`. An unsupported
/// platform isn't a step that failed but a fact about the host, and says so;
/// a stage this build doesn't know (a newer backend) still gets a sentence.
export function headline(error, host) {
  if (error?.kind === "unsupported") return `${host} can't run term.hut's server`;
  const say = HEADLINES[error?.stage];
  return say ? say(host) : `Something went wrong talking to ${host}`;
}

/// Everything the incident message renders: `{ headline, detail, tried,
/// actions }`. `tried` is null or `{ summary, items, collapsed }`; `actions`
/// is `[{ remedy, label }]`, primary first.
///
/// Buttons, in order and never twice: the error's own remedy; Retry when the
/// error is retryable; "Open terminal on host" for SSH (it needs only the SSH
/// channel, so it works with the server down — a paired device has no such
/// channel); and "Copy diagnostics", always.
export function incidentMessage(error, { host, ssh }) {
  const items = error?.tried ?? [];
  const ids = [];
  const add = (id) => {
    if (!REMEDY_LABELS[id] || ids.includes(id)) return;
    if (id === "open_terminal_on_host" && !ssh) return;
    ids.push(id);
  };
  add(error?.remedy);
  if (error?.retryable) add("retry");
  add("open_terminal_on_host");
  add("copy_diagnostics");
  return {
    headline: headline(error, host),
    detail: error?.detail ?? "",
    tried: items.length
      ? { summary: `Tried ${items.length} thing${items.length === 1 ? "" : "s"}`, items: [...items], collapsed: true }
      : null,
    actions: ids.map((remedy) => ({ remedy, label: REMEDY_LABELS[remedy] })),
  };
}

/// How bad an error kind is, for choosing which error an open message (and
/// the chip) shows: bug > unsupported > fixable > transient.
const SEVERITY = { transient: 0, fixable: 1, unsupported: 2, bug: 3 };
export const severity = (e) => SEVERITY[e?.kind] ?? 0;

/// One message per workspace per incident. `report(key, error)` →
/// `{ id, isNew }` (a later error in the same incident updates it in place);
/// `current(key)` is the error the open message shows; `resolve(key)` closes
/// the incident; `covers(key)` says whether a per-command failure is already
/// explained on screen.
///
/// Only a strictly worse error replaces the one on screen: the dozen
/// per-command failures that follow a dropped session are its symptoms, and
/// "a request failed" would be a worse explanation than "lost the connection".
export function createIncidentLog() {
  const open = new Map(); // key -> { id, error }
  let seq = 0;
  return {
    report(key, error) {
      const cur = open.get(key);
      if (cur) {
        if (severity(error) > severity(cur.error)) cur.error = error;
        return { id: cur.id, isNew: false };
      }
      const id = `incident-${++seq}`;
      open.set(key, { id, error });
      return { id, isNew: true };
    },
    current: (key) => open.get(key)?.error ?? null,
    resolve: (key) => void open.delete(key),
    covers: (key) => open.has(key),
  };
}

/// The one note a daemon restart earns (`remote://restarted`): the server was
/// restarted and the session picked back up, naming what was restored when
/// the backend says.
export function restartNote(host, rehydrated) {
  const parts = [];
  const count = (n, one, many) => {
    if (n > 0) parts.push(`${n} ${n === 1 ? one : many}`);
  };
  count(rehydrated?.docs, "open file", "open files");
  count(rehydrated?.watches, "watch", "watches");
  count(rehydrated?.ptys, "terminal", "terminals");
  const note = `term.hut's server on ${host} restarted`;
  return parts.length ? `${note} — restored ${parts.join(", ")}` : note;
}

/// Run a remedy button. `fx`: `{ invoke, openTerminal, openSettings, copy }`.
///
/// "Open terminal on host" is local by design (it must work with the server
/// down) and "Set server directory…" opens the setting rather than guessing a
/// path. The copy remedies copy what the backend composes (the doctor report,
/// the install command). Everything else is the backend's `remote_remedy`;
/// its rejection is passed back so the caller can say the remedy failed.
export async function runRemedy(fx, conn, remedy) {
  if (remedy === "open_terminal_on_host") return fx.openTerminal(conn);
  if (remedy === "set_server_directory") return fx.openSettings("remote");
  const out = await fx.invoke("remote_remedy", { conn, remedy });
  if (remedy === "copy_diagnostics" || remedy === "copy_install_command") {
    await fx.copy(String(out ?? ""));
  }
  return out;
}
