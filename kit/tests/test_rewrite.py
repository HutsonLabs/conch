"""The guard drops a no-op `cd <cwd>` prefix from Bash commands (bin/rewrite.py)."""
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

from kittest import REPO, KitCase

sys.path.insert(0, str(REPO / "bin"))
import rewrite  # noqa: E402


class StripNoopCdTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.cwd = os.path.realpath(self.tmp.name)
        os.mkdir(os.path.join(self.cwd, "sub"))

    def strip(self, cmd, cwd=None):
        return rewrite.strip_noop_cd(cmd, cwd or self.cwd)

    def test_drops_cd_to_own_cwd_before_semicolon_or_and(self):
        self.assertEqual(self.strip(f"cd {self.cwd}; export X=1; cargo test -p x"), "export X=1; cargo test -p x")
        self.assertEqual(self.strip(f"cd {self.cwd} && git status"), "git status")
        self.assertEqual(self.strip(f"  cd '{self.cwd}'  &&  ls"), "ls")
        self.assertEqual(self.strip(f'cd "{self.cwd}/"\nls'), "ls")
        self.assertEqual(self.strip("cd . && ls"), "ls")

    def test_spellings_isolation_cannot_resolve(self):
        self.assertEqual(self.strip('cd "$PWD" && git log -1'), "git log -1")
        self.assertEqual(self.strip("cd ${PWD}; git log -1"), "git log -1")
        with mock.patch.dict(os.environ, {"HOME": os.path.dirname(self.cwd)}):
            self.assertEqual(self.strip(f"cd ~/{os.path.basename(self.cwd)} && git log -1"), "git log -1")
        self.assertEqual(self.strip("cd sub/.. && git log -1"), "git log -1")

    def test_repeated_prefixes(self):
        self.assertEqual(self.strip(f"cd {self.cwd} && cd . ; ls"), "ls")

    def test_symlinked_spelling_of_cwd(self):
        link = os.path.join(self.cwd, "sub", "back")
        os.symlink(self.cwd, link)
        self.assertEqual(self.strip(f"cd {link} && ls"), "ls")

    def test_leaves_real_moves_and_other_shapes_alone(self):
        for cmd in (f"cd {self.cwd}/sub && ls", "cd sub; ls", f"cd {self.cwd} || exit 1; ls",
                    f"cd {self.cwd} | ls", "cd $HOME && ls", "cd - && ls", f"cd {self.cwd}", f"cd {self.cwd} && ",
                    "ls && cd . && ls", f"cd {self.cwd}/missing && ls", "cd && ls", f"cd {self.cwd}& ls",
                    "cd $PWDX && ls", "cd $OLDPWD && ls", "cd PWD && ls"):
            self.assertIsNone(self.strip(cmd), cmd)

    def test_hook_output_keeps_other_fields(self):
        d = rewrite.rewrite({"tool_name": "Bash", "cwd": self.cwd,
                             "tool_input": {"command": f"cd {self.cwd} && ls", "description": "List", "timeout": 5}})
        out = d["hookSpecificOutput"]
        self.assertEqual(out["hookEventName"], "PreToolUse")
        self.assertEqual(out["updatedInput"], {"command": "ls", "description": "List", "timeout": 5})
        self.assertNotIn("permissionDecision", out)  # who approves is unchanged
        self.assertIsNone(rewrite.rewrite({"tool_name": "Monitor", "cwd": self.cwd,
                                           "tool_input": {"command": f"cd {self.cwd} && ls"}}))


class BackgroundWrapTest(unittest.TestCase):
    def out(self, cmd, background=True, cwd="/"):
        d = rewrite.rewrite({"tool_name": "Bash", "cwd": cwd,
                             "tool_input": {"command": cmd, "run_in_background": background}})
        return d and d["hookSpecificOutput"]

    def test_background_commands_run_under_kit_run(self):
        out = self.out("python3 build.py --all 2>&1 | tail -5")
        self.assertEqual(out["updatedInput"]["command"], "kit run -- 'python3 build.py --all 2>&1 | tail -5'")
        self.assertTrue(out["updatedInput"]["run_in_background"])
        self.assertIn("--done", out["additionalContext"])

    def test_left_alone(self):
        self.assertIsNone(self.out("python3 build.py", background=False))
        self.assertIsNone(self.out("kit run --done ok -- make"))
        self.assertIsNone(self.out("kit trace serve"))
        self.assertIsNone(self.out("npm run dev"))
        self.assertIsNone(self.out("cd site && python3 -m http.server 8000"))

    def test_after_the_noop_cd_is_dropped(self):
        with tempfile.TemporaryDirectory() as d:
            d = os.path.realpath(d)
            out = self.out(f"cd {d} && make test", cwd=d)
            self.assertEqual(out["updatedInput"]["command"], "kit run -- 'make test'")


class GuardHookRewriteTest(KitCase):
    def test_hook_prints_the_rewrite_and_a_deny_wins(self):
        root = os.path.realpath(self.repo())
        r = self.kit("hook", "guard", cwd=root, input={"tool_name": "Bash", "cwd": root,
                                                       "tool_input": {"command": f"cd {root} && git status"}})
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(r.stdout)["hookSpecificOutput"]["updatedInput"], {"command": "git status"})
        r = self.kit("hook", "guard", cwd=root, input={"tool_name": "Bash", "cwd": root,
                                                       "tool_input": {"command": f"cd {root}; git worktree add /tmp/x"}})
        self.assertEqual(json.loads(r.stdout)["hookSpecificOutput"]["permissionDecision"], "deny")


if __name__ == "__main__":
    unittest.main()
