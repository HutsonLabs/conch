"""Leftover processes in a worktree are stopped when it is removed (#10)."""
import os
import pty
import signal
import subprocess
import time
import unittest

from kittest import KitCase, load_kit


class ReapTest(KitCase):
    def setUp(self):
        super().setUp()
        self.k = load_kit()
        self.root = self.repo()
        self.wt = self.worktree(self.root, "feat")
        (self.wt / "sub").mkdir()

    def detached(self, cwd):
        p = subprocess.Popen(["sleep", "300"], cwd=str(cwd), start_new_session=True,
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.addCleanup(self.kill, p.pid)
        return p

    def kill(self, pid):
        try:
            os.kill(pid, signal.SIGKILL)
            os.waitpid(pid, 0)
        except (ProcessLookupError, ChildProcessError):
            pass

    def wait_listed(self, pid, path):
        for _ in range(50):
            if pid in self.k.processes_in(path):
                return
            time.sleep(0.1)
        self.fail(f"{pid} never showed up in {path}")

    def test_finds_processes_by_cwd_including_subdirectories(self):
        a = self.detached(self.wt)
        b = self.detached(self.wt / "sub")
        c = self.detached(self.root)
        self.wait_listed(a.pid, self.wt)
        found = self.k.processes_in(self.wt)
        self.assertIn(b.pid, found)
        self.assertNotIn(c.pid, found)

    def test_kit_and_its_ancestors_are_spared(self):
        os.chdir(self.wt)
        self.addCleanup(os.chdir, str(self.tmp))
        self.assertNotIn(os.getpid(), self.k.processes_in(self.wt))

    def test_processes_with_a_terminal_are_spared(self):
        pid, fd = pty.fork()
        if pid == 0:  # child: a session leader whose controlling terminal is the pty
            os.chdir(str(self.wt))
            os.execvp("sleep", ["sleep", "300"])
        self.addCleanup(os.close, fd)
        self.addCleanup(self.kill, pid)
        time.sleep(0.5)
        self.assertNotIn(pid, self.k.processes_in(self.wt))

    def test_removal_stops_them(self):
        p = self.detached(self.wt / "sub")
        outside = self.detached(self.root)
        self.wait_listed(p.pid, self.wt)
        r = self.kit("hook", "worktree-remove", input={"worktree_path": str(self.wt)})
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(p.wait(timeout=10), -signal.SIGTERM)
        self.assertIsNone(outside.poll())
        self.assertIn("stopped", r.stderr)
        self.assertFalse(self.wt.exists())

    def test_sigkill_after_a_grace_period(self):
        p = subprocess.Popen(["sh", "-c", "trap '' TERM; sleep 300"], cwd=str(self.wt), start_new_session=True)
        self.addCleanup(self.kill, p.pid)
        self.wait_listed(p.pid, self.wt)
        self.k.reap(self.wt, grace=0.5)
        self.assertEqual(p.wait(timeout=10), -signal.SIGKILL)

    def test_a_dirty_worktree_keeps_its_processes(self):
        p = self.detached(self.wt)
        self.wait_listed(p.pid, self.wt)
        self.write(self.wt / "wip", "x\n")
        self.kit("hook", "worktree-remove", input={"worktree_path": str(self.wt)})
        self.assertIsNone(p.poll())


if __name__ == "__main__":
    unittest.main()
