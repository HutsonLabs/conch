"""Agent activity marker per worktree (#6)."""
import json
import time
import unittest

from kittest import KitCase, load_kit


class ActivityTest(KitCase):
    def setUp(self):
        super().setUp()
        self.k = load_kit()
        self.root = self.repo()
        self.wt = self.worktree(self.root, "feat")
        self.git(self.root, "config", "branch.worktree-feat.claudeSession", "s1")

    def state(self, path=None):
        rec = self.k.activity(self.root).get(str(path or self.wt))
        return rec and rec["state"]

    def hook(self, name, **data):
        r = self.kit("hook", name, input={"session_id": "s1", "cwd": str(self.wt), **data})
        self.assertEqual(r.returncode, 0, r.stderr)
        return r

    def test_prompt_marks_working(self):
        self.hook("prompt")
        self.assertEqual(self.state(), "working")
        self.assertEqual(self.k.activity(self.root)[str(self.wt)]["session"], "s1")

    def test_stop_marks_idle_when_it_lets_the_session_finish(self):
        self.hook("prompt")
        self.hook("stop")
        self.assertEqual(self.state(), "idle")

    def test_stop_that_blocks_leaves_it_working(self):
        self.hook("prompt")
        self.write(self.wt / "x", "1\n")  # uncommitted: blocks once for a commit
        out = json.loads(self.hook("stop").stdout)
        self.assertEqual(out["decision"], "block")
        self.assertEqual(self.state(), "working")

    def test_session_end_clears_its_own_marker_only(self):
        self.hook("prompt")
        self.kit("hook", "session-end", input={"session_id": "other", "cwd": str(self.wt)})
        self.assertEqual(self.state(), "working")
        self.hook("session-end")
        self.assertIsNone(self.state())

    def test_prompt_still_reports_a_red_main(self):
        st = self.root / ".git" / "devkit"
        st.mkdir(exist_ok=True)
        (st / "verify.json").write_text(json.dumps({"status": "red", "sha": "a" * 40, "failed": ["tests"]}))
        self.assertIn("is red", self.hook("prompt").stdout)

    def test_a_stale_working_marker_counts_as_idle(self):
        self.hook("prompt")
        rec = self.k.activity(self.root)[str(self.wt)]
        rec["t"] = time.time() - 13 * 3600
        self.assertFalse(self.k.is_working(rec))
        rec["t"] = time.time()
        self.assertTrue(self.k.is_working(rec))

    def test_each_worktree_has_its_own_marker(self):
        other = self.worktree(self.root, "other")
        self.hook("prompt")
        self.kit("hook", "prompt", input={"session_id": "s2", "cwd": str(other)})
        self.assertEqual(self.state(), "working")
        self.assertEqual(self.state(other), "working")


if __name__ == "__main__":
    unittest.main()
