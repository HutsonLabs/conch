"""Machine hygiene for agent work, imported by kit: the PreToolUse guard and the disk reaper.

  guard   PreToolUse(Bash, EnterWorktree, Write, Edit, MultiEdit, NotebookEdit): deny a build/test
          while the disk is low or too many builds run, git worktrees outside <repo>/.worktrees, a
          local `git clone` as a second checkout, deleting a branch whose work is nowhere else, and
          the main checkout moved off its integration branch. Writes stay in the repo: an edit, a
          redirect, tee, mkdir/touch, a cp/mv/ln/install/rsync destination, curl -o / wget -O or a
          mktemp outside it (bar /dev, ~/.claude, ~/.config/devkit, outside_ok) is denied with a
          pointer to <checkout>/.scratch/. The parent session (no agent_id) stays in the main
          checkout: no EnterWorktree, no `cd` into a worktree; worktree work belongs to a subagent
          with worktree isolation. With site_from_main, also the local site (dev server) run from a
          worktree. In a jj repo (a .jj in the checkout): git only reads (commit, add, reset, rebase,
          switch, push, ... are denied with their jj form), jj never opens an editor or TUI (describe/
          commit/split without -m, squash without -m/-u, -i, diffedit, resolve with a merge tool), and
          only kit moves the integration bookmark, pushes (`jj git push`), adds or forgets workspaces,
          or restores the op log; the main checkout's working copy stays on main. Otherwise it may rewrite (bin/rewrite.py): a no-op `cd <cwd>` prefix is dropped,
          and a run_in_background command is wrapped in `kit run` so it can't outlive its work.
  reap    every 10 minutes (launchd / cron, set up by `kit install`): free space (runner job dirs,
          temp trees test runners leak, capped caches, Docker), and at most hourly the repo pass:
          `kit prune` (merged, clean, idle worktrees) and gitignored build dirs left untouched.

Settings: ~/.config/devkit/hygiene.toml (every key optional, defaults in DEFAULTS).
Nothing here commits, pushes or autosaves: worktree work lands with `kit merge`, and the full
test suites run as [[check]] on main after it lands (kit verify).
"""
import fcntl
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import time
import tomllib
from pathlib import Path

DEFAULTS = {
    "roots": ["~/code"],          # where to look for repos (depth 3); repos a session opens are added
    "keep_days": 3,               # gitignored build dirs untouched this long are deleted
    "low_disk_gb": 60,            # below this free space, keep_days drops to 6 hours
    "crit_disk_gb": 20,           # below this, regenerable build output goes even if recent
    "build_min_free_gb": 40,      # guard denies build/test commands below this
    "max_heavy_builds": max(2, (os.cpu_count() or 4) // 3),  # guard denies a build/test while this many run
    "site_from_main": False,      # dev servers only from the main checkout (which always stays on main)
    "cache_caps": {},             # {"~/Library/Caches/foo": 15}: emptied once over GB
    "docker_build_cache_gb": 20,
    "runner_workdirs": ["~/.local/state/spacer/work", "~/spacer-runner*/work", "~/actions-runner*/_work"],
    "tmp_dirs": ["$TMPDIR", "/tmp"],  # where test runners leak temp trees
    "docker": True,               # cap BuildKit's cache and drop dangling images, hourly
    "outside_ok": [],             # paths outside the repo the guard lets agents write (besides /dev, ~/.claude, ~/.config/devkit)
}
EDIT_TOOLS = {"Write", "Edit", "MultiEdit", "NotebookEdit"}

# Gitignored dirs that are disposable build output.
ARTIFACTS = re.compile(r"(^|/)(target|build|dist|releases|release|debug|out|coverage|DerivedData|\.build|\.next"
                       r"|\.nuxt|\.turbo|\.parcel-cache|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.tox|\.gradle"
                       r"|test-results|playwright-report|htmlcov)$")

# Commands that compile or run a test suite: what fills the disk.
HEAVY_BODY = r"""(?x:
    cargo\s+(?:\+\S+\s+)?(?:build|b|test|t|nextest|check|c|clippy|bench|llvm-cov|xtask|tauri|doc|install)\b
  | xcodebuild\b | swift\s+(?:build|test)\b
  | (?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|build|e2e|check)\b
  | (?:bunx|npx|pnpx)\s+(?:vitest|playwright|jest)\b | vitest\b | playwright\s+test\b | jest\b
  | docker\s+(?:build|buildx\s+build|compose\s+(?:\S+\s+)*build)\b
  | go\s+(?:build|test)\b | gradlew?\s | mvnw?\s
  | \S*check\.sh\b)"""
HEAVY = re.compile(r"^" + HEAVY_BODY)                 # a command about to run (argv[0] is a basename)
HEAVY_ANY = re.compile(r"(?:^|[\s/])" + HEAVY_BODY)  # anywhere in a running process's args
# Running-process args that look heavy but are long-lived or editor-driven.
NOT_A_BUILD = re.compile(r"--message-format[= ]json|xcodebuild\s+-(?:runFirstLaunch|checkFirstLaunchStatus|version"
                         r"|showsdks|list)\b|\bcargo[- ]watch\b|--watch\b|\bvitest\s+watch\b"
                         r"|\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:dev|start|serve)\b|rust-analyzer")
# The local site: dev servers and static servers.
SITE = re.compile(r"""(?x)^(?:
    (?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:dev|start|serve|preview)(?::\S+)?(?:\s|$)
  | (?:bun|node|deno|tsx)\s+(?:\S+\s+)*?\S*serve\.[cm]?[jt]s(?:\s|$)
  | (?:(?:npx|bunx|pnpx|yarn)\s+)?(?:wrangler\s+(?:pages\s+)?dev|vite(?!\s+(?:build|optimize))(?:\s|$)
      |next\s+(?:dev|start)|astro\s+(?:dev|preview)|http-server|serve(?:\s|$)|live-server)
  | python3?\s+-m\s+http\.server | php\s+-S\b | (?:bin/)?rails\s+s(?:erver)?(?:\s|$)
  )""")
SHELLS = {"sh", "bash", "zsh", "fish", "dash"}
HEREDOC = re.compile(r"<<(-?)\s*(['\"]?)([\w.-]+)\2")
WRAPPERS = {"env", "time", "nice", "nohup", "caffeinate", "command", "exec", "sudo", "setsid"}


def home():
    return Path(os.environ.get("HOME") or Path.home())


def state():
    d = home() / ".local" / "state" / "devkit"
    d.mkdir(parents=True, exist_ok=True)
    return d


def config():
    cfg = dict(DEFAULTS)
    f = home() / ".config" / "devkit" / "hygiene.toml"
    if f.is_file():
        try:
            cfg.update(tomllib.loads(f.read_text()))
        except (tomllib.TOMLDecodeError, OSError) as e:
            print(f"kit: {f}: {e}; using defaults", file=sys.stderr)
    return cfg


def expand(p):
    p = str(p)
    if p == "~":
        return home()
    return home() / p[2:] if p.startswith("~/") else Path(p)


def free_gb(path):
    p = Path(path)
    while not p.exists():
        p = p.parent
    return shutil.disk_usage(p).free / 2**30


# ---------- guard ----------

def unquote(word):
    """A word as the shell reads it (quotes removed); the word itself if it doesn't parse."""
    try:
        return "".join(shlex.split(word))
    except ValueError:
        return word


def commands(text, here, depth=0, cds=None, punct=";&|()", posix=True):
    """(directory, argv) for each simple command: follows `cd`, peels VAR=x prefixes, wrappers
    (env, nohup, timeout N, ...) and `sh -c '...'`, so a build named inside an argument
    (a commit message, an echo) doesn't count. Each `cd`/`pushd` target is appended to cds.
    punct=";&|()<>" also splits unquoted redirects into their own tokens (`>`, `2`, `>&`); posix=False
    keeps quotes on the words (a quoted '>' stays an argument; unquote() reads them)."""
    out, ends = [], []
    for line in text.splitlines():
        if ends:  # inside a heredoc: its body is data, not commands
            if line.lstrip("\t") == ends[0][1] if ends[0][0] else line == ends[0][1]:
                ends.pop(0)
            continue
        ends = [(m.group(1) == "-", m.group(3)) for m in HEREDOC.finditer(line)]
        try:
            lex = shlex.shlex(line, posix=posix, punctuation_chars=punct)
            lex.whitespace_split = True
            toks = list(lex)
        except ValueError:
            continue
        segs, cur = [], []
        for t in toks:
            if t and all(ch in ";&|()" for ch in t):
                if cur:
                    segs.append(cur)
                cur = []
            else:
                cur.append(t)
        if cur:
            segs.append(cur)
        for seg in segs:
            while seg:
                if re.match(r"^\w+=", seg[0]):
                    seg = seg[1:]
                elif seg[0] in WRAPPERS or os.path.basename(seg[0]) == "timeout":
                    timed = os.path.basename(seg[0]) == "timeout"
                    seg = seg[1:]
                    while seg and seg[0].startswith("-"):
                        seg = seg[1:]
                    if timed:
                        seg = seg[1:]  # the duration
                else:
                    break
            if not seg:
                continue
            if seg[0] in ("cd", "pushd"):
                if len(seg) > 1:
                    here = os.path.normpath(os.path.join(here, os.path.expanduser(seg[1] if posix else unquote(seg[1]))))
                    if cds is not None:
                        cds.append(here)
                continue
            if os.path.basename(seg[0]) in ("bash", "sh", "zsh") and "-c" in seg[1:] and depth < 3:
                i = seg.index("-c")
                if i + 1 < len(seg):
                    out.extend(commands(seg[i + 1] if posix else unquote(seg[i + 1]), here, depth + 1, cds, punct, posix))
                continue
            out.append((here, [os.path.basename(seg[0])] + seg[1:]))
    return out


REDIRECT_OP = re.compile(r"^(?:&>>?|>>?\|?)$")  # writes to the next word; `>&` / `<&` duplicate an fd
FILE_ARGS = {"tee", "mkdir", "touch"}
DEST_LAST = {"cp", "mv", "ln", "install", "rsync"}
OUT_FLAGS = {"curl": ("-o", "--output"), "wget": ("-O", "--output-document", "-P", "--directory-prefix")}
OUTSIDE_VARS = ("$TMPDIR", "${TMPDIR}", "$CLAUDE_JOB_DIR", "${CLAUDE_JOB_DIR}")


def split_redirects(argv):
    """(argv without redirects, [redirect targets])."""
    args, targets, i = [], [], 0
    while i < len(argv):
        t = argv[i]
        if t and all(c in "<>&|" for c in t) and ("<" in t or ">" in t):
            if REDIRECT_OP.match(t) and i + 1 < len(argv):
                targets.append(argv[i + 1])
            if args and args[-1].isdigit():  # the fd number in `2>x`
                args.pop()
            i += 2
            continue
        args.append(t)
        i += 1
    return args, targets


def flag_value(args, names):
    """Values of `-o X`, `--output X` and `--output=X` style flags."""
    out = []
    for i, a in enumerate(args):
        for n in names:
            if a == n and i + 1 < len(args):
                out.append(args[i + 1])
            elif n.startswith("--") and a.startswith(n + "="):
                out.append(a[len(n) + 1:])
    return out


def write_targets(cmd, cwd):
    """(directory, path) for each place a Bash command writes a file: redirects, tee, mkdir/touch, the
    destination of cp/mv/ln/install/rsync, curl -o / wget -O, and mktemp (no -p: $TMPDIR)."""
    out = []
    for here, argv in commands(cmd, cwd, punct=";&|()<>", posix=False):
        args, targets = split_redirects(argv)
        args = [unquote(a) for a in args]
        out += [(here, unquote(t)) for t in targets]
        if not args:
            continue
        name, rest = args[0], args[1:]
        plain = [a for a in rest if not a.startswith("-")]
        if name in FILE_ARGS:
            if name == "mkdir":
                plain = [a for a in plain if a not in flag_value(rest, ("-m", "--mode"))]
            out += [(here, a) for a in plain]
        elif name in DEST_LAST:
            t = flag_value(rest, ("-t", "--target-directory"))
            out += [(here, a) for a in t] if t else ([(here, plain[-1])] if len(plain) >= 2 else [])
        elif name in OUT_FLAGS:
            out += [(here, a) for a in flag_value(rest, OUT_FLAGS[name])]
        elif name == "mktemp":
            d = flag_value(rest, ("-p", "--tmpdir"))
            out += [(here, a) for a in d] if d else [(here, "$TMPDIR")]
    return out


def outside_repo(path, here, repo, cfg):
    """The resolved path when writing it would land outside the repo (and the allowed places), else None."""
    if path.startswith(OUTSIDE_VARS):
        return path
    if not path or path == "-" or "$" in path or "`" in path:
        return None
    p = os.path.realpath(os.path.join(here, os.path.expanduser(path)))
    ok = [repo, "/dev", expand("~/.claude"), expand("~/.config/devkit"), *map(expand, cfg.get("outside_ok") or [])]
    if any(p == a or p.startswith(a.rstrip(os.sep) + os.sep) for a in (os.path.realpath(x) for x in ok)):
        return None
    return p


def scratch_dir(top):
    """<top>/.scratch, gitignored by its own .gitignore."""
    d = Path(top) / ".scratch"
    try:
        d.mkdir(exist_ok=True)
        if not (d / ".gitignore").exists():
            (d / ".gitignore").write_text("*\n")
    except OSError:
        pass
    return d


def writes_check(data, kit, cwd, cfg):
    """Deny a write (Edit/Write tools, or a Bash redirect, tee, cp, mktemp, ...) outside the repo."""
    top = kit.toplevel(cwd) if os.path.isdir(cwd) else None
    if not top:
        return None
    repo = os.path.realpath(kit.root_of(top))
    tin = data.get("tool_input") or {}
    if data.get("tool_name") in EDIT_TOOLS:
        cands = [(cwd, tin.get("file_path") or tin.get("notebook_path") or "")]
    else:
        cands = write_targets(tin.get("command") or "", cwd)
    for here, path in cands:
        bad = outside_repo(path, here, repo, cfg)
        if bad:
            return deny(f"Keep files in the repo: {bad} is outside {repo}. Put scratch files, logs and temp "
                        f"output in {scratch_dir(top)}/ (gitignored), not /tmp, $TMPDIR or $CLAUDE_JOB_DIR; "
                        f"`mktemp -p {top}/.scratch`. Other allowed places: ~/.claude, ~/.config/devkit, "
                        f"and outside_ok in ~/.config/devkit/hygiene.toml.")
    return None


def deny(msg):
    return {"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny",
                                   "permissionDecisionReason": msg}}


def running_builds(ps_out=None):
    """Top-level heavy commands running now (a build's own child builds don't count twice), not ours."""
    if ps_out is None:
        try:
            ps_out = subprocess.run(["ps", "-Ao", "pid=,ppid=,args="], capture_output=True, text=True,
                                    timeout=10).stdout
        except (OSError, subprocess.TimeoutExpired):
            return []
    procs = {}
    for line in ps_out.splitlines():
        parts = line.split(None, 2)
        if len(parts) == 3 and parts[0].isdigit() and parts[1].isdigit():
            procs[int(parts[0])] = (int(parts[1]), parts[2])
    mine, p = set(), os.getpid()
    while p in procs and p not in mine:  # this hook's ancestors: the session's shell, claude
        mine.add(p)
        p = procs[p][0]

    def heavy(pid):
        """The process itself is a build (cargo, bun test, vitest under node), not a shell or a grep
        whose arguments merely name one."""
        a = procs[pid][1]
        if pid in mine or NOT_A_BUILD.search(a):
            return False
        argv0, _, rest = a.partition(" ")
        name = os.path.basename(argv0)
        if name in SHELLS:
            return False
        if HEAVY.match(f"{name} {rest}"):
            return True
        return name in ("node", "bun", "deno") and bool(HEAVY_ANY.search(" ".join(rest.split()[:2])))

    roots = []
    for pid in procs:
        if not heavy(pid):
            continue
        q, seen, nested = procs[pid][0], set(), False
        while q in procs and q not in seen:
            seen.add(q)
            if heavy(q):
                nested = True
                break
            q = procs[q][0]
        if not nested:
            roots.append(pid)
    return [(pid, procs[pid][1]) for pid in roots]


def build_gate(cmds, cwd, cfg, kit_argv, ps_out=None, free=None):
    heavy = [" ".join(a) for _, a in cmds if HEAVY.match(" ".join(a))]
    if not heavy:
        return None
    need = float(cfg["build_min_free_gb"])
    free = free_gb(cwd) if free is None else free
    if free < need:
        subprocess.Popen([*kit_argv, "reap", "--disk"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                         stderr=subprocess.DEVNULL, start_new_session=True)
        return deny(f"Only {free:.0f} GB free; build/test commands need {need:.0f} GB on this machine. A cleanup "
                    f"(`kit reap --disk`) has started. Wait a few minutes (`sleep 300`) and retry; if space doesn't "
                    f"come back, stop and tell the user. Don't delete files outside this repo to make room.")
    if all(NOT_A_BUILD.search(c) for c in heavy):
        return None
    limit = int(cfg["max_heavy_builds"])
    runs = running_builds(ps_out)
    if len(runs) >= limit:
        show = "; ".join(f"{pid}: {a[:90]}" for pid, a in runs[:5])
        return deny(f"{len(runs)} build/test runs are already going on this machine (limit {limit}): {show}. "
                    f"Running more at once is what fills the disk. Wait for them (`sleep 120`) and retry, or run "
                    f"a narrower test.")
    return None


def git_args(argv, here):
    """(directory, subcommand, rest) for a git argv, following -C."""
    a, d = argv[1:], here
    while a and a[0].startswith("-"):
        if a[0] == "-C" and len(a) > 1:
            d = os.path.normpath(os.path.join(d, os.path.expanduser(a[1])))
            a = a[2:]
        elif a[0] in ("-c", "--git-dir", "--work-tree"):
            a = a[2:]
        else:
            a = a[1:]
    return d, (a[0] if a else None), a[1:]


def subagent_hint(root, target):
    return (f"Stay in the main checkout ({root}) on {target}. Work that needs a worktree goes to a subagent "
            f"with worktree isolation (Agent tool, isolation: \"worktree\"); it commits and lands it with "
            f"`kit merge`.")


def parent_hop(data, kit, cwd, cds):
    """The parent session (hook input without agent_id) never moves into a worktree."""
    if data.get("agent_id"):
        return None
    start = kit.toplevel(cwd) if os.path.isdir(cwd) else None
    if data.get("tool_name") == "EnterWorktree":
        if not start:
            return None
        root = kit.root_of(start)
        return deny("Don't EnterWorktree from the main session. " + subagent_hint(root, kit.home_branch(root)))
    for t in cds:
        top = kit.toplevel(t) if os.path.isdir(t) else None
        if top and top != start and top != kit.root_of(top):
            return deny(f"Don't cd into the worktree {top}; the main session stays put. Inspect it with "
                        f"`git -C {top} ...` or absolute paths. "
                        + subagent_hint(kit.root_of(top), kit.home_branch(kit.root_of(top))))
    return None


def guard(data, kit, kit_argv, ps_out=None, free=None):
    """The hook's decision (a deny dict) or None."""
    cmd = (data.get("tool_input") or {}).get("command") or ""
    cwd = data.get("cwd") or os.getcwd()
    if data.get("tool_name") == "EnterWorktree":
        return parent_hop(data, kit, cwd, [])
    if data.get("tool_name") in EDIT_TOOLS:
        return writes_check(data, kit, cwd, config())
    if not cmd.strip():
        return None
    cfg = config()
    cds = []
    cmds = commands(cmd, cwd, cds=cds)
    d = (build_gate(cmds, cwd, cfg, kit_argv, ps_out, free) or parent_hop(data, kit, cwd, cds)
         or writes_check(data, kit, cwd, cfg))
    if d:
        return d
    for here, argv in cmds:
        line = " ".join(argv)
        if cfg["site_from_main"] and SITE.match(line) and os.path.isdir(here):
            top = kit.toplevel(here)
            if top:
                root = kit.root_of(top)
                target = kit.home_branch(root)
                if top != root:
                    return deny(f"The local site runs only from the main checkout ({root}) on {target}, never "
                                f"from a worktree ({top}). Land this work (`kit merge`), then run it there: "
                                f"cd {root} && {line}")
                cur = kit.git(root, "branch", "--show-current", check=False) or "(detached)"
                if cur != target:
                    return deny(f"The local site runs only from {target}; the main checkout {root} is on {cur}. "
                                f"Move that work to a worktree and land it, then `git -C {root} switch {target}`.")
        if argv[0] == "gh" and argv[1:3] == ["pr", "checkout"]:
            top = kit.toplevel(here) if os.path.isdir(here) else None
            if top and top == kit.root_of(top):
                return deny(f"Don't check out a PR in the main checkout. " + subagent_hint(top, kit.home_branch(top))
                            + f" Its worktree: git -C {top} worktree add .worktrees/<name> <branch>")
        if argv[0] == "jj":
            r = jj_check(kit, here, argv, data)
            if r:
                return r
            continue
        if argv[0] != "git":
            continue
        d, sub, rest = git_args(argv, here)
        if not sub or not os.path.isdir(d):
            continue
        ws = jj_workspace(d)
        if ws:
            r = jj_git_check(ws[1], sub, rest)
            if r:
                return r
        top = kit.toplevel(d)
        if not top:
            if sub == "clone":
                r = clone_check(rest, d)
                if r:
                    return r
            continue
        root = kit.root_of(top)
        if sub == "worktree" and rest[:1] == ["add"]:
            path = worktree_add_path(rest[1:])
            if path:
                p = os.path.realpath(os.path.join(d, os.path.expanduser(path)))
                want = os.path.realpath(root / ".worktrees") + os.sep
                if not p.startswith(want):
                    return deny(f"Worktrees live inside the repo at {root}/.worktrees/<name> (got {p}). Use "
                                f"a subagent with worktree isolation, or: git -C {root} worktree add .worktrees/<name> -b worktree-<name>")
        elif sub == "branch" and any(x in ("-D", "--delete", "-d") or re.fullmatch(r"-[a-zA-Z]*D[a-zA-Z]*", x)
                                     for x in rest):
            target = kit.integration(root)
            for b in [x for x in rest if not x.startswith("-")]:
                if not kit.rev(root, f"refs/heads/{b}") or kit.integrated(root, b, target):
                    continue
                if kit.git(root, "rev-list", "-n1", f"refs/heads/{b}", "--not", "--remotes", target,
                           check=False):
                    return deny(f"Branch {b} has commits that are in neither {target} nor any remote. Land it "
                                f"(`kit merge {b}`) or push it before deleting it; if it really is throwaway, tell "
                                f"the user and let them delete it.")
        elif sub in ("commit", "push") and kit.flow(root) == "epic":
            r = epic_check(kit, root, top, sub, rest)
            if r:
                return r
        elif sub in ("switch", "checkout") and top == root:
            r = switch_check(kit, root, sub, rest)
            if r:
                return r
        elif sub == "clone":
            r = clone_check(rest, d)
            if r:
                return r
    return None


# ---------- jj repos ----------
# A repo is jj-adopted when its main checkout has a .jj directory (`kit jj adopt`); its agent worktrees
# are jj workspaces (.worktrees/<name>/.jj, colocated: also a git worktree). There git only reads, and
# jj runs without an editor or TUI (an agent session would hang on one).

def jj_workspace(path):
    """(workspace, repo root) when path is inside a jj workspace (the nearest checkout on the way up
    has a .jj directory), else None. An old git worktree (a .git, no .jj) is plain git. Filesystem
    only: this runs before every command."""
    p = os.path.abspath(path)
    while True:
        jj = os.path.join(p, ".jj")
        if os.path.isdir(jj):
            repo = os.path.join(jj, "repo")
            if os.path.isfile(repo):  # a secondary workspace: .jj/repo names the main one's .jj/repo
                try:
                    with open(repo) as f:
                        target = f.read().strip()
                except OSError:
                    return None
                return Path(p), Path(os.path.dirname(os.path.dirname(os.path.realpath(os.path.join(jj, target)))))
            return Path(p), Path(p)
        if os.path.exists(os.path.join(p, ".git")):
            return None
        up = os.path.dirname(p)
        if up == p:
            return None
        p = up


JJ_GLOBAL_VALUES = {"-R", "--repository", "--at-operation", "--at-op", "--color", "--config", "--config-file",
                    "--config-toml"}
JJ_GROUPS = {"bookmark", "operation", "workspace", "git", "config", "sparse", "file", "tag", "util"}
JJ_ALIASES = {"desc": "describe", "ci": "commit", "b": "bookmark", "st": "status", "op": "operation",
              "evolution-log": "evolog"}
JJ_BOOKMARK_ALIASES = {"a": "advance", "c": "create", "d": "delete", "f": "forget", "l": "list", "m": "move",
                       "r": "rename", "s": "set", "t": "track"}
# Flags that take a value, so the word after them isn't a path or revision.
JJ_VALUES = {"-m", "--message", "-r", "--revision", "--revisions", "-f", "--from", "-t", "--to", "--into", "-o",
             "--onto", "-d", "--destination", "-A", "--insert-after", "-B", "--insert-before", "-b", "--branch",
             "--source", "--tool", "-T", "--template", "--remote", "-c", "--change", "--named", "--what", "--name",
             "--sparse-patterns", "--author", "--author-timestamp", "--context", "--limit"}


def jj_args(argv, here):
    """(directory, [subcommand words], rest) for a jj argv: global flags (-R, --config, ...) anywhere are
    dropped, -R/--repository moves the directory, aliases are expanded."""
    d, words, i, a = here, [], 0, argv[1:]
    while i < len(a):
        x = a[i]
        name = x.split("=", 1)[0]
        if name in JJ_GLOBAL_VALUES:
            val = x.split("=", 1)[1] if "=" in x else (a[i + 1] if i + 1 < len(a) else "")
            if name in ("-R", "--repository") and val:
                d = os.path.normpath(os.path.join(d, os.path.expanduser(val)))
            i += 1 if "=" in x else 2
            continue
        if x.startswith("-R") and len(x) > 2:
            d = os.path.normpath(os.path.join(d, os.path.expanduser(x[2:])))
        else:
            words.append(x)
        i += 1
    sub, rest = [], []
    for x in words:
        if len(sub) < (2 if sub and sub[0] in JJ_GROUPS else 1) and not x.startswith("-"):
            x = JJ_ALIASES.get(x, x) if not sub else (JJ_BOOKMARK_ALIASES.get(x, x) if sub[0] == "bookmark" else x)
            sub.append(x)
        else:
            rest.append(x)
    return d, sub, rest


def has_flag(rest, *names):
    """Any of the flags, as `--name`, `--name=X`, `-x` or `-xVALUE` (short ones that take a value)."""
    for x in rest:
        if x == "--":
            return False
        for n in names:
            if x == n or (n.startswith("--") and x.startswith(n + "=")) \
                    or (len(n) == 2 and not x.startswith("--") and x.startswith(n) and len(x) > 2 and n in JJ_VALUES):
                return True
    return False


def positionals(rest):
    out, i = [], 0
    while i < len(rest):
        x = rest[i]
        if x == "--":
            return out + rest[i + 1:]
        if x.startswith("-") and len(x) > 1:
            i += 2 if x in JJ_VALUES else 1
            continue
        out.append(x)
        i += 1
    return out


def jj_interactive(sub, rest):
    """Why this jj command would open an editor or a TUI, with its non-interactive form; else None."""
    s = sub[0] if sub else None
    msg = has_flag(rest, "-m", "--message")
    interactive = has_flag(rest, "-i", "--interactive", "--tool")
    if has_flag(rest, "--editor"):
        return "`--editor` opens an editor; pass the description with `-m \"what changed\"`."
    if s == "describe" and not (msg or has_flag(rest, "--stdin")):
        return "`jj describe` without -m opens an editor. Use `jj describe -m \"what changed\"` (add a REV to describe another change)."
    if s == "commit":
        if interactive:
            return ("`jj commit -i` opens a diff editor. Name the paths instead: `jj commit -m MSG PATHS...` (or "
                    "`jj split -m MSG PATHS...`).")
        if not msg:
            return "`jj commit` without -m opens an editor. Use `jj commit -m \"what changed\"`."
    if s == "squash":
        if interactive:
            return "`jj squash -i` opens a diff editor. Name the paths instead: `jj squash -u PATHS...`."
        if not (msg or has_flag(rest, "-u", "--use-destination-message")):
            return ("`jj squash` opens an editor when both changes have descriptions. Pass `-u` to keep the "
                    "destination's description (what you want when folding in a fix or a conflict resolution) "
                    "or `-m MSG` to replace it: `jj squash -u`.")
    if s == "split" and (interactive or not msg or not positionals(rest)):
        return ("`jj split` without -m and paths opens an editor or a diff editor. Use `jj split -m MSG PATHS...`: "
                "the named paths become a change described MSG; the rest stay in the original change.")
    if s in ("restore", "absorb") and interactive:
        return f"`jj {s} -i` opens a diff editor. Name the paths instead: `jj {s} PATHS...`."
    if s == "diffedit":
        return ("`jj diffedit` opens a diff editor. Edit the files in a change on top and fold them in "
                "(`jj new REV`, edit, `jj squash -u`), or take files from elsewhere with `jj restore --from REV PATHS`.")
    if s == "resolve" and not has_flag(rest, "-l", "--list"):
        tools = flag_value(rest, ("--tool",))
        if not tools or not all(t in (":ours", ":theirs") or t.startswith("kit-") for t in tools):
            return ("`jj resolve` opens a merge tool. Edit the conflict markers in the files yourself, then "
                    "`jj squash -u` into the conflicted change; or take one side with `jj resolve --tool :ours PATHS` "
                    "(:theirs for the other); `jj resolve --list` lists them.")
    if s == "arrange":
        return "`jj arrange` is a TUI. Move changes with `jj rebase -r REV -A AFTER` (or -B BEFORE, -o ONTO)."
    if sub[:2] == ["sparse", "edit"]:
        return "`jj sparse edit` opens an editor. Use `jj sparse set --add PATH` / `--remove PATH`."
    if sub[:2] == ["config", "edit"]:
        return "`jj config edit` opens an editor. Use `jj config set --repo NAME VALUE` (or --user)."
    return None


def jj_check(kit, here, argv, data):
    """jj in a jj repo: nothing interactive, the integration bookmark moves only by `kit merge`, pushes go
    through `kit push`, workspaces come from kit, and the main checkout's working copy stays on main."""
    d, sub, rest = jj_args(argv, here)
    why = jj_interactive(sub, rest)
    if why:
        return deny(why + " Interactive jj commands hang an agent session; see the jj skill.")
    if has_flag(rest, "--ignore-immutable"):
        return deny("Don't rewrite immutable changes (main and what's pushed). Fix forward in a new change: `jj new`.")
    s = sub[0] if sub else None
    if sub[:2] == ["git", "push"]:
        return deny("Don't push with jj. `kit push` pushes the integration branch once work has landed "
                    "(`kit merge`).")
    if sub[:2] == ["git", "colocation"] and positionals(rest)[:1] != ["status"]:
        return deny("Leave colocation alone: devkit repos keep .git next to .jj (`kit jj adopt`), and kit and "
                    "every git tool rely on it.")
    ws = jj_workspace(d) if os.path.isdir(d) else None
    if sub[:2] == ["workspace", "add"]:
        return deny("Don't add jj workspaces yourself. Work that needs one goes to a subagent with worktree "
                    "isolation (Agent tool, isolation: \"worktree\"); kit makes it a jj workspace under "
                    ".worktrees/<name> and `kit merge` lands it.")
    if sub[:2] in (["workspace", "forget"], ["workspace", "remove"], ["workspace", "rename"]):
        return deny("Leave workspaces to kit: `kit merge` lands and removes yours, `kit tidy` cleans up the rest. "
                    "Other agents' workspaces are their live work.")
    if s == "operation" and sub[1:2] and sub[1] in ("restore", "revert", "abandon"):
        return deny(f"`jj op {sub[1]}` acts on the whole repo, other agents' workspaces included. Undo your own "
                    f"last operation with `jj undo` (repeat to go further back).")
    if s in ("undo", "redo") and has_flag(rest, "--allow-cross-workspace"):
        return deny(f"Don't {s} another workspace's operation; that is another agent's work. `jj {s}` alone "
                    f"acts on your own.")
    if not ws:
        return None
    work, root = ws
    if s == "bookmark" and sub[1:2] and sub[1] in ("set", "move", "create", "delete", "rename", "forget", "advance"):
        names = positionals(rest)
        keep = {kit.integration(root), kit.home_branch(root)}
        hit = [n for n in names if any(fnmatch_name(n, k) for k in keep)]
        if hit or (sub[1] in ("move", "advance") and not names):
            b = " / ".join(sorted(keep))
            return deny(f"{b} moves only by `kit merge` (it rebases your changes onto it, resolves what it can and "
                        f"moves the bookmark). Don't set, move or delete it yourself; name other bookmarks explicitly.")
    if work == root and s in ("new", "edit", "next", "prev"):
        home = kit.home_branch(root)
        revs = positionals(rest) + flag_value(rest, ("-r", "-o", "--revision", "--onto"))
        if s == "new" and (has_flag(rest, "--no-edit") or all(r in (home, "trunk()", "@") for r in revs)):
            return None
        return deny(f"The main checkout ({root}) stays on {home}: its working copy is a change on top of {home}. "
                    f"`jj new {home}` puts it back. Work on other changes goes to a subagent with worktree "
                    f"isolation (Agent tool, isolation: \"worktree\"); it lands with `kit merge`.")
    return None


def fnmatch_name(pattern, name):
    """A bookmark-name argument (a glob by default, or exact:/glob:/substring:/regex:) matches name."""
    import fnmatch
    kind, _, pat = pattern.partition(":") if re.match(r"^(exact|glob|substring|regex)(-i)?:", pattern) else ("glob", "", pattern)
    kind = kind.removesuffix("-i")
    if kind == "exact":
        return pat == name
    if kind == "substring":
        return pat in name
    if kind == "regex":
        try:
            return re.search(pat, name) is not None
        except re.error:
            return True
    return fnmatch.fnmatchcase(name, pat)


JJ_GIT_ADVICE = {
    "commit": "describe your change with `jj describe -m MSG` (or `jj commit -m MSG` to describe it and start the next)",
    "add": "there's nothing to stage: jj records every file in the working copy",
    "rm": "there's nothing to stage: delete with plain `rm`; jj records it",
    "mv": "there's nothing to stage: rename with plain `mv`; jj records it",
    "restore": "`jj restore PATHS` (from the parent; `--from REV` for another change)",
    "reset": "`jj restore` drops edits, `jj abandon REV` drops a change, `jj undo` undoes the last jj operation",
    "rebase": "`jj rebase -s|-b|-r REV -o DEST`",
    "merge": "`jj new A B` makes a merge change; landing in the integration branch is `kit merge`",
    "cherry-pick": "`jj duplicate REV -B @`",
    "revert": "`jj revert -r REV -B @`",
    "stash": "`jj new` (your edits are already a change, @; come back with `jj edit REV`)",
    "switch": "`jj new REV` starts a change on top of REV; `jj edit REV` edits REV itself",
    "am": "`jj new`, then `git apply PATCH` (plain apply only writes files) and `jj describe -m MSG`",
    "pull": "`jj git fetch`, then `jj rebase -b @ -o 'trunk()'`",
    "push": "`kit push` (after `kit merge` lands the work)",
    "clean": "delete files with plain `rm` (jj tracks new files: git clean can delete your work)",
    "update-ref": "`jj bookmark ...`; the integration bookmark moves only by `kit merge`",
    "filter-branch": "`jj` rewrites changes directly (`jj describe`, `jj squash`, `jj rebase`); main is immutable",
    "filter-repo": "`jj` rewrites changes directly (`jj describe`, `jj squash`, `jj rebase`); main is immutable",
    "mergetool": "edit the conflict markers in the files, then `jj squash -u` into the conflicted change",
}
GIT_BRANCH_READ = {"-l", "--list", "-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose", "--show-current",
                   "--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--format", "--sort",
                   "--color", "--no-color", "--column", "--no-column", "-i", "--ignore-case", "--abbrev", "--no-abbrev"}


def jj_git_check(root, sub, rest):
    """A git command that writes history, refs, the index or the working copy, in a jj workspace."""
    why = JJ_GIT_ADVICE.get(sub)
    if sub == "checkout":
        pos = [x for x in rest if not x.startswith("-")]
        why = JJ_GIT_ADVICE["restore" if "--" in rest or (pos and len(pos) > 1) else "switch"]
    elif sub == "stash" and rest[:1] in (["list"], ["show"]):
        why = None
    elif sub == "branch":
        writes = [x for x in rest if x.startswith("-") and x.split("=")[0] not in GIT_BRANCH_READ]
        listing = any(x in ("-l", "--list") for x in rest)
        named = [x for x in rest if not x.startswith("-")] and not listing and not any(
            x.split("=")[0] in ("--contains", "--no-contains", "--merged", "--no-merged", "--points-at") for x in rest)
        if writes or named:
            why = ("`jj bookmark create|set|delete|rename NAME` (you rarely need one: changes have ids, and "
                   "`kit merge` lands them)")
    elif sub == "worktree" and rest[:1] and rest[0] not in ("list",):
        why = ("agent workspaces are jj workspaces kit makes: a subagent with worktree isolation (Agent tool, "
               "isolation: \"worktree\"); `kit merge` lands and removes it, `kit tidy` cleans up")
    elif sub == "symbolic-ref" and (len([x for x in rest if not x.startswith("-")]) > 1 or "-d" in rest
                                    or "--delete" in rest):
        why = JJ_GIT_ADVICE["update-ref"]
    if not why:
        return None
    return deny(f"{root.name} is a jj repo: git only reads here (status, diff, log, show, blame, fetch). "
                f"Instead of `git {sub}`: {why}. See the jj skill.")


def commit_message(rest):
    """The message of `git commit -m MSG` / `--message=MSG` (first -m), or None."""
    for i, x in enumerate(rest):
        if x in ("-m", "--message") and i + 1 < len(rest):
            return rest[i + 1]
        if x.startswith("--message="):
            return x.split("=", 1)[1]
        if x.startswith("-m") and len(x) > 2 and not x.startswith("--"):
            return x[2:]
    return None


def epic_check(kit, root, top, sub, rest):
    """The epic flow: main moves only by PR, and each commit on an epic names its Jira child issue."""
    home = kit.home_branch(root)
    branch = kit.git(top, "branch", "--show-current", check=False)
    start = "`kit epic start KEY` (an existing Jira epic) or `kit epic start --new \"Summary\"`"
    if sub == "push":
        pos = [x for x in rest if not x.startswith("-")]
        refs = pos[1:]
        dests = [r.split(":")[-1].removeprefix("+").removeprefix("refs/heads/") for r in refs]
        if home in dests or (not refs and branch == home):
            return deny(f"{root.name}'s {home} moves only by pull request; nothing is pushed to it. Land work on "
                        f"the active epic and `kit push` (it pushes the epic's branch and opens its draft PR); "
                        f"no epic yet: {start}.")
        return None
    if branch == home:
        return deny(f"Don't commit on {home} in {root.name}: it moves only by pull request. Work goes on an "
                    f"epic's branch: {start}; then hand the work to a subagent with worktree isolation (it "
                    f"lands on the epic with `kit merge`).")
    epic = kit.active_epic(root)
    msg = commit_message(rest)
    if epic and branch == epic and msg is not None:
        m = kit.EPIC_KEY.match(msg.strip().lstrip("["))
        if not m or m.group(0) == epic:
            return deny(f"Commits on {epic} start with the key of their Jira child issue of {epic} "
                        f"(\"QF-124: what changed\"). `kit epic task \"Summary\"` files one and prints its key.")
    return None


def worktree_add_path(args):
    i = 0
    while i < len(args):
        x = args[i]
        if x == "--":
            return args[i + 1] if i + 1 < len(args) else None
        if x in ("-b", "-B", "--reason", "--orphan"):
            i += 2
            continue
        if x.startswith("-"):
            i += 1
            continue
        return x
    return None


def clone_check(rest, d):
    pos = [x for x in rest if not x.startswith("-")]
    if pos:
        src = pos[0]
        if src.startswith("file://") or os.path.isdir(os.path.join(d, os.path.expanduser(src), ".git")):
            return deny("Don't clone a local repo to get a second checkout; use a worktree at "
                        "<repo>/.worktrees/<name> (a subagent with worktree isolation) instead.")
    return None


def switch_check(kit, root, sub, rest):
    """The main checkout stays on its home branch (the integration branch; main in the epic flow):
    feature work goes in worktrees."""
    target = kit.home_branch(root)
    hint = (f"The main checkout ({root}) stays on {target}. Hand work that needs a branch to a subagent with "
            f"worktree isolation (Agent tool, isolation: \"worktree\"); it lands it with `kit merge`.")
    if sub == "checkout" and "--" in rest:
        return None  # restoring paths
    create = {"-b", "-B", "-c", "-C", "--orphan", "--create", "--force-create", "--detach"}
    if any(x.split("=")[0] in create for x in rest) or (sub == "switch" and "-d" in rest):
        return deny(hint)
    pos = [x for x in rest if not x.startswith("-") or x == "-"]
    if not pos or (sub == "checkout" and len(pos) > 1):
        return None
    t = pos[0]
    if t == "-":
        t = kit.git(root, "rev-parse", "--abbrev-ref", "@{-1}", check=False) or "-"
    if t == target:
        return None
    if sub == "checkout" and not kit.rev(root, f"refs/heads/{t}") and (root / t).exists():
        return None  # git checkout <file>
    if sub == "switch" or kit.rev(root, t) or kit.rev(root, f"refs/remotes/origin/{t}"):
        return deny(hint)
    return None


# ---------- reap ----------

class Reaper:
    def __init__(self, kit, dry_run=False, log=None):
        self.kit, self.dry, self.cfg = kit, dry_run, config()
        self.logf = log or (state() / "reap.log")
        self._cwds = None

    def log(self, msg):
        line = f"{time.strftime('%F %T')} {'DRY ' if self.dry else ''}{msg}"
        if self.dry:
            print(line)
        with open(self.logf, "a") as f:
            f.write(line + "\n")

    def cwds(self):
        if self._cwds is None:
            self._cwds = [os.path.realpath(c) for (_, _, _, c) in self.kit.process_table().values() if c]
        return self._cwds

    def in_use(self, path):
        p = os.path.realpath(path)
        return any(c == p or c.startswith(p + os.sep) for c in self.cwds())

    def remove(self, path, why):
        self.log(f"{why}: removing {du(path)} {path}")
        if not self.dry:
            shutil.rmtree(path, ignore_errors=True)

    def repos(self):
        found = set()
        for r in self.cfg["roots"]:
            base = expand(r)
            if not base.is_dir():
                continue
            for dirpath, dirnames, _ in os.walk(base):
                depth = len(Path(dirpath).relative_to(base).parts)
                if ".git" in dirnames and Path(dirpath, ".git").is_dir():
                    found.add(Path(dirpath))
                dirnames[:] = [] if depth >= 2 else [
                    n for n in dirnames if not n.startswith(".") and n not in ("node_modules", "Library", "target")]
        reg = state() / "repos"
        for f in reg.glob("*") if reg.is_dir() else []:
            p = Path(f.read_text().strip())
            if (p / ".git").is_dir():
                found.add(p)
            else:
                f.unlink(missing_ok=True)
        return sorted(found)

    def prune_artifacts(self, checkout, keep_days):
        out = self.kit.git(checkout, "ls-files", "-z", "--others", "--ignored", "--exclude-standard",
                           "--directory", check=False) or ""
        mins = max(1, int(keep_days * 1440))
        for rel in (p.rstrip("/") for p in out.split("\0") if p.endswith("/")):
            if "node_modules" in rel.split("/") or not ARTIFACTS.search(rel):
                continue
            d = Path(checkout) / rel
            if d.is_symlink() or not d.is_dir() or self.in_use(d) or touched_within(d, mins):
                continue
            self.remove(d, f"build dir idle {keep_days:g}d")

    def repo_pass(self, root, keep_days):
        try:
            for branch, path, reason in self.kit.prune(root, dry_run=self.dry, cwd="/"):
                self.log(f"{'would remove' if self.dry else 'removed'} worktree {path} ({branch}, {reason})")
        except Exception as e:  # one broken repo mustn't stop the rest
            self.log(f"{root}: prune: {e!r:.300}")
        for w in self.kit.worktrees(root):
            if w["path"].is_dir():
                self.prune_artifacts(w["path"], keep_days)

    def disk_pass(self):
        cfg = self.cfg
        for pattern in cfg["runner_workdirs"]:  # runner job dirs: gone 30 min after the job stops writing
            for w in expand_glob(pattern):
                for d in w.iterdir() if w.is_dir() else []:
                    if not d.is_dir() or d.name in ("_tool", "_actions") or self.in_use(d) or touched_within(d, 30):
                        continue
                    self.remove(d, "runner job dir")
        uid = os.getuid()
        for t in {os.path.expandvars(t) for t in cfg["tmp_dirs"]} - {"$TMPDIR", ""}:
            t = expand(t)
            for d in t.iterdir() if t.is_dir() else []:
                try:
                    st = d.lstat()
                except OSError:
                    continue
                if st.st_uid != uid or d.is_symlink():
                    continue
                age = time.time() - st.st_mtime
                if re.match(r"(cargo-install|rustc|XcodeDistPipeline\.|playwright|tmp\.|spaced-)", d.name) \
                        and age > 2 * 86400 and not self.in_use(d):
                    if d.is_dir():
                        self.remove(d, "temp tree")
                elif d.is_dir() and re.fullmatch(r"[A-Za-z0-9_-]{21}", d.name) and age > 6 * 3600 \
                        and [c.name for c in d.iterdir()] == ["client"]:
                    self.remove(d, "vitest module cache")
        for dirname, cap in (cfg["cache_caps"] or {}).items():
            d = expand(dirname)
            if not d.is_dir() or self.in_use(d) or touched_within(d, 30):
                continue
            size = du_bytes(d)
            if size > cap * 2**30:
                self.log(f"cache {d} is {size / 2**30:.1f}G (cap {cap}G): emptying")
                for c in d.iterdir():
                    if not self.dry:
                        shutil.rmtree(c, ignore_errors=True) if c.is_dir() and not c.is_symlink() else c.unlink()
        self.docker()

    def docker(self):
        if not self.cfg["docker"] or not shutil.which("docker"):
            return
        stamp = state() / "last-docker"
        free = free_gb(home())
        if stamp.exists() and time.time() - stamp.stat().st_mtime < 3300 and free >= self.cfg["low_disk_gb"]:
            return
        try:
            if subprocess.run(["docker", "info"], capture_output=True, timeout=10).returncode:
                return
        except (OSError, subprocess.TimeoutExpired):
            return
        stamp.touch()
        crit = free < self.cfg["crit_disk_gb"]
        cap = self.cfg["docker_build_cache_gb"]
        targets = [[]]
        ps = subprocess.run(["docker", "ps", "--format", "{{.Names}} {{.Image}}"], capture_output=True, text=True)
        targets += [["docker", "exec", n.split()[0]] for n in ps.stdout.splitlines() if "/spacer:" in n]
        for prefix in targets:
            c = cap if not prefix else 5
            helptext = subprocess.run([*prefix, "docker", "builder", "prune", "--help"], capture_output=True,
                                      text=True).stdout
            flag = "--max-used-space" if "--max-used-space" in helptext else "--keep-storage"
            # Docker 28+: --keep-storage means space to always keep; --max-used-space is the cap.
            runs = [["builder", "prune", "-f", "--filter", "until=168h"],
                    ["builder", "prune", "-af"] if crit else ["builder", "prune", "-f", flag, f"{c}gb"],
                    ["image", "prune", "-f"] if not prefix else ["image", "prune", "-af", "--filter", "until=168h"]]
            for r in runs:
                self.log(f"docker {' '.join(prefix[2:3])} {' '.join(r)}".replace("  ", " "))
                if not self.dry:
                    try:
                        subprocess.run([*prefix, "docker", *r], capture_output=True, timeout=600)
                    except subprocess.TimeoutExpired:
                        pass

    def emergency(self, repos):
        """Critical space: coverage and cross-compile targets, plus idle worktrees' build dirs, unless just written."""
        for root in repos:
            for w in self.kit.worktrees(root):
                t = w["path"] / "target"
                if t.is_dir() and not t.is_symlink():
                    for d in [t / "llvm-cov-target", *t.glob("*-*-*")]:
                        if d.is_dir() and not touched_within(d, 10):
                            self.remove(d, "critical disk")
                if w["path"] == root or self.in_use(w["path"]):
                    continue
                for rel in ("target", "node_modules/.cache", "build", "dist", ".next"):
                    d = w["path"] / rel
                    if d.is_dir() and not d.is_symlink() and not touched_within(d, 10):
                        self.remove(d, "critical disk, idle worktree")

    def run(self, disk_only=False, force=False):
        lock = open(state() / "reap.lock", "w")
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return "busy"
        cfg = self.cfg
        free = free_gb(home())
        stamp = state() / "last-reap"
        due = force or not stamp.exists() or time.time() - stamp.stat().st_mtime >= 3300 or free < cfg["low_disk_gb"]
        repos = self.repos()
        if due and not disk_only:
            keep = 0.25 if free < cfg["low_disk_gb"] else float(cfg["keep_days"])
            self.log(f"reap: {len(repos)} repos, {free:.0f}G free, build dirs idle {keep:g}d go")
            for r in repos:
                self.repo_pass(r, keep)
            if not self.dry:
                stamp.touch()
        self.disk_pass()
        if free_gb(home()) < cfg["crit_disk_gb"]:
            self.log(f"critical disk ({free_gb(home()):.0f}G free): deleting regenerable build output")
            self.emergency(repos)
        return "done"


def register(root):
    """Remembers a repo a session opened, so the reaper finds repos outside the roots. One file per repo."""
    import hashlib
    d = state() / "repos"
    d.mkdir(exist_ok=True)
    f = d / hashlib.sha1(str(root).encode()).hexdigest()[:16]
    if not f.exists():
        f.write_text(str(root) + "\n")


def touched_within(path, minutes):
    """Anything under path modified in the last `minutes` (find stops at the first hit)."""
    try:
        r = subprocess.run(["find", str(path), "-mmin", f"-{int(minutes)}", "-print", "-quit"],
                           capture_output=True, text=True, timeout=300)
        return bool(r.stdout.strip())
    except (OSError, subprocess.TimeoutExpired):
        return True  # can't tell: keep it


def du_bytes(path):
    r = subprocess.run(["du", "-sk", str(path)], capture_output=True, text=True)
    try:
        return int(r.stdout.split()[0]) * 1024
    except (IndexError, ValueError):
        return 0


def du(path):
    return f"{du_bytes(path) / 2**30:.1f}G"


def expand_glob(pattern):
    p = expand(pattern)
    if not any(ch in str(p) for ch in "*?["):
        return [p]
    anchor = Path(p.anchor)
    return sorted(anchor.glob(str(p.relative_to(anchor))))


# ---------- schedule: `kit reap` every 10 minutes ----------

LABEL = "com.hutsonlabs.devkit.reap"
CRON_TAG = "# devkit: kit reap"


def _launchctl(*args):
    return subprocess.run(["launchctl", *args], capture_output=True, text=True)


def launchd_domain():
    """gui/<uid> when there's an Aqua session to load into, else user/<uid>.

    Over SSH with nobody logged in at the console (an always-on Mac mini) gui/<uid> doesn't exist and
    bootstrap fails with 125 "Domain does not support specified action"; user/<uid> always does.
    """
    uid = os.getuid()
    return f"gui/{uid}" if _launchctl("print", f"gui/{uid}").returncode == 0 else f"user/{uid}"


def launchd_loaded(label):
    """The domain `label` is loaded in (gui first, then user), or None."""
    uid = os.getuid()
    for domain in (f"gui/{uid}", f"user/{uid}"):
        if _launchctl("print", f"{domain}/{label}").returncode == 0:
            return domain
    return None


def launchd_unload(label):
    uid = os.getuid()
    for domain in (f"gui/{uid}", f"user/{uid}"):
        _launchctl("bootout", f"{domain}/{label}")


BACKGROUND = "<key>LimitLoadToSessionType</key><string>Background</string>"


def _background_session(plist, on):
    """user/<uid> only takes agents limited to the Background session (the default is Aqua: bootstrap
    fails with 5). Background-only also keeps a later GUI login from loading a second copy."""
    plist = Path(plist)
    text = plist.read_text().replace(f"  {BACKGROUND}\n", "").replace(BACKGROUND, "")
    if on:
        text = text.replace("<dict>\n", f"<dict>\n  {BACKGROUND}\n", 1)
    plist.write_text(text)


def launchd_load(label, plist):
    """(Re)load a LaunchAgent: out of both domains, into launchd_domain(), falling back to user/<uid>
    (as a Background-session agent) when gui/<uid> refuses. Returns (domain, None) or (domain, error)."""
    launchd_unload(label)
    domain = launchd_domain()
    _background_session(plist, domain.startswith("user/"))
    r = _launchctl("bootstrap", domain, str(plist))
    if r.returncode and domain.startswith("gui/"):
        domain = f"user/{os.getuid()}"
        _background_session(plist, True)
        r = _launchctl("bootstrap", domain, str(plist))
    if r.returncode:
        return domain, (r.stderr or r.stdout).strip() or f"bootstrap {domain} exited {r.returncode}"
    return domain, None


def schedule(run, system, home_dir, dry=False):
    """launchd on macOS, cron elsewhere. Returns what it set up, or why not."""
    home_dir = Path(home_dir)
    log = home_dir / ".local" / "state" / "devkit" / "reap.log"
    log.parent.mkdir(parents=True, exist_ok=True)
    if system == "Darwin":
        plist = home_dir / "Library" / "LaunchAgents" / f"{LABEL}.plist"
        plist.parent.mkdir(parents=True, exist_ok=True)
        args = "".join(f"<string>{a}</string>" for a in [*run, "reap"])
        plist.write_text(f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>{LABEL}</string>
  <key>ProgramArguments</key><array>{args}</array>
  <key>StartInterval</key><integer>600</integer>
  <key>RunAtLoad</key><true/>
  <key>LowPriorityIO</key><true/>
  <key>Nice</key><integer>15</integer>
  <key>StandardOutPath</key><string>{log}</string>
  <key>StandardErrorPath</key><string>{log}</string>
</dict></plist>
""")
        if dry:
            return f"launchd {LABEL} (every 10 min)"
        domain, err = launchd_load(LABEL, plist)
        if err:
            return f"launchd: {err}"
        return f"launchd {domain}/{LABEL} (every 10 min)"
    if not shutil.which("crontab"):
        return "no crontab: kit reap isn't scheduled (install cron, rerun install.sh)"
    cur = subprocess.run(["crontab", "-l"], capture_output=True, text=True).stdout
    keep = [l for l in cur.splitlines() if CRON_TAG not in l]
    line = f"*/10 * * * * nice -n 15 {' '.join(shlex.quote(a) for a in run)} reap >>{shlex.quote(str(log))} 2>&1 {CRON_TAG}"
    if not dry:
        subprocess.run(["crontab", "-"], input="\n".join(keep + [line]) + "\n", text=True, check=True)
    return "cron (every 10 min)"


def unschedule(artifact):
    """Undoes schedule() as `kit uninstall` finds it in installed.json: {"kind": "launchd", "label",
    "plist"} is booted out of both domains and its plist removed; {"kind": "cron", "tag"} drops the
    crontab lines carrying the tag."""
    if artifact.get("kind") == "launchd":
        launchd_unload(artifact["label"])
        Path(artifact["plist"]).unlink(missing_ok=True)
    elif artifact.get("kind") == "cron" and shutil.which("crontab"):
        cur = subprocess.run(["crontab", "-l"], capture_output=True, text=True).stdout
        keep = [l for l in cur.splitlines() if artifact["tag"] not in l]
        if len(keep) != len(cur.splitlines()):
            subprocess.run(["crontab", "-"], input="".join(l + "\n" for l in keep), text=True, check=True)


def reap_main(kit, rest):
    dry = "--dry-run" in rest
    r = Reaper(kit, dry_run=dry)
    res = r.run(disk_only="--disk" in rest, force="--now" in rest or dry)
    if res == "busy":
        print("kit reap: another reap is running")
    return 0


def guard_hook(kit, data, kit_argv):
    d = guard(data, kit, kit_argv)
    if not d:
        import rewrite  # bin/rewrite.py: drop a no-op `cd <cwd>` prefix
        d = rewrite.rewrite(data)
    if d:
        print(json.dumps(d))
