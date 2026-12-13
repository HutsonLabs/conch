"""One source for the integration branch (#4)."""
import unittest

from kittest import REPO, KitCase


class IntegrationBranchTest(KitCase):
    def integration(self, cwd):
        """The integration branch, as `kit main` names it."""
        return self.kit("main", cwd=cwd, check=True).stdout.split()[0]

    def test_manifest_wins(self):
        root = self.repo(files={".devkit.toml": 'main = "trunk"\n'})
        self.git(root, "branch", "trunk")
        self.assertEqual(self.integration(root), "trunk")

    def test_manifest_in_the_main_checkout_applies_to_worktrees(self):
        root = self.repo(files={".devkit.toml": 'main = "trunk"\n'})
        self.git(root, "branch", "trunk")
        wt = self.worktree(root, "feat")
        self.assertEqual(self.integration(wt), "trunk")

    def test_origin_head(self):
        seed = self.repo("seed")
        self.git(seed, "branch", "-m", "main", "develop")
        origin = self.tmp / "origin.git"
        self.git(self.tmp, "clone", "-q", "--bare", str(seed), str(origin))
        clone = self.tmp / "clone"
        self.git(self.tmp, "clone", "-q", str(origin), str(clone))
        self.git(clone, "branch", "other")
        self.assertEqual(self.integration(clone), "develop")

    def test_cached_in_repo_config(self):
        root = self.repo()
        self.git(root, "branch", "trunk")
        self.git(root, "config", "devkit.main", "trunk")
        self.assertEqual(self.integration(root), "trunk")

    def test_local_master_without_remote(self):
        root = self.repo()
        self.git(root, "branch", "-m", "main", "master")
        self.assertEqual(self.integration(root), "master")
        self.assertEqual(self.git(root, "config", "devkit.main"), "master")

    def test_defaults_to_main(self):
        root = self.repo()
        self.assertEqual(self.integration(root), "main")

    def test_stop_gate_names_it(self):
        root = self.repo()
        self.git(root, "branch", "-m", "main", "master")
        wt = self.worktree(root, "feat", base="master")
        self.git(root, "config", "branch.worktree-feat.claudeSession", "s1")
        self.commit(wt, "x", "1\n")
        r = self.kit("hook", "stop", input={"session_id": "s1", "cwd": str(root)})
        self.assertIn("not in master", r.stdout)

    def test_pin_beats_manifest_and_unset_restores_it(self):
        root = self.repo(files={".devkit.toml": 'main = "trunk"\n'})
        self.git(root, "branch", "trunk")
        self.git(root, "branch", "dev")
        r = self.kit("main", "dev", cwd=root)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("dev", r.stdout)
        self.assertEqual(self.integration(root), "dev")
        self.assertEqual(self.integration(self.worktree(root, "feat", base="dev")), "dev")
        self.kit("main", "--unset", cwd=root)
        self.assertEqual(self.integration(root), "trunk")

    def test_pin_needs_a_local_branch(self):
        root = self.repo()
        r = self.kit("main", "nope", cwd=root)
        self.assertEqual(r.returncode, 2)
        self.assertEqual(self.integration(root), "main")

    def test_main_prints_the_default(self):
        root = self.repo()
        r = self.kit("main", cwd=root)
        self.assertTrue(r.stdout.startswith("main"), r.stdout)

    def test_no_environment_overrides(self):
        srcdir = REPO.parent / "src-tauri" / "crates" / "hut-kit" / "src"
        if not srcdir.is_dir():
            self.skipTest("kit/ alone (no hut-kit sources)")
        src = "".join(p.read_text() for p in srcdir.rglob("*.rs"))
        for var in ("WT_INTEGRATION", "WT_MERGE_HINT", "WT_COPY"):
            self.assertNotIn(var, src)


if __name__ == "__main__":
    unittest.main()
