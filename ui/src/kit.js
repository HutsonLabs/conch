// kit (Settings › Repo standards (kit)): the pure half. kitUi.js wires it to
// the settings pane, the titlebar and the project menu; src-tauri/src/kit.rs
// runs the bundled binary.
//
// What the app knows about kit comes from two places: `kit_info` (the binary,
// its version, and ~/.config/devkit/installed.json's profiles) and
// `kit_status` (`kit status --json` for the open repo). The `kitEnabled`
// setting is what the person asked for; installed.json is what is true, and
// wins where they disagree. Pure, so bun pins every state
// (ui/test/kit.test.js).

/// What `kit install --profile generic` changes, said before it runs.
export const KIT_CHANGES = [
  "Claude Code hooks in ~/.claude/settings.json (and kit's status line if you have none)",
  "jj config in ~/.config/jj/conf.d/devkit.toml",
  "the jj and trace-comments skills in ~/.claude/skills",
  "kit's git merge drivers, and .worktrees/ in your global git ignore",
  "a scheduled `kit reap` every 10 minutes (launchd or cron)",
  "kit itself at ~/.local/libexec/kit/kit and ~/.local/bin/kit",
];

/// Said too when this machine has no jj Conch can use: turning kit on installs
/// one (src-tauri/src/jj_install.rs).
export const JJ_CHANGE = "jj, the version control Conch works with, at ~/.local/bin/jj (downloaded from its GitHub releases)";

/// Whether this machine is known to have no jj Conch can use.
export const jjMissing = (info) => info?.jj === false;

/// The confirmation before turning kit on, given what kit_info said.
export function installConfirm(info = null) {
  const missing = jjMissing(info);
  return {
    title: "Turn on repo standards (kit)?",
    body:
      "kit will change, for every repo on this machine:\n\n" +
      [...KIT_CHANGES, ...(missing ? [JJ_CHANGE] : [])].map((c) => `• ${c}`).join("\n") +
      "\n\nEverything is recorded in ~/.config/devkit/installed.json, and turning this off " +
      "removes exactly that, keeping anything you changed since. Conch's Claude mods go on and off with it." +
      (missing ? " jj stays: your repos may use it." : ""),
    confirmLabel: missing ? "Install kit and jj" : "Install kit",
  };
}

const has = (info, profile) => !!info?.installed?.profiles?.includes(profile);

/// Whether installed.json lists the owner's own (ops) profile: then the app
/// never installs or removes anything.
export const opsManaged = (info) => has(info, "ops");
/// Whether kit is installed at all (any profile).
export const kitInstalled = (info) => (info?.installed?.profiles?.length ?? 0) > 0;

/// Whether the per-project surfaces (the verify dot, worktree rows, the jj
/// banner) are on: kit is enabled here or installed some other way, and
/// this build can run it.
export const kitActive = ({ info, enabled }) => !!info?.path && (!!enabled || kitInstalled(info));

/// The settings switch, from what is known now:
///   info     kit_info's answer, or null while it loads
///   enabled  the kitEnabled setting
///   busy     "install" | "uninstall" while one runs, else null
///   error    the last run's error, or null
/// → { checked, disabled, status, tone: ""|"warn"|"err", managed: "ops"|null }
export function kitToggleView({ info, enabled, busy = null, error = null }) {
  const withError = (v) => (error ? { ...v, status: `${error}`, tone: "err" } : v);
  if (busy) {
    return {
      checked: busy === "install",
      disabled: true,
      status: busy === "install" ? "Installing kit…" : "Removing kit…",
      tone: "",
      managed: null,
    };
  }
  if (!info) return { checked: !!enabled, disabled: true, status: "Checking kit…", tone: "", managed: null };
  if (opsManaged(info)) {
    return {
      checked: true,
      disabled: true,
      status: "Managed by your own kit install (the ops profile). Conch leaves it alone.",
      tone: "",
      managed: "ops",
    };
  }
  if (!info.path) {
    return withError({
      checked: false,
      disabled: true,
      status: "This build doesn't include kit.",
      tone: "warn",
      managed: null,
    });
  }
  if (has(info, "generic")) {
    return withError({
      checked: true,
      disabled: false,
      status: "Installed" + (info.installed.updated ? ` (${info.installed.updated})` : "") +
        ". Off removes exactly what kit added.",
      tone: "",
      managed: null,
    });
  }
  if (enabled) {
    return withError({
      checked: false,
      disabled: false,
      status: "On, but kit isn't installed now (removed outside Conch). Turn it on to reinstall.",
      tone: "warn",
      managed: null,
    });
  }
  return withError({
    checked: false,
    disabled: false,
    status: "Off. On installs kit's Claude hooks, jj config, skills, merge drivers and a scheduled reap.",
    tone: "",
    managed: null,
  });
}

/// What flipping the switch to `wantOn` should do: "confirm" (ask, then
/// install), "uninstall", or null (nothing: disabled, or already there).
export function kitToggleIntent(view, wantOn) {
  if (!view || view.disabled || view.managed) return null;
  if (wantOn && !view.checked) return "confirm";
  if (!wantOn && view.checked) return "uninstall";
  return null;
}

/// The kitEnabled value after a run: what the switch now is, or unchanged
/// when it failed.
export function enabledAfter(intent, ok, enabled) {
  if (!ok) return enabled;
  return intent === "install" ? true : intent === "uninstall" ? false : enabled;
}

/// The version line: "kit 26.12.11 · /path", or why there is none.
export function versionLine(info) {
  if (!info) return "";
  if (!info.path) return info.error ? `No kit: ${info.error}` : "No kit in this build.";
  return info.version ? `kit ${info.version}` : `kit (version unknown${info.error ? `: ${info.error}` : ""})`;
}

/// The line about jj under kit's switch, where kit is installed and jj isn't:
/// { text, tone, button }, or null. `error` is why the last install failed.
export function jjLine({ info, busy = false, error = null }) {
  if (!jjMissing(info) || !kitInstalled(info)) return null;
  if (busy) return { text: "Installing jj…", tone: "", button: false };
  const why = error ?? info.jj_error;
  return why
    ? { text: `jj wasn't installed: ${why}`, tone: "err", button: true }
    : { text: "jj isn't installed here, or is older than Conch needs. Changes needs it.", tone: "warn", button: true };
}

// --- kit status → what the app shows ----------------------------------------

const short = (sha) => (sha ? String(sha).slice(0, 8) : "");

/// main's verify as the titlebar dot: { tone, title } or null for nothing to
/// show (no status, an error, never verified).
export function verifyDot(status) {
  const m = status?.main;
  if (!m || status.error) return null;
  const branch = m.branch || status.integration || "main";
  const at = short(m.verify_sha);
  const stale = m.current === false ? ` — ran on ${at}, not ${branch}'s tip ${short(m.sha)}` : "";
  switch (m.verify) {
    case "green":
      return { tone: m.current === false ? "stale" : "green", title: `${branch} is green (kit verify${at ? ` @ ${at}` : ""})${stale}` };
    case "red": {
      const failed = (m.failed ?? []).filter(Boolean);
      return {
        tone: "red",
        title: `${branch} is red${failed.length ? `: ${failed.join(", ")}` : ""}${at ? ` (@ ${at})` : ""}${stale}`,
      };
    }
    case "running":
      return { tone: "running", title: `kit verify is running on ${branch}` };
    default:
      return null;
  }
}

/// One worktree's kit row: { text, title, warn } — where it lands, how far
/// behind, and whether it is dirty or conflicted.
export function worktreeBadge(wt) {
  if (!wt) return null;
  const parts = [];
  if (wt.target) parts.push(`→ ${wt.target}`);
  if (wt.behind > 0) parts.push(`↓${wt.behind}`);
  if (wt.conflicted) parts.push("conflict");
  else if (wt.dirty) parts.push("edited");
  const said = [
    wt.target ? `lands on ${wt.target}` : null,
    wt.pending > 0 ? `${wt.pending} unlanded change${wt.pending === 1 ? "" : "s"}` : null,
    wt.behind > 0 ? `${wt.behind} commit${wt.behind === 1 ? "" : "s"} behind` : null,
    wt.dirty ? "uncommitted edits" : null,
    wt.conflicted ? "has a conflict" : null,
    wt.activity ? `agent ${wt.activity}` : null,
  ].filter(Boolean);
  return {
    text: parts.join(" "),
    title: `${wt.name}${wt.kind ? ` (${wt.kind})` : ""}: ${said.join(", ") || "nothing pending"}`,
    warn: !!wt.conflicted,
  };
}

/// A status as the app holds it: the dot, the trace URL, and each
/// worktree's badge by path (the project menu's child chips are keyed by
/// path).
export function statusView(status) {
  if (!status || status.error) return { root: status?.root ?? null, dot: null, trace: null, worktrees: new Map(), jj: null };
  const worktrees = new Map();
  for (const wt of status.worktrees ?? []) {
    if (wt.path && !wt.prunable) worktrees.set(wt.path.replace(/\/+$/, ""), worktreeBadge(wt));
  }
  return {
    root: status.root,
    dot: verifyDot(status),
    trace: /^https?:\/\//i.test(status.trace ?? "") ? status.trace : null,
    worktrees,
    jj: !!status.jj,
  };
}

/// root → statusView, for every repo read this launch (kitUi.js writes it;
/// anchors.js reads the worktree badges from it). The one piece of state
/// here, so the project menu needn't import the module that imports it.
const views = new Map();

/// Keep `view` (a statusView) as its repo's latest.
export function rememberView(view) {
  if (view?.root) views.set(view.root, view);
}

/// The kit badge for a worktree path, from whichever repo lists it, or null.
export function kitWorktreeBadge(path) {
  if (!path) return null;
  const p = String(path).replace(/\/+$/, "");
  for (const v of views.values()) {
    const b = v.worktrees.get(p);
    if (b) return b;
  }
  return null;
}

// --- "Use jj for this repo" -------------------------------------------------

/// The uistate key the banner's answers live under: { [root]: "dismissed" | "adopted" }.
export const ADOPT_KEY = "kitJjAsked";

/// Whether to offer jj for the open project: kit is active, the project is
/// local, kit says it is a plain git repo and this is its main checkout,
/// and the repo hasn't been asked before.
export function adoptOffer({ active, conn, path, status, asked }) {
  if (!active || conn || !path || !status || status.error) return null;
  if (status.jj) return null;
  const root = String(status.root ?? "").replace(/\/+$/, "");
  if (!root || root !== String(path).replace(/\/+$/, "")) return null;
  if (asked?.[root]) return null;
  return { root, text: `${status.name || "This repo"} is plain git. Use jj (Jujutsu) for it, through kit?` };
}

/// Why kit skipped an adopt, in words.
const SKIP_WHY = {
  "not-a-repo": "it isn't a git checkout",
  "no-jj": "jj isn't installed (brew install jj)",
  "mid-rebase": "a rebase is in progress; finish or abort it first",
  "mid-merge": "a merge is in progress; finish or abort it first",
};

/// `kit jj adopt --json`'s answer as a toast: { tone, text, remember }.
/// `remember`: stop offering for this repo (it is jj now, or can't be for a
/// reason only the person can fix).
export function adoptMessage(result) {
  if (!result) return { tone: "err", text: "kit jj adopt said nothing", remember: false };
  if (result.status === "adopted") return { tone: "ok", text: `Using jj now (${result.detail})`, remember: true };
  if (result.status === "already") return { tone: "ok", text: `Already on jj (${result.detail})`, remember: true };
  const why = SKIP_WHY[result.reason] ?? result.detail ?? "kit skipped it";
  return {
    tone: "warn",
    text: `Not switched to jj: ${why}`,
    // A rebase or merge ends; offer again once it has.
    remember: result.reason === "not-a-repo",
  };
}

// --- polling ------------------------------------------------------------------

/// Gentle polling: events (focus, the git watcher) ask for a refresh; this
/// says how long to wait before running it. Bursts settle for `settle` ms,
/// and two runs are at least `floor` ms apart. Never a timer of its own.
export function pollDelay({ lastRun, now, settle = 1500, floor = 15000 }) {
  const since = lastRun == null ? Infinity : now - lastRun;
  return Math.max(settle, floor - since);
}
