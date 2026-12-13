"""kit release / kit deploy, with kit push, kit spaces, ssh, scp, ditto and xcrun faked on PATH."""
import contextlib
import importlib.util
import io
import os
import socket
import stat
import threading
from pathlib import Path

from kittest import KitCase, REPO

spec = importlib.util.spec_from_file_location("ship", REPO / "bin" / "ship.py")
ship = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ship)

# kit as the release sees it: push really pushes main to origin; spaces exits $FAKE_SPACES_RC.
FAKE_KIT = """#!/bin/sh
echo "$*" >> "$KIT_LOG"
case "$1" in
  push) git push -q origin main 2>/dev/null ;;
  spaces) exit "${FAKE_SPACES_RC:-0}" ;;
esac
"""

# Mac tools, enough to run the swap script anywhere (Linux CI included).
MAC_SHIMS = {
    "ditto": """
if [ "$1" = "-c" ]; then exec tar -C "$(dirname "$4")" -cf "$5" "$(basename "$4")"; fi
if [ "$1" = "-x" ]; then exec tar -xf "$3" -C "$4"; fi
mkdir -p "$(dirname "$2")"; cp -R "$1" "$2"
""",
    "pgrep": 'test -f "$TOOL_LOG.running"\n',
    "pkill": "exit 0\n",
    "osascript": 'echo "osascript $*" >> "$TOOL_LOG"; rm -f "$TOOL_LOG.running"\n',
    "open": 'echo "open $*" >> "$TOOL_LOG"\n',
    "codesign": "exit 0\n",
    "xattr": "exit 1\n",
    # ssh/scp to "this machine": run the command here, copy the file here
    "ssh": """
echo "ssh $*" >> "$TOOL_LOG"
while [ $# -gt 0 ]; do case "$1" in -o|-p) shift 2 ;; *) break ;; esac; done
shift; exec /bin/sh -c "$*"
""",
    "scp": """
echo "scp $*" >> "$TOOL_LOG"
while [ $# -gt 0 ]; do case "$1" in -o|-P) shift 2 ;; -q) shift ;; *) break ;; esac; done
cp "$1" "${2#*:}"
""",
    "xcrun": 'echo "xcrun $*" >> "$TOOL_LOG"; exit "${FAKE_XCRUN_RC:-0}"\n',
}


class ShipCase(KitCase):
    def setUp(self):
        super().setUp()
        self.shims = self.tmp / "shims"
        self.shims.mkdir()
        for name, body in {**MAC_SHIMS, "fakekit": FAKE_KIT}.items():
            p = self.write(self.shims / name, body if body.startswith("#!") else "#!/bin/sh\n" + body)
            p.chmod(p.stat().st_mode | stat.S_IEXEC)
        self.kit_log = self.tmp / "kit.log"
        self.tool_log = self.tmp / "tools.log"
        os.environ.update({"PATH": f"{self.shims}{os.pathsep}{os.environ['PATH']}",
                           "KIT_BIN": str(self.shims / "fakekit"), "KIT_LOG": str(self.kit_log),
                           "TOOL_LOG": str(self.tool_log)})

    def project(self, toml, files=None):
        origin = self.tmp / "origin.git"
        self.git(self.tmp, "init", "-q", "--bare", "-b", "main", str(origin))
        root = self.repo(files={".devkit.toml": toml, "Cargo.toml": '[workspace.package]\nversion = "1.2.3"\n',
                                **(files or {})})
        self.git(root, "remote", "add", "origin", str(origin))
        self.git(root, "push", "-q", "origin", "main")
        return root

    def calls(self):
        return self.kit_log.read_text().splitlines() if self.kit_log.exists() else []

    def tools(self):
        return self.tool_log.read_text() if self.tool_log.exists() else ""


RELEASE = """
[release]
run = "echo ran {version} >> ../ran.log"
spaces = true
devices = ["tv"]

[[device]]
name = "tv"
run = "echo tv >> ../ran.log"
"""


class ReleaseTest(ShipCase):
    def test_full_release(self):
        root = self.project(RELEASE)
        r = self.kit("release", cwd=root)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(self.calls(), ["push", "push", "spaces release-check 1.2.3", "spaces latest 1.2.3"])
        self.assertEqual((self.tmp / "ran.log").read_text(), "ran\ntv\n")
        self.assertIn("released 1.2.3: spaces ✓ latest ✓ tv ✓", r.stdout)

    def test_version_flag_fills_run(self):
        root = self.project(RELEASE)
        r = self.kit("release", "--version", "2.0.0", "--no-devices", cwd=root)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual((self.tmp / "ran.log").read_text(), "ran 2.0.0\n")
        self.assertIn("spaces release-check 2.0.0", self.calls())
        self.assertIn("released 2.0.0: spaces ✓ latest ✓", r.stdout)

    def test_prefixed_tag_is_passed_to_spaces(self):
        root = self.project(RELEASE.replace("spaces = true", 'spaces = true\ntag = "app-{version}"'))
        r = self.kit("release", "--no-devices", cwd=root)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(self.calls(), ["push", "push", "spaces release-check 1.2.3 --tag app-1.2.3",
                                        "spaces latest 1.2.3 --tag app-1.2.3"])
        r = self.kit("release", "--dry-run", cwd=root)
        self.assertIn("kit spaces release-check V --tag app-V, then kit spaces latest V --tag app-V", r.stdout)

    def test_red_release_skips_devices(self):
        root = self.project(RELEASE)
        r = self.kit("release", cwd=root, env={"FAKE_SPACES_RC": "1"})
        self.assertEqual(r.returncode, 1)
        self.assertNotIn("spaces latest 1.2.3", self.calls())
        self.assertIn("spaces ✗ (release-check exit 1) tv ✗ (skipped: release not green)", r.stdout)
        self.assertEqual((self.tmp / "ran.log").read_text(), "ran\n")

    def test_failed_run_stops(self):
        root = self.project(RELEASE.replace("echo ran {version} >> ../ran.log", "exit 3"))
        r = self.kit("release", cwd=root)
        self.assertEqual(r.returncode, 1)
        self.assertEqual(self.calls(), ["push"])
        self.assertIn("release failed: run ✗ (exit 3)", r.stdout)

    def test_dry_run_runs_nothing(self):
        root = self.project(RELEASE)
        r = self.kit("release", "--dry-run", cwd=root)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("version: 1.2.3", r.stdout)
        self.assertIn("kit spaces release-check V", r.stdout)
        self.assertIn("deploy tv: echo tv", r.stdout)
        self.assertEqual(self.calls(), [])
        self.assertFalse((self.tmp / "ran.log").exists())

    def test_refuses_worktree(self):
        root = self.project(RELEASE)
        wt = self.worktree(root, "feature")
        r = self.kit("release", cwd=wt)
        self.assertEqual(r.returncode, 1)
        self.assertIn("kit merge", r.stderr)
        self.assertEqual(self.calls(), [])

    def test_refuses_other_branch_and_dirty_tree(self):
        root = self.project(RELEASE)
        self.git(root, "switch", "-q", "-c", "side")
        r = self.kit("release", cwd=root)
        self.assertIn("not the integration branch main", r.stderr)
        self.git(root, "switch", "-q", "main")
        self.write(root / "new.txt", "x")
        r = self.kit("release", cwd=root)
        self.assertEqual(r.returncode, 1)
        self.assertIn("isn't clean", r.stderr)
        self.assertEqual(self.calls(), [])

    def test_pushes_a_tag_the_step_left_local(self):
        # mediamoose's shape: the script commits and tags but never pushes
        root = self.project("[release]\nrun = \"git tag -a v1.2.3 -m v1.2.3\"\nspaces = false\n")
        r = self.kit("release", cwd=root)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("v1.2.3", self.git(root, "ls-remote", "--tags", "origin"))
        self.assertIn("released 1.2.3: done", r.stdout)


class AutodetectTest(ShipCase):
    def test_skill_wins(self):
        root = self.project("", {".claude/skills/release/SKILL.md": "# release\n", "scripts/release.sh": "exit 0\n"})
        r = self.kit("release", cwd=root)
        self.assertEqual(r.returncode, 2)
        self.assertIn(".claude/skills/release/SKILL.md", r.stdout)

    def test_release_script_then_spaces_script(self):
        top = self.tmp / "t"
        self.write(top / "scripts" / "spaces.sh", 'case "$1" in\n  release) x ;;\nesac\n')
        rel = ship.release_config(top, {})
        self.assertEqual((rel["run"], rel["spaces"]), ("scripts/spaces.sh release", False))
        self.write(top / ".workflows" / "release.yml", "on: push\n")
        self.assertTrue(ship.release_config(top, {})["spaces"])
        self.write(top / "scripts" / "release.sh", "")
        self.assertEqual(ship.release_config(top, {})["run"], "scripts/release.sh {version}")

    def test_nothing_found_lists_candidates(self):
        root = self.project("", {"macos/release-beta.sh": "exit 0\n"})
        r = self.kit("release", cwd=root)
        self.assertEqual(r.returncode, 1)
        self.assertIn("macos/release-beta.sh", r.stderr)


class VersionTest(ShipCase):
    def test_forms(self):
        top = self.tmp / "v"
        self.write(top / "Cargo.toml", '[workspace.package]\nversion = "1.0.0"\n')
        self.write(top / "package.json", '{"version": "2.0.0"}')
        self.write(top / "src" / "VERSION", "3.0.0\n")
        self.write(top / "conf.txt", 'APP_VERSION="4.0.0"\n')
        cfg = {"value": [{"name": "app", "source": {"file": "conf.txt", "pattern": 'APP_VERSION="([^"]+)"'}}]}
        self.assertEqual(ship.read_version(top, cfg), "1.0.0")
        self.assertEqual(ship.read_version(top, cfg, "package.json:version"), "2.0.0")
        self.assertEqual(ship.read_version(top, cfg, "src/VERSION"), "3.0.0")
        self.assertEqual(ship.read_version(top, cfg, "app"), "4.0.0")
        self.assertEqual(ship.read_version(top, cfg, "sh:echo 5.0.0"), "5.0.0")
        (top / "Cargo.toml").unlink()
        self.assertEqual(ship.read_version(top, cfg), "2.0.0")
        with self.assertRaises(ValueError):
            ship.read_version(top, cfg, "nonsense")


def listener():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    s.listen(8)

    def serve():
        while True:
            try:
                s.accept()[0].close()
            except OSError:
                return
    threading.Thread(target=serve, daemon=True).start()
    return s


MAC = """
[[device]]
name = "beta"
kind = "mac-app"
app = "build/Bear Beta.app"
host = "{host}"
dest = "{dest}"
"""


class DeployTest(ShipCase):
    def app_project(self, host):
        dest = self.tmp / "Applications" / "Bear Beta.app"
        root = self.project(MAC.format(host=host, dest=dest),
                            {"build/Bear Beta.app/Contents/MacOS/bear": "new\n", ".gitignore": ""})
        self.write(dest / "Contents" / "MacOS" / "bear", "old\n")
        Path(str(self.tool_log) + ".running").write_text("")  # the old one is open
        return root, dest

    def test_mac_app_local(self):
        root, dest = self.app_project("local")
        r = self.kit("deploy", "beta", cwd=root)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual((dest / "Contents" / "MacOS" / "bear").read_text(), "new\n")
        self.assertIn(f'tell application "{dest}" to quit', self.tools())
        self.assertIn(f"open {dest}", self.tools())
        self.assertNotIn("ssh", self.tools())
        self.assertEqual(sorted(p.name for p in dest.parent.iterdir()), ["Bear Beta.app"])  # no stage left
        self.assertIn("deployed: beta ✓", r.stdout)

    def test_mac_app_remote_host(self):
        srv = listener()
        self.addCleanup(srv.close)
        self.write(self.home / ".config" / "devkit" / "hosts.toml",
                   f'[host.lab]\nuser = "tester"\naddrs = ["nohost.invalid", "127.0.0.1"]\naliases = ["laptop"]\n'
                   f'port = {srv.getsockname()[1]}\n')
        root, dest = self.app_project("laptop")
        H = ship.hosts()
        saved = H.local_names
        H.local_names = lambda: {"local"}  # 127.0.0.1 is this machine; make it look remote
        self.addCleanup(setattr, H, "local_names", saved)
        with contextlib.redirect_stdout(io.StringIO()):
            ok, detail = ship.deploy_one(root, ship.devices(ship.kit().load(root))["beta"])
        self.assertTrue(ok, detail)
        self.assertIn("scp", self.tools())
        self.assertIn("tester@127.0.0.1", self.tools())
        self.assertEqual((dest / "Contents" / "MacOS" / "bear").read_text(), "new\n")

    def test_unreachable_host_fails_clearly(self):
        self.write(self.home / ".config" / "devkit" / "hosts.toml",
                   '[host.lab]\nuser = "tester"\naddrs = ["nohost.invalid"]\n')
        root, dest = self.app_project("lab")
        r = self.kit("deploy", "beta", cwd=root)
        self.assertEqual(r.returncode, 1)
        self.assertIn("none reachable (tried nohost.invalid:22)", r.stdout)
        self.assertEqual((dest / "Contents" / "MacOS" / "bear").read_text(), "old\n")

    def test_ios_installs_and_launches(self):
        root = self.project('[[device]]\nname = "iphone"\nkind = "ios"\napp = "build/*/Hearth.app"\n'
                            'device = "iPhone 17 Pro"\nbundle_id = "com.example.hearth"\n',
                            {"build/Debug-iphoneos/Hearth.app/Info.plist": "x"})
        r = self.kit("deploy", cwd=root)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("xcrun devicectl device install app --device iPhone 17 Pro "
                      f"{root}/build/Debug-iphoneos/Hearth.app", self.tools())
        self.assertIn("process launch --device iPhone 17 Pro --terminate-existing com.example.hearth", self.tools())
        r = self.kit("deploy", "iphone", cwd=root, env={"FAKE_XCRUN_RC": "1"})
        self.assertEqual(r.returncode, 1)
        self.assertIn("iphone ✗ (install on 'iPhone 17 Pro'", r.stdout)

    def test_unknown_target(self):
        root = self.project(RELEASE)
        r = self.kit("deploy", "nope", cwd=root)
        self.assertEqual(r.returncode, 1)
        self.assertIn("no [[device]] named 'nope'", r.stdout)
