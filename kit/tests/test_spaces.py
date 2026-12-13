"""kit spaces against a fake Forgejo on localhost: issues, milestones, runs, release-check, latest, api."""
import hashlib
import importlib.util
import json
import os
import shutil
import threading
import unittest
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

from kittest import KitCase, REPO

spec = importlib.util.spec_from_file_location("spaces", REPO / "bin" / "spaces.py")
spaces = importlib.util.module_from_spec(spec)
spec.loader.exec_module(spaces)

TOKEN = "fake-token-123"
INDEX = "application/vnd.oci.image.index.v1+json"


class Forge:
    """State and routes of the fake server. Every request is recorded as (method, path, headers, body)."""

    def __init__(self):
        self.requests = []
        self.issues = [{"number": n, "title": f"issue {n}", "state": "open", "body": f"body {n}",
                        "labels": [], "milestone": None, "comments": 0,
                        "html_url": f"http://x/O/R/issues/{n}"} for n in range(1, 61)]
        self.milestones = [{"id": 7, "title": "M1", "state": "open", "open_issues": 1, "closed_issues": 0,
                            "due_on": None}]
        self.labels = [{"id": 3, "name": "bug"}]
        self.runs = []
        self.releases = []
        self.manifests = {}  # tag -> body bytes

    def json(self, h, code, obj, headers=None):
        body = json.dumps(obj).encode()
        h.send_response(code)
        h.send_header("Content-Type", "application/json")
        for k, v in (headers or {}).items():
            h.send_header(k, v)
        h.send_header("Content-Length", str(len(body)))
        h.end_headers()
        h.wfile.write(body)

    def page(self, items, q):
        limit, page = int(q.get("limit", ["50"])[0]), int(q.get("page", ["1"])[0])
        return items[(page - 1) * limit: page * limit]

    def handle(self, h, method):
        u = urllib.parse.urlparse(h.path)
        q = urllib.parse.parse_qs(u.query)
        n = int(h.headers.get("Content-Length") or 0)
        body = h.rfile.read(n) if n else b""
        self.requests.append((method, h.path, dict(h.headers), body))
        p = u.path
        if p.startswith("/v2/"):
            return self.registry(h, method, p, body)
        if h.headers.get("Authorization") != f"token {TOKEN}":
            return self.json(h, 401, {"message": "bad token"})
        data = json.loads(body) if body else {}
        api = "/api/v1/repos/O/R"
        if p == "/api/v1/user":
            return self.json(h, 200, {"login": "me"})
        if p == f"{api}/issues" and method == "GET":
            items = [i for i in self.issues if q.get("state", ["open"])[0] in ("all", i["state"])]
            return self.json(h, 200, self.page(items, q))
        if p == f"{api}/issues" and method == "POST":
            i = {"number": len(self.issues) + 1, "title": data["title"], "body": data.get("body", ""),
                 "state": "open", "labels": [], "milestone": None, "comments": 0,
                 "html_url": f"http://x/O/R/issues/{len(self.issues) + 1}", "posted": data}
            self.issues.append(i)
            return self.json(h, 201, i)
        if p.startswith(f"{api}/issues/"):
            parts = p[len(f"{api}/issues/"):].split("/")
            i = self.issues[int(parts[0]) - 1]
            if len(parts) == 2 and method == "POST":
                i["comments"] += 1
                return self.json(h, 201, {"body": data["body"], "html_url": "c"})
            if len(parts) == 2:
                return self.json(h, 200, [{"user": {"login": "me"}, "body": "a comment",
                                           "created_at": "2026-11-01T00:00:00Z"}])
            if method == "PATCH":
                i.update(data)
            return self.json(h, 200, i)
        if p == f"{api}/milestones" and method == "GET":
            return self.json(h, 200, self.page(self.milestones, q))
        if p == f"{api}/milestones" and method == "POST":
            m = {"id": 8, "title": data["title"], "state": "open", "open_issues": 0, "closed_issues": 0}
            self.milestones.append(m)
            return self.json(h, 201, m)
        if p == f"{api}/labels":
            return self.json(h, 200, self.page(self.labels, q))
        if p == "/api/v1/orgs/O/labels":
            return self.json(h, 200, [])
        if p == f"{api}/actions/runs":
            return self.json(h, 200, {"workflow_runs": self.runs[: int(q.get("limit", ["30"])[0])],
                                      "total_count": len(self.runs)})
        if p.startswith(f"{api}/releases/tags/"):
            tag = urllib.parse.unquote(p.rsplit("/", 1)[1])
            rel = next((r for r in self.releases if r["tag_name"] == tag), None)
            return self.json(h, 200, rel) if rel else self.json(h, 404, {"message": "not found"})
        if p == f"{api}/releases/latest":
            pub = [r for r in self.releases if not r["draft"] and not r["prerelease"]]
            pub.sort(key=lambda r: r["created_at"], reverse=True)
            return self.json(h, 200, pub[0]) if pub else self.json(h, 404, {})
        if p == f"{api}/releases":
            return self.json(h, 200, self.page(self.releases, q))
        if p.startswith(f"{api}/releases/") and method == "PATCH":
            rel = next(r for r in self.releases if r["id"] == int(p.rsplit("/", 1)[1]))
            rel.update(data)
            return self.json(h, 200, rel)
        if p == "/api/v1/packages/O":
            pk = [{"name": "r", "version": t, "type": "container", "repository": {"full_name": "O/R"}}
                  for t in self.manifests]
            return self.json(h, 200, self.page(pk, q))
        if p == "/api/v1/version":
            return self.json(h, 200, {"version": "fake"})
        return self.json(h, 404, {"message": f"no route {method} {p}"})

    def registry(self, h, method, p, body):
        if p == "/v2/":
            h.send_response(401)
            h.send_header("WWW-Authenticate", f'Bearer realm="http://{h.headers["Host"]}/v2/token",service="container_registry"')
            h.send_header("Content-Length", "0")
            h.end_headers()
            return
        if p == "/v2/token":
            import base64
            want = "Basic " + base64.b64encode(f"me:{TOKEN}".encode()).decode()
            if h.headers.get("Authorization") != want:
                return self.json(h, 401, {})
            return self.json(h, 200, {"token": "reg-token"})
        if h.headers.get("Authorization") != "Bearer reg-token":
            return self.json(h, 401, {})
        tag = p.rsplit("/", 1)[1]
        if method == "PUT":
            self.manifests[tag] = body
            h.send_response(201)
            h.send_header("Content-Length", "0")
            h.end_headers()
            return
        m = self.manifests.get(tag)
        if m is None:
            return self.json(h, 404, {})
        h.send_response(200)
        h.send_header("Content-Type", INDEX)
        h.send_header("Docker-Content-Digest", "sha256:" + hashlib.sha256(m).hexdigest())
        h.send_header("Content-Length", str(len(m)))
        h.end_headers()
        if method != "HEAD":
            h.wfile.write(m)


def serve(forge):
    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def do_GET(self):
            forge.handle(self, "GET")

        def do_POST(self):
            forge.handle(self, "POST")

        def do_PATCH(self):
            forge.handle(self, "PATCH")

        def do_PUT(self):
            forge.handle(self, "PUT")

        def do_HEAD(self):
            forge.handle(self, "HEAD")

    srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def run(n, wf, ref, status):
    return {"id": 100 + n, "index_in_repo": n, "workflow_id": wf, "prettyref": ref, "trigger_event": "push",
            "status": status, "title": f"run {n}", "created": "2026-11-24T00:00:00Z",
            "started": "2026-11-24T00:00:00Z", "stopped": "2026-11-24T00:01:30Z",
            "html_url": f"http://x/O/R/actions/runs/{n}"}


def release(i, tag, created, prerelease=False, draft=False):
    return {"id": i, "tag_name": tag, "draft": draft, "prerelease": prerelease, "created_at": created,
            "html_url": f"http://x/O/R/releases/tag/{tag}"}


class SpacesCase(KitCase):
    def setUp(self):
        super().setUp()
        self.forge = Forge()
        self.srv = serve(self.forge)
        self.addCleanup(self.srv.server_close)
        self.addCleanup(self.srv.shutdown)
        self.base = f"http://127.0.0.1:{self.srv.server_address[1]}"
        os.environ.update({"KIT_SECRET_BACKEND": "file", "SPACES_TOKEN": TOKEN, "KIT_SPACES_POLL": "0.05"})
        for k in ("KIT_SECRET_BACKEND", "SPACES_TOKEN", "KIT_SPACES_POLL"):
            self.addCleanup(os.environ.pop, k, None)

    def sp(self, *args, input=None, check=False, env=None):
        return self.kit("spaces", *args, "--host", self.base, "--repo", "O/R", input=input, check=check, env=env)


class IssuesTest(SpacesCase):
    def test_issues_paginates(self):
        out = self.sp("issues", check=True).stdout.splitlines()
        self.assertEqual(len(out), 60)
        self.assertTrue(out[0].startswith("#1 "))
        pages = [r for r in self.forge.requests if "/issues?" in r[1]]
        self.assertEqual(len(pages), 2)
        self.assertEqual(len(json.loads(self.sp("issues", "--json", check=True).stdout)), 60)

    def test_token_from_kit_secret(self):
        self.kit("secret", "set", "spaces", input=TOKEN, check=True)
        r = self.sp("issues", env={"SPACES_TOKEN": ""}, check=True)
        self.assertIn("issue 1", r.stdout)

    def test_show(self):
        self.forge.issues[1]["comments"] = 1
        out = self.sp("issue", "show", "2", check=True).stdout
        self.assertIn("issue 2", out)
        self.assertIn("body 2", out)
        self.assertIn("a comment", out)

    def test_create_with_milestone_and_label_then_again(self):
        body = self.write(self.tmp / "body.md", "details\n")
        r = self.sp("issue", "create", "New thing", body, "--milestone", "M1", "--label", "bug", check=True)
        self.assertIn("#61", r.stdout)
        self.assertEqual(self.forge.issues[-1]["posted"],
                         {"title": "New thing", "body": "details\n", "milestone": 7, "labels": [3]})
        r = self.sp("issue", "create", "New thing", body, check=True)
        self.assertIn("exists: #61", r.stdout)
        self.assertEqual(len(self.forge.issues), 61)

    def test_create_body_from_stdin_and_unknown_label(self):
        self.sp("issue", "create", "Piped", "-", input="from stdin", check=True)
        self.assertEqual(self.forge.issues[-1]["body"], "from stdin")
        r = self.sp("issue", "create", "X", "--label", "nope")
        self.assertEqual(r.returncode, 1)
        self.assertIn("no label 'nope'", r.stderr)

    def test_close_with_comment_and_comment(self):
        self.sp("issue", "close", "3", "--comment", "done in abc", check=True)
        self.assertEqual(self.forge.issues[2]["state"], "closed")
        self.assertEqual(self.forge.issues[2]["comments"], 1)
        self.sp("issue", "comment", "4", "hello", check=True)
        self.assertEqual(self.forge.issues[3]["comments"], 1)

    def test_milestones(self):
        self.assertIn("M1", self.sp("milestone", "list", check=True).stdout)
        self.assertIn("exists: 7", self.sp("milestone", "create", "M1", check=True).stdout)
        self.assertIn("8 M2", self.sp("milestone", "create", "M2", check=True).stdout)

    def test_api_and_errors(self):
        self.assertIn('"fake"', self.sp("api", "GET", "/version", check=True).stdout)
        r = self.sp("api", "GET", "/nowhere")
        self.assertEqual(r.returncode, 1)
        self.assertIn("HTTP 404", r.stderr)
        r = self.sp("issues", env={"SPACES_TOKEN": "wrong"})
        self.assertEqual(r.returncode, 1)
        self.assertIn("HTTP 401", r.stderr)


class RunsAndReleaseTest(SpacesCase):
    def setUp(self):
        super().setUp()
        self.forge.runs = [run(3, "release.yml", "v1.2.3", "success"), run(2, "ci.yml", "main", "running")]
        self.forge.releases = [release(1, "v1.2.3", "2026-11-24T00:00:00Z")]
        self.forge.manifests = {"1.2.3": b'{"v": "1.2.3"}', "latest": b'{"v": "1.2.3"}'}

    def test_runs(self):
        out = self.sp("runs", check=True).stdout
        self.assertIn("release.yml", out)
        self.assertIn("running", out)
        self.assertIn("1m30s", out)

    def test_release_check_green(self):
        r = self.sp("release-check", "1.2.3", "--wait", "5", check=True)
        self.assertIn("run release.yml on v1.2.3: success", r.stdout)
        self.assertIn(":latest = 1.2.3", r.stdout)

    def test_release_check_reports_what_is_missing(self):
        self.forge.manifests["latest"] = b'{"v": "old"}'
        self.forge.releases = []
        r = self.sp("release-check", "1.2.3", "--wait", "1")
        self.assertEqual(r.returncode, 1)
        self.assertIn("MISSING  no Spaces release for v1.2.3", r.stdout)
        self.assertIn("latest is sha256:", r.stdout)
        self.assertIn("gave up after 1s", r.stderr)

    def test_release_check_failed_run_stops_at_once(self):
        self.forge.runs[0]["status"] = "failure"
        r = self.sp("release-check", "1.2.3", "--wait", "60")
        self.assertEqual(r.returncode, 1)
        self.assertIn("release.yml on v1.2.3: failure", r.stdout)
        self.assertNotIn("gave up", r.stderr)

    def test_prefixed_tag(self):
        # a repo tagging app-1.2.3: runs and release on that tag, the image still tagged 1.2.3
        self.forge.runs = [run(3, "release.yml", "app-1.2.3", "success")]
        self.forge.releases = [release(1, "app-1.2.3", "2026-11-24T00:00:00Z", prerelease=True)]
        r = self.sp("release-check", "1.2.3", "--wait", "1")
        self.assertEqual(r.returncode, 1)
        self.assertIn("no Spaces release for v1.2.3 or 1.2.3", r.stdout)
        r = self.sp("release-check", "1.2.3", "--tag", "app-1.2.3", "--wait", "5", check=True)
        self.assertIn("run release.yml on app-1.2.3: success", r.stdout)
        self.assertIn("Spaces release app-1.2.3 (prerelease)", r.stdout)
        self.assertIn(":latest = 1.2.3", r.stdout)
        r = self.sp("latest", "1.2.3", "--tag", "app-1.2.3", check=True)
        self.assertFalse(self.forge.releases[0]["prerelease"])
        self.assertIn("release app-1.2.3: latest", r.stdout)

    def test_latest_publishes_release_and_retags(self):
        self.forge.releases = [release(1, "v1.2.3", "2026-11-24T00:00:00Z", prerelease=True),
                               release(2, "v1.2.4", "2026-11-25T00:00:00Z")]
        self.forge.manifests["latest"] = b'{"v": "1.2.4"}'
        r = self.sp("latest", "1.2.3")
        self.assertEqual(r.returncode, 1)
        self.assertIn("--demote-newer", r.stderr)
        r = self.sp("latest", "1.2.3", "--demote-newer", check=True)
        self.assertFalse(self.forge.releases[0]["prerelease"])
        self.assertTrue(self.forge.releases[1]["prerelease"])
        self.assertEqual(self.forge.manifests["latest"], b'{"v": "1.2.3"}')
        self.assertIn(":latest -> 1.2.3", r.stdout)
        put = [x for x in self.forge.requests if x[0] == "PUT"][0]
        self.assertEqual(put[2]["Content-Type"], INDEX)


class UnitTest(unittest.TestCase):
    def test_parse_remote(self):
        p = spaces.parse_remote
        self.assertEqual(p("ssh://git@spaces.hutson.cloud:2222/HutsonLabs/devkit.git"),
                         ("spaces.hutson.cloud", "HutsonLabs/devkit"))
        self.assertEqual(p("ssh://spaces.hutson.cloud:2222/HutsonLabs/mediamoose.git"),
                         ("spaces.hutson.cloud", "HutsonLabs/mediamoose"))
        self.assertEqual(p("https://spaces.hutson.cloud/HutsonLabs/mediamoose.git"),
                         ("spaces.hutson.cloud", "HutsonLabs/mediamoose"))
        self.assertEqual(p("https://spaces.hutson.cloud/HutsonLabs/term.hut"),
                         ("spaces.hutson.cloud", "HutsonLabs/term.hut"))
        self.assertEqual(p("git@spaces.hutson.cloud:HutsonLabs/Hearth.git"),
                         ("spaces.hutson.cloud", "HutsonLabs/Hearth"))

    def test_tags_for(self):
        self.assertEqual(spaces.tags_for("1.2.3"), ["v1.2.3", "1.2.3"])
        self.assertEqual(spaces.tags_for("v1.2.3"), ["v1.2.3", "1.2.3"])
        self.assertEqual(spaces.tags_for("1.2.3", "app-1.2.3"), ["app-1.2.3"])
        self.assertEqual(spaces.image_tags("v1.2.3"), ["1.2.3", "v1.2.3"])

    @unittest.skipUnless(shutil.which("curl"), "needs curl")
    def test_curl_transport_keeps_token_off_argv(self):
        forge = Forge()
        srv = serve(forge)
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        seen = []
        real = spaces.subprocess.run

        def spy(cmd, *a, **kw):
            seen.append(cmd)
            return real(cmd, *a, **kw)

        url = f"http://127.0.0.1:{srv.server_address[1]}/api/v1/repos/O/R/issues/1"
        with mock.patch.object(spaces.subprocess, "run", spy):
            status, hs, body = spaces.curl_request("PATCH", url, {"Authorization": f"token {TOKEN}",
                                                                  "Content-Type": "application/json"},
                                                   b'{"state": "closed"}', 10)
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["state"], "closed")
        self.assertEqual(hs["content-type"], "application/json")
        self.assertEqual(seen, [["curl", "-K", "-"]])
        self.assertEqual(forge.requests[0][2]["Authorization"], f"token {TOKEN}")

    def test_unreachable_switches_to_curl(self):
        import urllib.error
        calls = []
        with mock.patch.object(spaces, "_transport", None), \
                mock.patch.object(spaces, "urllib_request",
                                  side_effect=urllib.error.URLError(OSError(65, "No route to host"))), \
                mock.patch.object(spaces, "curl_request", lambda *a: calls.append(a) or (200, {}, b"{}")), \
                mock.patch.object(spaces.shutil, "which", lambda _: "/usr/bin/curl"):
            self.assertEqual(spaces.http("GET", "https://h/api/v1/x")[0], 200)
            self.assertEqual(spaces._transport, "curl")
        self.assertEqual(len(calls), 1)


if __name__ == "__main__":
    unittest.main()
