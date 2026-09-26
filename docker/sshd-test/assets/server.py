"""Release-asset HTTP fixture laid out like GitHub releases.

The tree under --root mirrors the public URL space of github.com:

    <owner>/<repo>/releases/download/<tag>/<asset>
    <owner>/<repo>/releases/LATEST              (optional: the tag "latest" means)

and requests behave the way GitHub's do, so a client that works here works
against the real thing:

    GET /<owner>/<repo>/releases/download/<tag>/<asset>
        302 -> /_objects/<owner>/<repo>/<tag>/<asset>   (GitHub redirects to
        its object store; `curl` without -L and `wget --max-redirect=0` fail)
    GET /<owner>/<repo>/releases/latest/download/<asset>
        302 -> /<owner>/<repo>/releases/download/<LATEST>/<asset>
    GET /_objects/...   200 with the bytes, 404 if missing

Fault switches, for the failure-matrix rows in docs/plans/remote-server.md
(set at start with --fault/--fault-count, or at runtime through the control
endpoint, which the tests and `scripts/sshd-fixture.sh fault` use):

    POST /_fault?mode=<ok|403|404|429|500|truncate|stall>[&count=N]
        The next N download requests (default: all of them, until reset) get
        the fault; after N the server serves normally again.
          403/429   GitHub's rate-limit answers; 429 carries Retry-After: 1
          truncate  200 with a Content-Length for the whole file but only
                    half the body, then the connection closes
          stall     headers, then no body until the client gives up
    GET  /_fault    current mode and remaining count, as JSON
    GET  /_log      every download GET served so far, as JSON lines with the
                    fault applied, the body bytes actually sent (lets a test
                    assert "zero bytes were fetched"), and who asked: the
                    client's address (`client`) and User-Agent (`ua`), which
                    tell a download made on the sshd host from one made on
                    the test machine through the published port
    POST /_log/clear

The control endpoints are never faulted. HEAD requests answer like GET but
never consume a fault count and are never logged: a client that probes before
downloading (`curl -I`, `wget --spider`) must not use up the fault meant for
the download itself, or show up in /_log as a fetch that moved no bytes.
"""

import argparse
import json
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

STATE_LOCK = threading.Lock()
STATE = {"mode": "ok", "count": None}
LOG = []
ROOT = "/srv/releases"


def take_fault():
    """The fault to apply to this download request, consuming one count."""
    with STATE_LOCK:
        mode, count = STATE["mode"], STATE["count"]
        if mode == "ok":
            return "ok"
        if count is not None:
            if count <= 0:
                STATE.update(mode="ok", count=None)
                return "ok"
            STATE["count"] = count - 1
        return mode


def safe_join(*parts):
    """Join URL segments under ROOT, refusing anything that escapes it."""
    path = os.path.realpath(os.path.join(ROOT, *parts))
    if not path.startswith(os.path.realpath(ROOT) + os.sep):
        return None
    return path


class Handler(BaseHTTPRequestHandler):
    server_version = "hut-asset-fixture/1"

    def log_message(self, fmt, *args):
        print("assets: " + fmt % args, flush=True)

    def send_json(self, code, body):
        data = (json.dumps(body) + "\n").encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def send_plain(self, code, text, headers=()):
        data = text.encode()
        self.send_response(code)
        for k, v in headers:
            self.send_header(k, v)
        self.send_header("Content-Type", "text/plain")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def redirect(self, location):
        self.send_response(302)
        self.send_header("Location", location)
        self.send_header("Content-Length", "0")
        self.end_headers()

    # --- control -------------------------------------------------------------

    def do_POST(self):
        url = urlparse(self.path)
        if url.path == "/_fault":
            q = parse_qs(url.query)
            mode = q.get("mode", ["ok"])[0]
            if mode not in ("ok", "403", "404", "429", "500", "truncate", "stall"):
                return self.send_json(400, {"error": f"unknown mode {mode}"})
            try:
                count = int(q["count"][0]) if "count" in q else None
            except ValueError:
                return self.send_json(400, {"error": f"bad count {q['count'][0]}"})
            if count is not None and count < 0:
                return self.send_json(400, {"error": f"bad count {count}"})
            with STATE_LOCK:
                STATE.update(mode=mode, count=count)
            return self.send_json(200, dict(STATE))
        if url.path == "/_log/clear":
            with STATE_LOCK:
                LOG.clear()
            return self.send_json(200, {"cleared": True})
        self.send_plain(404, "not found\n")

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        url = urlparse(self.path)
        parts = [p for p in url.path.split("/") if p]
        if url.path == "/_fault":
            with STATE_LOCK:
                return self.send_json(200, dict(STATE))
        if url.path == "/_log":
            with STATE_LOCK:
                lines = "".join(json.dumps(e) + "\n" for e in LOG)
            return self.send_plain(200, lines)

        # /<owner>/<repo>/releases/latest/download/<asset>
        if len(parts) == 6 and parts[2:5] == ["releases", "latest", "download"]:
            latest = safe_join(parts[0], parts[1], "releases", "LATEST")
            if not latest or not os.path.isfile(latest):
                return self.send_plain(404, "no latest release\n")
            tag = open(latest).read().strip()
            return self.redirect(f"/{parts[0]}/{parts[1]}/releases/download/{tag}/{parts[5]}")

        # /<owner>/<repo>/releases/download/<tag>/<asset>
        if len(parts) == 6 and parts[2:4] == ["releases", "download"]:
            return self.redirect("/_objects/" + "/".join([parts[0], parts[1], parts[4], parts[5]]))

        # /_objects/<owner>/<repo>/<tag>/<asset>: the bytes, subject to faults.
        if len(parts) == 5 and parts[0] == "_objects":
            owner, repo, tag, asset = parts[1:]
            return self.serve_object(safe_join(owner, repo, "releases", "download", tag, asset))

        self.send_plain(404, "not found\n")

    def serve_object(self, path):
        if self.command == "HEAD":
            self.send_object(path, "ok")
            return
        fault = take_fault()
        # Logged before answering, so a stalled download is visible while it
        # stalls; `bytes` is filled in once the body has been sent.
        entry = {
            "path": self.path,
            "fault": fault,
            "bytes": 0,
            "t": time.time(),
            "client": self.client_address[0],
            "ua": self.headers.get("User-Agent", ""),
        }
        with STATE_LOCK:
            LOG.append(entry)
        sent = self.send_object(path, fault)
        with STATE_LOCK:
            entry["bytes"] = sent

    def send_object(self, path, fault):
        """Answer one object request under `fault`; return the body bytes sent."""
        if fault in ("403", "404", "500"):
            self.send_plain(int(fault), f"fixture fault {fault}\n")
            return 0
        if fault == "429":
            self.send_plain(429, "rate limited\n", headers=[("Retry-After", "1")])
            return 0
        if not path or not os.path.isfile(path):
            self.send_plain(404, "not found\n")
            return 0
        with open(path, "rb") as f:
            data = f.read()
        self.send_response(200)
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if self.command == "HEAD":
            return 0
        if fault == "truncate":
            body = data[: len(data) // 2]
            self.wfile.write(body)
            self.wfile.flush()
            self.close_connection = True
            return len(body)
        if fault == "stall":
            time.sleep(3600)
            return 0
        self.wfile.write(data)
        return len(data)


def main():
    global ROOT
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--root", default=ROOT)
    ap.add_argument("--port", type=int, default=8080)
    ap.add_argument("--fault", default=os.environ.get("HUT_ASSET_FAULT", "ok"))
    ap.add_argument("--fault-count", type=int, default=None)
    args = ap.parse_args()
    ROOT = args.root
    STATE.update(mode=args.fault, count=args.fault_count)
    os.makedirs(ROOT, exist_ok=True)
    httpd = ThreadingHTTPServer(("0.0.0.0", args.port), Handler)
    httpd.daemon_threads = True
    print(f"assets: serving {ROOT} on :{args.port} (fault={args.fault})", flush=True)
    httpd.serve_forever()


if __name__ == "__main__":
    main()
