// The shared context bar (#9), pure half: what the agent and the human are
// each pointed at, and where those two have come apart.
//
// The premise is that this app has four independent pointers — the anchored
// workspace (what the agent is rooted at), the front shell's cwd, the file in
// the editor, and the repo's branch — and nothing on screen ever compared
// them. They agree almost always, which is exactly why a disagreement is worth
// a word: an agent editing `~/repos/app` while your shell has wandered into
// `~/repos/other` is a class of confusion that costs a whole turn to notice.
//
// Two rules keep this from becoming a bar that cries wolf, and both live here
// rather than in the DOM half so they can be pinned by tests:
//
//   1. A path comparison is only meaningful WITHIN ONE FILESYSTEM. A local
//      editor buffer and a remote anchor are not drift, they are two machines
//      (the guard dnd.js makes before mentioning a local path in a remote
//      workspace, and the one editor.js's mentionOpenFile makes). Every
//      comparison here is gated on the two sides sharing a host key first.
//   2. Unknown is not drift. No cwd report, no branch baseline, no open file —
//      each simply drops its check. Silence is the correct answer to a
//      question we can't answer.
//
// Containment is lexical: there is no realpath in the UI, and asking the
// backend for one on every prompt mark would be exactly the poll this feature
// promised not to add. That has one real consequence (a symlinked path reads
// as outside the root it actually resolves into) and one common macOS
// artifact, which IS handled — see PRIVATE_ALIASES.

/// The connection-pool key for a descriptor, or "local" for a local one. Must
/// agree with anchors.js's connKey (which mirrors SshConn::key() in ssh.rs) —
/// duplicated rather than imported because this module is pure: anchors.js
/// reaches for the DOM at load. Same split editor.js's `hostKey` makes.
export const LOCAL_HOST = "local";

export function hostKey(conn) {
  if (!conn) return LOCAL_HOST;
  return `${conn.user ?? ""}@${conn.host}:${conn.port ?? 0}`;
}

/// Are two things on the same filesystem? The precondition for comparing any
/// two paths at all.
export const sameHost = (a, b) => hostKey(a) === hostKey(b);

// macOS puts the real /tmp, /var and /etc under /private and symlinks the
// short names on top. A shell's OSC 7 report carries the physical path
// ("/private/var/folders/…") while an anchor picked through the folder dialog
// carries the short one — a pure prefix test on those two says "outside the
// workspace" for a directory that IS the workspace. This is the one symlink
// case common enough to hard-code; every other one degrades to a false
// "outside", which is why the cwd check is the only one that types anything
// and even that one needs a click.
const PRIVATE_ALIASES = /^\/private(\/(?:tmp|var|etc)(?:\/|$))/;

/// A path in the one form every comparison and label here uses: absolute,
/// `~` expanded against `home`, `.`/`..` collapsed, no trailing slash (except
/// the root itself), macOS /private aliases folded away. Falsy → "".
export function normDir(p, home = null) {
  let s = String(p ?? "").trim();
  if (!s) return "";
  if (s === "~") s = home ?? s;
  else if (s.startsWith("~/")) s = home ? home + s.slice(1) : s;
  // A relative path can't be compared to anything — it has no root. Returned
  // as-is so the caller's isUnder simply fails rather than inventing a root.
  if (!s.startsWith("/")) return s.replace(/\/+$/, "");
  const parts = [];
  for (const seg of s.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  s = "/" + parts.join("/");
  return s.replace(PRIVATE_ALIASES, "$1").replace(/(.)\/+$/, "$1");
}

/// Is `child` at or inside `parent`? Both are normalised first, so trailing
/// slashes and `~` don't matter. The `/` boundary is required, which is the
/// whole reason this isn't a startsWith: `/a/foobar` is NOT under `/a/foo`.
/// Relative or empty input is never "under" anything.
export function isUnder(child, parent, home = null) {
  const c = normDir(child, home);
  const p = normDir(parent, home);
  if (!c || !p || !c.startsWith("/") || !p.startsWith("/")) return false;
  if (c === p) return true;
  return c.startsWith(p === "/" ? "/" : p + "/");
}

/// A path as a human reads it: workspace-relative when it's inside the root
/// (the form the tree, the mentions and the transcript all use), else
/// home-relative, else absolute.
export function displayPath(path, { root = null, home = null } = {}) {
  const p = normDir(path, home);
  if (!p) return "";
  if (root && isUnder(p, root, home)) {
    const r = normDir(root, home);
    return p === r ? "." : p.slice(r.length + 1);
  }
  const h = home ? normDir(home) : null;
  if (h && (p === h || p.startsWith(h + "/"))) return "~" + p.slice(h.length);
  return p;
}

/// Last path segment, for the compact chips.
export const baseName = (p) => {
  const s = normDir(p);
  return s.slice(s.lastIndexOf("/") + 1) || s;
};

/// Single-quote a path for a shell. The only string this feature ever types
/// into a live tty, so it is quoted unconditionally — spaces, `$`, `;` and
/// quotes all survive, and an embedded quote closes and re-opens the literal
/// the standard way.
export const shellQuote = (p) => `'${String(p ?? "").replace(/'/g, `'\\''`)}'`;

/// The cd the reconcile button runs. One command, no `&&`, no chaining: if it
/// fails the shell says so and nothing else happened.
export const cdCommand = (dir) => `cd ${shellQuote(dir)}`;

/// Can the front shell's reported cwd be compared to the workspace at all?
///
/// OSC 7 reports `file://HOST/path`, and a user who typed `ssh box` INSIDE a
/// shell is now reporting paths from another machine — comparing those to a
/// local anchor would flag drift on every prompt, for a machine the anchor
/// says nothing about. So a reported host that differs from the baseline (the
/// host this shell reported while it was still inside the workspace) means
/// "not comparable", not "drift".
///
/// With no baseline learned yet we compare anyway: shells are spawned in the
/// workspace's cwd on its connection (terminals.js spawn), so the first report
/// establishes the baseline in practice and the check is live from the second
/// prompt onwards. With no host reported at all (a shell whose integration
/// snippet omits it) there is nothing to disagree with.
export function shellComparable({ reportedHost = "", baselineHost = "" } = {}) {
  if (!reportedHost || !baselineHost) return true;
  return reportedHost === baselineHost;
}

/// The anchor that best explains a path: the DEEPEST one containing it, so a
/// nested worktree wins over the repo it lives in. Null when none does, or
/// when none is on the same host. `anchors` is [{id, path, connection}].
export function anchorFor(path, anchors = [], conn = null, home = null) {
  let best = null;
  for (const a of anchors) {
    if (!sameHost(a?.connection ?? null, conn)) continue;
    if (!isUnder(path, a?.path, home)) continue;
    if (!best || normDir(a.path, home).length > normDir(best.path, home).length) best = a;
  }
  return best;
}

/// The context-window readout. `pct` is usage.js's session ring (the running
/// estimate from the token counts every assistant message reports); `head` is
/// the exact header contextCard.js parsed the last time the user ran /context,
/// which is authoritative when present and stale-but-honest otherwise — hence
/// it only ever appears as the detail beside the live percentage, never
/// instead of it. Null when nothing is known: an unlabelled "0%" would read as
/// an empty context rather than an unmeasured one.
export function contextLabel({ pct = null, head = null } = {}) {
  const known = typeof pct === "number" && Number.isFinite(pct);
  if (!known && !head) return null;
  const main = known ? `${Math.round(pct)}%` : `${head.pct}%`;
  return head?.used && head?.limit ? `${main} · ${head.used}/${head.limit}` : main;
}

// --- Drift detection --------------------------------------------------------

/// Every divergence worth a word, in the order they'd be acted on.
///
/// `ctx` is the whole world this bar knows:
///   anchor  {path, connection}     — the workspace (null ⇒ nothing anchored)
///   shell   {path, connection, host, baselineHost}  — the front shell's cwd
///   editor  {path, connection}     — the file in the editor
///   git     {branch, startBranch}  — now, and when the conversation started
///   anchors [{id, path, connection}] — for the "switch workspace" offer
///   home    string                 — for `~` expansion
///
/// Each item is {kind, severity, text, detail, actions:[{id, label, ...}]}.
/// Actions are named, never functions: the DOM half owns what a name does, so
/// this whole file stays testable and nothing here can mutate anything.
///
/// Nothing is returned without an anchor — with no workspace there is no
/// "should" for anything to have drifted from.
export function detectDrift(ctx = {}) {
  const { anchor, shell, editor, git, anchors = [], home = null } = ctx;
  const items = [];
  if (!anchor?.path) return items;
  const aConn = anchor.connection ?? null;

  // 1. The shell wandered out of the workspace. Same host only, and only when
  //    the shell's own host report agrees with where it started.
  if (
    shell?.path &&
    sameHost(shell.connection ?? null, aConn) &&
    shellComparable({ reportedHost: shell.host, baselineHost: shell.baselineHost }) &&
    !isUnder(shell.path, anchor.path, home)
  ) {
    const actions = [
      {
        id: "cd-anchor",
        label: "cd to workspace",
        title: `Run ${cdCommand(normDir(anchor.path, home))} in the front shell`,
        primary: true,
      },
    ];
    // The secondary is only offered when it costs nothing but a pointer move:
    // an anchor for that directory ALREADY EXISTS. Creating one from a drift
    // bar would be the bar deciding what your workspaces are.
    const alt = anchorFor(shell.path, anchors, aConn, home);
    if (alt && normDir(alt.path, home) !== normDir(anchor.path, home)) {
      actions.push({
        id: "switch-anchor",
        anchorId: alt.id,
        label: `Switch to ${baseName(alt.path)}`,
        title: `Make ${normDir(alt.path, home)} the active workspace`,
      });
    }
    items.push({
      kind: "shell-cwd",
      severity: "warn",
      text: "Shell is outside the workspace",
      detail: displayPath(shell.path, { home }),
      actions,
    });
  }

  // 2. The editor is looking at a file the agent's root doesn't contain. No
  //    "reveal" offer: the tree is rooted at the anchor, so there is nowhere
  //    inside it to reveal the file — the only honest fix is pointing the
  //    workspace at something that does contain it, and that is only offered
  //    when such an anchor already exists.
  if (
    editor?.path &&
    sameHost(editor.connection ?? null, aConn) &&
    !isUnder(editor.path, anchor.path, home)
  ) {
    const alt = anchorFor(editor.path, anchors, aConn, home);
    items.push({
      kind: "editor-file",
      severity: "warn",
      text: "Open file is outside the workspace",
      detail: displayPath(editor.path, { home }),
      actions:
        alt && normDir(alt.path, home) !== normDir(anchor.path, home)
          ? [
              {
                id: "switch-anchor",
                anchorId: alt.id,
                label: `Switch to ${baseName(alt.path)}`,
                title: `Make ${normDir(alt.path, home)} the active workspace`,
                primary: true,
              },
            ]
          : [],
    });
  }

  // 3. The branch moved under the conversation. There is no reconcile here
  //    worth offering: checking the old branch back out would undo a switch
  //    the user almost certainly made on purpose, and it is the AGENT's idea
  //    of the repo that is stale, not the repo. So this states the fact and
  //    offers only to stop saying it — which re-baselines, so a later switch
  //    is reported again.
  if (git?.branch && git?.startBranch && git.branch !== git.startBranch) {
    items.push({
      kind: "branch",
      severity: "info",
      text: "Branch changed since this conversation started",
      detail: `${git.startBranch} → ${git.branch}`,
      actions: [{ id: "accept-branch", label: "Got it", title: "Stop flagging this branch" }],
    });
  }

  return items;
}

/// One line for the toggle button's tooltip / the collapsed state. "" when
/// everything agrees — which is what the caller renders as nothing at all.
export function driftSummary(items = []) {
  if (!items.length) return "";
  if (items.length === 1) return items[0].text;
  return `${items.length} things have drifted apart`;
}

/// Does anything here deserve to open the bar on its own? An "info" item (the
/// branch note) is worth showing once the bar is open, and worth a dot on the
/// button — it is not worth taking space over the composer unasked.
export const shouldAutoShow = (items = []) => items.some((i) => i.severity === "warn");
