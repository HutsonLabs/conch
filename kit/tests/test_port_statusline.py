"""kit port (#11) and kit statusline (#12)."""
import hashlib
import json
import time
import unittest

from kittest import KitCase


def expected_port(branch):
    return 10000 + int(hashlib.sha256(branch.encode()).hexdigest(), 16) % 10000


class PortTest(KitCase):
    def test_named_branch(self):
        r = self.kit("port", "feat", check=True)
        self.assertEqual(int(r.stdout), expected_port("feat"))

    def test_current_branch(self):
        root = self.repo()
        wt = self.worktree(root, "feat")
        r = self.kit("port", cwd=wt, check=True)
        self.assertEqual(int(r.stdout), expected_port("worktree-feat"))

    def test_range(self):
        for b in ("a", "b", "main", "worktree-x" * 20):
            p = int(self.kit("port", b, check=True).stdout)
            self.assertTrue(10000 <= p <= 19999, p)


class StatuslineTest(KitCase):
    def line(self, cwd, **extra):
        t = time.time()
        r = self.kit("statusline", input={"workspace": {"current_dir": str(cwd)}, **extra}, cwd=self.tmp)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertLess(time.time() - t, 3)
        return r.stdout.strip()

    def test_worktree(self):
        root = self.repo()
        wt = self.worktree(root, "feat")
        self.commit(wt, "x", "1\n")
        self.write(wt / "loose", "?\n")
        out = self.line(wt)
        self.assertIn("worktree-feat", out)
        self.assertIn("?", out)
        self.assertIn("↑1", out)
        self.assertIn("main", out)
        self.assertEqual(len(out.splitlines()), 1)

    def test_red_main_shows(self):
        root = self.repo()
        st = root / ".git" / "devkit"
        st.mkdir(parents=True, exist_ok=True)
        (st / "verify.json").write_text(json.dumps({"status": "red", "sha": "c" * 40, "failed": ["tests"]}))
        self.assertIn("red", self.line(root))

    def test_outside_git(self):
        d = self.tmp / "plain"
        d.mkdir()
        self.assertEqual(self.line(d), "plain")

    def test_bad_input_still_prints_something(self):
        r = self.kit("statusline", input="not json", cwd=self.tmp)
        self.assertEqual(r.returncode, 0)


if __name__ == "__main__":
    unittest.main()
