"""kit verify: [[check]]s on main, their state in <git-common-dir>/devkit/, and verify after main moves."""
import json
import time
import unittest

from kittest import KitCase

FAILING = '[[check]]\nname = "t"\nrun = "echo broken; exit 1"\n'
PASSING = '[[check]]\nname = "t"\nrun = "echo fine"\ninputs = ["src/*"]\n'


class VerifyTest(KitCase):
    def setUp(self):
        super().setUp()
        self.root = self.repo(files={".devkit.toml": FAILING, "src/a": "1\n"})
        self.st = self.root / ".git" / "devkit"

    def state(self):
        return json.loads((self.st / "verify.json").read_text())

    def sha(self):
        return self.git(self.root, "rev-parse", "HEAD")

    def test_red_then_green_and_the_state_files(self):
        r = self.kit("verify", cwd=self.root)
        self.assertEqual(r.returncode, 1, r.stderr)
        self.assertEqual(r.stdout, f"red: t  (log: {self.st / 'verify.log'})\n")
        v = self.state()
        self.assertEqual(list(v), ["sha", "started", "status", "failed", "green", "finished"])
        self.assertEqual((v["sha"], v["status"], v["failed"], v["green"]), (self.sha(), "red", ["t"], {}))
        self.assertTrue((self.st / "verify.json").read_text().startswith('{\n "sha": '))  # indent=1
        log = (self.st / "verify.log").read_text().splitlines()
        self.assertEqual(log[0], f"verify repo @ {self.sha()[:10]}")
        self.assertEqual(log[1:3], ["== t: echo broken; exit 1", "broken"])
        self.assertRegex(log[3], r"^== t: FAILED in \d+s$")
        self.assertEqual((self.st / "verify.pid").read_text().isdigit(), True)

        self.commit(self.root, ".devkit.toml", PASSING)
        r = self.kit("verify", self.root)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout, f"green  (log: {self.st / 'verify.log'})\n")
        v = self.state()
        self.assertEqual((v["status"], v["failed"], v["green"]), ("green", [], {"t": self.sha()}))
        st = json.loads(self.kit("status", "--json", cwd=self.root).stdout)
        self.assertEqual((st["main"]["verify"], st["main"]["current"]), ("green", True))

    def test_a_check_whose_inputs_are_unchanged_is_skipped(self):
        self.commit(self.root, ".devkit.toml", PASSING)
        self.kit("verify", cwd=self.root, check=True)
        passed_at = self.sha()
        self.commit(self.root, "README", "other\n")
        self.kit("verify", cwd=self.root, check=True)
        log = (self.st / "verify.log").read_text()
        self.assertIn(f"== t: inputs unchanged since {passed_at[:10]}, skipped", log)
        self.assertEqual(self.state()["green"], {"t": passed_at})
        self.commit(self.root, "src/a", "2\n")
        self.kit("verify", cwd=self.root, check=True)
        self.assertEqual(self.state()["green"], {"t": self.sha()})

    def test_a_missing_tool_is_unavailable_not_red(self):
        self.commit(self.root, ".devkit.toml", '[[check]]\nname = "lint"\nrun = "kit-no-such-tool-xyz"\n')
        r = self.kit("verify", cwd=self.root)
        self.assertEqual(r.returncode, 0, r.stderr)
        v = self.state()
        self.assertEqual((v["status"], v["unavailable"]), ("green", ["lint"]))
        self.assertEqual(list(v)[-2:], ["unavailable", "finished"])
        self.assertIn("== lint: UNAVAILABLE (command not found)", (self.st / "verify.log").read_text())

    def test_sync_drift_is_red(self):
        self.commit(self.root, ".devkit.toml", '[[copy]]\nfrom = "src/a"\nto = "b"\n')
        r = self.kit("verify", cwd=self.root)
        self.assertEqual(r.returncode, 1)
        self.assertTrue(r.stdout.startswith("red: sync  (log: "), r.stdout)
        self.assertIn("== sync --check: out of line (edit the source, then `kit sync`)\nb (copy of src/a)\n",
                      (self.st / "verify.log").read_text())

    def test_no_checks_is_green(self):
        self.commit(self.root, ".devkit.toml", "")
        r = self.kit("verify", cwd=self.root)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((self.state()["status"], self.state()["sha"]), ("green", self.sha()))

    def wait_for_green(self, sha):
        deadline = time.time() + 60
        while time.time() < deadline:
            try:
                v = self.state()
                if v.get("sha") == sha and v.get("status") in ("green", "red"):
                    return v
            except (OSError, ValueError):
                pass
            time.sleep(0.1)
        self.fail(f"verify never recorded {sha[:10]}: {(self.st / 'verify.json').read_text()}")

    def land_removing_checks(self, edit):
        self.assertEqual(self.kit("verify", cwd=self.root).returncode, 1)
        self.assertEqual(self.state()["status"], "red")
        wt = self.worktree(self.root, "fix")
        edit(wt)
        self.git(wt, "add", "-A")
        self.git(wt, "commit", "-qm", "drop the checks")
        r = self.kit("merge", cwd=wt)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        sha = self.git(self.root, "rev-parse", "main")
        v = self.wait_for_green(sha)
        self.assertEqual((v["status"], v["failed"]), ("green", []))
        st = json.loads(self.kit("status", "--json", cwd=self.root).stdout)
        self.assertEqual((st["main"]["verify"], st["main"]["current"]), ("green", True))

    def test_landing_that_removes_the_last_check_records_green(self):
        self.land_removing_checks(lambda wt: self.write(wt / ".devkit.toml", "# no checks any more\n"))

    def test_landing_that_removes_the_manifest_records_green(self):
        self.land_removing_checks(lambda wt: (wt / ".devkit.toml").unlink())

    def test_verify_outlives_the_worktree_that_landed(self):
        # An agent lands and finishes: removing its worktree stops what runs in there, and the verify
        # its landing started is main's.
        self.commit(self.root, ".devkit.toml", '[[check]]\nname = "t"\nrun = "sleep 3; echo fine"\n')
        wt = self.worktree(self.root, "feat")
        self.commit(wt, "src/a", "2\n")
        r = self.kit("merge", cwd=wt)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        sha = self.git(self.root, "rev-parse", "main")
        deadline = time.time() + 30
        while not ((self.st / "verify.log").exists() and "== t:" in (self.st / "verify.log").read_text()):
            self.assertLess(time.time(), deadline, "verify never started")
            time.sleep(0.05)
        r = self.kit("hook", "worktree-remove", input={"worktree_path": str(wt)})
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertFalse(wt.exists(), r.stderr)
        self.assertNotIn("stopped", r.stderr)
        self.assertEqual(self.wait_for_green(sha)["status"], "green")


class SyncLockTest(KitCase):
    def test_derive_only_runs_derives_and_nothing_else(self):
        root = self.repo(files={
            "src/a": "1\n", ".gitignore": "out\n",
            ".devkit.toml": '[[copy]]\nfrom = "src/a"\nto = "b"\n\n'
                            '[[derive]]\nname = "out"\ninputs = ["src/*"]\noutputs = ["out"]\nrun = "cp src/a out"\n',
        })
        r = self.kit("sync", "--derive-only", root)
        self.assertEqual((r.returncode, r.stdout), (0, "in line\n"), r.stderr)
        self.assertTrue((root / "out").exists())
        self.assertFalse((root / "b").exists())
        r = self.kit("sync", "--check", root)
        self.assertEqual((r.returncode, r.stdout), (1, "out of line: b (copy of src/a)\n"))


if __name__ == "__main__":
    unittest.main()
