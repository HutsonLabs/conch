"""The guard (`kit hook guard`) drops a no-op `cd <cwd>` prefix from Bash commands and runs background
commands under kit run."""
import json
import os
import tempfile
import unittest

from kittest import KitCase


class RewriteCase(KitCase):
    def rewrite(self, data, env=None):
        """`kit hook guard` on this input: its output (None when it printed nothing)."""
        r = self.kit("hook", "guard", cwd=data.get("cwd"), input=data, env=env)
        self.assertEqual(r.returncode, 0, r.stderr)
        return json.loads(r.stdout) if r.stdout.strip() else None


class StripNoopCdTest(RewriteCase):
    def setUp(self):
        super().setUp()
        self.cwd = os.path.realpath(self.tmp / "work")
        os.makedirs(os.path.join(self.cwd, "sub"))

    def strip(self, cmd, cwd=None, env=None):
        d = self.rewrite({"tool_name": "Bash", "cwd": cwd or self.cwd, "tool_input": {"command": cmd}}, env=env)
        return d and d["hookSpecificOutput"].get("updatedInput", {}).get("command")

    def test_drops_cd_to_own_cwd_before_semicolon_or_and(self):
        self.assertEqual(self.strip(f"cd {self.cwd}; export X=1; cargo test -p x"), "export X=1; cargo test -p x")
        self.assertEqual(self.strip(f"cd {self.cwd} && git status"), "git status")
        self.assertEqual(self.strip(f"  cd '{self.cwd}'  &&  ls"), "ls")
        self.assertEqual(self.strip(f'cd "{self.cwd}/"\nls'), "ls")
        self.assertEqual(self.strip("cd . && ls"), "ls")

    def test_spellings_isolation_cannot_resolve(self):
        self.assertEqual(self.strip('cd "$PWD" && git log -1'), "git log -1")
        self.assertEqual(self.strip("cd ${PWD}; git log -1"), "git log -1")
        self.assertEqual(self.strip(f"cd ~/{os.path.basename(self.cwd)} && git log -1",
                                    env={"HOME": os.path.dirname(self.cwd)}), "git log -1")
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
        d = self.rewrite({"tool_name": "Bash", "cwd": self.cwd,
                          "tool_input": {"command": f"cd {self.cwd} && ls", "description": "List", "timeout": 5}})
        out = d["hookSpecificOutput"]
        self.assertEqual(out["hookEventName"], "PreToolUse")
        self.assertEqual(out["updatedInput"], {"command": "ls", "description": "List", "timeout": 5})
        self.assertNotIn("permissionDecision", out)  # who approves is unchanged
        self.assertIsNone(self.rewrite({"tool_name": "Monitor", "cwd": self.cwd,
                                        "tool_input": {"command": f"cd {self.cwd} && ls"}}))


class BackgroundWrapTest(RewriteCase):
    def out(self, cmd, background=True, cwd="/"):
        d = self.rewrite({"tool_name": "Bash", "cwd": cwd,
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

    def test_a_kit_command_behind_assignments_or_a_cd_is_not_wrapped_again(self):
        # The guard's 5m idle limit killed a 35-minute `kit release` that had asked for --idle 0.
        for cmd in ("kit run --timeout 2h --idle 0 -- kit release",
                    "MARKETING=27.1 kit run --timeout 2h --idle 0 -- kit release",
                    "MARKETING=27.1 kit release", "env KIT_NO_NOTIFY=1 kit release",
                    "cd ../main && kit release"):
            self.assertIsNone(self.out(cmd), cmd)
        self.assertEqual(self.out("A=1 make kit")["updatedInput"]["command"], "kit run -- 'A=1 make kit'")
        self.assertEqual(self.out("kitty --version")["updatedInput"]["command"], "kit run -- 'kitty --version'")

    def test_known_long_waits_get_no_idle_limit(self):
        out = self.out("scripts/spaces-dispatch.sh release.yml dry_run=false --wait")
        self.assertEqual(out["updatedInput"]["command"],
                         "kit run --timeout 2h --idle 0 -- 'scripts/spaces-dispatch.sh release.yml dry_run=false --wait'")
        self.assertIn("no idle limit", out["additionalContext"])
        self.assertEqual(self.out("scripts/spaces-dispatch.sh ui.yml")["updatedInput"]["command"],
                         "kit run -- 'scripts/spaces-dispatch.sh ui.yml'")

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
