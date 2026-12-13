#!/usr/bin/env python3
"""kit brew: keep the hutsonlabs/tap Homebrew casks current with each app's release.

    kit brew status [CASK...] [--if-tapped]
    kit brew sync [CASK...] [--expect VERSION] [--wait SECONDS] [--if-tapped] [--dry-run] [--push]

The tap's source of record is the Spaces repo HutsonLabs/homebrew-tap; Spaces push-mirrors every
commit to github.com/HutsonLabs/homebrew-tap, which stays private until it is published (made public).
kit brew clones the Spaces repo ($KIT_BREW_REMOTE overrides its ssh URL) into a fresh temp dir under
the current git repo's .scratch/ (a system temp dir outside a repo), works there, pushes to Spaces'
main and deletes the clone. $KIT_BREW_TAP names an existing checkout to use instead (tests, hand
work); pushes from it also go to the Spaces remote, never its own origin or GitHub.

The cask file is the source of truth: its `version`, `sha256`, `url "…#{version}…"` and a livecheck
block (`url` of the site's /download, `strategy :header_match`, `regex(%r{…}i)`). The live version is
the livecheck url's Location header (the redirect is not followed), matched with that regex (group 1,
else the whole match).

status prints each cask's version on Spaces, the live one and current/behind/unreachable, then
whether the GitHub mirror is public and, if so, whether its main matches Spaces' main (git
ls-remote of both); exit 1 if any cask is behind or unreachable or the public mirror lags.

sync, for each cask (default: every Casks/*.rb) whose live version differs: downloads the DMG (the
cask url with #{version} filled) into a temp dir under the tap's .scratch/, verifies it (macOS only:
`xcrun stapler validate`, and `spctl -a -t open --context context:primary-signature -v` accepting it
with source=Notarized Developer ID and, when it shows an origin, the team in the tap's .devkit.toml
`[brew] team = "…"`), rewrites only the version and sha256 lines, runs `brew style` on the file when
brew is on PATH, commits ("hl-bear 26.12.431.abcdef0") and pushes to Spaces' main. A push rejected
as non-fast-forward (another release landed first) re-clones and redoes the sync once. --push is
accepted and does nothing (sync always pushes). --expect V (one cask only) polls the livecheck url
until the live version is V, up to --wait seconds (default 600; the sites cache up to ~5 min), else
fails. --dry-run reports what would change, with the downloaded sha256, and writes and pushes
nothing. A dirty $KIT_BREW_TAP is refused.

--if-tapped: unless the tap is published (an unauthenticated GET of the GitHub repo's API answers
200 with "private": false), print one warning and exit 0, also when that probe fails, so an app's
release steps can call kit brew before the tap goes public. ($KIT_BREW_GITHUB_API overrides that
API URL, for tests.)
"""
import argparse
import contextlib
import hashlib
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import time
import tomllib
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

TAP_NAME = "hutsonlabs/tap"
SPACES_REMOTE = "ssh://git@spaces.hutson.cloud:2222/HutsonLabs/homebrew-tap.git"
GITHUB_REPO = "github.com/HutsonLabs/homebrew-tap"
GITHUB_URL = f"https://{GITHUB_REPO}.git"
GITHUB_API = "https://api.github.com/repos/HutsonLabs/homebrew-tap"
UA = "kit-brew"
POLL = 15  # seconds between livecheck polls under --expect
GIT_ENV = {"GIT_TERMINAL_PROMPT": "0"}  # never hang on a credential prompt


class Fail(Exception):
    pass


class Rejected(Fail):
    """A push Spaces refused because its main moved on (non-fast-forward)."""


# ---------- the cask file ----------

VERSION_RE = re.compile(r'^(\s*version\s+")([^"]*)(")', re.M)
SHA_RE = re.compile(r'^(\s*sha256\s+")([^"]*)(")', re.M)
LIVECHECK_RE = re.compile(r'^\s*livecheck\s+do\s*$(.*?)^\s*end\s*$', re.M | re.S)
URL_RE = re.compile(r'^\s*url\s+"([^"]+)"', re.M)


def ruby_regex(block):
    """The regex(...) in a livecheck block as a compiled Python pattern: %r{…}flags or /…/flags."""
    m = re.search(r'\bregex\(\s*', block)
    if not m:
        raise Fail("livecheck block has no regex(...)")
    s, i = block, m.end()
    if s.startswith("%r", i):
        i += 2
        opening = s[i]
        closing = {"{": "}", "(": ")", "[": "]", "<": ">"}.get(opening, opening)
        depth, j, body = 1, i + 1, []
        while j < len(s):
            c = s[j]
            if c == "\\" and j + 1 < len(s):
                body.append(s[j:j + 2])
                j += 2
                continue
            if c == opening and opening != closing:
                depth += 1
            elif c == closing:
                depth -= 1
                if depth == 0:
                    break
            body.append(c)
            j += 1
        else:
            raise Fail("unterminated %r regex in livecheck block")
        pattern, j = "".join(body), j + 1
    elif s.startswith("/", i):
        j, body = i + 1, []
        while j < len(s) and s[j] != "/":
            if s[j] == "\\" and j + 1 < len(s):
                body.append(s[j:j + 2])
                j += 2
                continue
            body.append(s[j])
            j += 1
        if j >= len(s):
            raise Fail("unterminated /regex/ in livecheck block")
        pattern, j = "".join(body), j + 1
    else:
        raise Fail("livecheck regex must be %r{…} or /…/")
    flags = 0
    while j < len(s) and s[j].isalpha():
        flags |= {"i": re.I, "m": re.S, "x": re.X}.get(s[j], 0)
        j += 1
    try:
        return re.compile(pattern, flags)
    except re.error as e:
        raise Fail(f"livecheck regex {pattern!r}: {e}") from None


def parse_cask(text):
    """{version, sha256, url, livecheck_url, regex} from a cask's text."""
    lc = LIVECHECK_RE.search(text)
    if not lc:
        raise Fail("no livecheck block")
    block = lc.group(1)
    outside = text[:lc.start()] + text[lc.end():]
    v, sha, url, lurl = VERSION_RE.search(outside), SHA_RE.search(outside), URL_RE.search(outside), URL_RE.search(block)
    for what, m in (("version", v), ("sha256", sha), ("url", url), ("livecheck url", lurl)):
        if not m:
            raise Fail(f'no {what} "…" line')
    return {"version": v.group(2), "sha256": sha.group(2), "url": url.group(1),
            "livecheck_url": lurl.group(1), "regex": ruby_regex(block)}


def download_url(url, version):
    out = url.replace("#{version}", version)
    if "#{" in out:
        raise Fail(f"cask url has interpolation kit brew can't fill: {url}")
    return out


def extract_version(location, regex):
    m = regex.search(location or "")
    if not m:
        return None
    return m.group(1) if m.groups() else m.group(0)


def rewrite(text, version, sha256):
    """text with only the version and sha256 lines' values replaced."""
    if not re.fullmatch(r"[0-9a-f]{64}", sha256):
        raise Fail(f"not a sha256: {sha256!r}")
    text, n = VERSION_RE.subn(lambda m: m.group(1) + version + m.group(3), text, count=1)
    text, k = SHA_RE.subn(lambda m: m.group(1) + sha256 + m.group(3), text, count=1)
    if not (n and k):
        raise Fail("cask has no version or sha256 line to rewrite")
    return text


# ---------- the tap ----------

def spaces_remote(env=None):
    env = os.environ if env is None else env
    return env.get("KIT_BREW_REMOTE") or SPACES_REMOTE


def git(tap, *args, check=True):
    r = subprocess.run(["git", "-C", str(tap), *args], capture_output=True, text=True,
                       env={**os.environ, **GIT_ENV})
    if check and r.returncode:
        raise Fail(f"git {' '.join(args)}: {(r.stderr or r.stdout).strip()}")
    return r.stdout


def scratch_root(cwd=None):
    """The current git repo's .scratch/ (ignoring itself), or None outside a repo."""
    r = subprocess.run(["git", "-C", str(cwd or Path.cwd()), "rev-parse", "--show-toplevel"],
                       capture_output=True, text=True)
    if r.returncode or not r.stdout.strip():
        return None
    s = Path(r.stdout.strip()) / ".scratch"
    s.mkdir(exist_ok=True)
    gi = s / ".gitignore"
    if not gi.exists():
        gi.write_text("*\n")
    return s


@contextlib.contextmanager
def open_tap(env=None, cwd=None):
    """Yields (tap dir, cloned): $KIT_BREW_TAP as is, else a fresh clone of the Spaces repo, deleted after."""
    env = os.environ if env is None else env
    if env.get("KIT_BREW_TAP"):
        p = Path(env["KIT_BREW_TAP"]).expanduser()
        if not p.is_dir():
            raise Fail(f"KIT_BREW_TAP={p} is not a directory")
        yield p, False
        return
    remote = spaces_remote(env)
    s = scratch_root(cwd)
    tmp = Path(tempfile.mkdtemp(prefix="brew-tap-", dir=str(s) if s else None))
    try:
        r = subprocess.run(["git", "clone", "-q", "--branch", "main", remote, str(tmp)], capture_output=True,
                           text=True, env={**os.environ, **GIT_ENV})
        if r.returncode:
            raise Fail(f"git clone {remote}: {(r.stderr or r.stdout).strip()}")
        yield tmp, True
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def push(tap, remote):
    """Pushes HEAD to remote's main; Rejected if main moved on there."""
    r = subprocess.run(["git", "-C", str(tap), "push", "-q", remote, "HEAD:main"], capture_output=True, text=True,
                       env={**os.environ, **GIT_ENV})
    if r.returncode:
        msg = (r.stderr or r.stdout).strip()
        if re.search(r"non-fast-forward|fetch first|\[rejected\]", msg):
            raise Rejected(f"push to {remote} rejected: {msg}")
        raise Fail(f"git push {remote}: {msg}")


def ls_remote(url):
    """The sha of url's main."""
    r = subprocess.run(["git", "ls-remote", url, "refs/heads/main"], capture_output=True, text=True,
                       env={**os.environ, **GIT_ENV}, timeout=60)
    sha = r.stdout.split()[0] if r.returncode == 0 and r.stdout.strip() else None
    if not sha:
        raise Fail(f"git ls-remote {url}: {(r.stderr or 'no main').strip()}")
    return sha


def casks(tap, names=None):
    """{name: path} for the named casks (all in Casks/ by default)."""
    found = {p.stem: p for p in sorted((tap / "Casks").glob("*.rb"))}
    if not names:
        if not found:
            raise Fail(f"no casks in {tap / 'Casks'}")
        return found
    missing = [n for n in names if n not in found]
    if missing:
        raise Fail(f"no such cask in {tap}: {', '.join(missing)}")
    return {n: found[n] for n in names}


def team(tap):
    cfg = tap / ".devkit.toml"
    t = tomllib.loads(cfg.read_text()).get("brew", {}).get("team") if cfg.is_file() else None
    if not t:
        raise Fail(f'{cfg} needs [brew] team = "TEAMID" to verify downloads')
    return t


# ---------- network and verification (injected in tests) ----------

def github_public(env=None, timeout=15):
    """True if the GitHub mirror is public (unauthenticated API GET: 200, "private": false); False if
    not (404 or private); Fail when it can't tell."""
    env = os.environ if env is None else env
    url = env.get("KIT_BREW_GITHUB_API") or GITHUB_API
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/vnd.github+json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            data = json.load(r)
            return r.status == 200 and data.get("private") is False
    except urllib.error.HTTPError as e:
        e.close()
        if e.code == 404:  # private repos are 404 to the anonymous
            return False
        raise Fail(f"{url}: HTTP {e.code}") from None
    except (urllib.error.URLError, OSError, ValueError) as e:
        raise Fail(f"{url}: {getattr(e, 'reason', e)}") from None

class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **kw):
        return None


def fetch_location(url, timeout=30):
    """The Location header url answers with (HEAD, else GET), without following it."""
    opener = urllib.request.build_opener(_NoRedirect)
    last = None
    for method in ("HEAD", "GET"):
        req = urllib.request.Request(url, method=method, headers={"User-Agent": UA})
        try:
            with opener.open(req, timeout=timeout) as r:
                last = f"HTTP {r.status} without a redirect"
                loc = r.headers.get("Location")
        except urllib.error.HTTPError as e:
            loc, last = e.headers.get("Location"), f"HTTP {e.code}"
        except (urllib.error.URLError, OSError) as e:
            raise Fail(f"{url}: {getattr(e, 'reason', e)}") from None
        if loc:
            return urllib.parse.urljoin(url, loc)
    raise Fail(f"{url}: {last}, no Location")


def download(url, dest, timeout=120):
    """Saves url to dest; returns its sha256."""
    h = hashlib.sha256()
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r, open(dest, "wb") as f:
            while chunk := r.read(1 << 20):
                h.update(chunk)
                f.write(chunk)
    except (urllib.error.URLError, OSError) as e:
        raise Fail(f"download {url}: {getattr(e, 'reason', e)}") from None
    return h.hexdigest()


def check_spctl(output, team_id):
    """Fail unless spctl's assessment accepts a notarized Developer ID image from team_id."""
    if not re.search(r":\s*accepted\b", output):
        raise Fail(f"spctl rejected it: {output.strip()}")
    if not re.search(r"^source=Notarized Developer ID\s*$", output, re.M):
        raise Fail(f"spctl source is not Notarized Developer ID: {output.strip()}")
    origin = re.search(r"^origin=(.*)$", output, re.M)
    if origin and not origin.group(1).rstrip().endswith(f"({team_id})"):
        raise Fail(f"signed by {origin.group(1).strip()}, not team {team_id}")


def verify(dmg, team_id):
    """Stapled notarization ticket and a Gatekeeper-accepted Developer ID signature from team_id."""
    r = subprocess.run(["xcrun", "stapler", "validate", str(dmg)], capture_output=True, text=True)
    if r.returncode:
        raise Fail(f"stapler validate failed: {(r.stdout + r.stderr).strip()}")
    r = subprocess.run(["spctl", "-a", "-t", "open", "--context", "context:primary-signature", "-v", str(dmg)],
                       capture_output=True, text=True)
    if r.returncode:
        raise Fail(f"spctl rejected it: {(r.stderr + r.stdout).strip()}")
    check_spctl(r.stderr + r.stdout, team_id)


def brew_style(path):
    if not shutil.which("brew"):
        return
    r = subprocess.run(["brew", "style", str(path)], capture_output=True, text=True)
    if r.returncode:
        raise Fail(f"brew style {path.name}: {(r.stdout + r.stderr).strip()}")


def is_mac():
    return platform.system() == "Darwin"


# ---------- commands ----------

def live(cask, fetch):
    """(live version or None, why not)."""
    try:
        loc = fetch(cask["livecheck_url"])
    except Fail as e:
        return None, str(e)
    v = extract_version(loc, cask["regex"])
    return (v, "") if v else (None, f"{loc} doesn't match the livecheck regex")


def status(tap, names=None, fetch=fetch_location, out=print):
    rc = 0
    for name, path in casks(tap, names).items():
        try:
            c = parse_cask(path.read_text())
        except Fail as e:
            out(f"{name}: {e}")
            rc = 1
            continue
        v, why = live(c, fetch)
        state = "unreachable" if v is None else "current" if v == c["version"] else "behind"
        rc |= state != "current"
        out(f"{name}  spaces {c['version']}  live {v or '-'}  {state}" + (f"  ({why})" if why else ""))
    return rc


def mirror_status(remote, probe, ls=ls_remote, out=print):
    """One line on the GitHub mirror; 1 if it is public and its main isn't Spaces' main."""
    try:
        public = probe()
    except Fail as e:
        out(f"github mirror: unknown ({e})")
        return 0
    if not public:
        out(f"github mirror: private (unpublished); {GITHUB_REPO} goes live when it is made public")
        return 0
    try:
        spaces, gh = ls(remote), ls(GITHUB_URL)
    except Fail as e:
        out(f"github mirror: public, can't compare mains ({e})")
        return 1
    if spaces == gh:
        out(f"github mirror: public, main matches spaces ({spaces[:7]})")
        return 0
    out(f"github mirror: public, main {gh[:7]} lags spaces {spaces[:7]}")
    return 1


def scratch_dir(tap):
    s = tap / ".scratch"
    s.mkdir(exist_ok=True)
    gi = s / ".gitignore"
    if not gi.exists():
        gi.write_text("*\n")
    return Path(tempfile.mkdtemp(prefix="brew-", dir=s))


def wait_for(cask, expect, wait, fetch, sleep, clock):
    deadline = clock() + wait
    while True:
        v, why = live(cask, fetch)
        if v == expect:
            return v
        if clock() >= deadline:
            raise Fail(f"live version is {v or 'unreachable'}" + (f" ({why})" if why else "")
                       + f", not {expect}, after {wait}s")
        sleep(min(POLL, max(0.0, deadline - clock())))


def sync_one(tap, name, path, *, expect, wait, dry_run, team_id, fetch, fetch_dmg, check, style,
             sleep, clock, out):
    """Brings one cask up to the live version. True if it committed."""
    text = path.read_text()
    c = parse_cask(text)
    if expect:
        v = wait_for(c, expect, wait, fetch, sleep, clock)
    else:
        v, why = live(c, fetch)
        if v is None:
            raise Fail(f"unreachable: {why}")
    if v == c["version"]:
        out(f"{name}: current at {v}")
        return False
    url = download_url(c["url"], v)
    tmp = scratch_dir(tap)
    try:
        dmg = tmp / (Path(urllib.parse.urlparse(url).path).name or f"{name}.dmg")
        sha = fetch_dmg(url, dmg)
        check(dmg, team_id)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    if dry_run:
        out(f"{name}: would update {c['version']} -> {v} (sha256 {sha}) from {url}")
        return False
    path.write_text(rewrite(text, v, sha))
    try:
        style(path)
    except Fail:
        path.write_text(text)
        raise
    msg = f"{name} {v}"
    git(tap, "add", "--", str(path.relative_to(tap)))
    git(tap, "commit", "-q", "-m", msg, "--", str(path.relative_to(tap)))
    out(f"{name}: {c['version']} -> {v} (sha256 {sha}), committed \"{msg}\"")
    return True


def sync(tap, names=None, *, expect=None, wait=600, push_to=None, dry_run=False, fetch=fetch_location,
         fetch_dmg=download, check=verify, style=brew_style, mac=is_mac, sleep=time.sleep, clock=time.monotonic,
         out=print, err=None):
    err = err or (lambda m: print(m, file=sys.stderr))
    if expect and len(names or []) != 1:
        raise Fail("--expect takes exactly one cask")
    if not mac():
        raise Fail("refusing to sync off macOS: casks are only cut on a Mac (downloads must pass stapler and spctl)")
    selected = casks(tap, names)
    if not dry_run and git(tap, "status", "--porcelain").strip():
        raise Fail(f"{tap} has uncommitted changes; commit or discard them first")
    team_id = team(tap)
    rc, committed = 0, 0
    for name, path in selected.items():
        try:
            committed += sync_one(tap, name, path, expect=expect, wait=wait, dry_run=dry_run, team_id=team_id,
                                  fetch=fetch, fetch_dmg=fetch_dmg, check=check, style=style, sleep=sleep,
                                  clock=clock, out=out)
        except Fail as e:
            err(f"kit brew: {name}: {e}")
            rc = 1
    if push_to and committed and not dry_run:
        push(tap, push_to)
        out(f"pushed to {push_to} main")
    return rc


def published(probe, err):
    """For --if-tapped: True if the GitHub mirror is public, else warns once and returns False."""
    try:
        if probe():
            return True
        err(f"kit brew: {GITHUB_REPO} is not public yet; skipping")
    except Fail as e:
        err(f"kit brew: can't tell whether {GITHUB_REPO} is public ({e}); skipping")
    return False


def main(argv, env=None, cwd=None, probe=None, ls=ls_remote, **inject):
    if not argv or argv[0] in ("-h", "--help", "help"):
        print(__doc__)
        return 0
    env = os.environ if env is None else env
    probe = probe or (lambda: github_public(env))
    p = argparse.ArgumentParser(prog="kit brew", description=__doc__.split("\n")[0])
    sub = p.add_subparsers(dest="cmd", required=True)
    st = sub.add_parser("status")
    sy = sub.add_parser("sync")
    for s in (st, sy):
        s.add_argument("casks", nargs="*", metavar="CASK")
        s.add_argument("--if-tapped", action="store_true", help="tap not public on GitHub yet: warn and exit 0")
    sy.add_argument("--expect", metavar="VERSION")
    sy.add_argument("--wait", type=float, default=600, metavar="SECONDS")
    sy.add_argument("--push", action="store_true", help="accepted for compatibility; sync always pushes")
    sy.add_argument("--dry-run", action="store_true")
    a = p.parse_args(argv)
    err = inject.pop("err", None) or (lambda m: print(m, file=sys.stderr))
    if a.if_tapped and not published(probe, err):
        return 0
    remote = spaces_remote(env)
    try:
        if a.cmd == "status":
            out = inject.get("out", print)
            with open_tap(env, cwd) as (tap, _):
                rc = status(tap, a.casks, **{k: v for k, v in inject.items() if k in ("fetch", "out")})
            return rc | mirror_status(remote, probe, ls, out)
        for attempt in (1, 2):
            with open_tap(env, cwd) as (tap, cloned):
                try:
                    return sync(tap, a.casks, expect=a.expect, wait=a.wait, push_to=remote, dry_run=a.dry_run,
                                err=err, **inject)
                except Rejected as e:
                    if not cloned:
                        raise Fail(f"{e}\n(pull {tap} and rerun)") from None
                    if attempt == 2:
                        raise
                    err("kit brew: Spaces main moved on (another release?); re-cloning and redoing once")
    except Fail as e:
        err(f"kit brew: {e}")
        return 1


if __name__ == "__main__":
    args = sys.argv[1:]
    if args and args[0] == "brew":  # kit passes its command name first
        args = args[1:]
    sys.exit(main(args))
