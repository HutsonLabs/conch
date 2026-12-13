"""kit install --profile generic|ops, recorded in ~/.config/devkit/installed.json; kit uninstall reverses
exactly that (and only what is still kit's); kit's hooks are recognised from any kit checkout."""
import json
import os
import shutil
from pathlib import Path

from kittest import KIT, REPO, KitCase, load_kit

INSTEADOF = "url.ssh://git@spaces.hutson.cloud:2222/.insteadOf"


class InstallCase(KitCase):
    def setUp(self):
        super().setUp()
        self.k = load_kit()
        self.settings = self.home / ".claude" / "settings.json"
        jjcfg = self.home / ".config" / "jj" / "config.toml"  # jj's user config inside the fake home
        self._saved.setdefault("JJ_CONFIG", os.environ.get("JJ_CONFIG"))
        os.environ["JJ_CONFIG"] = str(jjcfg)

    def install(self, profile="ops", **kw):
        return self.k.install(self.home, profile=profile, **kw)

    def uninstall(self, profile="all", **kw):
        return self.k.uninstall(self.home, profile=profile, **kw)

    def s(self):
        return json.loads(self.settings.read_text())

    def record(self):
        f = self.home / ".config" / "devkit" / "installed.json"
        return json.loads(f.read_text()) if f.exists() else None

    def gcfg(self, key):
        return self.git(self.tmp, "config", "--global", "--get", key, check=False) or None

    def kit_hooks(self, s=None):
        s = s or self.s()
        return [h["command"] for es in s.get("hooks", {}).values() for e in es for h in e["hooks"]
                if self.k.kit_hook_command(h["command"])]

    def seed(self, settings=None, claude_md=None):
        self.settings.parent.mkdir(parents=True, exist_ok=True)
        self.settings.write_text(json.dumps(settings or {}))
        if claude_md is not None:
            (self.home / ".claude" / "CLAUDE.md").write_text(claude_md)


class ProfileTest(InstallCase):
    def test_generic_installs_only_the_generic_set(self):
        self.install("generic")
        s = self.s()
        self.assertEqual(len(self.kit_hooks(s)), len(self.k.HOOKS))
        self.assertIn("statusline", s["statusLine"]["command"])
        self.assertNotIn("attribution", s)
        self.assertNotIn("permissions", s)
        self.assertFalse((self.home / ".claude" / "CLAUDE.md").exists())
        self.assertTrue((self.home / ".local/bin/kit").is_file())
        for skill in ("jj", "trace-comments"):
            self.assertTrue((self.home / ".claude/skills" / skill).is_symlink())
        self.assertFalse((self.home / ".claude/workflows/land-issues.js").exists())
        for tool in self.k.TOOLS:
            self.assertFalse((self.home / ".local/bin" / tool).exists())
        self.assertIsNone(self.gcfg(INSTEADOF))
        self.assertIsNone(self.gcfg("fetch.prune"))
        self.assertFalse((self.home / ".cargo" / "config.toml").exists())
        self.assertIn(".worktrees/", (self.home / ".config/git/ignore").read_text().splitlines())
        self.assertIn("merge-driver union-sorted", self.gcfg("merge.kit-union-sorted.driver"))
        rec = self.record()
        self.assertEqual(rec["profiles"], ["generic"])
        g = rec["items"]["generic"]
        self.assertEqual({h["event"] for h in g["hooks"]}, {e for e, *_ in self.k.HOOKS})
        self.assertEqual(g["statusline"], s["statusLine"]["command"])
        self.assertIn(str(self.home / ".local/bin/kit"), [f["path"] for f in g["files"]])
        self.assertEqual({c["key"]: c["previous"] for c in g["git_config"]},
                         {f"merge.{n}.{k}": None for n in ("kit-union-sorted", "kit-regen") for k in ("name", "driver")})
        self.assertEqual(g["lines"], [{"path": str(self.home / ".config/git/ignore"), "line": ".worktrees/",
                                       "created": True}])

    def test_ops_adds_the_hutsonlabs_set_and_generic_then_ops_accumulates(self):
        self.git(self.tmp, "config", "--global", "fetch.prune", "false")
        self.install("generic")
        self.install("ops")
        s = self.s()
        self.assertEqual(s["attribution"], {"commit": "", "pr": ""})
        self.assertIn("Bash(git push --force *)", s["permissions"]["deny"])
        self.assertIn("<!-- devkit:begin -->", (self.home / ".claude/CLAUDE.md").read_text())
        for tool in self.k.TOOLS:
            self.assertEqual((self.home / ".local/bin" / tool).resolve(), REPO / "bin" / tool)
        self.assertEqual(self.gcfg(INSTEADOF), "https://spaces.hutson.cloud/")
        self.assertEqual(self.gcfg("fetch.prune"), "true")
        self.assertIn("git-fetch-with-cli = true", (self.home / ".cargo/config.toml").read_text())
        rec = self.record()
        self.assertEqual(rec["profiles"], ["generic", "ops"])
        ops = rec["items"]["ops"]
        self.assertEqual({c["key"]: c["previous"] for c in ops["git_config"]}, {INSTEADOF: None, "fetch.prune": "false"})
        self.assertEqual(len(self.kit_hooks()), len(self.k.HOOKS))  # still one of each

    def test_reinstall_keeps_the_value_from_before_kit(self):
        self.git(self.tmp, "config", "--global", "fetch.prune", "false")
        for _ in range(2):
            self.install("ops")
        ops = self.record()["items"]["ops"]
        self.assertEqual([c["previous"] for c in ops["git_config"] if c["key"] == "fetch.prune"], ["false"])
        self.uninstall()
        self.assertEqual(self.gcfg("fetch.prune"), "false")

    def test_cli_rejects_an_unknown_profile(self):
        self.assertEqual(self.kit("install", "--profile", "bogus").returncode, 2)
        self.assertEqual(self.kit("uninstall", "--profile", "bogus").returncode, 2)
        self.assertEqual(self.kit("install", "--profile").returncode, 2)


class UninstallTest(InstallCase):
    def test_all_restores_the_users_own_settings_and_is_idempotent(self):
        mine = {"hooks": {"Stop": [{"hooks": [{"type": "command", "command": "echo mine"}]}]},
                "env": {"X": "1"}, "permissions": {"deny": ["Bash(rm -rf /)"]}, "includeCoAuthoredBy": True}
        self.seed(mine, claude_md="# mine\n")
        self.write(self.home / ".config/git/ignore", "*.log\n")
        r = self.kit("install", "--profile", "ops", check=True)
        self.assertIn("profile ops", r.stdout)
        r = self.kit("uninstall", check=True)
        self.assertIn("profile ops uninstalled", r.stdout)
        self.assertEqual(self.s(), mine)
        self.assertEqual((self.home / ".claude/CLAUDE.md").read_text(), "# mine\n")
        self.assertEqual((self.home / ".config/git/ignore").read_text(), "*.log\n")
        self.assertFalse((self.home / ".local/bin/kit").exists())
        for p in ("skills/jj", "skills/trace-comments", "workflows/land-issues.js"):
            self.assertFalse((self.home / ".claude" / p).exists(), p)
        for tool in self.k.TOOLS:
            self.assertFalse((self.home / ".local/bin" / tool).exists())
        for key in (INSTEADOF, "fetch.prune", "merge.kit-regen.driver"):
            self.assertIsNone(self.gcfg(key), key)
        self.assertFalse((self.home / ".cargo/config.toml").exists())
        self.assertFalse((self.home / ".config/jj/conf.d/devkit.toml").exists())
        self.assertIsNone(self.record())
        r = self.kit("uninstall")  # again: nothing left to do
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("nothing to uninstall", r.stdout)
        self.assertEqual(self.s(), mine)

    def test_leaves_what_the_user_changed_since(self):
        self.install("ops")
        s = self.s()
        s["statusLine"] = {"type": "command", "command": "my-line"}
        s["attribution"] = {"commit": "by me", "pr": ""}
        self.settings.write_text(json.dumps(s))
        self.git(self.tmp, "config", "--global", "fetch.prune", "false")
        skill = self.home / ".claude/skills/jj"
        skill.unlink()
        self.write(skill / "SKILL.md", "my own jj skill\n")
        wrapper = self.home / ".local/bin/kit"
        wrapper.write_text(wrapper.read_text() + "# my edit\n")
        (self.home / ".claude/CLAUDE.md").write_text("# mine\n\n" + (self.home / ".claude/CLAUDE.md").read_text())
        done, left = self.uninstall()
        s = self.s()
        self.assertEqual(s["statusLine"]["command"], "my-line")
        self.assertEqual(s["attribution"], {"commit": "by me", "pr": ""})
        self.assertEqual(self.kit_hooks(s), [])
        self.assertEqual(self.gcfg("fetch.prune"), "false")
        self.assertIsNone(self.gcfg(INSTEADOF))
        self.assertEqual((skill / "SKILL.md").read_text(), "my own jj skill\n")
        self.assertTrue(wrapper.exists())
        self.assertEqual((self.home / ".claude/CLAUDE.md").read_text(), "# mine\n")
        self.assertTrue(any("fetch.prune" in l for l in left), left)
        self.assertTrue(any(str(wrapper) in l for l in left), left)

    def test_ops_alone_keeps_generic(self):
        self.install("ops")
        self.uninstall("ops")
        self.assertEqual(self.record()["profiles"], ["generic"])
        self.assertEqual(len(self.kit_hooks()), len(self.k.HOOKS))
        self.assertTrue((self.home / ".local/bin/kit").exists())
        self.assertNotIn("attribution", self.s())
        self.assertFalse((self.home / ".claude/CLAUDE.md").exists())
        self.assertIsNone(self.gcfg(INSTEADOF))
        self.assertFalse((self.home / ".local/bin/spacer-runner").exists())

    def test_generic_takes_ops_with_it(self):
        self.install("ops")
        self.uninstall("generic")
        self.assertIsNone(self.record())
        self.assertNotIn("hooks", self.s())
        self.assertIsNone(self.gcfg(INSTEADOF))
        self.assertFalse((self.home / ".claude/CLAUDE.md").exists())

    def test_a_real_tool_moved_aside_comes_back(self):
        mine = self.write(self.home / ".local/bin/spacer-runner", "#!/bin/sh\necho mine\n")
        self.install("ops")
        self.assertTrue((self.home / ".local/bin/spacer-runner").is_symlink())
        self.uninstall()
        self.assertEqual(mine.read_text(), "#!/bin/sh\necho mine\n")
        self.assertFalse((self.home / ".local/bin/spacer-runner.pre-devkit").exists())

    def test_launchd_schedule_is_unloaded(self):
        self.fake_launchctl()
        self.install("generic", schedule=True, system="Darwin")
        sch = self.record()["items"]["generic"]["schedule"]
        self.assertEqual(sch["kind"], "launchd")
        self.assertTrue(Path(sch["plist"]).is_file())
        self.assertEqual(len(self.launchd_loaded()), 1)
        done, _ = self.uninstall("generic", schedule=True)
        self.assertEqual(self.launchd_loaded(), [])
        self.assertFalse(Path(sch["plist"]).exists())
        self.assertTrue(any("reap schedule removed" in l for l in done), done)

    def test_cron_schedule_is_removed(self):
        fake = self.write(self.tmp / "cronbin/crontab", "#!/bin/sh\nf=\"$HOME/crontab.txt\"\n"
                          "if [ \"$1\" = -l ]; then cat \"$f\" 2>/dev/null; else cat > \"$f\"; fi\n")
        fake.chmod(0o755)
        os.environ["PATH"] = f"{fake.parent}:{os.environ['PATH']}"
        (self.home / "crontab.txt").write_text("0 1 * * * other\n")
        self.install("generic", schedule=True, system="Linux")
        self.assertEqual(self.record()["items"]["generic"]["schedule"]["kind"], "cron")
        self.assertIn("kit", (self.home / "crontab.txt").read_text().splitlines()[-1])
        self.uninstall(schedule=True)
        self.assertEqual((self.home / "crontab.txt").read_text(), "0 1 * * * other\n")

    def test_without_schedule_permission_the_schedule_is_left(self):
        self.fake_launchctl()
        self.install("generic", schedule=True, system="Darwin")
        done, left = self.uninstall()  # schedule=False, as with KIT_NO_SCHEDULE
        self.assertEqual(len(self.launchd_loaded()), 1)
        self.assertTrue(any("KIT_NO_SCHEDULE" in l for l in left), left)


class HookMatcherTest(InstallCase):
    OLD = [("'/usr/bin/python3' '/Users/x/code/devkit/bin/kit' hook stop", True),
           ("/opt/homebrew/bin/python3 /Users/x/code/devkit/bin/kit hook guard", True),
           ('"/py 3/python" "/a b/kit/bin/kit" hook post-tool', True),
           ("/home/x/devkit/bin/kit hook context", True),
           ("echo mine", False),
           ("'/py' '/x/bin/kitty' hook stop", False),
           ("'/py' '/x/bin/kit' statusline", False),
           ("'/py' '/x/bin/kit' hook stop; rm -rf /", False)]

    def test_recognises_kit_hooks_from_any_checkout(self):
        for cmd, want in self.OLD:
            self.assertEqual(self.k.kit_hook_command(cmd), want, cmd)
        self.assertTrue(self.k.kit_statusline_command("'/py' '/old/devkit/bin/kit' statusline"))
        self.assertTrue(self.k.kit_statusline_command("/py /old/devkit/bin/kit statusline"))
        self.assertFalse(self.k.kit_statusline_command("my-line"))
        self.assertFalse(self.k.kit_statusline_command("'/py' '/old/bin/kit' hook stop"))

    def test_hooks_from_a_moved_kit_are_replaced(self):
        old = "/Users/x/code/devkit/bin/kit"
        self.seed({"hooks": {
            "Stop": [{"hooks": [{"type": "command", "command": f"'/usr/bin/python3' '{old}' hook stop"}]},
                     {"hooks": [{"type": "command", "command": "echo mine"}]}],
            "PreToolUse": [{"matcher": "Bash", "hooks": [
                {"type": "command", "command": f"/opt/homebrew/bin/python3 {old} hook guard"},
                {"type": "command", "command": "my-guard"}]}]},
            "statusLine": {"type": "command", "command": f"'/usr/bin/python3' '{old}' statusline"}})
        self.install("generic")
        s = self.s()
        cmds = [h["command"] for es in s["hooks"].values() for e in es for h in e["hooks"]]
        self.assertFalse(any(old in c for c in cmds), cmds)
        self.assertIn("echo mine", cmds)
        self.assertIn("my-guard", cmds)
        self.assertEqual(len(self.kit_hooks(s)), len(self.k.HOOKS))
        self.assertIn(str(KIT), s["statusLine"]["command"])
        self.uninstall()
        s = self.s()
        self.assertEqual(sorted(h["command"] for es in s["hooks"].values() for e in es for h in e["hooks"]),
                         ["echo mine", "my-guard"])
        self.assertNotIn("statusLine", s)


@__import__("unittest").skipUnless(shutil.which("jj") or os.access("/opt/homebrew/bin/jj", os.X_OK), "no jj")
class JjConfigTest(InstallCase):
    def test_jj_identity_set_by_kit_is_unset_by_uninstall(self):
        jj = shutil.which("jj") or "/opt/homebrew/bin/jj"
        os.environ["KIT_JJ"] = jj
        self._saved.setdefault("KIT_JJ", None)
        self.install("generic")
        g = self.record()["items"]["generic"]
        self.assertTrue(any(f["path"].endswith("conf.d/devkit.toml") for f in g["files"]))
        self.assertEqual({c["key"] for c in g["jj_config"]}, {"user.name", "user.email"})
        self.uninstall()
        r = __import__("subprocess").run([jj, "config", "get", "user.name"], capture_output=True, text=True)
        self.assertNotEqual(r.stdout.strip(), "kit test")
        self.assertFalse((self.home / ".config/jj/conf.d/devkit.toml").exists())


class IsolationTest(InstallCase):
    def test_everything_recorded_is_inside_the_test_home(self):
        """The suite's own guarantee: install/uninstall write only under the fake HOME (settings, config,
        links, git's global config via GIT_CONFIG_GLOBAL) and, with KIT_NO_SCHEDULE, touch no scheduler."""
        log = self.fake_launchctl()
        r = self.kit("install", "--profile", "ops", check=True)
        self.assertNotIn("reap scheduled", r.stdout)
        rec = self.record()
        paths = [rec["items"][p]["settings_file"] for p in rec["items"]]
        for item in rec["items"].values():
            for k in ("files", "links", "blocks", "lines", "appends"):
                paths += [x["path"] for x in item[k]]
            self.assertIsNone(item["schedule"])
        self.assertTrue(paths)
        for p in filter(None, paths):
            self.assertTrue(Path(p).is_relative_to(self.home), p)
        self.assertEqual(os.environ["GIT_CONFIG_GLOBAL"], str(self.home / ".gitconfig"))
        self.kit("uninstall", check=True)
        self.assertFalse(log.exists())
