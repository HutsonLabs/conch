"""kit list: one row per worktree, plus main's verify status (#7)."""
import json
import unittest

from kittest import KitCase


class ListTest(KitCase):
    def setUp(self):
        super().setUp()
        self.root = self.repo(files={"f": "a\n", "g": "1\n"})
        self.same = self.worktree(self.root, "same")
        self.ahead = self.worktree(self.root, "ahead")
        self.commit(self.ahead, "new", "x\n")
        self.write(self.ahead / "f", "edited\n")  # modified
        self.write(self.ahead / "loose", "?\n")  # untracked
        self.conflict = self.worktree(self.root, "conflict")
        self.commit(self.conflict, "f", "theirs\n")
        self.merged = self.worktree(self.root, "merged")
        self.commit(self.merged, "g", "2\n")
        self.git(self.root, "merge", "-q", "--squash", "worktree-merged")
        self.git(self.root, "commit", "-q", "-m", "squash merged")
        self.commit(self.root, "f", "ours\n")
        self.git(self.root, "config", "branch.worktree-ahead.claudeSession", "sess-1234567890")
        self.kit("hook", "prompt", input={"session_id": "sess-1234567890", "cwd": str(self.ahead)}, check=True)

    def listing(self):
        r = self.kit("list", "--json", cwd=self.root)
        self.assertEqual(r.returncode, 0, r.stderr)
        return json.loads(r.stdout)

    def row(self, data, name):
        return next(w for w in data["worktrees"] if w["branch"] == name)

    def test_json_rows(self):
        d = self.listing()
        self.assertEqual(d["main"]["branch"], "main")
        self.assertEqual(d["main"]["verify"], "never")
        self.assertEqual(self.row(d, "main")["state"], "is_main")
        self.assertEqual(self.row(d, "worktree-same")["state"], "behind")
        a = self.row(d, "worktree-ahead")
        self.assertEqual((a["ahead"], a["behind"]), (1, 2))
        self.assertEqual(a["dirty"], {"staged": False, "modified": True, "untracked": True, "conflicted": False})
        self.assertEqual(a["activity"], "working")
        self.assertEqual(a["session"], "sess-1234567890")
        self.assertEqual(a["path"], str(self.ahead))
        self.assertEqual(self.row(d, "worktree-conflict")["state"], "would_conflict")
        m = self.row(d, "worktree-merged")
        self.assertEqual(m["state"], "integrated")
        self.assertEqual(m["integration"], "merge_adds_nothing")
        self.assertIsInstance(m["age_s"], int)

    def test_same_commit_is_empty(self):
        root = self.repo("r2")
        self.worktree(root, "x")
        d = json.loads(self.kit("list", "--json", cwd=root, check=True).stdout)
        self.assertEqual(self.row(d, "worktree-x")["state"], "empty")

    def test_table(self):
        st = self.root / ".git" / "devkit"
        (st / "verify.json").write_text(json.dumps({"status": "red", "sha": "b" * 40, "failed": ["tests"]}))
        out = self.kit("list", cwd=self.same, check=True).stdout
        self.assertIn("main", out.splitlines()[0])
        self.assertIn("red", out.splitlines()[0])
        line = next(l for l in out.splitlines() if "worktree-ahead" in l)
        self.assertIn("!?", line)
        self.assertIn("↑1", line)
        self.assertIn("working", line)
        self.assertIn("⊂", next(l for l in out.splitlines() if "worktree-merged" in l))
        self.assertIn("✗", next(l for l in out.splitlines() if "worktree-conflict" in l))
        self.assertTrue(next(l for l in out.splitlines() if "worktree-same" in l).startswith("@"))


if __name__ == "__main__":
    unittest.main()
