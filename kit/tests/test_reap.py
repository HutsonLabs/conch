"""Leftover processes in a worktree are stopped when it is removed (#10).

Which processes count (found by cwd, subdirectories included; a terminal's spared; SIGKILL after the
grace period) is tested in hut-kit's core/procs.rs; these run the hook."""
import signal
import subprocess
import unittest

from kittest import KitCase


class ReapTest(KitCase):
    def setUp(self):
        super().setUp()
        self.root = self.repo()
        self.wt = self.worktree(self.root, "feat")
        (self.wt / "sub").mkdir()

    def detached(self, cwd):
        # Popen returns once sleep has exec'd, in cwd: listed from then on
        p = subprocess.Popen(["sleep", "300"], cwd=str(cwd), start_new_session=True,
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.addCleanup(p.wait)
        self.addCleanup(p.kill)
        return p

    def test_removal_stops_them(self):
        p = self.detached(self.wt / "sub")
        outside = self.detached(self.root)
        r = self.kit("hook", "worktree-remove", input={"worktree_path": str(self.wt)})
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(p.wait(timeout=10), -signal.SIGTERM)
        self.assertIsNone(outside.poll())
        self.assertIn("stopped", r.stderr)
        self.assertFalse(self.wt.exists())

    def test_a_dirty_worktree_keeps_its_processes(self):
        p = self.detached(self.wt)
        self.write(self.wt / "wip", "x\n")
        self.kit("hook", "worktree-remove", input={"worktree_path": str(self.wt)})
        self.assertIsNone(p.poll())


if __name__ == "__main__":
    unittest.main()
