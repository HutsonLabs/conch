#!/usr/bin/env python3
"""kit tidy, kit push: land and clear finished work, keep main and origin in step, from any checkout.

    kit push [--remote origin] [--tags]
    kit tidy [--dry-run] [--land] [--local] [--min-age 0] [--remote origin]

Both run against the repo of the current directory and work the same from the main checkout or
any worktree (git runs on the shared repo inside kit, so no `cd /repo && git ...` or
`git -C <main checkout> push` is needed).

kit push    pushes the integration branch (`kit main`) to origin as refs/heads/<main>, never forced.
            Origin ahead: local main is fast-forwarded to it (in the checkout that has main out, when
            that has no uncommitted changes to tracked files; else the ref moves directly).
            Diverged: stops and says how to bring them together. --tags also pushes the tags
            reachable from main that origin lacks.
kit tidy    1. fetch --prune origin  2. main: fast-forward to origin, or push, or stop the remote
            steps when diverged  3. agent worktrees: remove the merged, clean ones (and their
            branches); report the rest; --land lands the clean unmerged ones whose merge is clean
            (kit merge), then pushes  4. local branches with no worktree: delete the merged ones
            5. origin's branches: delete the ones merged into origin/main  6. main's derive and checks.

What tidy never does: force-push; delete a branch, worktree or remote branch whose content is not
provably in main (kit's `integrated`: ancestor, empty diff, same tree, clean merge adding nothing,
or a squash found by patch-id); touch a worktree with uncommitted or untracked files; resolve a
conflict; remove the caller's worktree, one another process or terminal sits in, one an agent is
marked working in, or one created in the last 10 minutes that never had a commit (an agent may be
just starting there); delete main, master, dev, develop, release*, the integration branch, origin's
HEAD, or any tag. A remote branch is deleted with a lease on the sha just fetched, so one pushed to
since is kept.

In a jj repo (kit jj adopt) an agent worktree may be a jj workspace: merged means no non-empty change
in it is missing from its target (main, or the bookmark its land-target file names); --land lands one
there through kit merge's jj path when it merges cleanly.

--dry-run changes nothing in branches, worktrees or origin; it still fetches (that only moves the
origin/* tracking refs) so what it reports is current. --local skips everything that talks to origin.
"""
import argparse
import contextlib
import importlib.machinery
import importlib.util
import io
import os
import re
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
NET_TIMEOUT = 180
FRESH = 600  # a worktree this young that never had a commit may be an agent just starting
PROTECTED = re.compile(r"(main|master|dev|develop|release.*)")
QUIET = {"GIT_EDITOR": "true", "GIT_MERGE_AUTOEDIT": "no"}


def load_kit():
    loader = importlib.machinery.SourceFileLoader("kit", str(HERE / "kit"))
    spec = importlib.util.spec_from_loader("kit", loader)
    mod = importlib.util.module_from_spec(spec)
    sys.modules["kit"] = mod
    loader.exec_module(mod)
    return mod


kit = load_kit()


def short(sha):
    return (sha or "")[:7]


def plural(n, word):
    return f"{n} {word}" + ("" if n == 1 else "es" if word.endswith("ch") else "s")


def net_env():
    env = {"GIT_TERMINAL_PROMPT": "0"}
    if not sys.stdin.isatty() and "GIT_SSH_COMMAND" not in os.environ:  # no one to answer a prompt
        env["GIT_SSH_COMMAND"] = "ssh -o BatchMode=yes -o ConnectTimeout=10"
    return env


def net(root, *args):
    """git that talks to a remote: never prompts, never hangs."""
    try:
        return kit.run_git(root, *args, env=net_env(), timeout=NET_TIMEOUT)
    except subprocess.TimeoutExpired:
        return subprocess.CompletedProcess(args, 124, "", f"git {args[0]} timed out after {NET_TIMEOUT}s")


def last_line(r):
    lines = [l for l in (r.stderr or r.stdout or "").strip().splitlines() if l.strip()]
    return lines[-1].strip() if lines else f"exit {r.returncode}"


def has_remote(root, remote):
    return remote in (kit.git(root, "remote", check=False) or "").split()


def is_ancestor(root, a, b):
    return kit.run_git(root, "merge-base", "--is-ancestor", a, b).returncode == 0


def relation(root, local, theirs):
    """'same', 'behind' (local is an ancestor of theirs), 'ahead', 'diverged', or 'missing' (no theirs)."""
    a, b = kit.rev(root, local), kit.rev(root, theirs)
    if not b:
        return "missing"
    if a == b:
        return "same"
    if is_ancestor(root, a, b):
        return "behind"
    if is_ancestor(root, b, a):
        return "ahead"
    return "diverged"


def holder_of(root, branch):
    return next((w for w in kit.worktrees(root) if w["branch"] == branch and w["path"].is_dir()), None)


def fast_forward(root, target, to, dry_run=False):
    """Moves local target to `to` (a fast-forward). (ok, why not)."""
    new, old = kit.rev(root, to), kit.rev(root, f"refs/heads/{target}")
    holder = holder_of(root, target)
    if holder:
        p = holder["path"]
        if kit.git(p, "status", "--porcelain", "--untracked-files=no", check=False):
            return False, (f"{p} has uncommitted changes to tracked files, so {target} was not fast-forwarded "
                           f"to {short(new)}; commit or set them aside, then rerun")
        if not dry_run and p == root and kit.jj().is_adopted(root) and kit.jj().binary():
            ok, why = kit.jj().advance(root, target, new)  # jj carries the main checkout's working copy along
            if not ok:
                return False, f"moving {target} to {short(new)} failed: {why}"
        elif not dry_run:
            r = kit.run_git(p, "merge", "--ff-only", "-q", new, env=QUIET)
            if r.returncode:
                return False, f"fast-forwarding {target} in {p} failed: {last_line(r)}"
    elif not dry_run:
        r = kit.run_git(root, "update-ref", f"refs/heads/{target}", new, old)
        if r.returncode:
            return False, f"moving {target} to {short(new)} failed: {last_line(r)}"
    return True, ""


def epic_mod():
    sys.path.insert(0, str(HERE))
    import epic
    return epic


def epic_gate(root, remote):
    """Epic flow: (no_push, before_push) for sync_main on the integration branch. With no active epic,
    the integration branch is main itself, which moves only by PR: never pushed. Else the epic branch
    is pushed once each commit on it names a child issue of the epic."""
    if kit.flow(root) != "epic":
        return False, None
    key = kit.active_epic(root)
    if not key:
        return True, None
    home = kit.home_branch(root)

    def check():
        try:
            epic_mod().check_branch(root, key, f"refs/remotes/{remote}/{home}")
        except Exception as e:
            return str(e)
        return None
    return False, check


def open_pr(root):
    """Epic flow, after the epic branch is pushed: its PR (opened as a draft if missing), or an error line."""
    try:
        return epic_mod().ensure_pr(root, kit.active_epic(root))
    except Exception as e:
        return f"no PR: {e}"


def sync_main(root, target, remote, dry_run=False, no_push=False, before_push=None):
    """Brings local target and remote/target together from the last fetch: fast-forward local, or push,
    never force. (state, line); state is same, behind (fast-forwarded), pushed, stuck, diverged or error.

    no_push: target reaches remote only by pull request (the epic flow's main), so being ahead is stuck.
    before_push: a check returning why not to push (or None), run before any push."""
    local, theirs = f"refs/heads/{target}", f"refs/remotes/{remote}/{target}"
    sha = kit.rev(root, local)
    if not sha:
        return "error", f"no local branch {target}"
    rel = relation(root, local, theirs)
    if rel == "same":
        return "same", f"{remote} already at {short(sha)}"
    if rel == "behind":
        new = kit.rev(root, theirs)
        ok, why = fast_forward(root, target, theirs, dry_run)
        if not ok:
            return "stuck", why
        verb = "would fast-forward" if dry_run else "fast-forwarded"
        return "behind", f"{verb} {target} {short(sha)}..{short(new)} from {remote}"
    if rel in ("ahead", "missing"):
        if no_push:
            n = kit.ahead_count(root, local, theirs) if rel == "ahead" else "all its"
            return "stuck", (f"{target} has {n} commit(s) {remote} lacks, and here it moves only by pull request, "
                             f"so kit doesn't push it. Put that work on an epic (`kit epic start KEY`, then "
                             f"cherry-pick it there) and reset {target} to {remote}/{target}")
        why = before_push() if before_push else None
        if why:
            return "stuck", f"{target} not pushed: {why}"
        if dry_run:
            return "pushed", f"would push {target} {short(sha)} → {remote}"
        r = net(root, "push", "--quiet", remote, f"{local}:{local}")
        if r.returncode:
            return "error", f"push of {target} to {remote} failed: {last_line(r)}"
        return "pushed", f"pushed {target} {short(sha)} → {remote}"
    ahead = kit.ahead_count(root, local, theirs)
    behind = kit.ahead_count(root, theirs, local)
    return "diverged", (f"{target} and {remote}/{target} have diverged ({ahead} commit(s) only here, {behind} only on "
                        f"{remote}); nothing pushed. Bring them together on {target} in {root} (`git pull --rebase "
                        f"{remote} {target}`, or merge {remote}/{target}), then rerun")


def push_tags(root, target, remote, dry_run=False):
    r = net(root, "ls-remote", "--tags", "--refs", remote)
    if r.returncode:
        return False, f"listing {remote}'s tags failed: {last_line(r)}"
    theirs = {l.split("\t", 1)[1].removeprefix("refs/tags/") for l in r.stdout.splitlines() if "\t" in l}
    mine = (kit.git(root, "tag", "--merged", f"refs/heads/{target}", check=False) or "").split()
    missing = sorted(set(mine) - theirs)
    if not missing:
        return True, f"{remote} has every tag on {target}"
    if dry_run:
        return True, f"would push {len(missing)} tag(s): {', '.join(missing)}"
    r = net(root, "push", "--quiet", remote, *(f"refs/tags/{t}:refs/tags/{t}" for t in missing))
    if r.returncode:
        return False, f"pushing tags failed: {last_line(r)}"
    return True, f"pushed {len(missing)} tag(s): {', '.join(missing)}"


# ---------- kit push ----------

def fetch_target(root, target, remote):
    """Updates remote/target alone. (ok, error); origin lacking the branch is ok (the push creates it)."""
    r = net(root, "fetch", "--quiet", "--no-tags", remote, f"+refs/heads/{target}:refs/remotes/{remote}/{target}")
    if r.returncode == 0:
        return True, ""
    if "couldn't find remote ref" in (r.stderr or ""):
        kit.run_git(root, "update-ref", "-d", f"refs/remotes/{remote}/{target}")
        return True, ""
    return False, f"fetching {remote}/{target} failed: {last_line(r)}"


def push(top, remote="origin", tags=False, dry_run=False):
    root = kit.root_of(top)
    target = kit.integration(root)
    if not has_remote(root, remote):
        print(f"kit push: no remote {remote!r}", file=sys.stderr)
        return 2
    no_push, before_push = epic_gate(root, remote)
    if no_push:
        print(f"kit push: {root.name}'s {target} moves only by pull request, and no epic is active: "
              f"`kit epic start KEY` (or --new SUMMARY), land the work there, then kit push", file=sys.stderr)
        return 2
    if before_push:  # the epic's commits are judged against origin's main, so fetch that too
        ok, err = fetch_target(root, kit.home_branch(root), remote)
        if not ok:
            print(f"kit push: {err}", file=sys.stderr)
            return 1
    ok, err = fetch_target(root, target, remote)
    if not ok:
        print(f"kit push: {err}", file=sys.stderr)
        return 1
    state, line = sync_main(root, target, remote, dry_run, before_push=before_push)
    if state in ("error", "stuck", "diverged"):
        print(f"kit push: {line}", file=sys.stderr)
        return 1
    if state == "behind":
        line = f"{line}; {remote} already at {short(kit.rev(root, f'refs/remotes/{remote}/{target}'))}"
        kit.after_main_moved(root)
    print(line)
    if before_push and not dry_run and state in ("pushed", "same"):
        print(f"PR: {open_pr(root)}")
    if tags:
        ok, msg = push_tags(root, target, remote, dry_run)
        print(msg, file=sys.stdout if ok else sys.stderr)
        if not ok:
            return 1
    return 0


# ---------- kit tidy ----------

class Tidy:
    def __init__(self, top, remote="origin", dry_run=False, land=False, local=False, min_age=0, cwd=None):
        self.root = kit.root_of(top)
        self.target = kit.integration(self.root)
        self.remote, self.dry, self.land, self.local, self.min_age = remote, dry_run, land, local, min_age
        self.here = Path(cwd or os.getcwd()).resolve()
        self.theirs = f"refs/remotes/{remote}/{self.target}"
        # epic flow: work lands on the epic (target); main (home) only fast-forwards from origin, and what
        # counts as merged on origin is what its main holds
        self.epic_flow = kit.flow(self.root) == "epic"
        self.home = kit.home_branch(self.root)
        self.home_theirs = f"refs/remotes/{remote}/{self.home}"
        self.no_push, self.before_push = epic_gate(self.root, remote)
        self.removed_wt, self.removed_br, self.removed_remote, self.landed = [], [], [], []
        self.unmerged, self.dirty, self.busy, self.remote_left = [], [], [], []
        self.attention = self.would_push = False
        self._procs = None

    def say(self, step, text):
        print(f"{step}: {text}", flush=True)

    def would(self, verb):
        return f"would {verb}" if self.dry else verb + ("d" if verb.endswith("e") else "ed")

    # -- what is safe to touch --

    def processes(self):
        """{cwd: [pid]} of every process but this one's own line, terminals included: a shell or an
        editor sitting in a worktree means someone is there."""
        if self._procs is None:
            table = kit.process_table()
            mine, p = set(), os.getpid()
            while p and p not in mine:
                mine.add(p)
                p = table.get(p, (0,))[0]
            self._procs = {}
            for pid, (_ppid, _tty, zombie, cwd) in table.items():
                if pid not in mine and not zombie and cwd:
                    self._procs.setdefault(cwd, []).append(pid)
        return self._procs

    def why_busy(self, path, branch, marks, fresh=True):
        if self.here.is_relative_to(path):
            return "you're in it"
        if kit.is_working(marks.get(str(path))):
            return "an agent is working in it"
        real = os.path.realpath(path)
        pids = sorted(pid for cwd, ps in self.processes().items()
                      if cwd == real or cwd.startswith(real + os.sep) for pid in ps)
        if pids:
            return f"process(es) {', '.join(map(str, pids[:5]))} run in it"
        if fresh and kit.worktree_age(path) < FRESH:
            if branch is None:  # a jj workspace: no branch to have had commits; callers ask only when it's empty
                return "just created, no changes yet (an agent may be starting)"
            log = kit.git(self.root, "reflog", "show", "--format=%H", f"refs/heads/{branch}", "--", check=False)
            if len((log or "").splitlines()) <= 1:
                return "just created, no commit yet (an agent may be starting)"
        return None

    # -- steps --

    def fetch(self):
        if self.local:
            self.say("fetch", "skipped (--local)")
            return False
        if not has_remote(self.root, self.remote):
            self.say("fetch", f"skipped (no remote {self.remote})")
            return False
        r = net(self.root, "fetch", "--prune", "--quiet", self.remote)
        if r.returncode:
            self.say("fetch", f"{self.remote} failed ({last_line(r)}); skipping the steps that need it")
            self.attention = True
            return False
        self.say("fetch", f"{self.remote} (--prune)")
        return True

    def sync(self):
        state, line = sync_main(self.root, self.target, self.remote, self.dry, self.no_push, self.before_push)
        self.would_push = state == "pushed"
        self.say(self.target, line)
        if state in ("error", "stuck", "diverged"):
            self.attention = True
        if state == "pushed" and self.before_push and not self.dry:
            self.say("PR", open_pr(self.root))
        if self.home != self.target and kit.rev(self.root, f"refs/heads/{self.home}"):
            h, line = sync_main(self.root, self.home, self.remote, self.dry, no_push=True)
            self.say(self.home, line)
            if h in ("error", "stuck", "diverged"):
                self.attention = True
        return state

    def merged(self, ref, onto):
        """kit's integrated(), except that an epic's branch (QF-123) whose only commits change nothing
        (`kit epic start`'s opening commit) is work just starting, not merged."""
        reason = kit.integrated(self.root, ref, onto)
        name = ref.rsplit("/", 1)[-1]
        if reason == "no_added_changes" and kit.EPIC_KEY.fullmatch(name) and kit.ahead_count(self.root, ref, onto):
            return None
        return reason

    def worktrees(self):
        root, target = self.root, self.target
        if not self.dry:
            kit.run_git(root, "worktree", "prune")
        marks = kit.activity(root)
        done, left = [], []
        for w in kit.worktrees(root):
            path, branch = w["path"], w["branch"]
            if path == root or not path.is_dir() or branch == target or not kit.is_agent_worktree(root, path):
                continue
            name = branch or path.name
            if w.get("jj") and not w["locked"]:
                self.workspace(w, marks, done, left)
                continue
            if w["locked"] or not branch:
                left.append(f"{name} (kept: {'locked' if w['locked'] else 'detached HEAD'})")
                self.unmerged.append(name)
                continue
            if kit.is_dirty(path):
                self.dirty.append(name)
                left.append(f"{name} (dirty, untouched)")
                continue
            if self.epic_flow and kit.EPIC_KEY.fullmatch(branch):  # another epic's worktree: gone only once origin's main has it, never landed here
                reason = kit.rev(root, self.home_theirs) and self.merged(f"refs/heads/{branch}", self.home_theirs)
                if not reason:
                    self.unmerged.append(name)
                    left.append(f"{name} (epic, not in {self.remote}/{self.home})")
                    continue
            else:
                reason = self.merged(f"refs/heads/{branch}", target)
            busy = self.why_busy(path, branch, marks)
            if reason:
                if busy:
                    self.busy.append(name)
                    left.append(f"{name} (merged; kept: {busy})")
                elif kit.worktree_age(path) < self.min_age:
                    self.busy.append(name)
                    left.append(f"{name} (merged; kept: younger than --min-age)")
                else:
                    self.remove(path, branch, reason, done, left)
                continue
            n = kit.ahead_count(root, branch, target)
            if not self.land:
                self.unmerged.append(name)
                left.append(f"{name} (↑{n})")
            elif busy:
                self.busy.append(name)
                left.append(f"{name} (↑{n}; not landed: {busy})")
            elif kit.run_git(root, "merge-tree", "--write-tree", target, branch).returncode:
                self.unmerged.append(name)
                self.attention = True
                left.append(f"{name} (↑{n}; conflicts with {target}, not landed)")
            elif self.dry:
                self.landed.append(name)
                done.append(f"would land {name} (↑{n})")
            else:
                self.land_one(path, branch, n, done, left)
        self.say("worktrees", " · ".join(done + left) or "none")

    def workspace(self, w, marks, done, left):
        """worktrees() for a jj workspace (kit jj adopt): merged means no change pending against its target
        (its land-target bookmark, else the integration branch); landing is kit merge's jj path (onto that
        target), tried only when the work merges cleanly, so a failure leaves it as it was."""
        root, path = self.root, w["path"]
        target, missing = kit.ws_target(root, w, self.target)  # its land-target bookmark, else the integration branch
        name = f"{w['jj']}@" + (f" → {target}" if target != self.target else "")
        if missing:
            self.unmerged.append(name)
            self.attention = True
            left.append(f"{name} (kept: its land target {missing} is not a bookmark)")
            return
        if kit.is_dirty(path):
            self.dirty.append(name)
            left.append(f"{name} (uncommitted edits, untouched)")
            return
        work = kit.jj_pending(root, w, target)
        n = len(work)
        busy = self.why_busy(path, None, marks, fresh=not n)
        if not n:
            if busy:
                self.busy.append(name)
                left.append(f"{name} (merged; kept: {busy})")
            elif kit.worktree_age(path) < self.min_age:
                self.busy.append(name)
                left.append(f"{name} (merged; kept: younger than --min-age)")
            else:
                self.remove(path, name, "no_pending_changes", done, left, branch_ref=False)
            return
        if not self.land:
            self.unmerged.append(name)
            left.append(f"{name} (↑{n})")
        elif busy:
            self.busy.append(name)
            left.append(f"{name} (↑{n}; not landed: {busy})")
        elif any(c["conflict"] for c in work) or (w["jj_commit"] and kit.run_git(
                root, "merge-tree", "--write-tree", target, w["jj_commit"]).returncode):
            self.unmerged.append(name)
            self.attention = True
            left.append(f"{name} (↑{n}; conflicts with {target}, not landed)")
        elif self.dry:
            self.landed.append(name)
            done.append(f"would land {name} (↑{n})")
        else:
            out = io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
                code = kit.merge(self.root, w["jj"], squash=None, cwd=str(self.here))
            if code == 0:
                self.landed.append(name)
                if not path.exists():
                    self.removed_wt.append(name)
                done.append(f"landed {name} (↑{n})")
                return
            self.unmerged.append(name)
            self.attention = True
            lines = [l for l in out.getvalue().strip().splitlines() if l.strip()]
            left.append(f"{name} (↑{n}; landing failed: {lines[0] if lines else f'exit {code}'}; `jj op log` / "
                        f"`jj undo` in {path})")

    def remove(self, path, branch, reason, done, left, branch_ref=True):
        if self.dry:
            self.removed_wt.append(branch)
            if branch_ref:
                self.removed_br.append(branch)
            done.append(f"would remove {branch} ({reason})")
            return
        log = io.StringIO()
        if not kit.remove_worktree(self.root, path, log=log):
            self.attention = True
            left.append(f"{branch} (removal failed: {log.getvalue().strip()})")
            return
        self.removed_wt.append(branch)
        if branch_ref and not kit.rev(self.root, f"refs/heads/{branch}"):
            self.removed_br.append(branch)
        done.append(f"removed {branch} ({reason})")

    def land_one(self, path, branch, n, done, left):
        """kit merge, abandoned cleanly on a conflict: the branch is put back exactly as it was."""
        orig = kit.rev(path, "HEAD")
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            code = kit.merge(self.root, branch, squash=None, cwd=str(self.here))
        if code == 0:
            self.landed.append(branch)
            if not path.exists():
                self.removed_wt.append(branch)
            if not kit.rev(self.root, f"refs/heads/{branch}"):
                self.removed_br.append(branch)
            done.append(f"landed {branch} (↑{n})")
            return
        kit.run_git(path, "rebase", "--abort")  # kit merge leaves a conflicted rebase open; no rebase: a no-op
        if kit.rev(path, "HEAD") != orig and kit.git(path, "rev-parse", "HEAD^{tree}") == \
                kit.git(path, "rev-parse", f"{orig}^{{tree}}") and not kit.is_dirty(path):
            kit.run_git(path, "reset", "-q", "--keep", orig)  # undo the squash: same files, original commits
        self.unmerged.append(branch)
        self.attention = True
        lines = [l for l in out.getvalue().strip().splitlines() if l.strip()]
        left.append(f"{branch} (↑{n}; landing failed, left as it was: {lines[0] if lines else f'exit {code}'})")

    def branches(self):
        root, target = self.root, self.target
        checked_out = {w["branch"] for w in kit.worktrees(root) if w["branch"]}
        done, left = [], []
        for b in (kit.git(root, "for-each-ref", "--format=%(refname:short)", "refs/heads/", check=False) or "").split():
            if b in (target, self.home) or b in checked_out:
                continue
            reason = self.merged(f"refs/heads/{b}", target)
            if not reason and self.home != target and kit.rev(root, self.home_theirs):
                reason = self.merged(f"refs/heads/{b}", self.home_theirs)
            if reason and not PROTECTED.fullmatch(b):
                sha = kit.rev(root, f"refs/heads/{b}")
                if not self.dry:
                    r = kit.run_git(root, "branch", "-D", b)
                    if r.returncode:
                        self.attention = True
                        left.append(f"{b} (delete failed: {last_line(r)})")
                        continue
                self.removed_br.append(b)
                done.append(f"{self.would('delete')} {b} ({reason}, was {short(sha)})")
            elif not reason:
                n = kit.ahead_count(root, f"refs/heads/{b}", target)
                unique = kit.git(root, "rev-list", "-n1", f"refs/heads/{b}", "--not", "--remotes", target,
                                 check=False)
                self.unmerged.append(b)
                left.append(f"{b} (↑{n}{', on no remote' if unique else ', pushed'})")
        self.say("branches", " · ".join(done + left) or "none")

    def remote_branches(self):
        root, remote, theirs = self.root, self.remote, self.theirs
        if self.home != self.target:  # epic flow: merged means in origin's main, which only PRs move
            theirs = self.home_theirs
        elif self.dry and self.would_push:  # judge against what origin would hold after the push
            theirs = f"refs/heads/{self.target}"
        head = kit.git(root, "symbolic-ref", "-q", f"refs/remotes/{remote}/HEAD", check=False) or ""
        head = head.removeprefix(f"refs/remotes/{remote}/")
        doomed, left = [], []
        fmt = "%(refname)%09%(objectname)%09%(committerdate:short)%09%(symref)"
        for line in (kit.git(root, "for-each-ref", f"--format={fmt}", f"refs/remotes/{remote}/", check=False)
                     or "").splitlines():
            ref, sha, date, symref = (line.split("\t") + ["", "", ""])[:4]
            name = ref.removeprefix(f"refs/remotes/{remote}/")
            if symref or name in ("HEAD", self.target, self.home, head) or PROTECTED.fullmatch(name):
                continue
            reason = self.merged(ref, theirs)
            if reason:
                doomed.append((name, sha, reason))
            else:
                self.remote_left.append(name)
                left.append(f"{name} (↑{kit.ahead_count(root, ref, theirs)}, {date})")
        done = []
        if doomed and not self.dry:
            leases = [f"--force-with-lease=refs/heads/{n}:{s}" for n, s, _ in doomed]
            r = net(root, "push", "--porcelain", *leases, remote, *(f":refs/heads/{n}" for n, _, _ in doomed))
            deleted = {l.split("\t")[1].removeprefix(":refs/heads/") for l in r.stdout.splitlines()
                       if l.startswith("-\t")}
            for n, _, reason in doomed:
                if n in deleted:
                    self.removed_remote.append(n)
                    done.append(f"deleted {n} ({reason})")
                else:
                    self.attention = True
                    left.append(f"{n} (delete refused: it moved since the fetch, or {last_line(r)})")
        else:
            for n, _, reason in doomed:
                self.removed_remote.append(n)
                done.append(f"would delete {n} ({reason})")
        self.say(remote, " · ".join(done + left) or "no other branches")

    def main_label(self, fetched):
        sha = kit.rev(self.root, f"refs/heads/{self.target}")
        t = f"{self.target}"
        if not fetched:
            return f"{t} {short(sha)} ({'--local' if self.local else f'{self.remote} not checked'})"
        rel = relation(self.root, f"refs/heads/{t}", self.theirs)
        if rel == "same":
            return f"{t}={self.remote} {short(sha)}"
        if rel == "missing":
            return f"{t} {short(sha)} (not on {self.remote})"
        if rel == "diverged":
            return f"{t} {short(sha)} diverged from {self.remote}"
        n = kit.ahead_count(self.root, f"refs/heads/{t}", self.theirs) if rel == "ahead" else \
            kit.ahead_count(self.root, self.theirs, f"refs/heads/{t}")
        return f"{t} {short(sha)} {'↑' if rel == 'ahead' else '↓'}{n} {self.remote}"

    def run(self):
        start = kit.rev(self.root, f"refs/heads/{self.target}")
        fetched = self.fetch()
        can_push = remote_ok = fetched
        if fetched:
            state = self.sync()
            remote_ok = state != "diverged" and state != "error"
            can_push = state in ("same", "behind", "pushed")
        else:
            self.say(self.target, "not compared with a remote")
        self.worktrees()
        self.branches()
        moved = kit.rev(self.root, f"refs/heads/{self.target}") != start
        if self.landed and can_push and not self.dry:
            state, line = sync_main(self.root, self.target, self.remote, no_push=self.no_push,
                                    before_push=self.before_push)
            self.say(self.target, line)
            if state not in ("same", "pushed"):
                self.attention = True
            elif state == "pushed" and self.before_push:
                self.say("PR", open_pr(self.root))
        judge = self.home_theirs if self.home != self.target else self.theirs
        if remote_ok and kit.rev(self.root, judge):
            self.remote_branches()
        elif fetched:
            self.say(self.remote, f"skipped ({self.target} is not in step with {self.remote})")
        if moved and not self.dry:
            kit.after_main_moved(self.root)
        self.summary(fetched)
        return 1 if self.attention else 0

    def summary(self, fetched):
        w = "would remove" if self.dry else "removed"
        parts = [self.main_label(fetched) if not self.dry else
                 f"{self.target} {short(kit.rev(self.root, f'refs/heads/{self.target}'))}",
                 f"{w} {plural(len(self.removed_wt), 'worktree')}, {plural(len(self.removed_br), 'branch')}, "
                 f"{len(self.removed_remote)} remote"]
        if self.landed:
            parts.append(f"{'would land' if self.dry else 'landed'} {len(self.landed)} ({', '.join(self.landed)})")
        left = []
        if self.unmerged:
            left.append(f"{len(self.unmerged)} unmerged ({', '.join(self.unmerged)})")
        if self.remote_left:
            left.append(f"{len(self.remote_left)} unmerged on {self.remote} ({', '.join(self.remote_left)})")
        if left:
            parts.append("left: " + ", ".join(left))
        if self.dirty:
            parts.append(f"{len(self.dirty)} dirty ({', '.join(self.dirty)})")
        if self.busy:
            parts.append(f"{len(self.busy)} in use ({', '.join(self.busy)})")
        print(f"tidy{' (dry run)' if self.dry else ''}: " + " · ".join(parts))


def main(argv):
    cmd = argv[0] if argv else "tidy"
    p = argparse.ArgumentParser(prog=f"kit {cmd}", description=__doc__.split("\n\n")[0])
    p.add_argument("--remote", default="origin")
    if cmd == "push":
        p.add_argument("--tags", action="store_true", help="also push tags on main that the remote lacks")
        p.add_argument("--dry-run", action="store_true")
    elif cmd == "tidy":
        p.add_argument("--dry-run", action="store_true", help="show what it would do; change nothing")
        p.add_argument("--land", action="store_true", help="land clean unmerged worktrees (kit merge) first")
        p.add_argument("--local", action="store_true", help="don't fetch, push or touch the remote")
        p.add_argument("--min-age", default="0", help="keep merged worktrees younger than this (30m, 2h, 1d)")
    else:
        print(f"bin/tidy.py: unknown command {cmd!r} (tidy, push)", file=sys.stderr)
        return 2
    a = p.parse_args(argv[1:])
    top = kit.toplevel(os.getcwd())
    if not top:
        print("kit: not in a git checkout", file=sys.stderr)
        return 2
    if cmd == "push":
        return push(top, a.remote, a.tags, a.dry_run)
    try:
        min_age = kit.parse_age(a.min_age)
    except ValueError as e:
        print(f"kit tidy: {e}", file=sys.stderr)
        return 2
    return Tidy(top, a.remote, a.dry_run, a.land, a.local, min_age).run()


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
