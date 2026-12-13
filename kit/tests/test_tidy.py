"""kit tidy and kit push: land and clear finished work, keep main and origin in step (bin/tidy.py)."""
import unittest

from kittest import KitCase

class TidyCase(KitCase):
    def setUp(self):
        super().setUp()
        self.root = self.repo(files={"f": "a\n", "g": "1\n"})
        self.origin = self.tmp / "origin.git"
        self.git(self.tmp, "init", "-q", "--bare", "-b", "main", str(self.origin))
        self.git(self.root, "remote", "add", "origin", str(self.origin))
        self.git(self.root, "push", "-q", "-u", "origin", "main")
        self.git(self.root, "remote", "set-head", "origin", "main")

    def tidy(self, *args, cwd=None, code=None):
        r = self.kit("tidy", *args, cwd=cwd or self.root)
        if code is not None:
            self.assertEqual(r.returncode, code, r.stdout + r.stderr)
        return r

    def other_clone(self):
        """Somebody else's clone of origin, to move origin under us."""
        other = self.tmp / "other"
        self.git(self.tmp, "clone", "-q", str(self.origin), str(other))
        return other

    def remote_heads(self):
        out = self.git(self.origin, "for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads/")
        return dict(l.split() for l in out.splitlines())

    def branch_exists(self, name):
        return bool(self.git(self.root, "branch", "--list", name))

    def wt(self, name):
        """A worktree with one commit of its own (so it is not mistaken for an agent just starting)."""
        path = self.worktree(self.root, name)
        self.commit(path, f"{name}.txt", f"{name}\n", f"add {name}")
        return path

    def snapshot(self):
        return (self.git(self.root, "for-each-ref", "--format=%(refname) %(objectname)"),
                self.git(self.root, "worktree", "list", "--porcelain"),
                self.git(self.origin, "for-each-ref", "--format=%(refname) %(objectname)"))


class TidyWorktreeTest(TidyCase):
    def test_squash_merged_worktree_and_branch_are_removed(self):
        feat = self.wt("feat")
        self.commit(feat, "f", "b\n", "edit f")
        self.git(self.root, "merge", "-q", "--squash", "worktree-feat")
        self.git(self.root, "commit", "-q", "-m", "feat (squashed)")
        self.commit(self.root, "f", "c\n", "main edits f again")  # the simulated merge now conflicts: patch-id finds it
        r = self.tidy(code=0)
        self.assertFalse(feat.exists())
        self.assertFalse(self.branch_exists("worktree-feat"))
        self.assertIn("removed worktree-feat (patch_id_match)", r.stdout)
        self.assertEqual(self.remote_heads()["main"], self.git(self.root, "rev-parse", "main"), "main was pushed")
        self.assertIn("main=origin", r.stdout.splitlines()[-1])

    def test_squash_merged_on_origin_fast_forwards_main_then_removes(self):
        feat = self.wt("feat")
        self.git(feat, "push", "-q", "origin", "worktree-feat")
        other = self.other_clone()
        self.git(other, "merge", "-q", "--squash", "origin/worktree-feat")
        self.git(other, "commit", "-q", "-m", "feat via a squash-merged PR")
        self.git(other, "push", "-q", "origin", "main")
        r = self.tidy(code=0)
        self.assertIn("fast-forwarded main", r.stdout)
        self.assertEqual((self.root / "feat.txt").read_text(), "feat\n", "the main checkout followed")
        self.assertFalse(feat.exists())
        self.assertNotIn("worktree-feat", self.remote_heads(), "the merged remote branch went too")

    def test_unmerged_worktree_is_kept_and_reported(self):
        wip = self.wt("wip")
        self.commit(wip, "more", "1\n")
        r = self.tidy(code=0)
        self.assertTrue(wip.exists())
        self.assertTrue(self.branch_exists("worktree-wip"))
        self.assertIn("worktree-wip (↑2)", r.stdout)
        self.assertIn("left: 1 unmerged (worktree-wip)", r.stdout.splitlines()[-1])

    def test_dirty_worktree_is_never_touched(self):
        done = self.wt("done")
        self.git(self.root, "merge", "-q", "--ff-only", "worktree-done")
        self.write(done / "scratch", "notes\n")
        wip = self.wt("wip")
        self.write(wip / "g", "edited\n")
        r = self.tidy("--land", code=0)
        self.assertTrue((done / "scratch").exists())
        self.assertEqual((wip / "g").read_text(), "edited\n")
        self.assertTrue(self.branch_exists("worktree-done") and self.branch_exists("worktree-wip"))
        self.assertNotIn("wip.txt", self.git(self.root, "ls-tree", "--name-only", "main"))
        self.assertIn("2 dirty (worktree-done, worktree-wip)", r.stdout)

    def test_land_merges_the_clean_one_and_pushes(self):
        ok = self.wt("ok")
        self.commit(self.root, "f", "ours\n", "main edits f")
        bad = self.wt("bad")
        self.git(bad, "reset", "-q", "--hard", "HEAD~2")
        self.commit(bad, "f", "theirs\n", "conflicting edit")
        self.commit(bad, "h", "1\n", "second commit")
        bad_tip = self.git(bad, "rev-parse", "HEAD")
        r = self.tidy("--land", code=1)  # 1: the conflicting one needs a person
        self.assertIn("landed worktree-ok", r.stdout)
        self.assertFalse(ok.exists())
        self.assertFalse(self.branch_exists("worktree-ok"))
        self.assertEqual((self.root / "ok.txt").read_text(), "ok\n")
        self.assertEqual(self.remote_heads()["main"], self.git(self.root, "rev-parse", "main"), "landed work is pushed")
        self.assertIn("conflicts with main, not landed", r.stdout)
        self.assertEqual(self.git(bad, "rev-parse", "HEAD"), bad_tip, "the conflicting branch is as it was")
        self.assertNotIn("rebase", self.git(bad, "status"))

    def test_land_with_a_hidden_rebase_conflict_puts_the_branch_back(self):
        """merge-tree is clean but kit merge's rebase still stops: tidy aborts and restores the branch."""
        bad = self.wt("bad")
        tip = self.commit(bad, "f", "theirs\n")
        tidy = self.load_tidy()
        calls = []

        def failing_merge(root, branch, **kw):
            calls.append(branch)
            self.git(bad, "reset", "-q", "--soft", "HEAD~2")
            self.git(bad, "commit", "-q", "-m", "squashed")
            self.commit(self.root, "f", "ours\n")
            self.git(bad, "rebase", "-q", "main", check=False)
            return 1

        tidy.kit.merge = failing_merge
        t = tidy.Tidy(self.root, land=True, local=True, cwd=self.root)
        with self.quiet():
            self.assertEqual(t.run(), 1)
        self.assertEqual(calls, ["worktree-bad"])
        self.assertEqual(self.git(bad, "rev-parse", "HEAD"), tip)
        self.assertNotIn("rebase", self.git(bad, "status"))

    def test_callers_worktree_is_kept(self):
        done = self.wt("done")
        self.git(self.root, "merge", "-q", "--ff-only", "worktree-done")
        r = self.tidy(cwd=done, code=0)
        self.assertTrue(done.exists())
        self.assertIn("you're in it", r.stdout)

    def test_a_just_created_worktree_without_commits_is_kept(self):
        fresh = self.worktree(self.root, "fresh")
        r = self.tidy(code=0)
        self.assertTrue(fresh.exists())
        self.assertIn("just created", r.stdout)

    def test_min_age(self):
        done = self.wt("done")
        self.git(self.root, "merge", "-q", "--ff-only", "worktree-done")
        self.tidy("--min-age", "1d", code=0)
        self.assertTrue(done.exists())

    def load_tidy(self):
        import importlib.util
        from kittest import REPO
        spec = importlib.util.spec_from_file_location("tidy_under_test", REPO / "bin" / "tidy.py")
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod

    def quiet(self):
        import contextlib
        import io
        return contextlib.redirect_stdout(io.StringIO())


class TidyBranchTest(TidyCase):
    def test_local_branches_merged_go_unmerged_stay(self):
        self.git(self.root, "switch", "-q", "-c", "merged")
        self.commit(self.root, "m", "1\n")
        self.git(self.root, "switch", "-q", "-c", "squashed", "main")
        self.commit(self.root, "s", "1\n")
        self.git(self.root, "switch", "-q", "-c", "unique", "main")
        self.commit(self.root, "u", "1\n")
        self.git(self.root, "switch", "-q", "main")
        self.git(self.root, "merge", "-q", "--ff-only", "merged")
        self.git(self.root, "merge", "-q", "--squash", "squashed")
        self.git(self.root, "commit", "-q", "-m", "squash")
        r = self.tidy(code=0)
        self.assertFalse(self.branch_exists("merged"))
        self.assertFalse(self.branch_exists("squashed"))
        self.assertTrue(self.branch_exists("unique"))
        self.assertIn("unique (↑1, on no remote)", r.stdout)

    def test_remote_merged_branch_deleted_unmerged_reported(self):
        self.git(self.root, "switch", "-q", "-c", "feature")
        self.commit(self.root, "x", "1\n")
        self.git(self.root, "push", "-q", "origin", "feature")
        self.git(self.root, "switch", "-q", "-c", "open", "main")
        self.commit(self.root, "y", "1\n", "open work")
        self.git(self.root, "push", "-q", "origin", "open")
        self.git(self.root, "switch", "-q", "main")
        self.git(self.root, "merge", "-q", "--ff-only", "feature")
        r = self.tidy(code=0)
        heads = self.remote_heads()
        self.assertNotIn("feature", heads)
        self.assertIn("open", heads)
        self.assertEqual(heads["main"], self.git(self.root, "rev-parse", "main"))
        self.assertIn("deleted feature", r.stdout)
        self.assertRegex(r.stdout, r"open \(↑1, \d{4}-\d\d-\d\d\)")
        self.assertIn("1 remote", r.stdout.splitlines()[-1])

    def test_protected_branches_are_kept(self):
        for b in ("dev", "master", "release-1.2", "release/2"):
            self.git(self.root, "push", "-q", "origin", f"main:refs/heads/{b}")
        self.git(self.root, "branch", "dev")
        self.git(self.root, "tag", "v1")
        self.git(self.root, "push", "-q", "origin", "v1")
        self.tidy(code=0)
        self.assertEqual(set(self.remote_heads()), {"main", "dev", "master", "release-1.2", "release/2"})
        self.assertTrue(self.branch_exists("dev"))
        self.assertEqual(self.git(self.origin, "tag"), "v1")

    def test_pinned_integration_branch_is_never_deleted(self):
        self.git(self.root, "switch", "-q", "-c", "trunk2")
        self.git(self.root, "push", "-q", "origin", "trunk2")
        self.git(self.root, "switch", "-q", "main")
        self.git(self.root, "config", "devkit.mainPinned", "trunk2")
        self.tidy(code=0)
        self.assertTrue(self.branch_exists("trunk2"))
        self.assertIn("trunk2", self.remote_heads())


class TidyRemoteStateTest(TidyCase):
    def test_diverged_main_stops_the_remote_steps(self):
        self.git(self.root, "switch", "-q", "-c", "feature")
        self.commit(self.root, "x", "1\n")
        self.git(self.root, "push", "-q", "origin", "feature")
        self.git(self.root, "switch", "-q", "main")
        self.git(self.root, "merge", "-q", "--ff-only", "feature")
        other = self.other_clone()
        self.commit(other, "theirs", "1\n")
        self.git(other, "push", "-q", "origin", "main")
        theirs = self.git(self.origin, "rev-parse", "main")
        ours = self.git(self.root, "rev-parse", "main")
        r = self.tidy(code=1)
        self.assertIn("diverged", r.stdout)
        self.assertEqual(self.git(self.origin, "rev-parse", "main"), theirs)
        self.assertEqual(self.git(self.root, "rev-parse", "main"), ours)
        self.assertIn("feature", self.remote_heads(), "no remote deletions while diverged")
        self.assertFalse(self.branch_exists("feature"), "local cleanup still runs")

    def test_dry_run_changes_nothing(self):
        done = self.wt("done")
        self.git(self.root, "merge", "-q", "--ff-only", "worktree-done")
        self.wt("ok")
        self.git(self.root, "branch", "old", "HEAD~1")
        self.git(self.root, "push", "-q", "origin", "old")
        self.commit(self.root, "local", "1\n")
        self.git(self.root, "push", "-q", "origin", "main:refs/heads/rfeat")  # merged once main is pushed
        before = self.snapshot()
        r = self.tidy("--dry-run", "--land", code=0)
        self.assertEqual(self.snapshot(), before)
        self.assertTrue(done.exists())
        for line in ("would push main", "would remove worktree-done", "would land worktree-ok",
                     "would delete old", "would delete rfeat", "tidy (dry run):"):
            self.assertIn(line, r.stdout)

    def test_local_never_talks_to_origin(self):
        self.commit(self.root, "local", "1\n")
        before = self.remote_heads()
        r = self.tidy("--local", code=0)
        self.assertEqual(self.remote_heads(), before)
        self.assertIn("fetch: skipped (--local)", r.stdout)

    def test_no_remote_is_fine(self):
        self.git(self.root, "remote", "remove", "origin")
        done = self.wt("done")
        self.git(self.root, "merge", "-q", "--ff-only", "worktree-done")
        r = self.tidy(code=0)
        self.assertFalse(done.exists())
        self.assertIn("no remote origin", r.stdout)


class PushTest(TidyCase):
    def push(self, *args, cwd=None, code=0):
        r = self.kit("push", *args, cwd=cwd or self.root)
        self.assertEqual(r.returncode, code, r.stdout + r.stderr)
        return r

    def test_push_from_a_worktree(self):
        wt = self.worktree(self.root, "feat")
        sha = self.commit(self.root, "x", "1\n")
        r = self.push(cwd=wt)
        self.assertEqual(r.stdout.strip(), f"pushed main {sha[:7]} → origin")
        self.assertEqual(self.remote_heads()["main"], sha)
        self.assertEqual(self.push(cwd=wt).stdout.strip(), f"origin already at {sha[:7]}")

    def test_origin_ahead_fast_forwards_local_main(self):
        other = self.other_clone()
        sha = self.commit(other, "x", "1\n")
        self.git(other, "push", "-q", "origin", "main")
        r = self.push()
        self.assertIn("fast-forwarded main", r.stdout)
        self.assertEqual(self.git(self.root, "rev-parse", "main"), sha)
        self.assertEqual((self.root / "x").read_text(), "1\n")

    def test_main_checked_out_nowhere_moves_the_ref(self):
        self.git(self.root, "switch", "-q", "-c", "elsewhere")
        other = self.other_clone()
        sha = self.commit(other, "x", "1\n")
        self.git(other, "push", "-q", "origin", "main")
        self.push()
        self.assertEqual(self.git(self.root, "rev-parse", "main"), sha)
        self.assertEqual(self.git(self.root, "branch", "--show-current"), "elsewhere")

    def test_dirty_main_checkout_is_not_fast_forwarded(self):
        other = self.other_clone()
        self.commit(other, "x", "1\n")
        self.git(other, "push", "-q", "origin", "main")
        before = self.git(self.root, "rev-parse", "main")
        self.write(self.root / "g", "local edit\n")
        r = self.push(code=1)
        self.assertIn("uncommitted changes", r.stderr)
        self.assertEqual(self.git(self.root, "rev-parse", "main"), before)
        self.assertEqual((self.root / "g").read_text(), "local edit\n")

    def test_diverged_stops_and_explains(self):
        other = self.other_clone()
        self.commit(other, "x", "1\n")
        self.git(other, "push", "-q", "origin", "main")
        theirs = self.git(self.origin, "rev-parse", "main")
        ours = self.commit(self.root, "y", "1\n")
        r = self.push(code=1)
        self.assertIn("diverged", r.stderr)
        self.assertIn("pull --rebase", r.stderr)
        self.assertEqual(self.git(self.origin, "rev-parse", "main"), theirs)
        self.assertEqual(self.git(self.root, "rev-parse", "main"), ours)

    def test_creates_main_on_an_empty_origin(self):
        empty = self.tmp / "empty.git"
        self.git(self.tmp, "init", "-q", "--bare", str(empty))
        self.git(self.root, "remote", "add", "backup", str(empty))
        r = self.push("--remote", "backup")
        self.assertIn("pushed main", r.stdout)
        self.assertEqual(self.git(empty, "rev-parse", "main"), self.git(self.root, "rev-parse", "main"))

    def test_tags_only_with_the_flag(self):
        self.git(self.root, "tag", "v1")
        self.git(self.root, "switch", "-q", "-c", "side")
        self.commit(self.root, "s", "1\n")
        self.git(self.root, "tag", "side-tag")
        self.git(self.root, "switch", "-q", "main")
        self.push()
        self.assertEqual(self.git(self.origin, "tag"), "")
        r = self.push("--tags")
        self.assertIn("pushed 1 tag(s): v1", r.stdout)
        self.assertEqual(self.git(self.origin, "tag"), "v1", "only tags reachable from main")

    def test_no_such_remote(self):
        self.push("--remote", "nope", code=2)


if __name__ == "__main__":
    unittest.main()
