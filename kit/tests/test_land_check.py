"""`[land] check`: what must pass on the exact tree that lands before kit merge, the stop hooks or kit push
let main move. Without the setting nothing here runs (every other test module covers that kit)."""
import json
import re
import unittest
from pathlib import Path

from kittest import KitCase
from test_jj import JjCase

CHECK = '[land]\ncheck = "test ! -e BROKEN"\n'


class CheckCases:
    """The same rules for a git worktree and a jj workspace. A subclass gives self.root, self.wt and work()."""

    def merge(self, *args, cwd=None):
        return self.kit("merge", *args, cwd=cwd or self.wt)

    def main(self):
        return self.git(self.root, "rev-parse", "main")

    def stop(self, **extra):
        data = {"cwd": str(self.wt), "session_id": "s1", "last_assistant_message": "done", **self.agent(self.wt), **extra}
        r = self.kit("hook", "subagent-stop", input=data, cwd=self.root)
        return json.loads(r.stdout) if r.stdout.strip() else {}

    def refused(self, r, *words):
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        for w in ("main has not moved", str(self.wt), *words):
            self.assertIn(w, r.stderr)

    def test_a_passing_check_lands(self):
        self.setup_repo(CHECK)
        self.work("x", "1\n", "add x")
        r = self.merge()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.git(self.root, "show", "main:x"), "1")

    def test_a_failing_check_refuses_and_the_fix_lands(self):
        self.setup_repo('[land]\ncheck = "test ! -e BROKEN || { echo no BROKEN files; exit 1; }"\n')
        before = self.main()
        self.work("BROKEN", "1\n", "break it")
        self.refused(self.merge(), "exit 1", "no BROKEN files")
        self.refused(self.merge("--no-squash"))
        self.refused(self.merge(self.name, cwd=self.root))
        self.assertEqual(self.main(), before)
        self.assertEqual((self.wt / "BROKEN").read_text(), "1\n")
        (self.wt / "BROKEN").unlink()
        self.work("x", "1\n", "fix it")
        r = self.merge()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.git(self.root, "ls-tree", "--name-only", "main", "BROKEN", "x"), "x")

    def test_a_missing_command_refuses(self):
        self.setup_repo('[land]\ncheck = "no-such-command-here"\n')
        before = self.main()
        self.work("x", "1\n", "add x")
        self.refused(self.merge(), "not found")
        self.assertEqual(self.main(), before)

    def test_a_timeout_refuses_and_leaves_nothing_running(self):
        # The grandchild holds the output open: killing only the shell would wait for it.
        self.setup_repo('[land]\ncheck = "(sleep 5; touch $KIT_LAND_TREE/late) & wait"\ncheck_timeout = 1\n')
        before = self.main()
        self.work("x", "1\n", "add x")
        self.refused(self.merge(), "timed out after 1s")
        self.assertEqual(self.main(), before)
        self.assertFalse((self.wt / "late").exists())

    def test_an_unreadable_setting_on_main_refuses(self):
        # Mistyped or broken, main's setting can't be read: that is not the same as unset.
        for text in ('[land]\ncheck = "false"\ncheck_timeout = "100"\n', '[land]\ncheck = "false\n'):
            self.setup_repo(text)
            before = self.main()
            self.work("BROKEN", "1\n", "break it")
            self.refused(self.merge(), ".devkit.toml doesn't parse")
            self.assertEqual(self.main(), before)

    def test_a_setting_broken_on_main_still_counts_as_it_last_was(self):
        self.setup_repo(CHECK)
        self.commit_on_main(".devkit.toml", "[land\n")
        self.sync()
        self.work("x", "1\n", "add x")
        self.refused(self.merge(), ".devkit.toml doesn't parse")
        self.work(".devkit.toml", '[land]\ncheck = "true"\n', "fix the manifest, loosen the check")
        self.work("BROKEN", "1\n", "break it")
        self.refused(self.merge(), "test ! -e BROKEN")
        (self.wt / "BROKEN").unlink()
        self.work("y", "1\n", "unbreak it")
        r = self.merge()
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_a_broken_manifest_that_never_asked_for_a_check_changes_nothing(self):
        self.setup_repo("squash = [\n")
        self.work("x", "1\n", "add x")
        r = self.merge()
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_each_refusal_keeps_its_own_log(self):
        self.setup_repo('[land]\ncheck = "cat why; test ! -e why"\n')
        self.work("why", "first\n", "one")
        log = self.log_of(self.merge())
        self.work("why", "second\n", "two")
        again = self.log_of(self.merge())
        self.assertEqual((log.read_text(), again.read_text()), ("first\n", "second\n"))

    def log_of(self, r):
        self.assertEqual(r.returncode, 3, r.stderr)
        return Path(re.search(r"\(log: (.*?)\)", r.stderr).group(1))

    def test_a_check_that_edits_the_tree_refuses(self):
        # What it judged is not what would land.
        self.setup_repo('[land]\ncheck = "echo edited > f"\n')
        before = self.main()
        self.work("x", "1\n", "add x")
        self.refused(self.merge(), "changed while")
        self.assertEqual(self.main(), before)

    def test_every_check_of_a_list_must_pass(self):
        self.setup_repo('[land]\ncheck = ["true", "test ! -e BROKEN"]\n')
        self.work("BROKEN", "1\n", "break it")
        self.refused(self.merge(), "test ! -e BROKEN")

    def test_it_runs_on_the_rebased_tree(self):
        # Each side passes alone; only the two together fail.
        self.setup_repo('[land]\ncheck = "! { test -e one && test -e two; }"\n')
        self.work("one", "1\n", "one")
        self.commit_on_main("two", "2\n")
        before = self.main()
        self.refused(self.merge())
        self.assertEqual(self.main(), before)

    def test_a_landing_cannot_drop_or_edit_mains_check(self):
        self.setup_repo(CHECK)
        before = self.main()
        self.work("BROKEN", "1\n", "break it")
        for text in ("", '[land]\ncheck = "true"\n', "not toml ["):
            self.work(".devkit.toml", text, "loosen the check")
            self.assertIn("main has not moved", self.merge().stderr, text)
        self.assertEqual(self.main(), before)

    def test_mains_edited_checkout_does_not_switch_it_off(self):
        self.setup_repo(CHECK)
        self.write(self.root / ".devkit.toml", "")  # an uncommitted edit in the main checkout
        self.work("BROKEN", "1\n", "break it")
        self.refused(self.merge())

    def test_a_landing_that_adds_a_check_must_pass_it(self):
        self.setup_repo("")
        self.work("BROKEN", "1\n", "break it")
        self.work(".devkit.toml", CHECK, "add the check")
        self.refused(self.merge())

    def test_mains_copy_of_the_tool_can_judge_the_landing(self):
        # The landing replaces the tool with one that always passes; KIT_LAND_ROOT runs main's.
        self.setup_repo('[land]\ncheck = "sh $KIT_LAND_ROOT/tool.sh"\n', **{"tool.sh": "test ! -e $KIT_LAND_TREE/BROKEN\n"})
        self.work("tool.sh", "exit 0\n", "neuter the tool")
        self.work("BROKEN", "1\n", "break it")
        self.refused(self.merge())

    def test_no_setting_runs_nothing_and_says_nothing(self):
        self.setup_repo('[land]\ngate = "false"\n')
        self.work("BROKEN", "1\n", "land it")
        r = self.merge()
        self.assertEqual((r.returncode, r.stderr), (0, ""))
        self.assertFalse(any((self.git_common() / "devkit").glob("land-check*")))

    def git_common(self):
        return self.root / ".git"

    def test_subagent_stop_blocks_and_keeps_the_worktree(self):
        self.setup_repo(CHECK)
        before = self.main()
        self.work("BROKEN", "1\n", "break it")
        for _ in range(3):
            out = self.stop()
            self.assertEqual(out.get("decision"), "block", out)
            self.assertIn("test ! -e BROKEN", out["reason"])
        out = self.stop()  # kit lets the agent finish; the work stays where it is
        self.assertNotIn("decision", out)
        self.assertIn("still isn't in main", out["systemMessage"])
        self.assertEqual(self.main(), before)
        self.assertEqual((self.wt / "BROKEN").read_text(), "1\n")
        (self.wt / "BROKEN").unlink()
        self.work("x", "1\n", "fix it")
        self.assertIn("landed", self.stop().get("systemMessage", ""))
        self.assertFalse(self.wt.exists())

    # kit push: main can have moved without kit merge (by hand, Conch's own Land).
    def origin(self):
        self.git(self.tmp, "init", "-q", "--bare", "-b", "main", "origin.git")
        self.git(self.root, "remote", "add", "origin", str(self.tmp / "origin.git"))
        self.git(self.root, "push", "-q", "-u", "origin", "main")

    def published(self):
        return self.git(self.tmp / "origin.git", "rev-parse", "main")

    def test_push_refuses_a_main_that_fails(self):
        self.setup_repo(CHECK)
        self.origin()
        before = self.published()
        self.commit_on_main("BROKEN", "1\n")
        r = self.kit("push", cwd=self.root)
        self.assertEqual(r.returncode, 1, r.stdout)
        self.assertIn("main not pushed", r.stderr)
        self.assertEqual(self.published(), before)
        self.commit_on_main(".devkit.toml", "")  # origin's setting still counts
        self.assertEqual(self.kit("push", cwd=self.root).returncode, 1)
        self.assertEqual(self.published(), before)

    def test_push_of_what_kit_merge_checked_runs_nothing_again(self):
        self.setup_repo('[land]\ncheck = "echo run >> $KIT_LAND_ROOT/.git/runs"\n')
        self.origin()
        self.work("x", "1\n", "add x")
        self.assertEqual(self.merge().returncode, 0)
        self.write(self.root / "f", "edited\n")  # the main checkout's own edits don't matter
        r = self.kit("push", cwd=self.root)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.published(), self.main())
        self.assertEqual((self.root / ".git" / "runs").read_text(), "run\n")

    def test_push_publishes_only_the_commit_it_checked(self):
        # Main moves while push checks its tip: what moved in was never checked.
        self.setup_repo('[land]\ncheck = "sh $KIT_LAND_ROOT/.git/mv.sh; test ! -e BROKEN"\n')
        self.origin()
        self.commit_on_main("ok", "1\n")
        tip = self.main()
        self.write(self.root / ".git" / "mv.sh", f"""cd {self.root}
b=$(echo bad | git hash-object -w --stdin)
export GIT_INDEX_FILE=.git/tmpidx
git read-tree refs/heads/main
git update-index --add --cacheinfo 100644,$b,BROKEN
c=$(git commit-tree $(git write-tree) -p refs/heads/main -m UNCHECKED)
git update-ref refs/heads/main $c
""")
        r = self.kit("push", cwd=self.root)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.published(), tip)

    def test_push_refuses_when_the_files_change_under_its_check(self):
        self.setup_repo('[land]\ncheck = "echo edited > f"\n')
        self.origin()
        before = self.published()
        self.commit_on_main("ok", "1\n")
        r = self.kit("push", cwd=self.root)
        self.assertEqual(r.returncode, 1, r.stdout)
        self.assertEqual(self.published(), before)

    def test_push_checks_mains_own_commit_not_the_edits_over_it(self):
        self.setup_repo(CHECK)
        self.origin()
        self.commit_on_main("x", "1\n")
        self.write(self.root / "f", "edited\n")
        r = self.kit("push", cwd=self.root)
        self.assertEqual(r.returncode, 1, r.stdout)
        self.assertIn("uncommitted changes", r.stderr)


class GitLandCheckTest(CheckCases, KitCase):
    def setup_repo(self, manifest, **files):
        self.n = getattr(self, "n", 0) + 1
        self.root = self.repo(f"r{self.n}", files={"f": "a\n", ".devkit.toml": manifest, **files})
        self.name = "worktree-feat"
        self.wt = self.worktree(self.root, "feat")

    def work(self, rel, text, msg):
        self.write(self.wt / rel, text)
        self.git(self.wt, "add", "-A")
        self.git(self.wt, "commit", "-q", "-m", msg)

    def commit_on_main(self, rel, text):
        self.commit(self.root, rel, text)

    def sync(self):
        self.git(self.wt, "reset", "-q", "--hard", "main")

    def test_a_tag_named_like_the_branch_does_not_stand_for_it(self):
        self.setup_repo("")
        self.git(self.root, "tag", "main")
        self.commit_on_main(".devkit.toml", CHECK)
        self.git(self.wt, "reset", "-q", "--hard", "refs/heads/main")
        self.work("BROKEN", "1\n", "break it")
        r = self.merge()
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        (self.wt / "BROKEN").unlink()
        self.work("x", "1\n", "fix it")
        r = self.merge()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.git(self.root, "show", "refs/heads/main:x"), "1")

    def test_a_merge_commit_landing_is_refused(self):
        # Its tree is in no checkout, so there is nothing to run the check on.
        self.setup_repo(CHECK)
        self.work("x", "1\n", "add x")
        self.git(self.root, "update-ref", "refs/remotes/origin/feat", "worktree-feat")
        self.commit_on_main("y", "2\n")
        before = self.main()
        self.refused(self.merge("--no-squash"), "--squash")
        self.assertEqual(self.main(), before)


class JjLandCheckTest(CheckCases, JjCase):
    def setup_repo(self, manifest, **files):
        self.n = getattr(self, "n", 0) + 1
        self.root = self.repo(f"checked{self.n}", files={"f": "a\n", ".devkit.toml": manifest, **files})
        self.adopt(self.root)
        self.name = "a"
        self.wt = self.ws("a", self.root)

    def work(self, rel, text, msg):
        self.change(self.wt, rel, text, msg)

    def commit_on_main(self, rel, text):
        self.write(self.root / rel, text)
        self.jj(self.root, "commit", "-m", f"edit {rel}")
        self.jj(self.root, "bookmark", "set", "main", "-r", "@-")
        self.git(self.root, "symbolic-ref", "HEAD", "refs/heads/main")

    def sync(self):
        self.jj(self.wt, "new", "main")

    def test_landing_on_a_feature_bookmark_is_not_checked(self):
        self.setup_repo(CHECK)
        self.jj(self.root, "bookmark", "create", "feature", "-r", "main")
        self.work("BROKEN", "1\n", "break it")
        r = self.merge("--onto", "feature")
        self.assertEqual(r.returncode, 0, r.stderr)


if __name__ == "__main__":
    unittest.main()
