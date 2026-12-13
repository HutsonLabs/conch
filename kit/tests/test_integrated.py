"""integrated(): worktrunk's checks, cheapest first, including the patch-id fallback (#3), as `kit list --json`
reports them (a worktree's `integration`)."""
import json
import unittest

from kittest import KitCase


class IntegratedTest(KitCase):
    def setUp(self):
        super().setUp()
        self.root = self.repo(files={"f": "a\n", "g": "1\n"})
        self.wt = self.worktree(self.root, "feat")

    def reason(self):
        r = self.kit("list", "--json", cwd=self.root, check=True)
        row = next(w for w in json.loads(r.stdout)["worktrees"] if w["branch"] == "worktree-feat")
        return row["integration"]

    def squash_into_main(self):
        self.git(self.root, "merge", "-q", "--squash", "worktree-feat")
        self.git(self.root, "commit", "-q", "-m", "squash feat")

    def commit_latin1(self, cwd):
        (cwd / "latin1.txt").write_bytes(b"caf\xe9\n")
        self.git(cwd, "add", "latin1.txt")
        self.git(cwd, "commit", "-q", "-m", "non-UTF-8 text")

    def test_unmerged_non_utf8_diff_is_not_integrated(self):
        self.commit_latin1(self.wt)
        self.commit(self.root, "g", "2\n")
        self.assertIsNone(self.reason())

    def test_merged_non_utf8_diff_is_integrated(self):
        self.commit_latin1(self.wt)
        self.squash_into_main()
        self.commit(self.root, "g", "2\n")
        self.assertTrue(self.reason())

    def test_same_commit(self):
        self.assertEqual(self.reason(), "same_commit")

    def test_ancestor(self):
        self.commit(self.root, "g", "2\n")
        self.assertEqual(self.reason(), "ancestor")

    def test_no_added_changes(self):
        self.commit(self.wt, "f", "b\n")
        self.git(self.wt, "revert", "--no-edit", "HEAD")
        self.commit(self.root, "g", "2\n")
        self.assertEqual(self.reason(), "no_added_changes")

    def test_trees_match(self):
        self.commit(self.root, "f", "b\n", "main's copy")
        self.commit(self.wt, "f", "b\n", "branch's copy")
        self.assertEqual(self.reason(), "trees_match")

    def test_merge_adds_nothing_after_squash_and_unrelated_main_work(self):
        self.commit(self.wt, "f", "b\n")
        self.squash_into_main()
        self.commit(self.root, "g", "2\n")
        self.assertEqual(self.reason(), "merge_adds_nothing")

    def test_patch_id_after_squash_then_main_edits_the_same_lines(self):
        self.commit(self.wt, "f", "b\n")
        self.squash_into_main()
        self.commit(self.root, "f", "c\n")  # merge-tree now conflicts
        self.assertEqual(self.reason(), "patch_id_match")

    def test_unmerged_work_is_not_integrated(self):
        self.commit(self.wt, "f", "b\n")
        self.assertIsNone(self.reason())

    def test_conflicting_unmerged_work_is_not_integrated(self):
        self.commit(self.wt, "f", "b\n")
        self.commit(self.root, "f", "c\n")
        self.assertIsNone(self.reason())

    def test_hooks_accept_the_patch_id_case(self):
        self.git(self.root, "config", "branch.worktree-feat.claudeSession", "s1")
        self.commit(self.wt, "f", "b\n")
        self.squash_into_main()
        self.commit(self.root, "f", "c\n")
        r = self.kit("hook", "stop", input={"session_id": "s1", "cwd": str(self.root)})
        self.assertEqual(r.stdout.strip(), "", r.stdout)
        r = self.kit("hook", "worktree-remove", input={"worktree_path": str(self.wt)})
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.git(self.root, "branch", "--list", "worktree-feat"), "")


if __name__ == "__main__":
    unittest.main()
