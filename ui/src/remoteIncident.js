// The incident message, pure: one plain-language message per workspace per
// incident, built from the backend's structured `RemoteError`
// (docs/plans/remote-server.md, "Failure handling and forgiveness" §4–§5).
//
// The message says what failed and where ("Couldn't start term.hut's server
// on build-box"), what was already tried (collapsed), and offers the remedy
// buttons — in the titlebar's server menu (remoteUi.js incidentSections). It
// never shows a raw error string as the headline, and it never repeats per
// command: every request that fails inside one incident is covered by the
// one message already there (createIncidentBoard covers).
//
// No DOM and no Tauri: the remedy runner takes its effects injected.

/// Button text per `Remedy` id (hut-proto's snake_case spelling).
export const REMEDY_LABELS = {
  retry: "Retry",
  restart_server: "Restart server",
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
/// Buttons, in order and never twice: the error's own remedy; Retry, for
/// every error but an unsupported host (a fixable one is fixed elsewhere, by
/// ssh-add, a trusted host key or the server directory, and a failed first
/// connect or a tripped breaker never retries by itself, so Retry is how the
/// workspace picks the fix up); Restart server, when the server was up and
/// stopped answering (`session` and `handshake`: a resume keeps a wedged
/// daemon, a fresh one doesn't); "Open terminal on host" (it needs only the
/// SSH channel, so it works with the server down); and "Copy diagnostics",
/// always.
export function incidentMessage(error, { host }) {
  const items = error?.tried ?? [];
  const ids = [];
  const add = (id) => {
    if (!REMEDY_LABELS[id] || ids.includes(id)) return;
    ids.push(id);
  };
  add(error?.remedy);
  if (error?.retryable || error?.kind !== "unsupported") add("retry");
  if (error?.stage === "session" || error?.stage === "handshake") add("restart_server");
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

/// The incident's lifecycle, per workspace: which store changes open its
/// details (and the one "lost connection" line), redraw them or close them,
/// and which are a comeback.
/// `change(key, entry)` → `{ card, reconnected }`, where `card` is `"new"`,
/// `"update"`, `"close"` or null; `dismiss(key)` is the card's close button;
/// `current(key)` is the error the card shows.
///
/// While a workspace is connecting or reconnecting its failures are still
/// being retried (requests queue behind the flush), so they earn no card yet.
/// A dismissed card stays dismissed until its incident ends; recovering ends
/// it, so the next failure is a new card.
///
/// A comeback is `connected` after the workspace was down (reconnecting or
/// disconnected) at any point since it was last connected — not merely right
/// before: Retry, or a fresh connect, walks the `connecting` stages on the way
/// back up, and that is still a comeback whose unsaved buffers need a re-check.
export function createIncidentBoard() {
  const log = createIncidentLog();
  const wasDown = new Set(); // keys down since they were last connected
  const shown = new Set(); // keys whose card is on screen
  return {
    change(key, entry) {
      if (entry.state === "connected") {
        log.resolve(key);
        const card = shown.delete(key) ? "close" : null;
        return { card, reconnected: wasDown.delete(key) };
      }
      if (entry.state === "reconnecting" || entry.state === "disconnected") wasDown.add(key);
      const retrying = entry.state === "connecting" || entry.state === "reconnecting";
      if (!entry.error || retrying) return { card: null, reconnected: false };
      const before = log.current(key);
      const { isNew } = log.report(key, entry.error);
      if (isNew) {
        shown.add(key);
        return { card: "new", reconnected: false };
      }
      const changed = shown.has(key) && log.current(key) !== before;
      return { card: changed ? "update" : null, reconnected: false };
    },
    dismiss: (key) => void shown.delete(key),
    current: (key) => log.current(key),
    /// Whether a per-request failure on `key` is already explained: its
    /// incident is open, or the workspace has been down (reconnecting,
    /// disconnected) since it was last connected — the requests failing
    /// then are the outage's symptoms, not news of their own.
    covers: (key) => log.covers(key) || wasDown.has(key),
  };
}

/// The one note a daemon restart earns (`remote://restarted`): the server was
/// restarted and the session picked back up, naming what was restored when
/// the backend says.
///
/// `rehydrated` is what the backend sends: the number of intents (open
/// documents, watches, language servers) replayed into the fresh daemon.
/// Anything else (an older backend's shape, nothing at all) names nothing.
export function restartNote(host, rehydrated) {
  const note = `term.hut's server on ${host} restarted`;
  if (typeof rehydrated !== "number" || rehydrated <= 0) return note;
  return `${note} — restored ${rehydrated} ${rehydrated === 1 ? "open item" : "open items"}`;
}

/// The `remote.server_dir` setting as the installer takes it: absolute, `~`,
/// or under `~/` (install.rs host_path_expr), trimmed; null when unset or
/// spelled any other way. A relative path would depend on the exec channel's
/// working directory, and `~user/` is not resolved, so neither is ever sent.
export function serverDirSetting(value) {
  if (typeof value !== "string") return null;
  const dir = value.trim();
  return dir.startsWith("/") || dir === "~" || dir.startsWith("~/") ? dir : null;
}

/// Keep the backend's copy of the `remote.server_dir` setting current:
/// `remote_settings { serverDir }` now, and again whenever it changes (null
/// when unset or spelled a way the installer refuses). The setting lives in
/// the UI's settings, but the installer runs on every connect — the first,
/// Zed's reconnect attempts, the slow background retry, a fresh connect after
/// the host's daemon idled out — none of which the UI asks for, so the
/// backend must already hold it. `fx`: `{ invoke, serverDir(), onChange(fn)
/// }`; returns a function that stops the sync.
///
/// A backend without the command (an older build) is not an error: the
/// remedies still carry the directory themselves (runRemedy).
export function syncServerDir({ invoke, serverDir, onChange }) {
  let sent;
  const push = () => {
    const dir = serverDirSetting(serverDir());
    if (dir === sent) return;
    sent = dir;
    invoke("remote_settings", { serverDir: dir }).catch(() => {});
  };
  push();
  return onChange(push);
}

/// Run a remedy button. `fx`: `{ invoke, openTerminal, openSettings, copy,
/// showLog, serverDir? }`.
///
/// "Open terminal on host" is local by design (it must work with the server
/// down) and "Set server directory…" opens the setting rather than guessing a
/// path. The copy remedies copy what the backend composes (the doctor report,
/// the install command). "Show server log" hands the daemon's recent log
/// lines the backend returns to `fx.showLog(text, conn)`, with a sentence in
/// their place when there are none. Everything else is the backend's `remote_remedy`;
/// its rejection is passed back so the caller can say the remedy failed.
///
/// Every `remote_remedy` also carries the server directory (`serverDir`,
/// when set and valid), so the Retry right after "Set server directory…"
/// installs where the user said even if it outran syncServerDir's update,
/// and the copied install command names the same place.
export async function runRemedy(fx, conn, remedy) {
  if (remedy === "open_terminal_on_host") return fx.openTerminal(conn);
  if (remedy === "set_server_directory") return fx.openSettings("remote");
  const serverDir = serverDirSetting(fx.serverDir?.());
  const out = await fx.invoke("remote_remedy", serverDir ? { conn, remedy, serverDir } : { conn, remedy });
  if (remedy === "copy_diagnostics" || remedy === "copy_install_command") {
    await fx.copy(String(out ?? ""));
  }
  if (remedy === "show_server_log") {
    const text = String(out ?? "").trim() ? String(out) : "term.hut's server has written no log lines in this session yet.\n";
    await fx.showLog(text, conn);
  }
  return out;
}
