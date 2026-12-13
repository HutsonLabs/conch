"""Behaviour that differs between macOS and Linux is chosen by platform, never assumed."""
import json
import os
import subprocess
import sys
import unittest
from pathlib import Path

from kittest import KIT, REPO, KitCase, load_kit


class NotifyTest(KitCase):
    def test_macos_uses_osascript(self):
        kit = load_kit()
        os.environ.pop("KIT_NO_NOTIFY")
        cmd = kit.notify_cmd("t", 'say "hi"', system="Darwin", which=lambda _: None)
        self.assertEqual(cmd[0], "osascript")
        self.assertNotIn('"hi"', cmd[2])  # quotes can't break out of the AppleScript string

    def test_linux_uses_notify_send_when_present(self):
        kit = load_kit()
        os.environ.pop("KIT_NO_NOTIFY")
        cmd = kit.notify_cmd("t", "m", system="Linux", which=lambda n: "/usr/bin/" + n)
        self.assertEqual(cmd, ["notify-send", "t", "m"])

    def test_linux_without_notify_send_is_silent(self):
        kit = load_kit()
        os.environ.pop("KIT_NO_NOTIFY")
        self.assertIsNone(kit.notify_cmd("t", "m", system="Linux", which=lambda _: None))

    def test_disabled_by_env(self):
        kit = load_kit()
        self.assertIsNone(kit.notify_cmd("t", "m", system="Darwin", which=lambda _: None))


class PythonVersionTest(unittest.TestCase):
    def test_guard_runs_before_tomllib_import(self):
        src = KIT.read_text()
        guard = src.index("sys.version_info < (3, 11)")
        self.assertLess(guard, src.index("import tomllib"))


class InstallTest(KitCase):
    def setUp(self):
        super().setUp()
        # install.sh runs the kit binary under test (KIT_BIN), else the Python kit: never a cargo build
        # here (with the test's empty HOME, rustup would download a toolchain first).
        if not os.environ.get("KIT_BIN"):
            self._saved.setdefault("KIT_INSTALL_PYTHON", os.environ.get("KIT_INSTALL_PYTHON"))
            os.environ["KIT_INSTALL_PYTHON"] = "1"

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
                        ("PostToolUse", "hook post-tool"),
                        ("SessionStart", "hook context"), ("UserPromptSubmit", "hook prompt"),
                        ("SessionEnd", "hook session-end"), ("PreToolUse", "hook guard")]:
            # kit's: the Python kit's `'<python>' '<REPO>/bin/kit' hook X`, or the Rust kit's
            # `'<HOME>/.local/libexec/kit/kit' hook X` (install.sh with a kit binary)
            mine = [c for c in cmds[ev] if str(REPO) in c or str(self.home / ".local/libexec/kit/kit") in c]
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

    def test_wrapper_runs_kit_with_a_new_enough_python(self):
        self.install()
        wrapper = self.home / ".local/bin/kit"
        self.assertFalse(wrapper.is_symlink())
        r = subprocess.run([str(wrapper), "--help"], capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("kit sync", r.stdout)


if __name__ == "__main__":
    unittest.main()
