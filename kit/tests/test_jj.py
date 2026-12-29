"""jj (Jujutsu) as kit's working layer: kit jj adopt, workspaces as agent worktrees, landing through jj,
mixed mode with git worktrees from before adoption (bin/jjvcs.py)."""
import json
import os
import shutil
import subprocess
import sys
import unittest
from pathlib import Path

from kittest import KIT_ARGV, KitCase

JJ = shutil.which("jj") or next((p for p in ("/opt/homebrew/bin/jj", "/usr/local/bin/jj") if os.access(p, os.X_OK)),
                                None)


@unittest.skipUnless(JJ, "jj is not installed")
class JjCase(KitCase):
    def setUp(self):
        super().setUp()
        cfg = self.write(self.tmp / "jjconfig.toml", "")
        extra = {"JJ_CONFIG": str(cfg), "JJ_USER": "kit test", "JJ_EMAIL": "kit@test.invalid", "KIT_JJ": JJ}
        self._saved.update({k: os.environ.get(k) for k in extra if k not in self._saved})
        os.environ.update(extra)
        self.root = self.repo(files={"f": "a\nb\nc\n", "g": "1\n"})

    def jj(self, cwd, *args, check=True):
        r = subprocess.run([JJ, "--no-pager", "--color=never", *args], cwd=str(cwd), capture_output=True, text=True)
        if check and r.returncode:
            raise AssertionError(f"jj {' '.join(args)} failed: {r.stderr}")
        return r.stdout.strip()

    def adopt(self, root=None):
        return self.kit("jj", "adopt", root or self.root, check=True)

    def ws(self, name, root=None):
        """An agent worktree from the worktree-create hook: a jj workspace once adopted."""
        root = root or self.root
        r = self.kit("hook", "worktree-create", input={"name": name, "cwd": str(root)},
                     env={"CLAUDE_PROJECT_DIR": str(root)}, check=True)
        return Path(r.stdout.strip().splitlines()[-1])

    def change(self, ws, rel, text, msg=None):
        """Edits a file in a workspace and, with msg, describes it and starts a new change on top."""
        self.write(ws / rel, text)
        if msg:
            self.jj(ws, "describe", "-m", msg)
            self.jj(ws, "new")

    def log(self, ref="main", root=None):
        return self.git(root or self.root, "log", "--format=%s", ref).splitlines()

    def show(self, rel, ref="main"):
        return self.git(self.root, "show", f"{ref}:{rel}")


class AdoptTest(JjCase):
    def test_adopt_is_idempotent_and_writes_nothing_into_the_tree(self):
        r = self.kit("jj", "adopt", "--json", self.root)
        self.assertEqual(r.returncode, 0, r.stderr)
        rec = json.loads(r.stdout)
        self.assertEqual((rec["status"], rec["reason"], rec["repo"]), ("adopted", None, str(self.root)))
        self.assertTrue((self.root / ".jj").is_dir())
        self.assertEqual(self.git(self.root, "status", "--porcelain"), "")
        self.assertEqual(self.git(self.root, "branch", "--show-current"), "main")
        self.assertIn('bookmarks(exact:"main")', self.jj(self.root, "config", "get", 'revset-aliases."trunk()"'))
        self.assertIn("/.worktrees/", (self.root / ".git" / "info" / "exclude").read_text())
        r = self.kit("jj", "adopt", "--json", self.root)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(r.stdout)["status"], "already")
        self.assertEqual((self.root / ".git" / "info" / "exclude").read_text().count("/.worktrees/"), 1)
        r = self.kit("jj", "status", "--json", self.root)
        self.assertEqual(json.loads(r.stdout)["status"], "adopted")

    def test_status_of_a_git_only_repo(self):
        r = self.kit("jj", "status", "--json", self.root)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(r.stdout)["status"], "not-adopted")

    def test_tracks_the_integration_branch_on_origin(self):
        origin = self.tmp / "origin.git"
        self.git(self.tmp, "init", "-q", "--bare", "-b", "main", str(origin))
        self.git(self.root, "remote", "add", "origin", str(origin))
        self.git(self.root, "push", "-q", "-u", "origin", "main")
        self.adopt()
        self.assertIn("@origin", self.jj(self.root, "bookmark", "list", "--tracked", "main"))

    def skipped(self, *args, slug):
        r = self.kit("jj", "adopt", "--json", *args)
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        rec = json.loads(r.stdout.splitlines()[-1])
        self.assertEqual((rec["status"], rec["reason"]), ("skipped", slug))
        self.assertRegex(r.stderr, rf"^kit jj adopt: \S+: {slug}: ")
        return rec

    def test_skips_with_stable_slugs(self):
        self.skipped(self.tmp / "nowhere", slug="not-a-repo")
        (self.root / ".git" / "rebase-merge").mkdir()
        self.skipped(self.root, slug="mid-rebase")
        (self.root / ".git" / "rebase-merge").rmdir()
        (self.root / ".git" / "MERGE_HEAD").write_text(self.git(self.root, "rev-parse", "HEAD") + "\n")
        self.skipped(self.root, slug="mid-merge")
        (self.root / ".git" / "MERGE_HEAD").unlink()
        r = self.kit("jj", "adopt", "--json", self.root, env={"KIT_JJ": ""})
        self.assertEqual(json.loads(r.stdout)["reason"], "no-jj")
        self.assertFalse((self.root / ".jj").exists())

    def test_a_failed_init_leaves_no_half_made_jj(self):
        fake = self.write(self.tmp / "fakejj", f"""#!/bin/sh
case "$*" in *"git init"*) mkdir -p .jj/repo; echo boom >&2; exit 1 ;; esac
exec {JJ} "$@"
""")
        fake.chmod(0o755)
        r = self.kit("jj", "adopt", "--json", self.root, env={"KIT_JJ": str(fake)})
        rec = json.loads(r.stdout)
        self.assertEqual((r.returncode, rec["reason"]), (1, "jj-init-failed"), r.stderr)
        self.assertIn("boom", rec["detail"])
        self.assertFalse((self.root / ".jj").exists())
        self.adopt()

    def test_one_skip_among_several_exits_1(self):
        r = self.kit("jj", "adopt", self.root, self.tmp / "nowhere")
        self.assertEqual(r.returncode, 1)
        self.assertTrue((self.root / ".jj").is_dir())
        self.assertIn("adopted", r.stdout)

    def test_usage_errors_exit_2(self):
        self.assertEqual(self.kit("jj", "adopt", "--bogus").returncode, 2)
        self.assertEqual(self.kit("jj", "adopt", "--all", self.root).returncode, 2)
        self.assertEqual(self.kit("jj", "frobnicate").returncode, 2)

    def test_dry_run_changes_nothing(self):
        r = self.kit("jj", "adopt", "--dry-run", "--json", self.root)
        self.assertEqual(json.loads(r.stdout)["status"], "adopted")
        self.assertFalse((self.root / ".jj").exists())

    def test_install_writes_the_jj_config(self):
        self.kit("install", "--profile", "generic", check=True)
        path = self.home / ".config" / "jj" / "conf.d" / "devkit.toml"
        text = path.read_text()
        self.assertEqual(path, self.home / ".config" / "jj" / "conf.d" / "devkit.toml")
        for want in ("[merge-tools.kit-union-sorted]", "jj-regen", "$output", 'CLAUDECODE', 'editor = "false"',
                     'conflict-marker-style = "git"', "auto-update-stale = true"):
            self.assertIn(want, text)
        r = subprocess.run([JJ, "config", "get", "merge-tools.kit-regen.program"], capture_output=True, text=True,
                           env={**os.environ, "JJ_CONFIG": str(path.parent)})
        self.assertEqual(r.stdout.strip(), str(self.home / ".local/libexec/kit/kit"), r.stderr)  # jj parses it


class WorkspaceTest(JjCase):
    def setUp(self):
        super().setUp()
        self.adopt()

    def test_create_makes_a_colocated_workspace_on_main(self):
        ws = self.ws("a")
        self.assertEqual(ws, self.root / ".worktrees" / "a")
        self.assertTrue((ws / ".jj").is_dir() and (ws / ".git").is_file())
        self.assertEqual(self.git(ws, "rev-parse", "HEAD"), self.git(self.root, "rev-parse", "main"))
        self.assertEqual(self.git(ws, "branch", "--show-current"), "")
        self.assertIn("a:", self.jj(self.root, "workspace", "list"))
        self.assertEqual(self.ws("a"), ws)  # again: the same path

    def test_remove_forgets_a_clean_workspace_and_keeps_one_with_work(self):
        a, b = self.ws("a"), self.ws("b")
        r = self.kit("hook", "worktree-remove", input={"worktree_path": str(a)})
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertFalse(a.exists())
        self.assertNotIn("a:", self.jj(self.root, "workspace", "list"))
        self.assertNotIn(".worktrees/a", self.git(self.root, "worktree", "list"))
        self.change(b, "x", "1\n", "add x")
        r = self.kit("hook", "worktree-remove", input={"worktree_path": str(b)})
        self.assertEqual(r.returncode, 1)
        self.assertTrue(b.exists())
        self.assertIn("not in main", r.stderr)

    def test_listing_and_prune(self):
        a, b = self.ws("a"), self.ws("b")
        self.change(a, "x", "1\n", "add x")
        rows = {r["workspace"]: r for r in json.loads(self.kit("list", "--json", cwd=self.root).stdout)["worktrees"]}
        self.assertEqual((rows["a"]["ahead"], rows["a"]["state"]), (1, "ahead"))
        self.assertEqual((rows["b"]["ahead"], rows["b"]["state"]), (0, "empty"))
        self.assertIn("a@", self.kit("list", cwd=self.root).stdout)
        r = self.kit("prune", "--min-age", "0", cwd=self.root)
        self.assertIn("removed b@", r.stdout)
        self.assertFalse(b.exists())
        self.assertTrue(a.exists())

    def test_tidy_lands_and_removes_workspaces(self):
        a, b = self.ws("a"), self.ws("b")
        self.change(a, "x", "1\n", "add x")
        os.utime(b / ".git", (0, 0))  # not "just created"
        admin = Path(self.git(b, "rev-parse", "--absolute-git-dir")) / "gitdir"
        os.utime(admin, (0, 0))
        r = self.kit("tidy", "--local", "--land", cwd=self.root)
        self.assertIn("landed a@", r.stdout)
        self.assertIn("removed b@", r.stdout)
        self.assertEqual(self.log(), ["add x", "initial"])
        self.assertFalse(b.exists())

    def test_statusline_in_a_workspace(self):
        a = self.ws("a")
        self.change(a, "x", "1\n", "add x")
        r = self.kit("statusline", input={"cwd": str(a)})
        self.assertTrue(r.stdout.startswith("a@ · ↑1"), r.stdout)

    def test_context_names_jj(self):
        r = self.kit("hook", "context", input={"cwd": str(self.root), "hook_event_name": "SessionStart"})
        self.assertIn("jj repo (colocated with git)", r.stdout)


class MergeTest(JjCase):
    def setUp(self):
        super().setUp()
        self.adopt()
        self.a = self.ws("a")

    def merge(self, *args, cwd=None):
        return self.kit("merge", *args, cwd=cwd or self.a)

    def test_single_change_keeps_its_description(self):
        self.change(self.a, "x", "1\n", "add x\n\nwhy x")
        r = self.merge()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("merged a into main @", r.stdout)
        self.assertEqual(self.log(), ["add x", "initial"])
        self.assertIn("why x", self.git(self.root, "log", "-1", "--format=%B", "main"))
        self.assertTrue(self.a.exists())  # you're in it
        self.assertEqual(self.merge().stdout.strip(), "kit merge: nothing to merge from a")

    def test_a_stack_lands_as_it_is(self):
        self.change(self.a, "x", "1\n", "add x")
        self.jj(self.a, "new")  # an empty change in the middle doesn't land
        self.change(self.a, "y", "2\n", "add y")
        r = self.merge()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.log(), ["add y", "add x", "initial"])

    def test_the_repo_can_ask_for_one_commit(self):
        self.write(self.root / ".devkit.toml", "squash = true\n")
        self.change(self.a, "x", "1\n", "add x")
        self.change(self.a, "y", "2\n", "add y")
        self.assertEqual(self.merge().returncode, 0)
        self.assertEqual(self.log(), ["add x", "initial"])

    def test_a_message_makes_the_stack_one_change(self):
        self.change(self.a, "x", "1\n", "add x")
        self.change(self.a, "y", "2\n", "add y")
        self.assertEqual(self.merge("-m", "add both").returncode, 0)
        self.assertEqual(self.log(), ["add both", "initial"])

    def test_squash_lands_one_change_with_bullets(self):
        self.change(self.a, "x", "1\n", "add x")
        self.change(self.a, "y", "2\n", "add y")
        self.write(self.a / "z", "3\n")  # the working copy lands too
        r = self.merge("--squash")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.log(), ["add x", "initial"])
        body = self.git(self.root, "log", "-1", "--format=%B", "main")
        self.assertIn("- add y", body)
        self.assertIn("- a: uncommitted work", body)
        self.assertEqual(self.git(self.root, "ls-tree", "--name-only", "main").split(), ["f", "g", "x", "y", "z"])

    def test_message_and_working_copy_only(self):
        self.write(self.a / "x", "1\n")
        r = self.merge("-m", "feat: x")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.log(), ["feat: x", "initial"])

    def test_no_squash_keeps_every_change(self):
        self.change(self.a, "x", "1\n", "add x")
        self.change(self.a, "y", "2\n", "add y")
        r = self.merge("--no-squash")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.log(), ["add y", "add x", "initial"])

    def test_from_the_main_checkout_by_name_removes_the_workspace(self):
        self.change(self.a, "x", "1\n", "add x")
        r = self.merge("a", cwd=self.root)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertFalse(self.a.exists())
        self.assertEqual((self.root / "x").read_text(), "1\n")

    def test_main_checkout_follows_keeping_its_edits_and_branch(self):
        self.write(self.root / "g", "edited in main checkout\n")
        self.change(self.a, "x", "1\n", "add x")
        r = self.merge()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((self.root / "x").read_text(), "1\n")
        self.assertEqual((self.root / "g").read_text(), "edited in main checkout\n")
        self.assertEqual(self.git(self.root, "branch", "--show-current"), "main")
        self.assertEqual(self.git(self.root, "rev-parse", "HEAD"), self.git(self.root, "rev-parse", "main"))
        self.assertEqual(self.show("g"), "1")  # the edit stays uncommitted
        b = self.ws("b")  # and again: HEAD stays attached
        self.change(b, "y", "2\n", "add y")
        self.assertEqual(self.merge(cwd=b).returncode, 0)
        self.assertEqual(self.git(self.root, "branch", "--show-current"), "main")
        self.assertEqual((self.root / "y").read_text(), "2\n")

    def test_rebases_onto_main_that_moved(self):
        b = self.ws("b")
        self.change(self.a, "x", "1\n", "add x")
        self.change(b, "y", "2\n", "add y")
        self.assertEqual(self.merge().returncode, 0)
        r = self.merge(cwd=b)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.log(), ["add y", "add x", "initial"])

    def test_conflict_stops_cleanly_then_lands_after_the_fix(self):
        b = self.ws("b")
        self.change(self.a, "f", "a\nB from a\nc\n", "a edits f")
        self.change(b, "f", "a\nB from b\nc\n", "b edits f")
        self.assertEqual(self.merge().returncode, 0)
        main = self.git(self.root, "rev-parse", "main")
        r = self.merge(cwd=b)
        self.assertEqual(r.returncode, 1, r.stdout)
        self.assertIn("jj new", r.stderr)
        self.assertIn("`jj squash -u`", r.stderr)
        self.assertIn("f", r.stderr)
        self.assertEqual(self.git(self.root, "rev-parse", "main"), main)
        gitdir = Path(self.git(b, "rev-parse", "--absolute-git-dir"))
        self.assertFalse((gitdir / "rebase-merge").exists() or (gitdir / "rebase-apply").exists())
        change = self.jj(b, "log", "--no-graph", "-r", "roots(conflicts())", "-T", "change_id")
        self.jj(b, "new", change)
        self.write(b / "f", "a\nB from both\nc\n")
        self.jj(b, "squash", "-u")
        r = self.merge(cwd=b)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.show("f"), "a\nB from both\nc")
        self.assertEqual(self.log()[:2], ["b edits f", "a edits f"])

    def test_union_sorted_resolves_itself(self):
        self.change(self.a, ".gitattributes", "CODEOWNERS merge=kit-union-sorted\n", "attrs")
        self.write(self.a / "CODEOWNERS", "/a @x\n")
        self.jj(self.a, "describe", "-m", "owners")
        self.jj(self.a, "new")
        self.assertEqual(self.merge().returncode, 0)
        one, two = self.ws("one"), self.ws("two")
        self.change(one, "CODEOWNERS", "/a @x\n/c @z\n", "c")
        self.change(two, "CODEOWNERS", "/a @x\n/b @y\n", "b")
        self.assertEqual(self.merge(cwd=one).returncode, 0)
        r = self.merge(cwd=two)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.show("CODEOWNERS"), "/a @x\n/b @y\n/c @z")

    def test_regen_keeps_main_side_and_regenerates(self):
        gen = ("import pathlib\nP = pathlib.Path\n"
               "P('gen.txt').write_text(''.join(sorted(p.read_text() for p in P('in').glob('*'))))\n")
        for rel, text in {"gen.py": gen, "in/a": "a\n", "gen.txt": "a\n", ".gitattributes": "gen.txt merge=kit-regen\n",
                          ".devkit.toml": f'[[merge]]\npath = "gen.txt"\nrun = "{sys.executable} gen.py"\n'}.items():
            self.write(self.a / rel, text)
        self.jj(self.a, "describe", "-m", "gen")
        self.assertEqual(self.merge().returncode, 0)
        one, two = self.ws("one"), self.ws("two")
        for ws, name in ((one, "c"), (two, "b")):
            self.write(ws / "in" / name, f"{name}\n")
            subprocess.run([sys.executable, "gen.py"], cwd=ws, check=True)
            self.jj(ws, "describe", "-m", f"add {name}")
        self.assertEqual(self.merge(cwd=one).returncode, 0)
        r = self.merge(cwd=two)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.show("gen.txt"), "a\nb\nc", r.stderr)
        self.assertEqual(self.log()[:2], ["add b", "add c"])


class MixedModeTest(JjCase):
    def test_git_worktree_from_before_adoption_lands_through_git(self):
        old = self.worktree(self.root, "old")
        self.commit(old, "o", "o\n", "old work")
        self.write(self.root / "g", "local edit\n")
        self.adopt()
        new = self.ws("new")
        self.assertTrue((new / ".jj").is_dir())
        self.assertFalse((old / ".jj").exists())
        rows = json.loads(self.kit("list", "--json", cwd=self.root).stdout)["worktrees"]
        self.assertIn("worktree-old", [r["branch"] for r in rows])
        r = self.kit("merge", cwd=old)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.log(), ["old work", "initial"])
        self.assertEqual((self.root / "o").read_text(), "o\n")
        self.assertEqual((self.root / "g").read_text(), "local edit\n")
        self.assertEqual(self.git(self.root, "branch", "--show-current"), "main")
        # jj's main checkout sits on the new main, with no stray copy of its edits left behind
        self.assertEqual(self.jj(self.root, "log", "--no-graph", "-r", "default@-", "-T", "commit_id"),
                         self.git(self.root, "rev-parse", "main"))
        self.assertEqual(self.jj(self.root, "log", "--no-graph", "-r", "heads(all()) ~ ::(default@ | new@)",
                                 "-T", 'change_id ++ "\\n"'), "")
        self.change(new, "n", "n\n", "new work")
        r = self.kit("merge", cwd=new)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.log()[:2], ["new work", "old work"])


class HookTest(JjCase):
    def setUp(self):
        super().setUp()
        self.adopt()
        self.a = self.ws("a")

    def stop(self, **extra):
        data = {"cwd": str(self.a), "session_id": "s1", **self.agent(self.a), "last_assistant_message": "done", **extra}
        r = self.kit("hook", "subagent-stop", input=data, cwd=self.a)
        return json.loads(r.stdout) if r.stdout.strip() else {}

    def test_undescribed_change_blocks_once_then_stays(self):
        self.write(self.a / "x", "1\n")
        out = self.stop()
        self.assertEqual(out.get("decision"), "block")
        self.assertIn("jj describe -m", out["reason"])
        out = self.stop(stop_hook_active=True)
        self.assertIn("a@ not landed", out.get("systemMessage", ""))
        self.assertEqual(self.log(), ["initial"])
        self.assertEqual((self.a / "x").read_text(), "1\n")
        self.jj(self.a, "describe", "-m", "add x")
        self.assertIn("landed a@", self.stop().get("systemMessage", ""))
        self.assertEqual(self.log(), ["add x", "initial"])

    def test_a_landing_from_the_stop_hook_is_a_job(self):
        self.change(self.a, "x", "1\n", "add x")
        self.stop()
        jobs = json.loads(self.kit("jobs", "--json", cwd=self.root).stdout)["jobs"]
        landed = [j for j in jobs if j["kind"] == "merge"]
        self.assertEqual([j["state"] for j in landed], ["ok"], jobs)
        self.assertRegex(landed[0]["note"], r"^landed on main @ [0-9a-f]{8}$")

    def test_described_change_lands_without_blocking(self):
        self.change(self.a, "x", "1\n", "add x")
        out = self.stop()
        self.assertIn("landed a@", out.get("systemMessage", ""))
        self.assertEqual(self.log(), ["add x", "initial"])

    def test_nothing_to_land_removes_it(self):
        self.assertEqual(self.stop(), {})
        self.assertFalse(self.a.exists())

    def test_stop_lists_a_subagent_workspace_with_work(self):
        self.git(self.root, "config", "devkitWorkspace.a.claudeSession", "main-session")
        self.change(self.a, "x", "1\n", "add x")
        r = self.kit("hook", "stop", input={"cwd": str(self.root), "session_id": "main-session"}, cwd=self.root)
        out = json.loads(r.stdout)
        self.assertEqual(out["decision"], "block")
        self.assertIn("a@ (1 change(s) not in main)", out["reason"])


class LandTargetTest(JjCase):
    """A workspace's land-target file (kit merge --onto, or term.hut) lands it on a feature bookmark."""

    def setUp(self):
        super().setUp()
        self.adopt()
        self.jj(self.root, "bookmark", "create", "feat", "-r", "main")
        self.a = self.ws("a")
        self.main = self.git(self.root, "rev-parse", "main")

    def target_file(self, ws):
        return Path(self.git(ws, "rev-parse", "--path-format=absolute", "--git-dir")) / "devkit" / "land-target"

    def pin(self, ws, name):
        f = self.target_file(ws)
        f.parent.mkdir(exist_ok=True)
        f.write_text(name + "\n")

    def test_onto_writes_the_file_and_lands_on_the_bookmark_only(self):
        self.change(self.a, "x", "1\n", "add x")
        r = self.kit("merge", "--onto", "feat", "--keep", "a", cwd=self.root)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("merged a into feat @", r.stdout)
        self.assertEqual(self.target_file(self.a).read_text(), "feat\n")
        self.assertEqual(self.log("feat"), ["add x", "initial"])
        self.assertEqual(self.git(self.root, "rev-parse", "main"), self.main)
        self.assertEqual(self.git(self.root, "branch", "--show-current"), "main")
        self.assertFalse((self.root / "x").exists())
        # plain kit merge follows the file; the workspace is landed (not "ahead of main") everywhere
        self.change(self.a, "y", "2\n", "add y")
        r = self.kit("merge", cwd=self.a)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.log("feat"), ["add y", "add x", "initial"])
        self.assertEqual(self.git(self.root, "rev-parse", "main"), self.main)
        row = next(r for r in json.loads(self.kit("list", "--json", cwd=self.root).stdout)["worktrees"]
                   if r["workspace"] == "a")
        self.assertEqual((row["ahead"], row["target"]), (0, "feat"))
        self.assertIn("→ feat", self.kit("statusline", input={"cwd": str(self.a)}).stdout)
        r = self.kit("hook", "worktree-remove", input={"worktree_path": str(self.a)})
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertFalse(self.a.exists())

    def test_subagent_stop_lands_on_the_file_target(self):
        self.pin(self.a, "feat")
        self.change(self.a, "x", "1\n", "add x")
        data = {"cwd": str(self.a), "session_id": "s1", **self.agent(self.a), "last_assistant_message": "done"}
        r = self.kit("hook", "subagent-stop", input=data, cwd=self.a)
        out = json.loads(r.stdout)
        self.assertIn("landed a@ in feat", out.get("systemMessage", ""))
        self.assertEqual(self.log("feat"), ["add x", "initial"])
        self.assertEqual(self.git(self.root, "rev-parse", "main"), self.main)
        self.assertFalse(self.a.exists())

    def test_stop_measures_a_workspace_against_its_target(self):
        self.git(self.root, "config", "devkitWorkspace.a.claudeSession", "main-session")
        self.pin(self.a, "feat")
        self.change(self.a, "x", "1\n", "add x")
        stop = {"cwd": str(self.root), "session_id": "main-session"}
        out = json.loads(self.kit("hook", "stop", input=stop, cwd=self.root).stdout)
        self.assertEqual(out["decision"], "block")
        self.assertIn("a@ (1 change(s) not in feat)", out["reason"])
        self.assertIn("isn't in feat yet", out["reason"])
        self.assertEqual(self.kit("merge", "--keep", "a", cwd=self.root).returncode, 0)
        r = self.kit("hook", "stop", input=stop, cwd=self.root)
        self.assertNotIn("block", r.stdout)  # landed on feat: nothing pending, though main lacks it

    def test_tidy_treats_a_workspace_landed_on_its_target_as_merged(self):
        self.change(self.a, "x", "1\n", "add x")
        self.assertEqual(self.kit("merge", "--onto", "feat", "--keep", "a", cwd=self.root).returncode, 0)
        b = self.ws("b")
        self.pin(b, "feat")
        self.change(b, "y", "2\n", "add y")
        for ws in (self.a, b):
            os.utime(Path(self.git(ws, "rev-parse", "--absolute-git-dir")) / "gitdir", (0, 0))
        r = self.kit("tidy", "--local", cwd=self.root)
        self.assertIn("removed a@ → feat", r.stdout)
        self.assertIn("b@ → feat (↑1)", r.stdout)
        self.assertFalse(self.a.exists())
        r = self.kit("tidy", "--local", "--land", cwd=self.root)
        self.assertIn("landed b@ → feat", r.stdout)
        self.assertEqual(self.log("feat"), ["add y", "add x", "initial"])
        self.assertEqual(self.git(self.root, "rev-parse", "main"), self.main)

    def test_a_missing_bookmark_is_an_error_and_keeps_the_work(self):
        self.change(self.a, "x", "1\n", "add x")
        r = self.kit("merge", "--onto", "nope", cwd=self.a)
        self.assertEqual(r.returncode, 2)
        self.assertEqual(len(r.stderr.strip().splitlines()), 1, r.stderr)
        self.assertIn("nope", r.stderr)
        self.assertFalse(self.target_file(self.a).exists())
        self.pin(self.a, "nope")
        r = self.kit("merge", cwd=self.a)
        self.assertEqual(r.returncode, 2)
        self.assertIn("nope is not a local bookmark", r.stderr)
        self.assertNotIn("nope", self.jj(self.root, "bookmark", "list"))
        r = self.kit("hook", "worktree-remove", input={"worktree_path": str(self.a)})
        self.assertEqual(r.returncode, 1)
        self.assertIn("land target nope is not a bookmark", r.stderr)
        self.assertTrue(self.a.exists())
        self.assertEqual(self.git(self.root, "rev-parse", "main"), self.main)

    def test_a_git_worktree_ignores_the_file(self):
        old = self.worktree(self.root, "old")
        self.commit(old, "o", "o\n", "old work")
        self.pin(old, "feat")
        self.assertEqual(self.kit("merge", "--onto", "feat", cwd=old).returncode, 2)
        r = self.kit("merge", cwd=old)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.log(), ["old work", "initial"])

    def concurrent(self, *extra):
        self.change(self.a, "x", "1\n", "add x")
        self.change(self.a, "y", "2\n", "add y")
        procs = [subprocess.Popen([*KIT_ARGV, "merge", *extra, "a"], cwd=self.root,
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) for _ in range(2)]
        outs = [(lambda o: (p.returncode, *o))(p.communicate(timeout=120)) for p in procs]
        for code, out, err in outs:
            self.assertEqual(code, 0, out + err)
        self.assertEqual(sorted("merged a into" in out for _, out, _ in outs), [False, True], outs)
        self.assertTrue(any("nothing to merge from a" in out for _, out, _ in outs), outs)
        self.assertEqual(self.log("feat" if "--onto" in extra else "main"), ["add y", "add x", "initial"])
        self.assertEqual(self.jj(self.root, "log", "--no-graph", "-r", "divergent()", "-T", 'change_id ++ "\\n"'), "")

    def test_two_concurrent_merges_land_once(self):
        self.concurrent("--keep")

    def test_two_concurrent_merges_land_once_removing_the_workspace(self):
        self.concurrent("--onto", "feat")


class SubmoduleTest(JjCase):
    def test_gitlinks_survive_landing(self):
        self.git(self.tmp, "config", "--global", "protocol.file.allow", "always")
        sub = self.repo("sub", files={"s": "1\n"})
        self.git(self.root, "submodule", "add", "-q", str(sub), "sm")
        self.git(self.root, "commit", "-qm", "add sm")
        link = self.git(self.root, "ls-tree", "main", "sm")
        self.adopt()
        a = self.ws("a")
        self.change(a, "x", "1\n", "add x")
        r = self.kit("merge", cwd=a)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.git(self.root, "ls-tree", "main", "sm"), link)
        self.assertTrue(link.startswith("160000 commit"))


if __name__ == "__main__":
    unittest.main()
