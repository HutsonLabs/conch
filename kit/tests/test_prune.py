"""kit prune: remove merged, clean, idle worktrees (#9)."""
import unittest

from kittest import KitCase


class PruneTest(KitCase):
    def setUp(self):
        super().setUp()
        self.root = self.repo()
        self.done = self.worktree(self.root, "done")
        self.commit(self.done, "a", "1\n")
        self.git(self.root, "merge", "-q", "--ff-only", "worktree-done")
        self.open = self.worktree(self.root, "open")
        self.commit(self.open, "b", "1\n")

    def prune(self, *args, cwd=None):
        r = self.kit("prune", *args, cwd=cwd or self.root)
        self.assertEqual(r.returncode, 0, r.stderr)
        return r

    def test_removes_merged_and_keeps_unmerged(self):
        r = self.prune("--min-age", "0s")
        self.assertFalse(self.done.exists())
        self.assertEqual(self.git(self.root, "branch", "--list", "worktree-done"), "")
        self.assertTrue(self.open.exists())
        self.assertIn("worktree-done", r.stdout)

    def test_dry_run_only_reports(self):
        r = self.prune("--min-age", "0s", "--dry-run")
        self.assertTrue(self.done.exists())
        self.assertIn("worktree-done", r.stdout)

    def test_young_worktrees_are_kept_by_default(self):
        self.prune()
        self.assertTrue(self.done.exists())

    def test_dirty_worktrees_are_kept(self):
        self.write(self.done / "wip", "x\n")
        self.prune("--min-age", "0s")
        self.assertTrue(self.done.exists())

    def test_working_agents_are_kept(self):
        self.kit("hook", "prompt", input={"session_id": "s", "cwd": str(self.done)}, check=True)
        self.prune("--min-age", "0s")
        self.assertTrue(self.done.exists())

    def test_the_callers_worktree_is_kept(self):
        self.prune("--min-age", "0s", cwd=self.done)
        self.assertTrue(self.done.exists())

    def test_only_agent_worktrees_are_pruned(self):
        elsewhere = self.tmp / "elsewhere"
        self.git(self.root, "worktree", "add", "-q", "-b", "side", str(elsewhere), "main")
        self.prune("--min-age", "0s")
        self.assertTrue(elsewhere.exists())


if __name__ == "__main__":
    unittest.main()
