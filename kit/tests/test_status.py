"""kit status [--json] [--all] [PATH...]: per repo, what term.hut's kit view shows (main's verify state,
integration branch, jj, agent worktrees/workspaces with land target and pending count, trace URL)."""
import json
import os
import unittest

from kittest import KitCase
from test_jj import JJ, JjCase

REPO_KEYS = {"name", "root", "integration", "main", "jj", "worktrees", "trace", "release"}
MAIN_KEYS = {"branch", "sha", "verify", "verify_sha", "current", "failed"}
ROW_KEYS = {"name", "path", "kind", "branch", "target", "pending", "behind", "state", "dirty", "conflicted",
            "activity", "session", "prunable"}


class StatusTest(KitCase):
    def setUp(self):
        super().setUp()
        self.root = self.repo(files={".devkit.toml": "[trace]\nport = 12345\n", "f": "a\n"})
        self.a = self.worktree(self.root, "a")
        self.commit(self.a, "x", "1\n")
        self.commit(self.a, "y", "2\n")
        self.write(self.a / "loose", "?\n")

    def status(self, *args, cwd=None):
        r = self.kit("status", "--json", *args, cwd=cwd or self.root)
        return r, [json.loads(l) for l in r.stdout.splitlines() if l.strip()]

    def test_json_object_has_the_stable_keys(self):
        r, objs = self.status()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(len(objs), 1)
        st = objs[0]
        self.assertEqual(set(st), REPO_KEYS)
        self.assertEqual(set(st["main"]), MAIN_KEYS)
        self.assertEqual((st["name"], st["root"], st["integration"]), ("repo", str(self.root), "main"))
        self.assertEqual(st["main"]["verify"], "never")
        self.assertFalse(st["main"]["current"])
        self.assertFalse(st["jj"])
        self.assertEqual(st["trace"], "http://127.0.0.1:12345/")
        self.assertEqual(len(st["worktrees"]), 1)  # the main checkout is not a row
        w = st["worktrees"][0]
        self.assertEqual(set(w), ROW_KEYS)
        self.assertEqual((w["name"], w["kind"], w["branch"], w["target"]), ("a", "git", "worktree-a", "main"))
        self.assertEqual((w["pending"], w["behind"], w["state"]), (2, 0, "ahead"))
        self.assertTrue(w["dirty"])
        self.assertFalse(w["conflicted"])

    def test_verify_state_red_green_running(self):
        sha = self.git(self.root, "rev-parse", "main")
        vf = self.root / ".git" / "devkit" / "verify.json"
        for status, failed in (("running", []), ("red", ["test"]), ("green", [])):
            self.write(vf, json.dumps({"sha": sha, "status": status, "failed": failed}))
            m = self.status()[1][0]["main"]
            self.assertEqual((m["verify"], m["failed"], m["current"], m["sha"]), (status, failed, True, sha))
        self.commit(self.root, "f", "b\n")  # main moved past the verified commit
        self.assertFalse(self.status()[1][0]["main"]["current"])

    def test_from_a_worktree_and_several_paths_one_line_per_repo(self):
        other = self.repo("other")
        r, objs = self.status(str(self.a), str(other), str(self.root))  # self.a and self.root: one repo
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual([o["name"] for o in objs], ["repo", "other"])
        self.assertIsNone(objs[1]["trace"])
        self.assertEqual(objs[1]["worktrees"], [])

    def test_not_a_checkout(self):
        r, objs = self.status(str(self.tmp / "nope"))
        self.assertEqual(r.returncode, 2)
        self.assertEqual(objs, [{"root": str(self.tmp / "nope"), "error": "not a git checkout"}])
        self.assertEqual(self.kit("status", "--bogus", cwd=self.root).returncode, 2)

    def test_human_output(self):
        r = self.kit("status", cwd=self.root)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("repo  main", r.stdout)
        self.assertIn("main: never", r.stdout)
        self.assertIn("trace http://127.0.0.1:12345/", r.stdout)
        self.assertIn("a  → main  2 pending  ahead  dirty", r.stdout)


@unittest.skipUnless(JJ, "jj is not installed")
class JjStatusTest(JjCase):
    def test_workspace_rows_carry_land_target_and_pending(self):
        self.kit("jj", "adopt", self.root, check=True)
        self.jj(self.root, "bookmark", "create", "feat", "-r", "main")
        a, b = self.ws("a"), self.ws("b")
        self.change(a, "x", "1\n", "add x")
        f = os.path.join(self.git(b, "rev-parse", "--path-format=absolute", "--git-dir"), "devkit", "land-target")
        os.makedirs(os.path.dirname(f), exist_ok=True)
        self.write(f, "feat\n")
        r = self.kit("status", "--json", cwd=self.root)
        self.assertEqual(r.returncode, 0, r.stderr)
        st = json.loads(r.stdout)
        self.assertTrue(st["jj"])
        rows = {w["name"]: w for w in st["worktrees"]}
        self.assertEqual((rows["a"]["kind"], rows["a"]["target"], rows["a"]["pending"]), ("jj", "main", 1))
        self.assertEqual((rows["b"]["target"], rows["b"]["pending"], rows["b"]["state"]), ("feat", 0, "empty"))
