"""kit brew with the network, verification and brew faked: cask parsing, version extraction, the
version/sha rewrite, the GitHub-is-public probe and --if-tapped, status with the mirror check, and sync
against a throwaway tap cloned from a local bare repo standing in for Spaces ($KIT_BREW_REMOTE)."""
import http.server
import importlib.util
import json
import re
import threading
import unittest

from kittest import KitCase, REPO

spec = importlib.util.spec_from_file_location("brew", REPO / "bin" / "brew.py")
brew = importlib.util.module_from_spec(spec)
spec.loader.exec_module(brew)

OLD = "26.12.430.b99ec8f"
NEW = "26.12.431.abcdef0"
SHA_OLD = "1" * 64
SHA_NEW = "a" * 64
BEAR = f'''cask "hl-bear" do
  version "{OLD}"
  sha256 "{SHA_OLD}"

  url "https://bear.hutsonlabs.com/download/bear-#{{version}}/Bear-#{{version}}.dmg"
  name "Bear"
  homepage "https://bear.hutsonlabs.com"

  livecheck do
    url "https://bear.hutsonlabs.com/download"
    strategy :header_match
    regex(%r{{/Bear-(\\d+(?:\\.\\d+)+\\.[0-9a-f]{{7}})\\.dmg}}i)
  end

  app "Bear.app"
end
'''
TERMHUT = '''cask "hl-termhut" do
  version "26.12.10"
  sha256 "''' + "2" * 64 + '''"

  url "https://termhut.hutsonlabs.com/releases/download/v#{version}/term.hut_#{version}.dmg"

  livecheck do
    url "https://termhut.hutsonlabs.com/download"
    strategy :header_match
    regex(/term\\.hut_(\\d+(?:\\.\\d+)+)\\.dmg/i)
  end
end
'''


def loc(version):
    return f"https://bear.hutsonlabs.com/download/bear-{version}/Bear-{version}.dmg"


class CaskParsing(unittest.TestCase):
    def test_parse(self):
        c = brew.parse_cask(BEAR)
        self.assertEqual(c["version"], OLD)
        self.assertEqual(c["sha256"], SHA_OLD)
        self.assertEqual(c["url"], "https://bear.hutsonlabs.com/download/bear-#{version}/Bear-#{version}.dmg")
        self.assertEqual(c["livecheck_url"], "https://bear.hutsonlabs.com/download")
        self.assertTrue(c["regex"].flags & re.I)

    def test_regex_extraction(self):
        c = brew.parse_cask(BEAR)
        self.assertEqual(brew.extract_version(loc(NEW), c["regex"]), NEW)
        self.assertEqual(brew.extract_version(loc(NEW).upper().replace("BEAR-", "bear-"), c["regex"]), NEW.upper())
        self.assertIsNone(brew.extract_version("https://bear.hutsonlabs.com/", c["regex"]))
        t = brew.parse_cask(TERMHUT)
        self.assertEqual(brew.extract_version(
            "https://termhut.hutsonlabs.com/releases/download/v26.12.11/term.hut_26.12.11.dmg", t["regex"]), "26.12.11")

    def test_editor_style(self):
        r = brew.ruby_regex(r'regex(%r{/Editor_(\d+(?:\.\d+)+)_aarch64\.dmg}i)')
        self.assertEqual(brew.extract_version(
            "https://editor.hutsonlabs.com/download/v26.11.4/Editor_26.11.4_aarch64.dmg", r), "26.11.4")

    def test_download_url(self):
        self.assertEqual(brew.download_url(brew.parse_cask(BEAR)["url"], NEW), loc(NEW))
        with self.assertRaises(brew.Fail):
            brew.download_url("https://x/#{version.csv.first}.dmg", NEW)

    def test_rewrite_touches_only_version_and_sha(self):
        out = brew.rewrite(BEAR, NEW, SHA_NEW)
        self.assertEqual(out, BEAR.replace(OLD, NEW, 1).replace(SHA_OLD, SHA_NEW))
        self.assertIn("#{version}", out)
        with self.assertRaises(brew.Fail):
            brew.rewrite(BEAR, NEW, "nope")

    def test_missing_livecheck(self):
        with self.assertRaises(brew.Fail):
            brew.parse_cask(BEAR.split("  livecheck")[0] + "end\n")

    def test_spctl(self):
        ok = "x.dmg: accepted\nsource=Notarized Developer ID\norigin=Developer ID Application: A H (M9Z3N2R97A)\n"
        brew.check_spctl(ok, "M9Z3N2R97A")
        brew.check_spctl("x.dmg: accepted\nsource=Notarized Developer ID\n", "M9Z3N2R97A")
        for bad in (ok.replace("M9Z3N2R97A", "ZZZZZZZZZZ"), ok.replace("Notarized ", ""),
                    ok.replace("accepted", "rejected")):
            with self.assertRaises(brew.Fail):
                brew.check_spctl(bad, "M9Z3N2R97A")


class Tap(KitCase):
    def setUp(self):
        super().setUp()
        self.tap = self.repo("homebrew-tap", {"Casks/hl-bear.rb": BEAR, "Casks/hl-termhut.rb": TERMHUT,
                                               ".devkit.toml": '[brew]\nteam = "M9Z3N2R97A"\n'})
        self.live = {"https://bear.hutsonlabs.com/download": loc(NEW),
                     "https://termhut.hutsonlabs.com/download":
                         "https://termhut.hutsonlabs.com/releases/download/v26.12.10/term.hut_26.12.10.dmg"}
        self.downloads, self.verified, self.lines = [], [], []

    def fetch(self, url):
        v = self.live[url]
        if isinstance(v, Exception):
            raise v
        return v

    def fetch_dmg(self, url, dest):
        self.assertEqual(dest.parent.parent.name, ".scratch")
        dest.write_bytes(b"dmg")
        self.downloads.append((url, dest))
        return SHA_NEW

    def check(self, dmg, team):
        self.assertTrue(dmg.exists())
        self.verified.append((dmg.name, team))

    def sync(self, *names, **kw):
        kw.setdefault("style", lambda p: None)
        kw.setdefault("mac", lambda: True)
        kw.setdefault("check", self.check)
        return brew.sync(self.tap, list(names), fetch=self.fetch, fetch_dmg=self.fetch_dmg,
                         out=self.lines.append, err=self.lines.append, **kw)

    # ---- --if-tapped: only once the GitHub mirror is public ----
    def test_if_tapped_skips_until_public(self):
        unreachable = {"KIT_BREW_REMOTE": str(self.tmp / "nope.git")}  # would fail if it got that far
        for probe, says in ((lambda: False, "is not public yet; skipping"),
                            (self.probe_fails, "can't tell whether github.com/HutsonLabs/homebrew-tap is public")):
            for cmd in (["sync", "--if-tapped", "--push"], ["status", "--if-tapped"]):
                lines = []
                self.assertEqual(brew.main(cmd, env=unreachable, cwd=self.tmp, probe=probe, err=lines.append), 0)
                self.assertEqual(len(lines), 1, lines)
                self.assertIn(says, lines[0])
        lines = []
        self.assertEqual(brew.main(["sync", "--if-tapped"], env=unreachable, cwd=self.tmp, probe=lambda: True,
                                   err=lines.append), 1)  # published: it goes on, and the clone fails
        self.assertIn("git clone", lines[-1])

    def probe_fails(self):
        raise brew.Fail("timed out")

    def test_github_public_probe(self):
        answers = {"/pub": (200, {"private": False}), "/priv": (200, {"private": True}), "/gone": (404, {}),
                   "/limited": (403, {})}

        class H(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                code, body = answers[self.path]
                self.send_response(code)
                self.end_headers()
                self.wfile.write(json.dumps(body).encode())

            def log_message(self, *a):
                pass
        srv = http.server.HTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        base = f"http://127.0.0.1:{srv.server_port}"
        self.assertTrue(brew.github_public({"KIT_BREW_GITHUB_API": base + "/pub"}))
        self.assertFalse(brew.github_public({"KIT_BREW_GITHUB_API": base + "/priv"}))
        self.assertFalse(brew.github_public({"KIT_BREW_GITHUB_API": base + "/gone"}))
        with self.assertRaises(brew.Fail):
            brew.github_public({"KIT_BREW_GITHUB_API": base + "/limited"})

    def test_kit_help(self):  # release steps detect the command this way
        self.assertIn("kit brew", self.kit("--help").stdout)
        r = self.kit("brew", "--help")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("kit brew sync", r.stdout)

    def test_through_kit_if_tapped(self):  # the probe can't connect (loopback, nothing listening): skip
        r = self.kit("brew", "sync", "hl-bear", "--expect", NEW, "--push", "--if-tapped",
                     env={"KIT_BREW_GITHUB_API": "http://127.0.0.1:9/repos/x", "KIT_BREW_REMOTE": str(self.tmp / "no")})
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("skipping", r.stderr)

    # ---- status ----
    def test_status(self):
        self.assertEqual(brew.status(self.tap, None, fetch=self.fetch, out=self.lines.append), 1)
        self.assertIn(f"hl-bear  spaces {OLD}  live {NEW}  behind", self.lines)
        self.assertIn("hl-termhut  spaces 26.12.10  live 26.12.10  current", self.lines)
        self.lines.clear()
        self.assertEqual(brew.status(self.tap, ["hl-termhut"], fetch=self.fetch, out=self.lines.append), 0)
        self.live["https://termhut.hutsonlabs.com/download"] = brew.Fail("timed out")
        self.assertEqual(brew.status(self.tap, ["hl-termhut"], fetch=self.fetch, out=self.lines.append), 1)
        self.assertIn("unreachable", self.lines[-1])
        with self.assertRaises(brew.Fail):
            brew.status(self.tap, ["hl-nope"], fetch=self.fetch)

    # ---- sync ----
    def test_sync_commits_only_behind_casks(self):
        self.assertEqual(self.sync(), 0)
        text = (self.tap / "Casks/hl-bear.rb").read_text()
        self.assertEqual(text, brew.rewrite(BEAR, NEW, SHA_NEW))
        self.assertEqual(self.git(self.tap, "log", "-1", "--format=%s"), f"hl-bear {NEW}")
        self.assertEqual(self.git(self.tap, "status", "--porcelain"), "")
        self.assertEqual([u for u, _ in self.downloads], [loc(NEW)])
        self.assertEqual(self.verified, [(f"Bear-{NEW}.dmg", "M9Z3N2R97A")])
        self.assertEqual(list((self.tap / ".scratch").glob("brew-*")), [])  # temp dir removed

    def test_dry_run_writes_nothing(self):
        head = self.git(self.tap, "rev-parse", "HEAD")
        self.assertEqual(self.sync("hl-bear", dry_run=True), 0)
        self.assertEqual((self.tap / "Casks/hl-bear.rb").read_text(), BEAR)
        self.assertEqual(self.git(self.tap, "rev-parse", "HEAD"), head)
        self.assertTrue(any(SHA_NEW in line and "would update" in line for line in self.lines), self.lines)

    def test_refuses_dirty_tap_and_off_mac(self):
        self.write(self.tap / "Casks/hl-bear.rb", BEAR + "# edit\n")
        with self.assertRaisesRegex(brew.Fail, "uncommitted"):
            self.sync()
        self.git(self.tap, "checkout", "--", ".")
        with self.assertRaisesRegex(brew.Fail, "macOS"):
            self.sync(mac=lambda: False)
        self.assertEqual(self.downloads, [])

    def test_verify_failure_writes_nothing(self):
        def bad(dmg, team):
            raise brew.Fail("spctl rejected it")
        self.assertEqual(self.sync("hl-bear", check=bad), 1)
        self.assertEqual((self.tap / "Casks/hl-bear.rb").read_text(), BEAR)
        self.assertEqual(list((self.tap / ".scratch").glob("brew-*")), [])

    def test_style_failure_restores_the_cask(self):
        def style(p):
            raise brew.Fail("brew style: offense")
        self.assertEqual(self.sync("hl-bear", style=style), 1)
        self.assertEqual((self.tap / "Casks/hl-bear.rb").read_text(), BEAR)
        self.assertEqual(self.git(self.tap, "log", "-1", "--format=%s"), "initial")

    def test_expect_polls_until_live(self):
        self.live["https://bear.hutsonlabs.com/download"] = loc(OLD)
        now = [0.0]
        calls = []

        def sleep(s):
            now[0] += s
            calls.append(s)
            if now[0] >= 30:
                self.live["https://bear.hutsonlabs.com/download"] = loc(NEW)
        self.assertEqual(self.sync("hl-bear", expect=NEW, wait=600, sleep=sleep, clock=lambda: now[0]), 0)
        self.assertEqual(len(calls), 2)
        self.assertEqual(self.git(self.tap, "log", "-1", "--format=%s"), f"hl-bear {NEW}")

    def test_expect_times_out(self):
        now = [0.0]

        def sleep(s):
            now[0] += s
        self.assertEqual(self.sync("hl-bear", expect="26.12.999.0000000", wait=60, sleep=sleep,
                                   clock=lambda: now[0]), 1)
        self.assertTrue(any("after 60" in line for line in self.lines), self.lines)
        self.assertEqual(self.downloads, [])

    def test_expect_needs_one_cask(self):
        with self.assertRaisesRegex(brew.Fail, "exactly one"):
            self.sync(expect=NEW)
        with self.assertRaisesRegex(brew.Fail, "exactly one"):
            self.sync("hl-bear", "hl-termhut", expect=NEW)

    # ---- the Spaces remote: a local bare repo standing in for it ----
    def spaces(self):
        """A bare "Spaces" repo holding the tap; KIT_BREW_REMOTE points at it."""
        remote = self.tmp / "spaces.git"
        self.git(self.tmp, "init", "-q", "--bare", "-b", "main", str(remote))
        self.git(self.tap, "push", "-q", str(remote), "main")
        return remote

    def main(self, *argv, cwd=None, env=None, **kw):
        kw.setdefault("style", lambda p: None)
        kw.setdefault("mac", lambda: True)
        kw.setdefault("check", self.check)
        kw.setdefault("probe", lambda: True)
        return brew.main(list(argv), env=env if env is not None else {"KIT_BREW_REMOTE": str(self.remote)},
                         cwd=cwd or self.work, fetch=self.fetch, fetch_dmg=self.fetch_dmg,
                         out=self.lines.append, err=self.lines.append, **kw)

    def clone_setup(self):
        self.remote = self.spaces()
        self.work = self.repo("work")  # the repo kit brew runs from

    def test_sync_clones_commits_pushes_and_cleans_up(self):
        self.clone_setup()
        self.assertEqual(self.main("sync", "hl-bear", "--push"), 0, self.lines)
        self.assertEqual(self.git(self.remote, "log", "-1", "--format=%s", "main"), f"hl-bear {NEW}")
        self.assertEqual(self.git(self.remote, "show", "main:Casks/hl-bear.rb") + "\n",
                         brew.rewrite(BEAR, NEW, SHA_NEW))
        scratch = self.work / ".scratch"
        # work/.scratch/brew-tap-*/ (the clone) /.scratch/brew-*/ (the download)
        self.assertTrue(all(d.parents[3] == scratch for _, d in self.downloads), self.downloads)
        self.assertEqual(list(scratch.glob("brew-tap-*")), [])  # the clone is gone
        self.assertEqual(self.git(self.work, "status", "--porcelain"), "")  # .scratch ignores itself
        self.assertEqual(self.git(self.tap, "log", "-1", "--format=%s"), "initial")  # no other checkout touched
        self.lines.clear()
        self.assertEqual(self.main("sync"), 0, self.lines)  # all current now: nothing to push
        self.assertIn(f"hl-bear: current at {NEW}", self.lines)

    def test_sync_outside_a_repo_uses_a_system_temp_dir(self):
        self.clone_setup()
        outside = self.tmp / "plain"
        outside.mkdir()
        self.assertEqual(self.main("sync", "hl-bear", cwd=outside), 0, self.lines)
        self.assertEqual(self.git(self.remote, "log", "-1", "--format=%s", "main"), f"hl-bear {NEW}")
        self.assertFalse((outside / ".scratch").exists())
        self.assertEqual(list(self.tmp.glob("brew-tap-*")), [])  # TMPDIR is self.tmp

    def test_dry_run_pushes_nothing(self):
        self.clone_setup()
        head = self.git(self.remote, "rev-parse", "main")
        self.assertEqual(self.main("sync", "--dry-run", "--push"), 0, self.lines)
        self.assertEqual(self.git(self.remote, "rev-parse", "main"), head)
        self.assertTrue(any("would update" in line for line in self.lines), self.lines)

    def race(self, times):
        """A check that lands someone else's commit on "Spaces" the first `times` calls."""
        other = self.tmp / "other"
        self.git(self.tmp, "clone", "-q", str(self.remote), str(other))
        calls = []

        def check(dmg, team):
            calls.append(dmg.name)
            if len(calls) <= times:
                self.commit(other, f"note-{len(calls)}", "x\n", f"someone else {len(calls)}")
                self.git(other, "push", "-q", "origin", "main")
        return check, calls

    def test_rejected_push_reclones_and_redoes_once(self):
        self.clone_setup()
        check, calls = self.race(1)
        self.assertEqual(self.main("sync", "hl-bear", check=check), 0, self.lines)
        self.assertEqual(len(calls), 2)
        self.assertEqual(self.git(self.remote, "log", "--format=%s", "main").splitlines()[:2],
                         [f"hl-bear {NEW}", "someone else 1"])
        self.assertTrue(any("re-cloning" in line for line in self.lines), self.lines)

    def test_rejected_twice_fails(self):
        self.clone_setup()
        check, calls = self.race(2)
        self.assertEqual(self.main("sync", "hl-bear", check=check), 1, self.lines)
        self.assertEqual(len(calls), 2)
        self.assertEqual(self.git(self.remote, "log", "-1", "--format=%s", "main"), "someone else 2")
        self.assertIn("rejected", self.lines[-1])

    def test_kit_brew_tap_pushes_to_spaces_only(self):
        self.clone_setup()
        origin = self.tmp / "origin.git"
        self.git(self.tmp, "init", "-q", "--bare", "-b", "main", str(origin))
        self.git(self.tap, "remote", "add", "origin", str(origin))
        self.git(self.tap, "push", "-q", "origin", "main")
        env = {"KIT_BREW_TAP": str(self.tap), "KIT_BREW_REMOTE": str(self.remote)}
        self.assertEqual(self.main("sync", "hl-bear", env=env), 0, self.lines)
        self.assertEqual(self.git(self.tap, "log", "-1", "--format=%s"), f"hl-bear {NEW}")
        self.assertEqual(self.git(self.remote, "log", "-1", "--format=%s", "main"), f"hl-bear {NEW}")
        self.assertEqual(self.git(origin, "log", "-1", "--format=%s", "main"), "initial")
        self.assertEqual(self.main("sync", env={"KIT_BREW_TAP": str(self.tmp / "nope")}), 1)

    # ---- status with the mirror ----
    def status(self, public, github_main=None):
        lines = []
        real = brew.ls_remote

        def ls(url):
            if url == brew.GITHUB_URL:
                if github_main is None:
                    raise brew.Fail("can't reach")
                return github_main
            return real(url)
        rc = brew.main(["status", "hl-termhut"], env={"KIT_BREW_REMOTE": str(self.remote)}, cwd=self.work,
                       probe=public, ls=ls, fetch=self.fetch, out=lines.append, err=lines.append)
        return rc, lines

    def test_status_reports_the_mirror(self):
        self.clone_setup()
        spaces_main = self.git(self.remote, "rev-parse", "main")
        rc, lines = self.status(lambda: False)
        self.assertEqual(rc, 0, lines)
        self.assertEqual(lines[0], "hl-termhut  spaces 26.12.10  live 26.12.10  current")
        self.assertIn("github mirror: private", lines[1])
        rc, lines = self.status(lambda: True, spaces_main)
        self.assertEqual((rc, lines[1]), (0, f"github mirror: public, main matches spaces ({spaces_main[:7]})"))
        rc, lines = self.status(lambda: True, "f" * 40)
        self.assertEqual(rc, 1)
        self.assertEqual(lines[1], f"github mirror: public, main fffffff lags spaces {spaces_main[:7]}")
        rc, lines = self.status(lambda: True, None)
        self.assertEqual(rc, 1)
        rc, lines = self.status(self.probe_fails)
        self.assertEqual(rc, 0)
        self.assertIn("github mirror: unknown", lines[1])
        self.assertEqual(list((self.work / ".scratch").glob("brew-tap-*")), [])

if __name__ == "__main__":
    unittest.main()
