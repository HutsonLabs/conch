#!/usr/bin/env python3
"""kit jj: jj (Jujutsu) as the working layer over git, in colocated repos.

    kit jj adopt [PATH...|--all] [--dry-run] [--json]   colocate jj in each repo (idempotent)
    kit jj status [PATH...|--all] [--json]              which repos are adopted, their workspaces

git stays the storage and wire format: `jj git init --colocate` keeps both in sync, so kit's git
push/fetch and every git tool keep working. A repo is adopted iff <root>/.jj is a directory. In an
adopted repo new agent worktrees are jj workspaces (`.worktrees/<name>`, a .jj dir and a .git file:
also a real git worktree, HEAD detached at @-); worktrees made before adoption stay git branches and
land through kit's git path until they are gone (mixed mode, dispatched per worktree).

adopt refuses a repo mid-rebase or mid-merge; it sets trunk() to the integration branch, tracks it
on origin, and keeps .worktrees/ out of jj's snapshots (.git/info/exclude); nothing is written into
the tree. Exit 0: every repo adopted (or already); 1: one or more skipped; 2: usage. A skip prints
`kit jj adopt: <repo>: <slug>: <detail>` on stderr, slug one of mid-rebase, mid-merge, submodules,
not-a-repo, no-jj; --json prints one object per repo on stdout:
{"repo", "status": adopted|already|skipped (status: adopted|not-adopted), "reason": slug|null, "detail"}.

Submodules: gitlinks survive describe, rebase, squash, bookmark moves and git push (tested), but jj
ignores submodule working copies: a workspace starts with them empty (`git submodule update --init`
works there) and a gitlink bump is recorded with git, not jj.
"""
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
SLUGS = ("mid-rebase", "mid-merge", "submodules", "not-a-repo", "no-jj")
# kit's merge drivers as jj merge tools: name -> `kit merge-driver` kind
TOOLS = {"kit-union-sorted": "jj-union-sorted", "kit-regen": "jj-regen"}
EXCLUDES = ("/.worktrees/", "/.claude/worktrees/")  # jj must never snapshot other checkouts


def binary():
    """jj on PATH, else where installers put it (hooks get a thin PATH). $KIT_JJ overrides ("" = none)."""
    if "KIT_JJ" in os.environ:
        return os.environ["KIT_JJ"] or None
    found = shutil.which("jj")
    if found:
        return found
    for p in ("/opt/homebrew/bin/jj", "/usr/local/bin/jj", "/home/linuxbrew/.linuxbrew/bin/jj",
              str(Path.home() / ".cargo/bin/jj"), str(Path.home() / ".local/bin/jj")):
        if os.access(p, os.X_OK):
            return p
    return None


def is_adopted(root):
    return (Path(root) / ".jj").is_dir()


def is_workspace(path):
    """A secondary jj workspace (an agent worktree), not the main checkout (the default workspace,
    whose .git is a directory)."""
    p = Path(path)
    return (p / ".jj").is_dir() and (p / ".git").is_file()


def run(cwd, *args, snapshot=True, config=()):
    """jj with the full CompletedProcess. snapshot=False (--ignore-working-copy) for read-only queries
    from hooks: cheap, and it never races the agent's own snapshot; snapshot where correctness needs
    the current files. Never a pager, colour or editor (an editor call fails instead of hanging)."""
    jj = binary()
    if not jj:
        return subprocess.CompletedProcess(["jj", *args], 127, "", "jj is not installed")
    cfg = [a for k, v in config for a in ("--config", f"{k}={v}")]
    cmd = [jj, "--no-pager", "--color=never", *([] if snapshot else ["--ignore-working-copy"]), *cfg, *args]
    env = {**os.environ, "JJ_EDITOR": "false"}
    return subprocess.run(cmd, cwd=str(cwd), capture_output=True, encoding="utf-8", errors="surrogateescape",
                          env=env)


def out(cwd, *args, snapshot=False):
    r = run(cwd, *args, snapshot=snapshot)
    return r.stdout if r.returncode == 0 else None


def sym(name):
    """A bookmark name as a revset (a quoted symbol: names like a-b or x/y aren't operators)."""
    return json.dumps(name)


def git(cwd, *args):
    r = subprocess.run(["git", "-C", str(cwd), *args], capture_output=True, text=True)
    return r.stdout.strip() if r.returncode == 0 else None


# ---------- workspaces ----------

def workspaces(root):
    """{name: {"path": Path, "commit": working-copy commit id}} of an adopted repo."""
    text = out(root, "workspace", "list", "-T", 'name ++ "\\t" ++ root ++ "\\t" ++ target.commit_id() ++ "\\n"')
    found = {}
    for line in (text or "").splitlines():
        parts = line.split("\t")
        if len(parts) == 3:
            found[parts[0]] = {"path": Path(parts[1]), "commit": parts[2]}
    return found


def workspace_name(path, root=None):
    """The jj workspace name of a checkout, or None."""
    path = Path(path).resolve()
    root = root or Path(git(path, "rev-parse", "--path-format=absolute", "--git-common-dir") or path).parent
    for name, w in workspaces(root).items():
        if w["path"].resolve() == path:
            return name
    return None


def snapshot(cwd):
    """Records the working copy's files in @ now (any snapshotting command does)."""
    return run(cwd, "status")


TEMPLATE = ('change_id ++ "\\t" ++ commit_id ++ "\\t" ++ if(conflict, "1", "0") ++ "\\t" ++ '
            'if(empty, "1", "0") ++ "\\t" ++ description.first_line() ++ "\\t" ++ '
            'self.conflicted_files().map(|f| f.path()).join("\\t") ++ "\\n"')


def changes(cwd, revset, snapshot=False):
    """[{change, commit, conflict, empty, subject, paths}] oldest first."""
    text = out(cwd, "log", "--no-graph", "--reversed", "-r", revset, "-T", TEMPLATE, snapshot=snapshot)
    found = []
    for line in (text or "").splitlines():
        p = line.split("\t")
        if len(p) < 5:
            continue
        found.append({"change": p[0], "commit": p[1], "conflict": p[2] == "1", "empty": p[3] == "1",
                      "subject": p[4], "paths": [x for x in p[5:] if x]})
    return found


def pending(cwd, target, at="@", snapshot=False):
    """The workspace's changes not in target: `target..at ~ empty()` (an empty @ is not work)."""
    return changes(cwd, f"{sym(target)}..{at} ~ empty()", snapshot)


def conflicts(cwd, target, at="@"):
    """Pending changes that hold a conflict, each with its paths."""
    return changes(cwd, f"conflicts() & ({sym(target)}..{at})")


def commit_of(cwd, revset, snapshot=False):
    text = out(cwd, "log", "--no-graph", "-r", revset, "-T", 'commit_id ++ "\\n"', snapshot=snapshot)
    ids = (text or "").split()
    return ids[0] if len(ids) == 1 else None


def tool_config(kit_cmd):
    """(key, value) pairs defining kit's merge tools: kit_cmd is [python, kit]."""
    pairs = []
    for name, kind in TOOLS.items():
        pairs.append((f"merge-tools.{name}.program", json.dumps(kit_cmd[0])))
        pairs.append((f"merge-tools.{name}.merge-args", json.dumps(
            [*kit_cmd[1:], "merge-driver", kind, "$base", "$left", "$right", "$output", "$path"])))
    return pairs


def advance(root, target, new, log=sys.stderr):
    """Moves the target bookmark to new (forward only) and, when the main checkout's working copy sat
    on the old target, rebases its working-copy commit (default@: any uncommitted edits there) onto it,
    so its files follow. jj detaches the main checkout's git HEAD when it moves the bookmark HEAD named;
    it is reattached once HEAD is target again, so "the main checkout is on main" keeps holding. A
    target the main checkout isn't on (a workspace's land-target bookmark) moves alone: default@ and
    HEAD are left as they are, also when that bookmark points at the same commit as the branch git HEAD
    names (a feature bookmark just made from main). Returns (ok, error)."""
    old = commit_of(root, f"bookmarks(exact:{sym(target)})")
    head = git(root, "symbolic-ref", "-q", "HEAD")
    on_target = bool(old) and commit_of(root, "default@-") == old and head in (None, f"refs/heads/{target}")
    temp = None
    if not commit_of(root, new):  # a commit no ref names (git's merge-commit path): jj can't see it yet
        temp = f"refs/heads/devkit-landing-{os.getpid()}"
        git(root, "update-ref", temp, new)
    r = run(root, "bookmark", "set", target, "-r", new)
    if temp:
        git(root, "update-ref", "-d", temp)
    if r.returncode:
        return False, (r.stderr or r.stdout).strip()
    if on_target:
        r = run(root, "rebase", "-r", "default@", "-o", new)
        if r.returncode:
            print(f"kit: updating the main checkout {root}: {(r.stderr or r.stdout).strip()}", file=log)
        elif commit_of(root, "conflicts() & default@"):
            print(f"kit: the main checkout's uncommitted edits conflict with {target} now; they are kept as a "
                  f"conflict in {root} (`jj resolve --list` there, or `jj undo`)", file=log)
    if on_target and git(root, "rev-parse", "HEAD") == new:
        git(root, "symbolic-ref", "HEAD", f"refs/heads/{target}")
    return True, ""


# ---------- kit jj adopt / status ----------

def kit_module():
    import importlib.machinery
    import importlib.util
    if "kit" in sys.modules:
        return sys.modules["kit"]
    loader = importlib.machinery.SourceFileLoader("kit", str(HERE / "kit"))
    spec = importlib.util.spec_from_loader("kit", loader)
    mod = importlib.util.module_from_spec(spec)
    sys.modules["kit"] = mod
    loader.exec_module(mod)
    return mod


def all_repos(base=None):
    """Repos under ~/code (depth 3, as kit reap looks) that opt in with .devkit.toml."""
    base = Path(base or Path.home() / "code")
    found = []
    for dirpath, dirnames, _ in os.walk(base):
        p = Path(dirpath)
        depth = len(p.relative_to(base).parts)
        if (p / ".git").is_dir() and (p / ".devkit.toml").is_file():
            found.append(p)
        dirnames[:] = [] if depth >= 2 else [
            n for n in dirnames if not n.startswith(".") and n not in ("node_modules", "Library", "target")]
    return sorted(found)


def blocked(root):
    """(slug, detail) when the repo can't be adopted now, else None."""
    gd = Path(git(root, "rev-parse", "--absolute-git-dir") or root / ".git")
    if (gd / "rebase-merge").is_dir() or (gd / "rebase-apply").is_dir():
        return "mid-rebase", "a rebase is in progress in the main checkout; finish or abort it first"
    for f, what in (("MERGE_HEAD", "merge"), ("CHERRY_PICK_HEAD", "cherry-pick"), ("REVERT_HEAD", "revert")):
        if (gd / f).exists():
            return "mid-merge", f"a {what} is in progress in the main checkout; finish or abort it first"
    return None


def configure(root, kit):
    """Repo-level jj config and git excludes; safe to repeat."""
    target = kit.integration(root)
    run(root, "config", "set", "--repo", 'revset-aliases."trunk()"', f"bookmarks(exact:{sym(target)})",
        snapshot=False)
    if "origin" in (git(root, "remote") or "").split() and git(root, "rev-parse", "-q", "--verify",
                                                                 f"refs/remotes/origin/{target}"):
        run(root, "bookmark", "track", f"{target}@origin", snapshot=False)  # already tracked: harmless error
    ex = Path(git(root, "rev-parse", "--path-format=absolute", "--git-path", "info/exclude"))
    text = ex.read_text() if ex.is_file() else ""
    missing = [e for e in EXCLUDES if e not in text.splitlines()]
    if missing:
        ex.parent.mkdir(parents=True, exist_ok=True)
        ex.write_text(text + ("" if not text or text.endswith("\n") else "\n") + "\n".join(missing) + "\n")
    return target


def adopt_one(path, dry_run=False):
    """One repo: {"repo", "status", "reason", "detail"}."""
    kit = kit_module()
    rec = {"repo": str(path), "status": "skipped", "reason": None, "detail": ""}
    top = kit.toplevel(path) if Path(path).exists() else None
    if not top:
        rec.update(reason="not-a-repo", detail="not a git checkout")
        return rec
    root = kit.root_of(top)
    rec["repo"] = str(root)
    if not binary():
        rec.update(reason="no-jj", detail="jj is not installed (brew install jj)")
        return rec
    subs = bool(git(root, "config", "-f", ".gitmodules", "--get-regexp", r"^submodule\..*\.path$"))
    note = ("; submodules: gitlinks are kept, but jj ignores submodule checkouts (a workspace starts with them "
            "empty: `git submodule update --init`; bump a gitlink with git)") if subs else ""
    if is_adopted(root):
        if not dry_run:
            configure(root, kit)
        rec.update(status="already", detail=f"trunk() = {kit.integration(root)}{note}")
        return rec
    why = blocked(root)
    if why:
        rec.update(reason=why[0], detail=why[1])
        return rec
    if dry_run:
        rec.update(status="adopted", detail=f"would colocate jj; trunk() = {kit.integration(root)}{note}")
        return rec
    branch = git(root, "symbolic-ref", "-q", "HEAD")
    r = run(root, "git", "init", "--colocate")
    if r.returncode:
        rec.update(reason="not-a-repo", detail=f"jj git init --colocate: {(r.stderr or r.stdout).strip()[:300]}")
        return rec
    target = configure(root, kit)
    if branch and not git(root, "symbolic-ref", "-q", "HEAD"):  # keep the main checkout on its branch
        git(root, "symbolic-ref", "HEAD", branch)
    rec.update(status="adopted", detail=f"trunk() = {target}{note}")
    return rec


def status_one(path):
    kit = kit_module()
    rec = {"repo": str(path), "status": "not-adopted", "reason": None, "detail": ""}
    top = kit.toplevel(path) if Path(path).exists() else None
    if not top:
        rec.update(status="skipped", reason="not-a-repo", detail="not a git checkout")
        return rec
    root = kit.root_of(top)
    rec["repo"] = str(root)
    if not is_adopted(root):
        legacy = sum(1 for w in kit.worktrees(root) if w["path"] != root)
        rec["detail"] = f"git only; {legacy} git worktree(s)"
        return rec
    if not binary():
        rec.update(status="adopted", reason="no-jj", detail="adopted, but jj is not installed here")
        return rec
    target = kit.integration(root)
    ws = [n for n in workspaces(root) if n != "default"]
    legacy = sum(1 for w in kit.worktrees(root) if w["path"] != root and not is_workspace(w["path"]))
    trunk = (out(root, "config", "get", 'revset-aliases."trunk()"') or "").strip()
    rec.update(status="adopted", detail=f"trunk() = {trunk or '?'} ({target}); {len(ws)} jj workspace(s)"
               + (f": {', '.join(sorted(ws))}" if ws else "") + f"; {legacy} git worktree(s) (mixed mode)")
    return rec


def main(argv):
    if not argv or argv[0] in ("-h", "--help") or argv[0] not in ("adopt", "status"):
        print(__doc__, file=sys.stderr if argv and argv[0] not in ("-h", "--help") else sys.stdout)
        return 0 if argv and argv[0] in ("-h", "--help") else 2
    cmd, rest = argv[0], argv[1:]
    known = {"--all", "--dry-run", "--json"} if cmd == "adopt" else {"--all", "--json"}
    flags = {a for a in rest if a.startswith("-")}
    paths = [a for a in rest if not a.startswith("-")]
    if flags - known or ("--all" in flags and paths):
        print(f"kit jj {cmd}: usage: kit jj {cmd} [PATH...|--all]" + (" [--dry-run]" if cmd == "adopt" else "")
              + " [--json]", file=sys.stderr)
        return 2
    targets = all_repos() if "--all" in flags else [Path(p).expanduser() for p in paths] or [Path(os.getcwd())]
    as_json, code = "--json" in flags, 0
    for t in targets:
        rec = adopt_one(t, "--dry-run" in flags) if cmd == "adopt" else status_one(t)
        if rec["status"] == "skipped":
            code = 1
            print(f"kit jj {cmd}: {rec['repo']}: {rec['reason']}: {rec['detail']}", file=sys.stderr)
        if as_json:
            print(json.dumps(rec), flush=True)
        elif rec["status"] != "skipped":
            verb = {"adopted": "would adopt" if "--dry-run" in flags else "adopted"}.get(rec["status"], rec["status"]) \
                if cmd == "adopt" else rec["status"]
            print(f"{rec['repo']}: {verb}: {rec['detail']}")
    return code


if __name__ == "__main__":
    sys.exit(main(sys.argv[2:] if len(sys.argv) > 1 and sys.argv[1] == "jj" else sys.argv[1:]))
