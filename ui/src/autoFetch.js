// Background fetching for every project's repo (Settings ▸ Git ▸ Fetch
// automatically): the model, with the clock, the backend and the anchor list
// handed in, so it runs under bun test. autoFetchUi.js wires it to the app —
// the timers, window focus, the anchors and the hosts' link state.
//
// What a pass does: every project's directory, once per (host, path) — two
// anchors on one checkout fetch it once — one after another, never two
// passes at a time. A fetch only moves remote-tracking refs, so it can't
// disturb anyone's work tree; what it buys is that the ↓ readout and the
// commit guard (pullGuard.js) speak about the remote as it is now rather than
// as of the last time someone fetched by hand.
//
// What a pass leaves alone:
//   - a remote project whose host isn't connected right now. git_fetch on a
//     `conn` goes through that host's conch-server session, and asking it would
//     dial the host — an SSH connect (perhaps a password prompt, perhaps a
//     server install) that nobody asked for, from a timer.
//   - a directory that isn't a repo, or a repo with no remote: git says so
//     once, and the answer is kept for NOT_A_REPO_MS rather than asked again
//     every few minutes.
// Failures are quiet: no toast (a background fetch failing on a flaky
// network is not news), one console line per repo per distinct error.

/// How long "not a repo" / "no remote" is believed before it's asked again
/// (a `git init` or a `git remote add` since).
export const NOT_A_REPO_MS = 60 * 60 * 1000;

/// The interval choices Settings offers, in minutes.
export const FETCH_MINUTES = [2, 5, 10, 30];

/// The (host, path) identity of a repo: `conn` is an anchor's SSH descriptor
/// or null for this machine. Spelled like anchors.js connKey so a host's
/// `ssh://state` key reads straight against it.
export function hostKey(conn) {
  return conn ? `${conn.user ?? ""}@${conn.host}:${conn.port ?? 0}` : "local";
}

export function repoKey(path, conn) {
  return `${hostKey(conn)}|${path}`;
}

/// The anchors a pass fetches: one per (host, path), in anchor order, minus
/// the remote ones whose host `isUp(conn)` says isn't connected.
export function fetchTargets(anchors, isUp = () => true) {
  const seen = new Set();
  const out = [];
  for (const a of anchors ?? []) {
    if (!a?.path) continue;
    const conn = a.connection ?? null;
    const key = repoKey(a.path, conn);
    if (seen.has(key)) continue;
    seen.add(key);
    if (conn && !isUp(conn)) continue;
    out.push({ path: a.path, conn, key });
  }
  return out;
}

/// Whether a pass is due: none yet, or the last began `minutes` ago or more.
export function isDue(lastPassAt, now, minutes) {
  if (lastPassAt == null) return true;
  return now - lastPassAt >= Math.max(1, Number(minutes) || 5) * 60_000;
}

/// git's answer for a directory that will never fetch: not a repo, or a repo
/// with nothing to fetch from.
export function neverFetches(err) {
  return /not a git repository|No remote repository specified|does not appear to be a git repository/i.test(
    String(err ?? ""),
  );
}

/// The fetcher. `invoke(cmd, args)` is the backend; `targets()` the current
/// fetchTargets; `now()` the clock; `log(line)` where a failure is written;
/// `poke({path, conn})` runs after every fetch that landed (git_status_poke:
/// the ↓ count repaints from the moved refs).
export function createAutoFetcher({ invoke, targets, now = Date.now, log = () => {}, poke = () => {} }) {
  const fetchedAt = new Map(); // repoKey -> when its last fetch landed
  const inflight = new Map(); // repoKey -> the running fetch's promise
  const never = new Map(); // repoKey -> when git said it never fetches
  const lastError = new Map(); // repoKey -> the error last logged for it
  let lastPassAt = null;
  let running = null;

  /// Fetch one repo, or join the fetch already running for it. Resolves
  /// true when it landed, false when it failed; never rejects.
  function fetchRepo(path, conn = null) {
    const key = repoKey(path, conn);
    const joined = inflight.get(key);
    if (joined) return joined;
    const p = (async () => {
      try {
        await invoke("git_fetch", { path, conn });
        fetchedAt.set(key, now());
        never.delete(key);
        lastError.delete(key);
        poke({ path, conn });
        return true;
      } catch (e) {
        const msg = String(e?.message ?? e);
        if (neverFetches(msg)) never.set(key, now());
        else if (lastError.get(key) !== msg) {
          lastError.set(key, msg);
          log(`auto-fetch ${path}${conn ? ` on ${conn.host}` : ""}: ${msg}`);
        }
        return false;
      }
    })();
    // Cleared once settled, not in a `finally` inside: a body that never
    // awaits would run it before the promise was recorded.
    inflight.set(key, p);
    p.then(() => inflight.get(key) === p && inflight.delete(key));
    return p;
  }

  /// One pass over every target, one at a time. A pass already running is
  /// joined, not doubled. `stillOn()` is asked between repos, so turning
  /// the setting off stops a long pass where it stands.
  function pass(stillOn = () => true) {
    if (running) return running;
    lastPassAt = now();
    const p = (async () => {
      for (const t of targets()) {
        if (!stillOn()) break;
        const saidNever = never.get(t.key);
        if (saidNever != null && now() - saidNever < NOT_A_REPO_MS) continue;
        await fetchRepo(t.path, t.conn);
      }
    })();
    // As in fetchRepo: a pass with nothing to fetch settles synchronously.
    running = p;
    p.catch(() => {}).then(() => running === p && (running = null));
    return p;
  }

  return {
    fetchRepo,
    pass,
    /// When `path` on `conn` last fetched successfully (ms), or null.
    fetchedAt: (path, conn = null) => fetchedAt.get(repoKey(path, conn)) ?? null,
    lastPassAt: () => lastPassAt,
    running: () => !!running,
  };
}
