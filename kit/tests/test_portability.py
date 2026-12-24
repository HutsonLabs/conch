"""install.sh on macOS and Linux: the binary under test (KIT_BIN) installed, hooks wired, tools linked."""
import json
import os
import subprocess
import unittest

from kittest import REPO, KitCase


class InstallTest(KitCase):
    def install(self):
        claude = self.home / ".claude"
        claude.mkdir()
        (claude / "settings.json").write_text(json.dumps({
            "hooks": {"Stop": [{"hooks": [{"type": "command", "command": "echo mine"}]}],
                      "WorktreeCreate": [{"hooks": [{"type": "command",
                                                     "command": f'"{REPO}/hooks/worktree-create.sh"'}]}]},
            "env": {"X": "1"},
        }))
        r = subprocess.run(["bash", str(REPO / "install.sh")], capture_output=True, text=True,
                           env=dict(os.environ), timeout=60)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        return json.loads((claude / "settings.json").read_text())

    def test_wires_hooks_through_kit_and_keeps_others(self):
        s = self.install()
        cmds = {ev: [h["command"] for e in entries for h in e["hooks"]] for ev, entries in s["hooks"].items()}
        self.assertIn("echo mine", cmds["Stop"])
        for ev, sub in [("WorktreeCreate", "hook worktree-create"), ("WorktreeRemove", "hook worktree-remove"),
                        ("Stop", "hook stop"), ("SubagentStop", "hook subagent-stop"),
                        ("SubagentStart", "hook subagent-start"),
                        ("PostToolUse", "hook post-tool"),
                        ("SessionStart", "hook context"), ("UserPromptSubmit", "hook prompt"),
                        ("SessionEnd", "hook session-end"), ("PreToolUse", "hook guard")]:
            # kit's: `'<HOME>/.local/libexec/kit/kit' hook X` (install.sh installs the binary there)
            mine = [c for c in cmds[ev] if str(self.home / ".local/libexec/kit/kit") in c]
            self.assertEqual(len(mine), 1, f"{ev}: {cmds[ev]}")
            self.assertIn(sub, mine[0])
        self.assertFalse(any("worktree-create.sh" in c for c in cmds["WorktreeCreate"]))
        self.assertEqual(s["env"], {"X": "1"})
        self.assertIn("statusline", s["statusLine"]["command"])

    def test_baseline_claude_md_and_tools(self):
        (self.home / ".claude").mkdir()
        (self.home / ".claude/CLAUDE.md").write_text("# mine\n")
        (self.home / ".claude/settings.json").write_text(json.dumps({"permissions": {"deny": ["Bash(rm -rf /)"]}}))
        for _ in range(2):
            r = subprocess.run(["bash", str(REPO / "install.sh")], capture_output=True, text=True, timeout=60)
            self.assertEqual(r.returncode, 0, r.stderr)
        s = json.loads((self.home / ".claude/settings.json").read_text())
        self.assertEqual(s["attribution"], {"commit": "", "pr": ""})
        self.assertIn("Bash(rm -rf /)", s["permissions"]["deny"])
        self.assertEqual(s["permissions"]["deny"].count("Bash(git push --force *)"), 1)
        md = (self.home / ".claude/CLAUDE.md").read_text()
        self.assertTrue(md.startswith("# mine\n"))
        self.assertEqual(md.count("<!-- devkit:begin -->"), 1)
        self.assertIn("kit merge", md)
        for tool in ("repo-standard", "spaces-migrate", "spacer-runner"):
            self.assertEqual((self.home / ".local/bin" / tool).resolve(), REPO / "bin" / tool)
        self.assertIn(".worktrees/", (self.home / ".config/git/ignore").read_text())

    def test_rerun_is_idempotent_and_keeps_a_foreign_statusline(self):
        s = self.install()
        s["statusLine"] = {"type": "command", "command": "my-line"}
        (self.home / ".claude/settings.json").write_text(json.dumps(s))
        r = subprocess.run(["bash", str(REPO / "install.sh")], capture_output=True, text=True, env=dict(os.environ))
        self.assertEqual(r.returncode, 0, r.stderr)
        s2 = json.loads((self.home / ".claude/settings.json").read_text())
        self.assertEqual(s2["statusLine"]["command"], "my-line")
        self.assertEqual(json.dumps(s2["hooks"], sort_keys=True), json.dumps(s["hooks"], sort_keys=True))

    def test_wrapper_runs_the_installed_binary(self):
        self.install()
        wrapper = self.home / ".local/bin/kit"
        self.assertFalse(wrapper.is_symlink())
        r = subprocess.run([str(wrapper), "--help"], capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("kit sync", r.stdout)


if __name__ == "__main__":
    unittest.main()
