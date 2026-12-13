#!/usr/bin/env python3
"""kit spaces: the Spaces (Forgejo) API for this checkout's repo, token from `kit secret get spaces`.

    kit spaces issues [--milestone M] [--state open|closed|all] [--label L]
    kit spaces issue show N | create TITLE [BODY_FILE|-] [--milestone M] [--label L]...
    kit spaces issue close N [--comment TEXT] | comment N TEXT|-
    kit spaces issue verify N [--tick] [--timeout S]   run the `commands` in its ### Acceptance checkboxes
    kit spaces milestone list | create TITLE [--description FILE]
    kit spaces runs [--limit N]                     recent Actions runs and their status
    kit spaces release-check VERSION [--wait SECONDS] [--package NAME] [--tag TAG]
    kit spaces latest VERSION [--package NAME] [--tag TAG] [--demote-newer]
    kit spaces api METHOD PATH [JSON_FILE|-]        raw: PATH under /api/v1 (or a full URL)

Every command takes --repo OWNER/NAME, --host HOST (or a base URL) and --json (raw output).
A milestone M is its id, its title, or its title's first word (M05 for "M05 · Networking").
The repo and host come from `git remote get-url origin` (ssh://host:2222/Owner/repo.git,
https://host/Owner/repo, git@host:Owner/repo); the API is https://HOST/api/v1.

issue verify runs, in the current directory, each checkbox under the issue's `### Acceptance` heading
that carries a backticked command (the last `code span` on the line), prints pass/FAIL per item and
exits 1 if any failed; --tick ticks the passing boxes in the issue body. Unrunnable boxes are skipped.

issue create and milestone create are get-or-create by title (an open issue of the same title is
reported, not duplicated), so a rerun prints the same number.

release-check waits (quietly, up to --wait, default 40 min) until the newest run of each workflow
on the tag vVERSION (or VERSION; --tag TAG for a repo that tags otherwise, e.g. app-1.2.3) is green,
the Spaces release for the tag exists, and, if the repo publishes a container package, the
registry's `latest` has VERSION's digest (the image is tagged VERSION or vVERSION, whatever --tag). Exit 0 only if all
hold; otherwise it prints what's missing. A desktop notification fires at the end (KIT_NO_NOTIFY).

latest marks VERSION's release (the one on --tag TAG if given) published (not draft or prerelease) and points the container's
`latest` tag at VERSION's manifest. Spaces calls the newest published release latest, so a newer
one outranks it: --demote-newer marks those prereleases.

Token: $SPACES_TOKEN, else `kit secret get spaces` (which falls back to ~/code/.spaces-tok).
Python's sockets can't reach a LAN address from a sandboxed or Background macOS session while
curl can (macOS Local Network privacy), so when urllib can't connect, requests go through curl
with the token in a config on curl's stdin, never on its argv.
"""
import argparse
import base64
import errno
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import secret  # noqa: E402  (bin/secret.py)

MANIFEST_TYPES = ", ".join([
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
])
DONE_OK = {"success"}
DONE_BAD = {"failure", "cancelled", "skipped"}


class ApiError(Exception):
    def __init__(self, method, url, status, body):
        self.status = status
        text = body.decode("utf-8", "replace").strip() if isinstance(body, bytes) else str(body)
        try:
            text = json.loads(text).get("message") or text
        except (ValueError, AttributeError):
            pass
        super().__init__(f"{method} {url}: HTTP {status} {text[:300]}")


def die(msg, code=1):
    print(f"kit spaces: {msg}", file=sys.stderr)
    sys.exit(code)


# ---------- transport: urllib, else curl with the secret on stdin ----------

def curl_quote(s):
    return '"' + str(s).replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n").replace("\r", "\\r") + '"'


def curl_request(method, url, headers, body, timeout):
    """(status, headers, body) via curl. Headers (the token) and the URL go in a config on stdin."""
    with tempfile.TemporaryDirectory(prefix="kit-spaces-") as td:
        hdr, out = Path(td) / "headers", Path(td) / "body"
        cfg = ["silent", "show-error", f"max-time = {int(timeout)}", f"url = {curl_quote(url)}",
               f"dump-header = {curl_quote(hdr)}", f"output = {curl_quote(out)}",
               'write-out = "%{http_code}"']
        if method == "HEAD":
            cfg.append("head")
        else:
            cfg.append(f"request = {curl_quote(method)}")
        for k, v in headers.items():
            cfg.append(f"header = {curl_quote(f'{k}: {v}')}")
        if body is not None:
            data = Path(td) / "data"
            fd = os.open(data, os.O_WRONLY | os.O_CREAT, 0o600)
            with os.fdopen(fd, "wb") as f:
                f.write(body)
            cfg.append(f"data-binary = {curl_quote('@' + str(data))}")
        r = subprocess.run(["curl", "-K", "-"], input="\n".join(cfg) + "\n", capture_output=True, text=True)
        if r.returncode:
            raise ConnectionError(f"curl {method} {url}: {r.stderr.strip() or f'exit {r.returncode}'}")
        status = int(r.stdout.strip() or 0)
        hs = {}
        if hdr.exists():  # the last response's headers (after any 100 Continue)
            for line in hdr.read_text(errors="replace").splitlines():
                if line.startswith("HTTP/"):
                    hs = {}
                elif ":" in line:
                    k, _, v = line.partition(":")
                    hs[k.strip().lower()] = v.strip()
        return status, hs, out.read_bytes() if out.exists() else b""


def urllib_request(method, url, headers, body, timeout):
    req = urllib.request.Request(url, data=body, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, {k.lower(): v for k, v in r.headers.items()}, r.read()
    except urllib.error.HTTPError as e:
        return e.code, {k.lower(): v for k, v in e.headers.items()}, e.read()


def unreachable(e):
    """True when urllib couldn't connect at all (the sandbox/Local Network case), not an HTTP error."""
    reason = getattr(e, "reason", e)
    if isinstance(reason, OSError) and reason.errno in (errno.EHOSTUNREACH, errno.ENETUNREACH,
                                                        errno.EPERM, errno.EACCES):
        return True
    return isinstance(reason, OSError) and "No route to host" in str(reason)


_transport = os.environ.get("KIT_SPACES_TRANSPORT") or None  # urllib | curl; None: decide on first use


def http(method, url, headers=None, body=None, timeout=60):
    global _transport
    headers = dict(headers or {})
    if _transport != "curl":
        try:
            res = urllib_request(method, url, headers, body, timeout)
            _transport = "urllib"
            return res
        except urllib.error.URLError as e:
            if _transport == "urllib" or not unreachable(e) or not shutil.which("curl"):
                raise ConnectionError(f"{method} {url}: {e.reason}")
            _transport = "curl"
    return curl_request(method, url, headers, body, timeout)


# ---------- the repo and the client ----------

def parse_remote(url):
    """(host, 'Owner/repo') from a git remote URL; host keeps an http(s) port, drops an ssh one."""
    url = url.strip()
    m = re.match(r"^(?:ssh://)?(?:[^@/]+@)?([^/:]+)(?::\d+)?/(.+?)(?:\.git)?/?$", url) if url.startswith("ssh://") else None
    if not m:
        m = re.match(r"^https?://(?:[^@/]+@)?([^/]+)/(.+?)(?:\.git)?/?$", url)
    if not m:
        m = re.match(r"^(?:[^@/]+@)?([^/:]+):(?!\d+/)(.+?)(?:\.git)?/?$", url)  # scp-like
    if not m:
        return None, None
    host, path = m.group(1), m.group(2).strip("/")
    parts = path.split("/")
    return host, "/".join(parts[-2:]) if len(parts) >= 2 else None


def origin(cwd=None):
    r = subprocess.run(["git", "remote", "get-url", "origin"], cwd=cwd, capture_output=True, text=True)
    return r.stdout.strip() if r.returncode == 0 else None


def token():
    t = os.environ.get("SPACES_TOKEN", "").strip()
    if t:
        return t
    try:
        return secret.get("spaces")
    except secret.Missing as e:
        die(f"{e}: store the token with `kit secret set spaces < FILE` (or kit secret import)")


class Spaces:
    def __init__(self, base, repo, tok):
        self.base = base.rstrip("/")  # https://host
        self.repo = repo
        self.tok = tok
        self._user = None
        self._packages = None

    @property
    def host(self):
        return urllib.parse.urlparse(self.base).netloc

    def url(self, path):
        if re.match(r"^https?://", path):
            return path
        if path.startswith("/api/v1"):
            path = path[len("/api/v1"):]
        return f"{self.base}/api/v1/{path.lstrip('/')}"

    def raw(self, method, path, data=None, ok=(200, 201, 202, 204)):
        """(status, headers, body bytes); raises ApiError unless the status is in ok."""
        headers = {"Authorization": f"token {self.tok}", "Accept": "application/json"}
        body = None
        if data is not None:
            body = data if isinstance(data, bytes) else json.dumps(data).encode()
            headers["Content-Type"] = "application/json"
        url = self.url(path)
        status, hs, out = http(method, url, headers, body)
        if ok and status not in ok:
            raise ApiError(method, url.replace(self.base, ""), status, out)
        return status, hs, out

    def call(self, method, path, data=None, ok=(200, 201, 202, 204)):
        _, _, out = self.raw(method, path, data, ok)
        return json.loads(out) if out.strip() else None

    def get(self, path, missing_ok=False):
        status, _, out = self.raw("GET", path, ok=None)
        if status == 404 and missing_ok:
            return None
        if status != 200:
            raise ApiError("GET", path, status, out)
        return json.loads(out) if out.strip() else None

    def paged(self, path, limit=50, cap=2000):
        """Every item of a list endpoint, page by page."""
        sep = "&" if "?" in path else "?"
        items, page = [], 1
        while len(items) < cap:
            batch = self.get(f"{path}{sep}limit={limit}&page={page}") or []
            if isinstance(batch, dict):  # {"workflow_runs": [...]} and the like
                batch = next((v for v in batch.values() if isinstance(v, list)), [])
            items += batch
            if len(batch) < limit:
                break
            page += 1
        return items

    def r(self, path=""):
        return f"/repos/{self.repo}{path}"

    def user(self):
        if self._user is None:
            self._user = self.get("/user")["login"]
        return self._user

    # ---- lookups ----
    def milestone_id(self, m):
        if str(m).isdigit():
            return int(m)
        found = self.paged(self.r("/milestones?state=all"))
        for ms in found:
            if ms["title"] == m:
                return ms["id"]
        # a short name: the milestone whose title's first word it is ("M05" for "M05 · Networking")
        short = [ms["id"] for ms in found if ms["title"].split()[:1] == [str(m)]]
        if len(short) == 1:
            return short[0]
        die(f"no milestone {m!r} in {self.repo}" + (" (ambiguous)" if short else ""))

    def label_ids(self, names):
        if not names:
            return []
        have = {l["name"]: l["id"] for l in self.paged(self.r("/labels"))}
        owner = self.repo.split("/")[0]
        try:
            for l in self.paged(f"/orgs/{owner}/labels"):
                have.setdefault(l["name"], l["id"])
        except ApiError:
            pass  # a user, not an org
        missing = [n for n in names if n not in have]
        if missing:
            die(f"no label {', '.join(map(repr, missing))} in {self.repo} (have: {', '.join(sorted(have)) or 'none'})")
        return [have[n] for n in names]

    def runs(self, limit=30):
        """Recent Actions runs, newest first, in one shape: id, workflow, ref, event, status, ..."""
        out = []
        try:
            data = self.get(self.r(f"/actions/runs?limit={limit}"))
            for r in data.get("workflow_runs") or []:
                out.append({"id": r.get("id"), "number": r.get("index_in_repo") or r.get("run_number"),
                            "workflow": r.get("workflow_id") or r.get("path") or r.get("name"),
                            "ref": r.get("prettyref") or r.get("head_branch") or "",
                            "event": r.get("trigger_event") or r.get("event") or "",
                            "status": r.get("conclusion") or r.get("status") or "",
                            "title": r.get("title") or r.get("display_title") or "",
                            "created": r.get("created") or r.get("created_at"),
                            "started": r.get("started") or r.get("run_started_at"),
                            "stopped": r.get("stopped") or r.get("completed_at"),
                            "url": r.get("html_url") or r.get("url")})
            return out[:limit]
        except ApiError as e:
            if e.status != 404:
                raise
        # Older Forgejo/Gitea: only per-job "tasks"; fold the jobs of one run together.
        data = self.get(self.r(f"/actions/tasks?limit={min(limit * 4, 50)}"))
        by_run = {}
        for t in data.get("workflow_runs") or []:
            key = t.get("url") or t.get("run_number")
            r = by_run.setdefault(key, {"id": t.get("run_number"), "number": t.get("run_number"),
                                        "workflow": t.get("workflow_id"), "ref": t.get("head_branch") or "",
                                        "event": t.get("event") or "", "statuses": [],
                                        "title": t.get("display_title") or "", "created": t.get("created_at"),
                                        "started": t.get("run_started_at"), "stopped": t.get("updated_at"),
                                        "url": t.get("url")})
            r["statuses"].append(t.get("status") or "")
        for r in by_run.values():
            st = r.pop("statuses")
            r["status"] = next((s for s in ("failure", "cancelled") if s in st), None) or \
                ("success" if all(s == "success" for s in st) else next(s for s in st if s != "success"))
            out.append(r)
        return out[:limit]

    def release(self, version, tag=None):
        for tag in tags_for(version, tag):
            rel = self.get(self.r(f"/releases/tags/{urllib.parse.quote(tag)}"), missing_ok=True)
            if rel:
                return rel
        return None

    # ---- the container registry (OCI distribution API on the same host) ----
    def packages(self):
        """Names of container packages linked to this repo."""
        if self._packages is None:
            self._packages = self._find_packages()
        return self._packages

    def _find_packages(self):
        owner, name = self.repo.split("/")
        try:
            items = self.paged(f"/packages/{owner}?type=container&q={urllib.parse.quote(name.lower())}", cap=200)
        except ApiError:
            return []
        found = []
        for p in items:
            linked = ((p.get("repository") or {}).get("full_name") or "").lower()
            if linked == self.repo.lower() and p["name"] not in found:
                found.append(p["name"])
        return found

    def image(self, package):
        return f"{self.repo.split('/')[0].lower()}/{package.lower()}"

    def registry_token(self, image, scope="pull"):
        realm, service = f"{self.base}/v2/token", "container_registry"
        status, hs, _ = http("GET", f"{self.base}/v2/", {})
        auth = hs.get("www-authenticate", "")
        m = re.search(r'realm="([^"]+)"', auth)
        realm = m.group(1) if m else realm
        m = re.search(r'service="([^"]+)"', auth)
        service = m.group(1) if m else service
        basic = base64.b64encode(f"{self.user()}:{self.tok}".encode()).decode()
        q = urllib.parse.urlencode({"service": service, "scope": f"repository:{image}:{scope}"})
        status, _, out = http("GET", f"{realm}?{q}", {"Authorization": f"Basic {basic}"})
        if status != 200:
            raise ApiError("GET", "/v2/token", status, out)
        data = json.loads(out)
        return data.get("token") or data.get("access_token")

    def manifest(self, image, tag, rt, method="HEAD"):
        """(digest, content-type, body) of image:tag, or (None, None, None) if there's no such tag."""
        status, hs, out = http(method, f"{self.base}/v2/{image}/manifests/{tag}",
                               {"Authorization": f"Bearer {rt}", "Accept": MANIFEST_TYPES})
        if status == 404:
            return None, None, None
        if status != 200:
            raise ApiError(method, f"/v2/{image}/manifests/{tag}", status, out)
        return hs.get("docker-content-digest"), hs.get("content-type"), out

    def digests(self, package, version):
        """{tag: digest} for VERSION (as VERSION or vVERSION) and latest."""
        image = self.image(package)
        rt = self.registry_token(image)
        want = None
        for tag in image_tags(version):
            want = self.manifest(image, tag, rt)[0]
            if want:
                break
        return want, self.manifest(image, "latest", rt)[0]

    def retag_latest(self, package, version):
        image = self.image(package)
        rt = self.registry_token(image, "pull,push")
        for tag in image_tags(version):
            digest, ctype, body = self.manifest(image, tag, rt, method="GET")
            if digest:
                break
        else:
            raise RuntimeError(f"the registry has no {self.host}/{image}:{version}")
        status, _, out = http("PUT", f"{self.base}/v2/{image}/manifests/latest",
                              {"Authorization": f"Bearer {rt}", "Content-Type": ctype}, body)
        if status not in (200, 201, 202):
            raise ApiError("PUT", f"/v2/{image}/manifests/latest", status, out)
        return digest


def bare(version):
    return version[1:] if version.startswith("v") and version[1:2].isdigit() else version


def tags_for(version, tag=None):
    """The git tags (runs' refs, the Spaces release) VERSION may be on: [TAG] if given, else vV, V."""
    if tag:
        return [tag]
    v = bare(version)
    return [f"v{v}", v]


def image_tags(version):
    """The registry tags VERSION's image may have, in lookup order: V (the usual), then vV."""
    v = bare(version)
    return [v, f"v{v}"]


def client(a):
    remote = origin()
    host, repo = parse_remote(remote) if remote else (None, None)
    repo = a.repo or os.environ.get("SPACES_REPO") or repo
    host = a.host or os.environ.get("SPACES_HOST") or host
    if not repo:
        die("no repo: run inside a checkout whose origin is on Spaces, or pass --repo OWNER/NAME")
    if not host:
        host = "spaces.hutson.cloud"
    base = host if "://" in host else f"https://{host}"
    return Spaces(base, repo, token())


# ---------- formatting ----------

def ago(ts):
    if not ts or ts.startswith("0001"):
        return "-"
    t = datetime.fromisoformat(ts.replace("Z", "+00:00"))
    s = int((datetime.now(timezone.utc) - t).total_seconds())
    for unit, n in (("d", 86400), ("h", 3600), ("m", 60)):
        if s >= n:
            return f"{s // n}{unit} ago"
    return f"{max(s, 0)}s ago"


def took(a, b):
    try:
        x = datetime.fromisoformat(a.replace("Z", "+00:00"))
        y = datetime.fromisoformat(b.replace("Z", "+00:00"))
    except (AttributeError, ValueError):
        return "-"
    s = int((y - x).total_seconds())
    if s < 0 or a.startswith("0001") or b.startswith("0001"):
        return "-"
    return f"{s // 60}m{s % 60:02d}s" if s >= 60 else f"{s}s"


def dump(obj):
    print(json.dumps(obj, indent=2, ensure_ascii=False))


def issue_line(i):
    labels = ",".join(l["name"] for l in i.get("labels") or [])
    ms = (i.get("milestone") or {}).get("title")
    extra = "".join([f"  [{ms}]" if ms else "", f"  ({labels})" if labels else ""])
    return f"#{i['number']:<5} {i['state']:<6} {i['title']}{extra}"


def read_text(src):
    if src == "-":
        return sys.stdin.read()
    try:
        return Path(src).read_text()
    except OSError as e:
        die(str(e))


# ---------- commands ----------

def cmd_issues(s, a):
    q = f"?state={a.state}&type=issues"
    if a.milestone:
        q += f"&milestones={s.milestone_id(a.milestone)}"
    if a.label:
        q += f"&labels={urllib.parse.quote(a.label)}"
    items = s.paged(s.r(f"/issues{q}"))
    if a.json:
        return dump(items)
    for i in sorted(items, key=lambda i: i["number"]):
        print(issue_line(i))
    if not items:
        print(f"no {a.state} issues in {s.repo}")


def cmd_issue(s, a):
    if a.action == "show":
        i = s.get(s.r(f"/issues/{a.number}"))
        comments = s.paged(s.r(f"/issues/{a.number}/comments")) if i.get("comments") else []
        if a.json:
            return dump({**i, "comments_list": comments})
        print(issue_line(i))
        print(i.get("html_url", ""))
        if (i.get("body") or "").strip():
            print("\n" + i["body"].rstrip())
        for c in comments:
            print(f"\n--- {c['user']['login']}, {ago(c.get('created_at'))}\n{(c.get('body') or '').rstrip()}")
    elif a.action == "create":
        body = read_text(a.body) if a.body else ""
        for i in s.paged(s.r("/issues?state=open&type=issues")):
            if i["title"] == a.title:
                if a.json:
                    return dump(i)
                print(f"exists: #{i['number']} {i['html_url']}")
                return
        data = {"title": a.title, "body": body}
        if a.milestone:
            data["milestone"] = s.milestone_id(a.milestone)
        if a.label:
            data["labels"] = s.label_ids(a.label)
        i = s.call("POST", s.r("/issues"), data)
        if a.json:
            return dump(i)
        print(f"#{i['number']} {i['html_url']}")
    elif a.action == "close":
        if a.comment:
            s.call("POST", s.r(f"/issues/{a.number}/comments"), {"body": a.comment})
        i = s.call("PATCH", s.r(f"/issues/{a.number}"), {"state": "closed"})
        if a.json:
            return dump(i)
        print(f"closed #{a.number}")
    elif a.action == "verify":  # bin/land.py: kit land runs the same check
        import land
        return land.cmd_verify(s, a)
    elif a.action == "comment":
        text = sys.stdin.read() if a.text == "-" else a.text
        c = s.call("POST", s.r(f"/issues/{a.number}/comments"), {"body": text})
        if a.json:
            return dump(c)
        print(f"commented on #{a.number} {c.get('html_url', '')}")


def cmd_milestone(s, a):
    if a.action == "list":
        items = s.paged(s.r("/milestones?state=all"))
        if a.json:
            return dump(items)
        for m in items:
            due = (m.get("due_on") or "")[:10]
            print(f"{m['id']:<5} {m['state']:<6} {m['open_issues']:>3} open {m['closed_issues']:>3} closed  "
                  f"{m['title']}{'  due ' + due if due else ''}")
        if not items:
            print(f"no milestones in {s.repo}")
    else:
        for m in s.paged(s.r("/milestones?state=all")):
            if m["title"] == a.title:
                if a.json:
                    return dump(m)
                print(f"exists: {m['id']} {a.title}")
                return
        m = s.call("POST", s.r("/milestones"),
                   {"title": a.title, "description": read_text(a.description) if a.description else ""})
        if a.json:
            return dump(m)
        print(f"{m['id']} {a.title}")


def cmd_runs(s, a):
    runs = s.runs(a.limit)
    if a.json:
        return dump(runs)
    for r in runs:
        print(f"#{r['number']:<5} {r['status']:<9} {str(r['workflow']):<14} {r['ref'][:20]:<20} "
              f"{ago(r['created']):>8}  {took(r['started'], r['stopped']):>7}  {r['title'][:70]}")
    if not runs:
        print(f"no Actions runs in {s.repo}")


def release_state(s, version, package, tag=None):
    """([(ok, line)], terminal_failure): each condition release-check waits for. TAG overrides the
    git tag (vVERSION or VERSION) the runs and the release are looked up on; the image is VERSION's."""
    tags = tags_for(version, tag)
    img_tag = image_tags(version)[0]
    lines, fatal = [], False
    newest = {}
    for r in s.runs(50):
        if r["ref"] in tags and r["workflow"] not in newest:
            newest[r["workflow"]] = r
    if not newest:
        lines.append((False, f"no Actions run for {tags[0]} yet"))
    for wf, r in sorted(newest.items()):
        st = r["status"]
        if st in DONE_OK:
            lines.append((True, f"run {wf} on {r['ref']}: success ({r['url']})"))
        elif st in DONE_BAD:
            fatal = True
            lines.append((False, f"run {wf} on {r['ref']}: {st} ({r['url']})"))
        else:
            lines.append((False, f"run {wf} on {r['ref']}: {st or 'pending'} ({r['url']})"))
    rel = s.release(version, tag)
    if not rel:
        lines.append((False, f"no Spaces release for {' or '.join(tags)}"))
    elif rel.get("draft"):
        lines.append((False, f"Spaces release {rel['tag_name']} is a draft ({rel['html_url']})"))
    else:
        pre = " (prerelease)" if rel.get("prerelease") else ""
        lines.append((True, f"Spaces release {rel['tag_name']}{pre}: {rel['html_url']}"))
    for p in ([package] if package else s.packages()):
        img = f"{s.host}/{s.image(p)}"
        want, got = s.digests(p, version)
        if not want:
            lines.append((False, f"registry has no {img}:{img_tag}"))
        elif want != got:
            lines.append((False, f"{img}:latest is {got or 'missing'}, not {img_tag} ({want})"))
        else:
            lines.append((True, f"{img}:latest = {img_tag} ({want})"))
    return lines, fatal


def notify(title, msg):
    if os.environ.get("KIT_NO_NOTIFY"):
        return
    msg = msg[:200]
    if platform.system() == "Darwin":
        def q(t):
            return t.replace("\\", "/").replace('"', "'")
        cmd = ["osascript", "-e", f'display notification "{q(msg)}" with title "{q(title)}"']
    elif shutil.which("notify-send"):
        cmd = ["notify-send", title, msg]
    else:
        return
    subprocess.run(cmd, capture_output=True)


def cmd_release_check(s, a):
    deadline = time.monotonic() + a.wait
    interval = float(os.environ.get("KIT_SPACES_POLL", "15"))
    print(f"Waiting for {s.repo} {tags_for(a.version, a.tag)[0]}: the release run, the Spaces release"
          f"{', registry :latest' if a.package or s.packages() else ''} (up to {a.wait // 60}m)…", file=sys.stderr)
    last = None
    while True:
        try:
            lines, fatal = release_state(s, a.version, a.package, a.tag)
        except (ApiError, ConnectionError) as e:
            lines, fatal = [(False, str(e))], False
        ok = all(o for o, _ in lines)
        waiting = [l for o, l in lines if not o]
        if ok or fatal or time.monotonic() >= deadline:
            break
        if waiting != last:  # quiet: a line only when what's missing changes
            print("  waiting: " + "; ".join(waiting), file=sys.stderr)
            last = waiting
        time.sleep(max(0.0, min(interval, deadline - time.monotonic())))
    if a.json:
        dump({"ok": ok, "checks": [{"ok": o, "text": l} for o, l in lines]})
    else:
        for o, l in lines:
            print(f"{'ok' if o else 'MISSING':<8} {l}")
    sys.stdout.flush()
    name = f"{s.repo.split('/')[1]} {a.version}"
    if ok:
        notify("kit spaces", f"{name}: released (run green, release up, :latest)")
        return 0
    why = "; ".join(l for o, l in lines if not o)
    if not fatal and time.monotonic() >= deadline:
        why = f"gave up after {a.wait}s: {why}"
    print(f"kit spaces: release-check {a.version} failed: {why}", file=sys.stderr)
    notify("kit spaces", f"{name}: NOT released: {why}")
    return 1


def cmd_latest(s, a):
    rel = s.release(a.version, a.tag)
    if not rel:
        die(f"no Spaces release for {' or '.join(tags_for(a.version, a.tag))}")
    out = []
    if rel.get("draft") or rel.get("prerelease"):
        rel = s.call("PATCH", s.r(f"/releases/{rel['id']}"), {"draft": False, "prerelease": False})
        out.append(f"release {rel['tag_name']}: published (was draft/prerelease)")
    cur = s.get(s.r("/releases/latest"), missing_ok=True)
    if cur and cur["id"] != rel["id"]:
        newer = [r for r in s.paged(s.r("/releases"), cap=200)
                 if not r.get("draft") and not r.get("prerelease") and r["id"] != rel["id"]
                 and r["created_at"] >= rel["created_at"]]
        if a.demote_newer:
            for r in newer:
                s.call("PATCH", s.r(f"/releases/{r['id']}"), {"prerelease": True})
                out.append(f"release {r['tag_name']}: marked prerelease (it outranked {rel['tag_name']})")
            cur = s.get(s.r("/releases/latest"), missing_ok=True)
        if cur and cur["id"] != rel["id"]:
            for line in out:
                print(line)
            die(f"Spaces' latest release is {cur['tag_name']}, newer than {rel['tag_name']} "
                f"({', '.join(r['tag_name'] for r in newer)}); rerun with --demote-newer to mark them prereleases")
    out.append(f"release {rel['tag_name']}: latest ({rel['html_url']})")
    for p in ([a.package] if a.package else s.packages()):
        img = f"{s.host}/{s.image(p)}"
        want, got = s.digests(p, a.version)
        if not want:
            die(f"the registry has no {img}:{image_tags(a.version)[0]}")
        if want != got:
            s.retag_latest(p, a.version)
            want, got = s.digests(p, a.version)
            if want != got:
                die(f"pushed {img}:latest but it reads back as {got}, not {want}")
            out.append(f"{img}:latest -> {image_tags(a.version)[0]} ({want}), was {got or 'missing'}")
        else:
            out.append(f"{img}:latest = {image_tags(a.version)[0]} already ({want})")
    for line in out:
        print(line)
    return 0


def cmd_api(s, a):
    data = None
    if a.body:
        data = read_text(a.body).encode()
    status, _, out = s.raw(a.method.upper(), a.path, data, ok=None)
    text = out.decode("utf-8", "replace")
    try:
        text = json.dumps(json.loads(text), indent=2, ensure_ascii=False)
    except ValueError:
        pass
    if text:
        print(text)
    if not 200 <= status < 300:
        print(f"kit spaces: {a.method.upper()} {a.path}: HTTP {status}", file=sys.stderr)
        return 1
    return 0


def parser():
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--repo", default=argparse.SUPPRESS, help="OWNER/NAME (default: from origin)")
    common.add_argument("--host", default=argparse.SUPPRESS, help="host or base URL (default: from origin)")
    common.add_argument("--json", action="store_true", default=argparse.SUPPRESS, help="raw JSON output")
    p = argparse.ArgumentParser(prog="kit spaces", parents=[common], description=__doc__.split("\n")[0])
    sub = p.add_subparsers(dest="cmd", required=True)

    x = sub.add_parser("issues", parents=[common])
    x.add_argument("--milestone")
    x.add_argument("--state", choices=("open", "closed", "all"), default="open")
    x.add_argument("--label")

    x = sub.add_parser("issue", parents=[common])
    isub = x.add_subparsers(dest="action", required=True)
    y = isub.add_parser("show", parents=[common])
    y.add_argument("number", type=int)
    y = isub.add_parser("create", parents=[common])
    y.add_argument("title")
    y.add_argument("body", nargs="?", metavar="BODY_FILE|-")
    y.add_argument("--milestone")
    y.add_argument("--label", action="append")
    y = isub.add_parser("close", parents=[common])
    y.add_argument("number", type=int)
    y.add_argument("--comment")
    y = isub.add_parser("verify", parents=[common])
    y.add_argument("number", type=int)
    y.add_argument("--tick", action="store_true", help="tick the boxes whose command passed")
    y.add_argument("--timeout", type=int, default=600, metavar="SECONDS", help="per command (default 600)")
    y = isub.add_parser("comment", parents=[common])
    y.add_argument("number", type=int)
    y.add_argument("text", metavar="TEXT|-")

    x = sub.add_parser("milestone", parents=[common])
    msub = x.add_subparsers(dest="action", required=True)
    msub.add_parser("list", parents=[common])
    y = msub.add_parser("create", parents=[common])
    y.add_argument("title")
    y.add_argument("--description", metavar="FILE")

    x = sub.add_parser("runs", parents=[common])
    x.add_argument("--limit", type=int, default=15)

    x = sub.add_parser("release-check", parents=[common])
    x.add_argument("version")
    x.add_argument("--wait", type=int, default=2400, metavar="SECONDS")
    x.add_argument("--package")
    x.add_argument("--tag", help="the release's git tag (default vVERSION, else VERSION)")

    x = sub.add_parser("latest", parents=[common])
    x.add_argument("version")
    x.add_argument("--package")
    x.add_argument("--tag", help="the release's git tag (default vVERSION, else VERSION)")
    x.add_argument("--demote-newer", action="store_true")

    x = sub.add_parser("api", parents=[common])
    x.add_argument("method")
    x.add_argument("path")
    x.add_argument("body", nargs="?", metavar="JSON_FILE|-")
    return p


def main(argv):
    if not argv or argv[0] in ("-h", "--help", "help"):
        print(__doc__)
        return 0
    a = parser().parse_args(argv)
    for k, v in (("repo", None), ("host", None), ("json", False)):
        if not hasattr(a, k):
            setattr(a, k, v)
    s = client(a)
    fn = {"issues": cmd_issues, "issue": cmd_issue, "milestone": cmd_milestone, "runs": cmd_runs,
          "release-check": cmd_release_check, "latest": cmd_latest, "api": cmd_api}[a.cmd]
    try:
        return fn(s, a) or 0
    except (ApiError, ConnectionError, RuntimeError) as e:
        die(str(e))


if __name__ == "__main__":
    args = sys.argv[1:]
    if args and args[0] == "spaces":  # kit passes its command name first
        args = args[1:]
    try:
        sys.exit(main(args))
    except KeyboardInterrupt:
        sys.exit(130)
