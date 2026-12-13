"""kit trace: serving with the client injected, the comment API and store, agent commands, service files."""
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import time
import unittest
import urllib.request
from pathlib import Path

from kittest import KIT_ARGV, KitCase

BUN = shutil.which("bun") or str(Path.home() / ".bun" / "bin" / "bun")
HAVE_BUN = os.access(BUN, os.X_OK)
# The Rust kit (KIT_BIN) serves without Bun; the Python kit execs kit/trace/server.ts under it.
CAN_TRACE = HAVE_BUN or bool(os.environ.get("KIT_BIN"))


def stop(p):
    p.kill()
    p.communicate()


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@unittest.skipUnless(CAN_TRACE, "kit trace needs Bun (or KIT_BIN)")
class TraceTest(KitCase):
    def setUp(self):
        super().setUp()
        os.environ["PATH"] = f"{Path(BUN).parent}:{os.environ['PATH']}"
        self.trace = [*KIT_ARGV, "trace"]  # through kit, so KIT_BIN tests the Rust server
        self.port = free_port()
        self.root = self.repo(files={
            ".devkit.toml": f'[trace]\nroot = ["site", "static"]\nmounts = {{ "/assets" = "shared" }}\nport = {self.port}\n',
            "site/index.html": "<html><head><title>x</title></head><body>hi</body></html>",
            "site/about.html": "<p>about</p>",
            "static/style.css": "body{}",
            "shared/logo.svg": "<svg/>",
        })

    def serve(self):
        p = subprocess.Popen([*self.trace, "serve", str(self.root)],
                             stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        self.addCleanup(stop, p)
        for _ in range(100):
            try:
                urllib.request.urlopen(self.url("/__trace/version"), timeout=1)
                return p
            except OSError:
                time.sleep(0.1)
        self.fail("kit trace didn't start: " + p.stdout.read())

    def url(self, path):
        return f"http://127.0.0.1:{self.port}{path}"

    def get(self, path):
        with urllib.request.urlopen(self.url(path), timeout=5) as r:
            return r.status, r.headers.get("content-type", ""), r.read().decode()

    def call(self, method, path, body=None):
        req = urllib.request.Request(self.url(path), method=method, data=json.dumps(body).encode() if body is not None else None,
                                     headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=5) as r:
            return json.loads(r.read())

    def test_serves_roots_and_mounts_with_the_client_injected(self):
        self.serve()
        _, ctype, html = self.get("/")
        self.assertIn("text/html", ctype)
        self.assertIn('/__trace/client.js', html)
        self.assertLess(html.index("/__trace/client.js"), html.index("</head>"))
        self.assertIn("/__trace/client.js", self.get("/about")[2])  # extensionless → .html, no </head> → appended
        self.assertEqual(self.get("/style.css")[2], "body{}")       # second root
        self.assertEqual(self.get("/assets/logo.svg")[2], "<svg/>")  # mount
        self.assertNotIn("client.js", self.get("/style.css")[2])
        for bad in ("/../.devkit.toml", "/%2e%2e/.devkit.toml", "/.devkit.toml"):
            with self.assertRaises(urllib.error.HTTPError) as e:
                self.get(bad)
            e.exception.close()
        self.assertIn("devkitTrace", self.get("/__trace/client.js")[2])

    def test_comments_round_trip_and_agent_commands(self):
        self.serve()
        c = self.call("POST", "/__trace/comments", {"page": "/#/item/1", "view": "tv", "x": 0.5, "y": 0.25, "target": "play", "text": " bigger "})
        self.assertEqual((c["state"], c["text"], c["view"]), ("open", "bigger", "tv"))
        again = self.call("POST", "/__trace/comments", {"page": "/#/item/1", "view": "tv", "x": 0.5, "y": 0.25, "target": "play", "text": "bigger"})
        self.assertEqual(again["id"], c["id"])  # a double submit is one comment
        store = Path(self.git(self.root, "rev-parse", "--absolute-git-dir")) / "devkit" / "trace" / "comments.json"
        self.assertEqual(json.loads(store.read_text())[0]["id"], c["id"])
        r = self.kit("trace", "done", c["id"], "made", "it", "bigger", cwd=self.root, check=True)
        self.assertEqual(json.loads(r.stdout)["note"], "made it bigger")
        listed = self.call("GET", "/__trace/comments")
        self.assertEqual((listed[0]["state"], listed[0]["note"]), ("done", "made it bigger"))
        self.assertEqual(json.loads(self.kit("trace", "comments", "--open", cwd=self.root, check=True).stdout), [])
        self.kit("trace", "reopen", c["id"], cwd=self.root, check=True)
        self.assertEqual(len(json.loads(self.kit("trace", "comments", "--open", cwd=self.root, check=True).stdout)), 1)
        self.call("DELETE", f"/__trace/comments/{c['id']}")
        self.assertEqual(self.call("GET", "/__trace/comments"), [])
        self.assertEqual(self.kit("trace", "done", "nope", cwd=self.root).returncode, 1)

    def test_a_comment_keeps_the_element_it_is_on(self):
        self.serve()
        el = {"selector": "#app > main:nth-of-type(1) > button:nth-of-type(2)", "tag": "BUTTON", "id": None,
              "classes": ["primary", "big"], "text": "Save " * 40, "path": ["main", ".card", 'button.primary "Save"'],
              "rect": {"x": 10.4, "y": "20", "w": 80, "h": 32}, "offset": {"x": 0.5, "y": 7}, "extra": "dropped"}
        c = self.call("POST", "/__trace/comments", {"page": "/", "x": 0.1, "y": 0.2, "target": "Save", "text": "rename", "element": el})
        e = c["element"]
        self.assertEqual((e["tag"], e["selector"], e["classes"], e["path"][-1]), ("button", el["selector"], ["primary", "big"], 'button.primary "Save"'))
        self.assertEqual(len(e["text"]), 80)
        self.assertEqual(e["rect"], {"x": 10, "y": 20, "w": 80, "h": 32})
        self.assertEqual(e["offset"], {"x": 0.5, "y": 1})
        self.assertNotIn("extra", e)
        self.assertEqual((c["target"], c["x"], c["y"]), ("Save", 0.1, 0.2))  # the old fields stay
        listed = json.loads(self.kit("trace", "comments", cwd=self.root, check=True).stdout)
        self.assertEqual(listed[0]["element"]["selector"], el["selector"])
        plain = self.call("POST", "/__trace/comments", {"page": "/", "text": "no element", "element": "nope"})
        self.assertNotIn("element", plain)
        self.assertIn("selectorOf", self.get("/__trace/client.js")[2])

    def test_wait_prints_the_next_comment_from_any_worktree(self):
        self.serve()
        wt = self.worktree(self.root, "a")
        w = subprocess.Popen([*self.trace, "wait", str(wt)],
                             stdout=subprocess.PIPE, text=True)
        self.addCleanup(stop, w)
        time.sleep(1)
        self.call("POST", "/__trace/comments", {"page": "/", "text": "hello"})
        out, _ = w.communicate(timeout=10)
        self.assertEqual(json.loads(out)["text"], "hello")

    def test_live_reload_version_moves_when_a_served_file_changes(self):
        self.serve()
        v1 = self.call("GET", "/__trace/version")["v"]
        time.sleep(0.2)
        (self.root / "site" / "index.html").write_text("<html><head></head>changed</html>")
        for _ in range(30):
            if self.call("GET", "/__trace/version")["v"] != v1:
                break
            time.sleep(0.1)
        self.assertNotEqual(self.call("GET", "/__trace/version")["v"], v1)

    def test_service_file_serves_the_main_checkout(self):
        wt = self.worktree(self.root, "b")
        out = self.kit("trace", "service", "install", str(wt), "--dry-run", check=True).stdout
        self.assertIn(str(self.root), out)
        self.assertNotIn(str(wt), out)
        # Bun's server.ts (the Python kit), or the kit binary's own server (the Rust kit).
        self.assertTrue("server.ts" in out or "<string>trace</string><string>serve</string>" in out
                        or '"trace" "serve"' in out, out)
        self.assertTrue("KeepAlive" in out or "Restart=always" in out)

    @unittest.skipUnless(sys.platform == "darwin", "launchd")
    def test_service_install_without_a_gui_session_uses_the_user_domain(self):
        uid = os.getuid()
        self.fake_launchctl(gui=False)
        out = self.kit("trace", "service", "install", str(self.root), check=True).stdout
        self.assertIn(f"user/{uid}/com.hutsonlabs.devkit.trace.repo", out)
        self.assertEqual(self.launchd_loaded(), [f"user/{uid}/com.hutsonlabs.devkit.trace.repo"])
        status = self.kit("trace", "service", "status", str(self.root), check=True).stdout
        self.assertIn(f"running (user/{uid})", status)
        self.kit("trace", "service", "uninstall", str(self.root), check=True)
        self.assertEqual(self.launchd_loaded(), [])

    def add(self, text="x"):
        """A comment straight into the store, as the server writes it (no server needed)."""
        store = Path(self.git(self.root, "rev-parse", "--absolute-git-dir")) / "devkit" / "trace" / "comments.json"
        store.parent.mkdir(parents=True, exist_ok=True)
        cs = json.loads(store.read_text()) if store.exists() else []
        c = {"id": f"c{len(cs)}", "at": "2026-11-24T10:00:00.000Z", "page": "/", "view": "", "x": 0, "y": 0,
             "target": "t", "text": text, "state": "open"}
        store.write_text(json.dumps(cs + [c]))
        return c["id"], store

    def test_claim_takes_a_comment_for_one_agent(self):
        cid, store = self.add()
        c = json.loads(self.kit("trace", "claim", cid, "--by", "sub-1", cwd=self.root, check=True).stdout)
        self.assertEqual(c["claimed_by"], "sub-1")
        r = self.kit("trace", "claim", cid, "--by", "sub-2", cwd=self.root)
        self.assertEqual(r.returncode, 1)
        self.assertIn("claimed by sub-1", r.stderr)
        self.kit("trace", "claim", cid, "--by", "sub-1", cwd=self.root, check=True)  # the holder may again
        cs = json.loads(store.read_text())  # a stale claim is free
        cs[0]["claimed_at"] = "2020-01-01T00:00:00.000Z"
        store.write_text(json.dumps(cs))
        self.kit("trace", "claim", cid, "--by", "sub-2", cwd=self.root, check=True)
        self.kit("trace", "unclaim", cid, cwd=self.root, check=True)
        self.assertNotIn("claimed_by", json.loads(store.read_text())[0])
        self.kit("trace", "claim", cid, "--by", "sub-3", cwd=self.root, check=True)
        done = json.loads(self.kit("trace", "done", cid, "--note", "fixed it", cwd=self.root, check=True).stdout)
        self.assertEqual((done["state"], done["note"]), ("done", "fixed it"))
        self.assertNotIn("claimed_by", done)
        self.assertEqual(self.kit("trace", "claim", cid, cwd=self.root).returncode, 1)  # done can't be claimed
        self.assertEqual(self.kit("trace", "claim", "nope", cwd=self.root).returncode, 1)

    def test_status_counts_and_urls(self):
        (self.root / ".devkit.toml").write_text(f'[trace]\nroot = "site"\nhost = "0.0.0.0"\nport = {self.port}\n')
        env = {"KIT_TAILSCALE_IP": "100.9.9.9", "KIT_LAN_IP": "10.0.0.7"}
        a, _ = self.add("one")
        b, _ = self.add("two")
        self.add("three")
        self.kit("trace", "claim", a, "--by", "sub-1", cwd=self.root, check=True)
        self.kit("trace", "done", b, "ok", cwd=self.root, check=True)
        out = self.kit("trace", "status", cwd=self.root, env=env, check=True).stdout
        self.assertIn("nothing answering", out)
        self.assertIn(f"http://100.9.9.9:{self.port}/ (tailscale)  http://10.0.0.7:{self.port}/ (lan)  "
                      f"http://127.0.0.1:{self.port}/ (local)", out)
        self.assertRegex(out, rf"comments: 1 open · 1 claimed \({re.escape(a)} by sub-1, \d+s\) · 1 done")
        self.assertIn("watcher: none", out)
        self.assertEqual(self.kit("trace", "url", cwd=self.root, env=env, check=True).stdout.strip(),
                         f"http://100.9.9.9:{self.port}/")
        self.assertEqual(self.kit("trace", "url", cwd=self.root, env={"KIT_TAILSCALE_IP": "", "KIT_LAN_IP": ""},
                                  check=True).stdout.strip(), f"http://127.0.0.1:{self.port}/")
        self.serve()
        self.assertIn(f"answering on :{self.port}", self.kit("trace", "status", cwd=self.root, env=env).stdout)

    def test_loopback_says_other_machines_cannot_reach_it(self):
        out = self.kit("trace", "status", cwd=self.root, env={"KIT_TAILSCALE_IP": "100.9.9.9"}, check=True).stdout
        self.assertNotIn("100.9.9.9", out)
        self.assertIn('host = "0.0.0.0"', out)

    def test_watch_beats_so_status_sees_it_alive(self):
        beat = Path(self.git(self.root, "rev-parse", "--absolute-git-dir")) / "devkit" / "trace" / "watch.json"
        w = subprocess.Popen([*self.trace, "watch", str(self.root)],
                             stdout=subprocess.PIPE, text=True)
        self.addCleanup(stop, w)
        for _ in range(50):
            if beat.exists():
                break
            time.sleep(0.1)
        self.assertEqual(json.loads(beat.read_text())["pid"], w.pid)
        self.assertIn(f"watcher: alive (pid {w.pid}", self.kit("trace", "status", cwd=self.root, check=True).stdout)
        w.kill()
        w.wait()
        self.assertIn("watcher: none (last beat", self.kit("trace", "status", cwd=self.root, check=True).stdout)

    def test_install_links_devkit_skills(self):
        kit = __import__("kittest").load_kit()
        kit.install(self.home)
        link = self.home / ".claude" / "skills" / "trace-comments"
        self.assertTrue(link.is_symlink())
        self.assertTrue((link / "SKILL.md").is_file())
        kit.install(self.home)  # idempotent
        self.assertTrue(link.is_symlink())
        wf = self.home / ".claude" / "workflows" / "land-issues.js"
        self.assertTrue(wf.is_symlink())
        self.assertIn("name: 'land-issues'", wf.read_text())


if __name__ == "__main__":
    unittest.main()
