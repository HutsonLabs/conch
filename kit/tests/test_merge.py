"""kit merge: squash, rebase onto local main, fast-forward main, clean up (#8)."""
import json
import unittest

from kittest import KitCase


class MergeTest(KitCase):
    def setUp(self):
        super().setUp()
        self.root = self.repo(files={"f": "a\n", "g": "1\n"})
        self.wt = self.worktree(self.root, "feat")

    def merge(self, *args, cwd=None):
        return self.kit("merge", *args, cwd=cwd or self.wt)

    def log(self, ref="main"):
        return self.git(self.root, "log", "--format=%s", ref).splitlines()

    def test_squashes_commits_and_uncommitted_work_into_one(self):
        self.commit(self.wt, "x", "1\n", "first")
        self.commit(self.wt, "y", "2\n", "second")
        self.write(self.wt / "z", "3\n")
        r = self.merge("-m", "feat: x y z")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.log(), ["feat: x y z", "initial"])
        self.assertEqual(self.git(self.root, "ls-tree", "--name-only", "main").split(), ["f", "g", "x", "y", "z"])
        self.assertTrue(self.git(self.root, "rev-parse", "-q", "--verify", "refs/devkit-backup/worktree-feat"))

    def test_caller_inside_keeps_the_worktree(self):
        self.commit(self.wt, "x", "1\n")
        r = self.merge()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue(self.wt.exists())
        self.assertIn("kept", r.stdout + r.stderr)

    def test_from_the_main_checkout_removes_worktree_and_branch(self):
        self.commit(self.wt, "x", "1\n")
        r = self.merge("worktree-feat", cwd=self.root)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertFalse(self.wt.exists())
        self.assertEqual(self.git(self.root, "branch", "--list", "worktree-feat"), "")
        self.assertEqual((self.root / "x").read_text(), "1\n")  # main's checkout fast-forwarded

    def jobs(self):
        return [(j["kind"], j["name"], j["state"], j["note"]) for j in
                json.loads(self.kit("jobs", "--json", cwd=self.root).stdout)["jobs"] if j["kind"] == "merge"]

    def test_a_landing_is_a_job(self):
        self.merge()  # nothing to land: no job
        self.assertEqual(self.jobs(), [])
        self.commit(self.wt, "f", "theirs\n", "f one way")
        self.commit(self.root, "f", "ours\n", "f another")
        self.assertEqual(self.merge().returncode, 1)
        self.assertEqual(self.jobs(), [("merge", "worktree-feat", "failed", "did not land on main")])
        self.git(self.wt, "rebase", "--abort")
        self.git(self.wt, "reset", "-q", "--hard", "main")
        self.commit(self.wt, "x", "1\n", "add x")
        self.assertEqual(self.merge().returncode, 0)
        self.assertEqual(self.jobs()[0], ("merge", "worktree-feat", "ok", "landed on main"))

    def test_keep_flag(self):
        self.commit(self.wt, "x", "1\n")
        self.merge("--keep", "worktree-feat", cwd=self.root)
        self.assertTrue(self.wt.exists())

    def test_one_commit_keeps_its_message(self):
        self.commit(self.wt, "x", "1\n", "add x")
        self.merge()
        self.assertEqual(self.log()[0], "add x")

    def test_several_commits_without_message_lists_them(self):
        self.commit(self.wt, "x", "1\n", "add x")
        self.commit(self.wt, "y", "1\n", "add y")
        self.merge()
        body = self.git(self.root, "log", "-1", "--format=%B", "main")
        self.assertTrue(body.startswith("add x"))
        self.assertIn("add y", body)

    def test_no_squash_keeps_history(self):
        self.commit(self.wt, "x", "1\n", "add x")
        self.commit(self.wt, "y", "1\n", "add y")
        self.merge("--no-squash")
        self.assertEqual(self.log(), ["add y", "add x", "initial"])

    def publish(self):
        """A bare origin with the branch pushed: its commits are published."""
        bare = self.tmp / "origin.git"
        self.git(self.tmp, "init", "-q", "--bare", str(bare))
        self.git(self.root, "remote", "add", "origin", str(bare))
        self.git(self.wt, "push", "-q", "origin", "HEAD")

    def test_no_squash_published_branch_lands_as_a_merge_commit(self):
        self.commit(self.root, "g", "2\n", "main moved")
        self.commit(self.wt, "x", "1\n", "add x")
        self.commit(self.wt, "y", "1\n", "add y")
        tip = self.git(self.wt, "rev-parse", "HEAD")
        self.publish()
        r = self.merge("--no-squash")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.git(self.root, "rev-parse", "main^2"), tip, "the pushed commits keep their SHAs")
        self.assertEqual(self.git(self.root, "log", "-1", "--format=%s", "main^1"), "main moved")
        self.assertEqual(self.git(self.root, "ls-tree", "--name-only", "main").split(), ["f", "g", "x", "y"])
        self.assertEqual(self.git(self.root, "status", "--porcelain", "--untracked-files=no"), "", "the main checkout follows")

    def test_no_squash_branch_with_merges_keeps_them(self):
        self.commit(self.root, "g", "2\n", "main moved")
        self.git(self.wt, "switch", "-q", "-c", "side")
        self.commit(self.wt, "s", "1\n", "side work")
        self.git(self.wt, "switch", "-q", "worktree-feat")
        self.commit(self.wt, "x", "1\n", "add x")
        self.git(self.wt, "merge", "-q", "--no-ff", "side", "-m", "merge side")
        tip = self.git(self.wt, "rev-parse", "HEAD")
        r = self.merge("--no-squash")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.git(self.root, "rev-parse", "main^2"), tip)
        self.assertIn("merge side", self.log())

    def test_no_squash_merge_conflict_leaves_main_untouched(self):
        self.commit(self.root, "f", "ours\n")
        moved = self.git(self.root, "rev-parse", "main")
        self.commit(self.wt, "f", "theirs\n")
        self.publish()
        r = self.merge("--no-squash")
        self.assertEqual(r.returncode, 1)
        self.assertIn("conflicts", r.stderr)
        self.assertEqual(self.git(self.root, "rev-parse", "main"), moved)

    def test_repo_default_squash_false(self):
        self.write(self.root / ".devkit.toml", "squash = false\n")
        self.commit(self.wt, "x", "1\n", "add x")
        self.commit(self.wt, "y", "1\n", "add y")
        r = self.merge()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.log()[:2], ["add y", "add x"])

    def test_squash_flag_overrides_the_repo_default(self):
        self.write(self.root / ".devkit.toml", "squash = false\n")
        self.commit(self.wt, "x", "1\n", "add x")
        self.commit(self.wt, "y", "1\n", "add y")
        self.merge("--squash", "-m", "both")
        self.assertEqual(self.log()[0], "both")

    def test_rebases_onto_a_moved_main(self):
        self.commit(self.root, "g", "2\n", "main moved")
        self.commit(self.wt, "x", "1\n", "add x")
        r = self.merge()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.log(), ["add x", "main moved", "initial"])

    def test_conflict_is_left_open_and_main_untouched(self):
        before = self.git(self.root, "rev-parse", "main")
        self.commit(self.root, "f", "ours\n")
        moved = self.git(self.root, "rev-parse", "main")
        self.commit(self.wt, "f", "theirs\n")
        r = self.merge()
        self.assertEqual(r.returncode, 1)
        self.assertIn("conflict", (r.stdout + r.stderr).lower())
        self.assertEqual(self.git(self.root, "rev-parse", "main"), moved)
        self.assertNotEqual(moved, before)
        status = self.git(self.wt, "status")
        self.assertIn("rebase", status)

    def test_main_checked_out_nowhere_moves_the_ref(self):
        self.git(self.root, "switch", "-q", "-c", "elsewhere")
        self.commit(self.wt, "x", "1\n", "add x")
        r = self.merge()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.log(), ["add x", "initial"])
        self.assertEqual(self.git(self.root, "branch", "--show-current"), "elsewhere")

    def test_unrelated_local_changes_in_main_checkout_survive(self):
        self.write(self.root / "g", "local edit\n")
        self.commit(self.wt, "x", "1\n")
        r = self.merge()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((self.root / "g").read_text(), "local edit\n")
        self.assertEqual((self.root / "x").read_text(), "1\n")

    def test_nothing_to_merge(self):
        r = self.merge()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("nothing to merge", r.stdout)

    def test_refuses_to_merge_main_into_itself(self):
        r = self.merge(cwd=self.root)
        self.assertEqual(r.returncode, 2)

    def test_stop_gate_passes_afterwards(self):
        self.git(self.root, "config", "branch.worktree-feat.claudeSession", "s1")
        self.commit(self.wt, "x", "1\n")
        self.merge()
        r = self.kit("hook", "stop", input={"session_id": "s1", "cwd": str(self.wt)})
        self.assertEqual(r.stdout.strip(), "")


if __name__ == "__main__":
    unittest.main()
