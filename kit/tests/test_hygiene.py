"""Machine hygiene (bin/hygiene.py): the PreToolUse guard and `kit reap`."""
import json
import os
import shutil
import subprocess
import sys
import time
import unittest
from pathlib import Path
from unittest import mock

from kittest import REPO, KitCase, load_kit

sys.path.insert(0, str(REPO / "bin"))
import hygiene  # noqa: E402


class GuardCase(KitCase):
    def setUp(self):
        super().setUp()
        self.k = load_kit()
        self.root = self.repo()

    def decide(self, cmd, cwd=None, ps="", free=500.0, agent=None, tool="Bash"):
        data = {"tool_name": tool, "tool_input": {"command": cmd} if cmd is not None else {},
                "cwd": str(cwd or self.root)}
        if agent:
            data["agent_id"] = agent
        return hygiene.guard(data, self.k, ["true"], ps_out=ps, free=free)

    def denied(self, *a, **kw):
        d = self.decide(*a, **kw)
        return d and d["hookSpecificOutput"]["permissionDecisionReason"]

    def config(self, text):
        self.write(self.home / ".config/devkit/hygiene.toml", text)


class CommandParsingTest(unittest.TestCase):
    def test_peels_wrappers_cd_and_sh_c(self):
        cmds = hygiene.commands("cd sub && FOO=1 timeout 60 cargo test -p x; bash -c 'npm run build'", "/r")
        self.assertEqual(cmds, [("/r/sub", ["cargo", "test", "-p", "x"]), ("/r/sub", ["npm", "run", "build"])])

    def test_a_build_named_in_an_argument_is_not_a_build(self):
        cmds = hygiene.commands('git commit -m "cargo test passes"', "/r")
        self.assertFalse(any(hygiene.HEAVY.match(" ".join(a)) for _, a in cmds))

    def test_a_heredoc_body_is_data_not_commands(self):
        text = "cat > notes.md <<'EOF'\ncargo test --workspace\nbun run test\nEOF\nls"
        self.assertEqual(hygiene.commands(text, "/r"), [("/r", ["cat", ">", "notes.md", "<<EOF"]), ("/r", ["ls"])])
        text = "python3 - <<-PY\n\tcargo build\n\tPY\ncargo test -p x"
        self.assertEqual([a for _, a in hygiene.commands(text, "/r")][1:], [["cargo", "test", "-p", "x"]])


class BuildGateTest(GuardCase):
    def test_low_disk_denies_builds_only(self):
        self.assertIn("GB free", self.denied("cargo test", free=10))
        self.assertIsNone(self.decide("ls -la", free=10))

    def test_too_many_running_builds(self):
        self.config("max_heavy_builds = 2\n")
        ps = "101 1 /usr/bin/cargo test\n102 101 rustc --crate-name x\n103 1 node /x/node_modules/vitest/vitest.mjs run\n"
        self.assertIn("2 build/test runs", self.denied("bun run test", ps=ps))
        self.assertIsNone(self.decide("bun run test", ps="101 1 /usr/bin/cargo test\n"))

    def test_only_the_build_process_counts_not_shells_or_commands_naming_it(self):
        ps = ("201 1 /bin/zsh -c source ~/.claude/shell-snapshots/s.sh && eval 'until [ -s f ]; do sleep 30; done; cargo test'\n"
              "202 1 grep -q cargo test log.txt\n"
              "203 1 /usr/bin/xcodebuild -runFirstLaunch\n"
              "204 1 /bin/zsh -c eval 'cargo test -p x'\n205 204 /Users/u/.cargo/bin/cargo test -p x\n")
        self.assertEqual([pid for pid, _ in hygiene.running_builds(ps)], [205])

    def test_default_limit_scales_with_cores(self):
        self.assertEqual(hygiene.DEFAULTS["max_heavy_builds"], max(2, (os.cpu_count() or 4) // 3))

    def test_watchers_and_language_servers_dont_count(self):
        ps = "101 1 cargo watch -x test\n102 1 cargo check --message-format=json\n"
        self.assertIsNone(self.decide("cargo test", ps=ps))

    def test_limits_come_from_config(self):
        self.config("build_min_free_gb = 5\n")
        self.assertIsNone(self.decide("cargo test", free=10))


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

    def test_detection_is_by_the_nearest_checkout(self):
        self.assertEqual(hygiene.jj_workspace(self.ws / "sub"), (self.ws, self.root))
        self.assertEqual(hygiene.jj_workspace(self.root), (self.root, self.root))
        self.assertIsNone(hygiene.jj_workspace(self.old))
        self.assertIsNone(hygiene.jj_workspace(self.tmp))

    @unittest.skipUnless(shutil.which("jj"), "jj not installed")
    def test_detection_matches_real_jj(self):
        root = self.repo("real")
        env = {**os.environ, "JJ_USER": "t", "JJ_EMAIL": "t@t.invalid"}
        for args in (["git", "init", "--colocate"], ["workspace", "add", "--colocate", ".worktrees/a"]):
            (root / ".worktrees").mkdir(exist_ok=True)
            subprocess.run(["jj", *args], cwd=root, env=env, capture_output=True, check=True)
        self.assertEqual(hygiene.jj_workspace(root / ".worktrees/a"), (root / ".worktrees/a", root))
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
        return hygiene.guard(data, self.k, ["true"])

    def test_edit_tools(self):
        for tool in ("Write", "Edit", "MultiEdit"):
            d = self.edit("/tmp/notes.md", tool)
            self.assertIn("/tmp/notes.md is outside", d["hookSpecificOutput"]["permissionDecisionReason"])
        self.assertIsNone(self.edit(self.root / "notes.md"))
        self.assertIsNone(self.edit("notes.md"))
        self.assertIsNone(self.edit(self.home / ".claude/CLAUDE.md"))
        self.assertIsNone(self.edit(self.home / ".config/devkit/hosts.toml"))
        wt = self.worktree(self.root, "x")
        self.assertIsNone(self.edit(wt / "f.py"))
        self.assertIsNone(self.edit(self.root / "f.py", cwd=wt))  # the repo includes its main checkout
        nb = hygiene.guard({"tool_name": "NotebookEdit", "tool_input": {"notebook_path": "/tmp/n.ipynb"},
                            "cwd": str(self.root)}, self.k, ["true"])
        self.assertEqual(nb["hookSpecificOutput"]["permissionDecision"], "deny")

    def test_outside_git_is_unrestricted(self):
        (self.tmp / "plain").mkdir()
        self.assertIsNone(self.edit("/tmp/x", cwd=self.tmp / "plain"))
        self.assertIsNone(self.decide("echo hi > /tmp/x", cwd=self.tmp / "plain"))

    def test_bash_writes(self):
        for cmd in ("echo hi > /tmp/out.txt", "make 2>>/var/tmp/err.log", "cmd &> /tmp/all.log",
                    "ls | tee -a /tmp/t.txt", "cp a.txt b.txt /tmp/", "mv x /tmp/x", "mkdir -p /tmp/work",
                    "touch ~/notes", "curl -sL -o /tmp/f https://x.invalid", "wget -O /tmp/f https://x.invalid",
                    "mktemp -d", "mktemp -p /tmp", 'echo x > "$TMPDIR/a"', "echo x > $CLAUDE_JOB_DIR/tmp/a",
                    "cd /tmp && echo hi > out", "bash -c 'echo hi > /tmp/o'", "cat > /tmp/s.sh <<'EOF'\nx\nEOF"):
            self.assertIn(".scratch", self.denied(cmd) or "", cmd)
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
        self.assertIsNotNone(self.decide("echo x > /tmp/a"))


class ReapTest(KitCase):
    def test_a_failed_prune_logs_a_short_line(self):
        class Kit:
            def prune(self, *a, **k):
                raise ValueError("x" * 100000)

            def worktrees(self, root):
                return []

        lines = []
        with mock.patch.object(hygiene.Reaper, "log", lambda self, m: lines.append(m)):
            hygiene.Reaper(Kit()).repo_pass("/r", 7)
        self.assertEqual(len(lines), 1)
        self.assertIn("/r: prune: ValueError", lines[0])
        self.assertLess(len(lines[0]), 500)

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

    def test_home_as_a_root(self):
        self.repo("home/direct")  # repos straight in $HOME, as on dev
        self.write(self.home / ".config/devkit/hygiene.toml", self.SYSTEM + 'roots = ["~"]\n')
        names = {p.name for p in hygiene.Reaper(load_kit()).repos()}
        self.assertEqual(names, {"direct", "app"})

    def test_cache_caps(self):
        cache = self.home / "caches/big"
        self.write(cache / "blob", "x" * 4096)
        self.old(cache)
        self.write(self.home / ".config/devkit/hygiene.toml", self.SYSTEM + '[cache_caps]\n"~/caches/big" = 0\n')
        self.kit("reap", "--now", check=True)
        self.assertTrue(cache.is_dir())
        self.assertEqual(list(cache.iterdir()), [])

    def test_schedule_cron_line_is_replaced_not_added(self):
        lines = []
        fake = self.write(self.tmp / "bin/crontab", "#!/bin/sh\nf=\"$HOME/crontab.txt\"\n"
                          "if [ \"$1\" = -l ]; then cat \"$f\" 2>/dev/null; else cat > \"$f\"; fi\n")
        fake.chmod(0o755)
        os.environ["PATH"] = f"{fake.parent}:{os.environ['PATH']}"
        (self.home / "crontab.txt").write_text("0 1 * * * other\n")
        for _ in range(2):
            hygiene.schedule(["/py", "/kit"], "Linux", self.home)
        lines = (self.home / "crontab.txt").read_text().splitlines()
        self.assertEqual(lines[0], "0 1 * * * other")
        self.assertEqual(sum(hygiene.CRON_TAG in l for l in lines), 1)
        self.assertIn("/kit reap", lines[1])

    def test_launchd_plist(self):
        out = hygiene.schedule(["/py", "/kit"], "Darwin", self.home, dry=True)
        plist = (self.home / "Library/LaunchAgents" / f"{hygiene.LABEL}.plist").read_text()
        self.assertIn("<string>reap</string>", plist)
        self.assertIn("600", plist)
        self.assertIn("launchd", out)

    def schedule_launchd(self, **kw):
        log = self.fake_launchctl(**kw)
        out = hygiene.schedule(["/py", "/kit"], "Darwin", self.home)
        return out, log.read_text().splitlines()

    def test_launchd_loads_into_gui_when_there_is_a_session(self):
        uid = os.getuid()
        out, calls = self.schedule_launchd()
        self.assertIn(f"launchd gui/{uid}/{hygiene.LABEL}", out)
        self.assertEqual(self.launchd_loaded(), [f"gui/{uid}/{hygiene.LABEL}"])
        self.assertIn(f"bootout user/{uid}/{hygiene.LABEL}", calls)

    def test_launchd_falls_back_to_user_domain_without_a_gui_session(self):
        uid = os.getuid()
        out, calls = self.schedule_launchd(gui=False)
        self.assertIn(f"launchd user/{uid}/{hygiene.LABEL}", out)
        self.assertNotIn("failed", out)
        self.assertEqual(self.launchd_loaded(), [f"user/{uid}/{hygiene.LABEL}"])
        self.assertFalse(any(c.startswith(f"bootstrap gui/") for c in calls))
        self.assertEqual(hygiene.launchd_loaded(hygiene.LABEL), f"user/{uid}")
        self.assertEqual(self.plist().count(hygiene.BACKGROUND), 1)
        self.assertIn("<string>reap</string>", self.plist())

    def test_launchd_falls_back_when_gui_bootstrap_fails_with_125(self):
        uid = os.getuid()
        out, calls = self.schedule_launchd(gui_bootstrap=False)
        self.assertIn(f"launchd user/{uid}/{hygiene.LABEL}", out)
        self.assertEqual(self.launchd_loaded(), [f"user/{uid}/{hygiene.LABEL}"])

    def test_launchd_reinstall_moves_the_job_out_of_the_other_domain(self):
        uid = os.getuid()
        self.schedule_launchd(gui=False)
        out, _ = self.schedule_launchd()
        self.assertEqual(self.launchd_loaded(), [f"gui/{uid}/{hygiene.LABEL}"])
        self.assertNotIn("LimitLoadToSessionType", self.plist())

    def plist(self):
        return (self.home / "Library/LaunchAgents" / f"{hygiene.LABEL}.plist").read_text()


if __name__ == "__main__":
    unittest.main()
