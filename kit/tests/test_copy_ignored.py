"""New worktrees get gitignored caches by copy-on-write clone (#5)."""
import os
import time
import unittest

from kittest import KitCase, load_kit


class CloneCommandTest(KitCase):
    def test_macos_clones_with_clonefile(self):
        k = load_kit()
        self.assertEqual(k.clone_cmd("a", "b", system="Darwin"), ["cp", "-cRp", "a", "b"])

    def test_linux_reflinks_when_it_can(self):
        k = load_kit()
        self.assertEqual(k.clone_cmd("a", "b", system="Linux"), ["cp", "-Rp", "--reflink=auto", "a", "b"])

    def test_plain_copy_is_the_fallback(self):
        k = load_kit()
        self.assertEqual(k.clone_cmd("a", "b", system="Plan9"), ["cp", "-Rp", "a", "b"])


class CopyIgnoredTest(KitCase):
    def setUp(self):
        super().setUp()
        self.root = self.repo(files={
            ".gitignore": "target/\n.env\nlogs/\n.worktrees/\n*.local\n",
            "tracked.txt": "t\n",
        })
        self.write(self.root / "target/debug/deps/libx.rlib", "compiled\n")
        self.write(self.root / ".env", "SECRET=1\n")
        self.write(self.root / "logs/today.log", "noise\n")
        self.write(self.root / "a.local", "x\n")
        self.wt = self.worktree(self.root, "feat")

    def copy(self):
        r = self.kit("copy-ignored", "--from", self.root, self.wt)
        self.assertEqual(r.returncode, 0, r.stderr)
        return r

    def test_without_worktreeinclude_only_env_is_copied(self):
        self.copy()
        self.assertEqual((self.wt / ".env").read_text(), "SECRET=1\n")
        self.assertFalse((self.wt / "target").exists())
        self.assertFalse((self.wt / "logs").exists())

    def test_worktreeinclude_selects_ignored_entries(self):
        self.write(self.root / ".worktreeinclude", "target/\n*.local\ntracked.txt\n")
        self.copy()
        self.assertEqual((self.wt / "target/debug/deps/libx.rlib").read_text(), "compiled\n")
        self.assertTrue((self.wt / "a.local").exists())
        self.assertFalse((self.wt / ".env").exists())  # ignored, but not included
        self.assertFalse((self.wt / "logs").exists())

    def test_tracked_files_are_never_touched(self):
        self.write(self.root / ".worktreeinclude", "tracked.txt\n")
        self.write(self.root / "tracked.txt", "edited in main\n")
        self.copy()
        self.assertEqual((self.wt / "tracked.txt").read_text(), "t\n")

    def test_existing_destinations_are_skipped(self):
        self.write(self.wt / ".env", "MINE=1\n")
        self.copy()
        self.assertEqual((self.wt / ".env").read_text(), "MINE=1\n")

    def test_worktrees_are_never_copied(self):
        self.write(self.root / ".worktreeinclude", ".worktrees/\ntarget/\n")
        self.copy()
        self.assertFalse((self.wt / ".worktrees").exists())
        self.assertTrue((self.wt / "target").exists())

    def test_mtimes_are_kept_so_build_caches_stay_fresh(self):
        self.write(self.root / ".worktreeinclude", "target/\n")
        src = self.root / "target/debug/deps/libx.rlib"
        os.utime(src, (1_600_000_000, 1_600_000_000))
        self.copy()
        self.assertEqual(int((self.wt / "target/debug/deps/libx.rlib").stat().st_mtime), 1_600_000_000)

    def test_create_hook_copies_in_the_background(self):
        self.write(self.root / ".worktreeinclude", "target/\n")
        r = self.kit("hook", "worktree-create", input={"name": "bg", "cwd": str(self.root)},
                     env={"CLAUDE_PROJECT_DIR": str(self.root)})
        self.assertEqual(r.returncode, 0, r.stderr)
        want = self.root / ".worktrees/bg/target/debug/deps/libx.rlib"
        for _ in range(100):
            if want.exists():
                break
            time.sleep(0.1)
        self.assertTrue(want.exists())


if __name__ == "__main__":
    unittest.main()
