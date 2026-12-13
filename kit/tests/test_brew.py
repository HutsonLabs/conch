"""kit brew through the binary: the help release steps detect it by, and --if-tapped against a local
stand-in for GitHub's API (through curl). Cask parsing, the version/sha rewrite, sync against a local bare
"Spaces" repo (inside a repo and outside one), status with the mirror check and the retries are hut-kit's
own tests (ops/brew.rs, with the network and the Mac's verifiers faked)."""
import http.server
import json
import threading
import unittest

from kittest import KitCase

NEW = "26.12.431.abcdef0"


class BrewCliTest(KitCase):
    def github(self, answers):
        """A local server answering GitHub's repo API: path -> (status, JSON body). Its base URL."""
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
        return f"http://127.0.0.1:{srv.server_port}"

    def test_kit_help(self):  # release steps detect the command this way
        self.assertIn("kit brew", self.kit("--help").stdout)
        r = self.kit("brew", "--help")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("kit brew sync", r.stdout)

    def test_if_tapped_skips_while_the_mirror_is_private_or_unknown(self):
        base = self.github({"/priv": (200, {"private": True}), "/gone": (404, {}), "/limited": (403, {})})
        nope = {"KIT_BREW_REMOTE": str(self.tmp / "nope.git")}  # would fail if it got that far
        for path, says in (("/priv", "is not public yet; skipping"), ("/gone", "is not public yet; skipping"),
                           ("/limited", "can't tell whether github.com/HutsonLabs/homebrew-tap is public")):
            for cmd in (["sync", "--if-tapped", "--push"], ["status", "--if-tapped"]):
                r = self.kit("brew", *cmd, env={**nope, "KIT_BREW_GITHUB_API": base + path})
                self.assertEqual(r.returncode, 0, r.stderr)
                self.assertEqual(r.stdout, "")
                self.assertIn(says, r.stderr)

    def test_if_tapped_goes_on_once_public(self):
        base = self.github({"/pub": (200, {"private": False})})
        r = self.kit("brew", "sync", "--if-tapped",
                     env={"KIT_BREW_GITHUB_API": base + "/pub", "KIT_BREW_REMOTE": str(self.tmp / "nope.git")})
        self.assertEqual(r.returncode, 1)  # published: it goes on, and the clone fails
        self.assertIn("git clone", r.stderr)

    def test_unreachable_probe_skips(self):  # loopback, nothing listening
        r = self.kit("brew", "sync", "hl-bear", "--expect", NEW, "--push", "--if-tapped",
                     env={"KIT_BREW_GITHUB_API": "http://127.0.0.1:9/repos/x", "KIT_BREW_REMOTE": str(self.tmp / "no")})
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("skipping", r.stderr)


if __name__ == "__main__":
    unittest.main()
