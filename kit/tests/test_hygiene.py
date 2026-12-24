"""Machine hygiene through the binary: `kit hook guard` (the PreToolUse guard) and `kit reap`.

The guard's command parsing, the build gate (running builds, free disk) and the jj workspace detection
are hut-kit's own tests (hooks/guard/tests.rs), as are reap's schedules (install/reap.rs)."""
import json
import os
import shutil
import subprocess
import time
import unittest
from pathlib import Path

from kittest import KitCase


class GuardCase(KitCase):
    def setUp(self):
        super().setUp()
        self.root = self.repo()

    def guard(self, data):
        """`kit hook guard` on this input: its decision (None: nothing printed, or not a deny)."""
        r = self.kit("hook", "guard", cwd=data.get("cwd"), input=data)
        self.assertEqual(r.returncode, 0, r.stderr)
        if not r.stdout.strip():
            return None
        out = json.loads(r.stdout)
        return out if out.get("hookSpecificOutput", {}).get("permissionDecision") == "deny" else None

    def moved(self, tool, **tool_input):
        """The tool input `kit hook guard` changes this call's to (a temp path moved into the checkout)."""
        r = self.kit("hook", "guard", cwd=self.root, check=True,
                     input={"tool_name": tool, "tool_input": tool_input, "cwd": str(self.root)})
        return json.loads(r.stdout)["hookSpecificOutput"]["updatedInput"]

    def decide(self, cmd, cwd=None, agent=None, tool="Bash"):
        data = {"tool_name": tool, "tool_input": {"command": cmd} if cmd is not None else {},
                "cwd": str(cwd or self.root)}
        if agent:
            data["agent_id"] = agent
        return self.guard(data)

    def denied(self, *a, **kw):
        d = self.decide(*a, **kw)
        return d and d["hookSpecificOutput"]["permissionDecisionReason"]

    def config(self, text):
        self.write(self.home / ".config/devkit/hygiene.toml", text)


class GitGuardTest(GuardCase):
    def test_worktree_outside_dot_worktrees(self):
        self.assertIn(".worktrees/<name>", self.denied(f"git worktree add ../elsewhere -b x"))
        self.assertIsNone(self.decide("git worktree add .worktrees/ok -b worktree-ok"))

    def test_local_clone(self):
        self.assertIn("worktree", self.denied(f"cd {self.tmp} && git clone {self.root} copy"))

    def test_branch_delete_with_work_nowhere_else(self):
        wt = self.worktree(self.root, "w")
        self.commit(wt, "f", "x")
        self.git(self.root, "worktree", "remove", str(wt))
        self.assertIn("kit merge", self.denied("git branch -D worktree-w"))
        self.git(self.root, "merge", "-q", "worktree-w")
        self.assertIsNone(self.decide("git branch -D worktree-w"))

    def test_site_rules_are_off_by_default(self):
        wt = self.worktree(self.root, "w")
        self.assertIsNone(self.decide("bun run dev", cwd=wt))

    def test_site_from_main(self):
        self.config("site_from_main = true\n")
        wt = self.worktree(self.root, "w")
        self.assertIn("main checkout", self.denied("bun run dev", cwd=wt))
        self.assertIsNone(self.decide("bun run dev"))

    def test_main_checkout_stays_on_main(self):
        wt = self.worktree(self.root, "w")
        self.assertIn("stays on main", self.denied("git switch -c feature"))
        self.assertIn("isolation", self.denied("git switch -c feature", agent="a1"))
        self.assertIn("isolation", self.denied("gh pr checkout 12"))
        self.assertIsNone(self.decide("git checkout -- README"))
        self.assertIsNone(self.decide("git switch main"))
        self.assertIsNone(self.decide("git switch -c feature", cwd=wt))  # worktrees may branch


class JjGuardTest(GuardCase):
    """A jj-adopted repo, laid out as `jj git init --colocate` and `jj workspace add --colocate` leave it
    (a .jj in the main checkout; a workspace's .jj/repo file points at it), so these run without jj."""

    def setUp(self):
        super().setUp()
        (self.root / ".jj/repo").mkdir(parents=True)
        self.ws = self.worktree(self.root, "w")
        self.write(self.ws / ".jj/repo", "../../../.jj/repo")
        self.old = self.worktree(self.root, "old")  # a branch-based git worktree from before adoption

    @unittest.skipUnless(shutil.which("jj"), "jj not installed")
    def test_detection_matches_real_jj(self):
        root = self.repo("real")
        env = {**os.environ, "JJ_USER": "t", "JJ_EMAIL": "t@t.invalid"}
        for args in (["git", "init", "--colocate"], ["workspace", "add", "--colocate", ".worktrees/a"]):
            (root / ".worktrees").mkdir(exist_ok=True)
            subprocess.run(["jj", *args], cwd=root, env=env, capture_output=True, check=True)
        self.assertIn("jj describe -m", self.denied("git commit -am x", cwd=root / ".worktrees/a", agent="a1"))

    def test_git_writes_are_denied_with_the_jj_form(self):
        cases = {"git commit -m x": "jj describe -m", "git add -A": "nothing to stage", "git rm f": "plain `rm`",
                 "git mv a b": "plain `mv`", "git restore f": "jj restore", "git checkout -- f": "jj restore",
                 "git checkout main": "jj new REV", "git switch -c x": "jj new REV", "git reset --hard": "jj undo",
                 "git rebase main": "jj rebase", "git merge x": "jj new A B", "git cherry-pick abc": "jj duplicate",
                 "git revert abc": "jj revert", "git stash": "jj new", "git stash pop": "jj new",
                 "git branch x": "jj bookmark", "git branch -D x": "jj bookmark", "git branch -m a b": "jj bookmark",
                 "git am p.patch": "git apply", "git pull": "jj git fetch", "git push origin main": "kit push",
                 "git clean -fd": "plain `rm`", "git update-ref refs/heads/main HEAD": "kit merge",
                 "git worktree add .worktrees/x": "isolation"}
        for cmd, want in cases.items():
            self.assertIn(want, self.denied(cmd, cwd=self.ws, agent="a1") or "", cmd)
        self.assertIn("jj repo", self.denied("git commit -m x"))  # the main checkout too
        self.assertIn("jj repo", self.denied(f"git -C {self.ws} commit -m x", cwd=self.tmp))
        self.assertIn("jj repo", self.denied("ls && FOO=1 git add . && echo ok", cwd=self.ws, agent="a1"))
        self.assertIn("jj repo", self.denied("cd .worktrees/w && git commit -m x", agent="a1"))

    def test_git_reads_pass(self):
        for cmd in ("git status", "git diff main", "git log --oneline -5", "git show HEAD", "git blame README",
                    "git rev-parse HEAD", "git ls-files", "git grep x", "git describe --always",
                    "git merge-base main HEAD", "git cat-file -p HEAD", "git config --get user.name",
                    "git worktree list", "git fetch", "git branch", "git branch -a", "git branch --show-current",
                    "git branch --contains HEAD", "git stash list", "git symbolic-ref HEAD", "git status && git diff"):
            self.assertIsNone(self.decide(cmd, cwd=self.ws, agent="a1"), cmd)

    def test_old_git_worktrees_keep_the_git_rules(self):
        self.assertIsNone(self.decide("git add -A && git commit -m x", cwd=self.old, agent="a1"))
        self.assertIsNone(self.decide("git switch -c feature", cwd=self.old, agent="a1"))

    def test_jj_never_opens_an_editor(self):
        cases = {"jj describe": "-m", "jj desc -r @-": "-m", "jj commit": "-m", "jj ci": "-m",
                 "jj commit -i -m x": "PATHS", "jj squash": "-u", "jj squash -i -u": "PATHS",
                 "jj split": "PATHS", "jj split a.txt": "-m", "jj split -m x": "PATHS", "jj split -i -m x a": "PATHS",
                 "jj restore -i": "PATHS", "jj absorb --interactive": "PATHS", "jj diffedit": "jj squash -u",
                 "jj diffedit -r @- --tool vimdiff": "jj squash -u", "jj resolve": ":ours",
                 "jj resolve --tool vimdiff": ":ours", "jj describe -m x --editor": "-m", "jj arrange": "jj rebase",
                 "jj sparse edit": "sparse set", "jj config edit --user": "config set"}
        for cmd, want in cases.items():
            self.assertIn(want, self.denied(cmd, cwd=self.ws, agent="a1") or "", cmd)
        self.assertIn("-m", self.denied("jj describe", cwd=self.tmp))  # outside a jj repo too

    def test_non_interactive_jj_passes(self):
        for cmd in ("jj describe -m 'what changed'", "jj describe --message=x", "jj desc -mx", "jj describe --stdin",
                    "jj commit -m x", "jj commit -m x a.txt", "jj new", "jj new -m next", "jj squash -u",
                    "jj squash -m x", "jj squash --from @ --into @- -u a.txt", "jj split -m x a.txt b/",
                    "jj split -r @- -m x -- a.txt", "jj restore a.txt", "jj restore --from @-- a.txt", "jj absorb",
                    "jj resolve --list", "jj resolve -l -r 'conflicts()'", "jj resolve --tool :ours f",
                    "jj resolve --tool=:theirs f", "jj resolve --tool kit-merge", "jj log -r 'conflicts()'",
                    "jj diff --git", "jj show @-", "jj evolog", "jj undo", "jj op log", "jj git fetch",
                    "jj rebase -b @ -o 'trunk()'", "jj --no-pager log", "jj -R . status",
                    "jj bookmark create feature -r @", "jj bookmark list", "jj edit @-", "jj new main",
                    "jj workspace list", "jj abandon @", "jj git colocation status"):
            self.assertIsNone(self.decide(cmd, cwd=self.ws, agent="a1"), cmd)

    def test_kit_owns_main_pushes_workspaces_and_the_op_log(self):
        cases = {"jj git push": "kit push", "jj git push -b main": "kit push",
                 "jj bookmark set main -r @": "kit merge", "jj b s main": "kit merge",
                 "jj bookmark move main --to @": "kit merge", "jj bookmark delete main": "kit merge",
                 "jj bookmark create 'glob:ma*'": "kit merge", "jj bookmark move --from @- --to @": "kit merge",
                 "jj bookmark advance": "kit merge", "jj bookmark rename main old": "kit merge",
                 "jj workspace add ../x": "isolation", "jj workspace add .worktrees/y": "isolation",
                 "jj workspace forget w2": "kit tidy", "jj workspace forget": "kit tidy",
                 "jj workspace remove w2": "kit tidy", "jj op restore abc123": "jj undo",
                 "jj operation revert abc": "jj undo", "jj op abandon ..@-": "jj undo",
                 "jj undo --allow-cross-workspace": "your own", "jj git colocation disable": "colocation", "jj describe -m x -r main --ignore-immutable": "immutable"}
        for cmd, want in cases.items():
            self.assertIn(want, self.denied(cmd, cwd=self.ws, agent="a1") or "", cmd)
        self.assertIn("kit merge", self.denied(f"jj -R {self.ws} bookmark set main", cwd=self.tmp))
        self.assertIn("kit push", self.denied("jj describe -m x && jj git push", cwd=self.ws, agent="a1"))

    def test_epic_flow_protects_the_epic_and_main(self):
        self.write(self.root / ".devkit.toml", 'flow = "epic"\n')
        self.git(self.root, "branch", "QF-1")
        self.git(self.root, "config", "devkit.mainPinned", "QF-1")
        self.assertIn("kit merge", self.denied("jj bookmark set QF-1 -r @", cwd=self.ws, agent="a1"))
        self.assertIn("kit merge", self.denied("jj bookmark set main -r @", cwd=self.ws, agent="a1"))

    def test_main_checkout_stays_on_main(self):
        for cmd in ("jj edit @-", "jj new feature", "jj new -r abc", "jj next", "jj prev --edit"):
            self.assertIn("stays on main", self.denied(cmd) or "", cmd)
        for cmd in ("jj new", "jj new main", "jj new 'trunk()'", "jj new --no-edit abc", "jj describe -m x"):
            self.assertIsNone(self.decide(cmd), cmd)
        self.assertIsNone(self.decide("jj edit @-", cwd=self.ws, agent="a1"))  # workspaces move freely


class ParentStaysPutTest(GuardCase):
    def test_enter_worktree_is_for_subagents(self):
        self.assertIn("isolation", self.denied(None, tool="EnterWorktree"))
        self.assertIsNone(self.decide(None, tool="EnterWorktree", agent="a1"))

    def test_parent_cant_cd_into_a_worktree(self):
        wt = self.worktree(self.root, "x")
        self.assertIn("git -C", self.denied("cd .worktrees/x && ls"))
        self.assertIn("git -C", self.denied(f"bash -c 'cd {wt}' "))
        self.assertIsNone(self.decide("cd .worktrees/x && ls", agent="a1"))
        self.assertIsNone(self.decide("git -C .worktrees/x log"))
        self.assertIsNone(self.decide(f"cd {self.root} && ls"))

    def test_a_session_started_in_a_worktree_moves_within_it(self):
        wt = self.worktree(self.root, "x")
        (wt / "sub").mkdir()
        self.assertIsNone(self.decide("cd sub && ls", cwd=wt))
        self.assertIsNone(self.decide(f"cd {self.root}", cwd=wt))

    def test_hook_prints_the_decision(self):
        r = self.kit("hook", "guard", cwd=self.root,
                     input={"tool_input": {"command": "git worktree add /tmp/x"}, "cwd": str(self.root)})
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(r.stdout)["hookSpecificOutput"]["permissionDecision"], "deny")
        r = self.kit("hook", "guard", cwd=self.root, input={"tool_input": {"command": "ls"}, "cwd": str(self.root)})
        self.assertEqual(r.stdout, "")
        r = self.kit("hook", "guard", cwd=self.root,
                     input={"tool_name": "EnterWorktree", "tool_input": {}, "cwd": str(self.root)})
        self.assertEqual(json.loads(r.stdout)["hookSpecificOutput"]["permissionDecision"], "deny")


class WritesStayInTheRepoTest(GuardCase):
    def edit(self, path, tool="Write", cwd=None):
        data = {"tool_name": tool, "tool_input": {"file_path": str(path), "content": "x"},
                "cwd": str(cwd or self.root)}
        return self.guard(data)

    def test_edit_tools(self):
        for tool in ("Write", "Edit", "MultiEdit"):
            d = self.edit("/var/tmp/notes.md", tool)
            self.assertIn("/var/tmp/notes.md is outside", d["hookSpecificOutput"]["permissionDecisionReason"])
        name = f"kit-test-{os.getpid()}.md"
        self.assertEqual(self.moved("Write", file_path=f"/tmp/{name}", content="x"),
                         {"file_path": f"{self.root}/.scratch/tmp/{name}", "content": "x"})
        self.assertIsNone(self.edit(self.root / "notes.md"))
        self.assertIsNone(self.edit("notes.md"))
        self.assertIsNone(self.edit(self.home / ".claude/CLAUDE.md"))
        self.assertIsNone(self.edit(self.home / ".config/devkit/hosts.toml"))
        wt = self.worktree(self.root, "x")
        self.assertIsNone(self.edit(wt / "f.py"))
        self.assertIsNone(self.edit(self.root / "f.py", cwd=wt))  # the repo includes its main checkout
        nb = self.guard({"tool_name": "NotebookEdit", "tool_input": {"notebook_path": "/tmp/n.ipynb"},
                         "cwd": str(self.root)})
        self.assertEqual(nb["hookSpecificOutput"]["permissionDecision"], "deny")  # no such file to edit

    def test_outside_git_is_unrestricted(self):
        (self.tmp / "plain").mkdir()
        self.assertIsNone(self.edit("/tmp/x", cwd=self.tmp / "plain"))
        self.assertIsNone(self.decide("echo hi > /tmp/x", cwd=self.tmp / "plain"))

    def test_bash_writes(self):
        for cmd in ("make 2>>/var/tmp/err.log", "touch ~/notes", "cp a.txt b.txt /var/tmp/",
                    "echo x > $CLAUDE_JOB_DIR/tmp/a", "cd /tmp && echo hi > out", "bash -c 'echo hi > /tmp/o'"):
            self.assertIn(".scratch", self.denied(cmd) or "", cmd)
        # a plain temp path moves into the checkout instead
        n = f"kit-test-{os.getpid()}"
        to = f"{self.root}/.scratch/tmp"
        for cmd, want in ((f"cmd &> /tmp/{n}.log", f"cmd &> {to}/{n}.log"),
                          (f"ls | tee -a /tmp/{n}", f"ls | tee -a {to}/{n}"),
                          (f'echo x > "$TMPDIR/{n}"', f'echo x > "{to}/{n}"'),
                          (f"wget -O /tmp/{n} https://x.invalid", f"wget -O {to}/{n} https://x.invalid"),
                          ("mktemp -d", f"mktemp -p {to} -d"), ("mktemp -p /tmp", f"mktemp -p {to}")):
            self.assertEqual(self.moved("Bash", command=cmd)["command"], want)
        self.assertTrue((self.root / ".scratch/tmp").is_dir())
        self.assertTrue((self.root / ".scratch/.gitignore").is_file())

    def test_bash_reads_and_in_repo_writes_pass(self):
        for cmd in ("echo hi > out.txt", "ls 2>&1 | head", "make 2>/dev/null", "cat /etc/hosts", "cp /etc/hosts .",
                    "grep -n '>' /etc/hosts", "sed 's/a/>/' /etc/hosts", "mkdir -p .scratch/x", "mktemp -p .scratch",
                    "git log --format='%h > %s' > log.txt", "echo x > $OUT", "cat > notes.md <<'EOF'\n> /tmp/x\nEOF",
                    "echo hi > ~/.claude/x", "curl -O https://x.invalid"):
            self.assertIsNone(self.decide(cmd), cmd)

    def test_outside_ok(self):
        self.config('outside_ok = ["/var/tmp"]\n')
        self.assertIsNone(self.decide("echo x > /var/tmp/a"))
        self.assertIsNotNone(self.decide("echo x > ~/a"))


class ReapTest(KitCase):
    def old(self, path, days=10):
        t = time.time() - days * 86400
        for dirpath, dirs, files in os.walk(path):
            for n in files + dirs:
                os.utime(os.path.join(dirpath, n), (t, t))
        os.utime(path, (t, t))

    def setUp(self):
        super().setUp()
        self.code = self.home / "code"
        self.code.mkdir()
        self.root = self.code / "app"
        self.root.mkdir()
        self.git(self.root, "init", "-q", "-b", "main")
        self.write(self.root / ".gitignore", "target/\nnode_modules/\ncache/\n")
        self.git(self.root, "add", "-A")
        self.git(self.root, "commit", "-q", "-m", "init")
        self.write(self.home / ".config/devkit/hygiene.toml", self.SYSTEM)  # never the real /tmp or Docker

    SYSTEM = "tmp_dirs = []\ndocker = false\n"

    def test_idle_build_dirs_go_fresh_ones_and_node_modules_stay(self):
        stale = self.write(self.root / "target/debug/big", "x").parent.parent
        self.old(stale)
        self.write(self.root / "node_modules/target/x", "x")
        self.old(self.root / "node_modules")
        r = self.kit("reap", "--now", cwd=self.root, check=True)
        self.assertFalse(stale.exists(), r.stdout + r.stderr)
        self.assertTrue((self.root / "node_modules/target/x").exists())
        self.write(self.root / "target/debug/new", "x")
        self.kit("reap", "--now", cwd=self.root, check=True)
        self.assertTrue((self.root / "target/debug/new").exists())

    def test_dry_run_keeps_everything(self):
        d = self.write(self.root / "target/x", "x").parent
        self.old(d)
        r = self.kit("reap", "--dry-run", cwd=self.root, check=True)
        self.assertTrue(d.exists())
        self.assertIn("removing", r.stdout)

    def test_registered_repo_outside_roots_and_merged_worktrees(self):
        other = self.repo("elsewhere")
        wt = self.worktree(other, "done")
        os.utime(Path(self.git(wt, "rev-parse", "--path-format=absolute", "--git-dir")) / "gitdir",
                 (time.time() - 3 * 86400,) * 2)
        self.kit("hook", "context", cwd=other, input={"cwd": str(other), "hook_event_name": "SessionStart"})
        self.kit("reap", "--now", cwd=self.tmp, check=True)
        self.assertFalse(wt.exists())

    def test_cache_caps(self):
        cache = self.home / "caches/big"
        self.write(cache / "blob", "x" * 4096)
        self.old(cache)
        self.write(self.home / ".config/devkit/hygiene.toml", self.SYSTEM + '[cache_caps]\n"~/caches/big" = 0\n')
        self.kit("reap", "--now", check=True)
        self.assertTrue(cache.is_dir())
        self.assertEqual(list(cache.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
