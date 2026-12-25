#!/usr/bin/env python3
"""Put an uploaded build in front of external TestFlight testers.

    scripts/asc_beta.py --version 27.1 --build 261216.54.3 \
        --group "public beta" [--notes "What to test"] [--no-submit] \
        [--wait 1500] [--interval 30] [--dry-run] [--platform ios] \
        [--issuer <ASC issuer id> --key-id <ASC key id> --key-path <AuthKey.p8>]
    scripts/asc_beta.py --check --version 27.1 --build 261216.54.3
    scripts/asc_beta.py --next-marketing [--platform ios]
    scripts/asc_beta.py --selftest

Called by scripts/testflight.sh (`--next-marketing` for the marketing version,
`--check` before it archives, `--external`); ported from iceberg's
scripts/asc_beta.py. Versions (the same scheme as Tesser's): --version is the
marketing version (CFBundleShortVersionString), yy.m, the number the next App
Store version will have (`--next-marketing`, below; every build of a month
shares it), and --build is the build number (CFBundleVersion), the release ID
YYMMDD.HHMM.N (scripts/version.sh, tauri.conf.json's version). A build is
always looked up by both. The upload alone reaches only internal testers;
this is the App Store Connect side of "public beta":

  1. find the build — exactly --build of marketing --version for the
     platform — and poll it until App Store Connect has
     finished processing it: processingState VALID and its beta detail no
     longer PROCESSING. INVALID / FAILED / PROCESSING_EXCEPTION fail at once.
     The poll is bounded (--wait, default 1500s or $CONCH_TF_WAIT) at a
     fixed interval (--interval, default 30s or $CONCH_TF_POLL; each also read
     as TERMHUT_TF_*, its name before the rename); a build
     still processing at the ceiling is not a failure — the upload is done —
     so it exits 4 (PENDING), not having added or submitted anything, for the
     caller to re-run later;
  2. answer export compliance if it is still unanswered, mirroring
     ITSAppUsesNonExemptEncryption=false in src-tauri/Info.ios.plist (every
     upload carries that key, so this is a fallback that rarely fires);
  3. add the build to the named EXTERNAL beta group (refuses an internal group of
     the same name — that is the mistake this exists to prevent). A 404 here
     means App Store Connect isn't ready to hand the build out yet: it is
     retried on the same poll, within the same ceiling;
  4. submit it for Beta App Review when it has no submission yet (the first build
     of a version needs one; later ones are usually waved through) — unless
     --no-submit, e.g. while the reviewer's demo server isn't up yet;
  5. write "What to Test" (en-US) from --notes when given.

`--check` only looks the build up (read-only): it prints whether App Store
Connect has it and exits 0 when it does, 3 when it doesn't.

`--next-marketing` (read-only) prints the marketing version the next build
should carry, from the platform's App Store versions (next_marketing, ported
from Tesser's scripts/asc.py): the open (unapproved) App Store version's
number if there is one; else the later of the month after the last approved
one and the month after its review was submitted; else next month's. With no
App Store version yet, every December 2026 build is 27.1. It never goes back:
a yy.m TestFlight already has on the platform is the least it answers, so an
App Store version left open at an older number (26.12 after 27.1 shipped)
doesn't pull builds back to it. It fails rather than guess (a state it doesn't know, App Store Connect unreachable).
`--selftest` checks next_marketing offline.

Idempotent: re-running on a build already in the group / already submitted makes
no second POST. `--dry-run` resolves everything and prints the plan without any
mutation. Stdlib + `openssl` only (the ES256 JWT is signed by openssl); the one
seam to App Store Connect is `Client.request`, which scripts/test_asc_beta.py
replaces with a scripted fake.

Credentials default to term.hut's .env names: APP_STORE_CONNECT_ISSUER_ID,
APPLE_KEY_ID, and APPLE_API_KEY_PATH or else
~/.appstoreconnect/private_keys/AuthKey_<APPLE_KEY_ID>.p8.
"""
import argparse
import base64
import datetime
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

API = "https://api.appstoreconnect.apple.com"
PLATFORMS = {"ios": "IOS", "macos": "MAC_OS"}
EXIT_ABSENT = 3   # --check: App Store Connect has no such build
EXIT_PENDING = 4  # still processing at the --wait ceiling; nothing changed


class BetaError(Exception):
    def __init__(self, message, status=None):
        super().__init__(message)
        self.status = status


class BetaPending(BetaError):
    """The build is still processing at the ceiling: re-run later, not a failure."""


# --- auth -----------------------------------------------------------------------
def _b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def _der_to_raw(der: bytes) -> bytes:
    """ECDSA DER (SEQUENCE of two INTEGERs) → the 64-byte r||s JOSE form."""
    assert der[0] == 0x30
    i = 2 if der[1] < 0x80 else 2 + (der[1] & 0x7F)
    out = b""
    for _ in range(2):
        assert der[i] == 0x02
        n = der[i + 1]
        val = der[i + 2 : i + 2 + n].lstrip(b"\x00")
        out += val.rjust(32, b"\x00")
        i += 2 + n
    return out


def jwt(issuer: str, key_id: str, key_path: str, ttl: int = 1200) -> str:
    now = int(time.time())
    header = {"alg": "ES256", "kid": key_id, "typ": "JWT"}
    payload = {"iss": issuer, "iat": now, "exp": now + ttl, "aud": "appstoreconnect-v1"}
    signing_input = ".".join(_b64url(json.dumps(p, separators=(",", ":")).encode()) for p in (header, payload))
    with tempfile.NamedTemporaryFile() as f:
        f.write(signing_input.encode())
        f.flush()
        der = subprocess.run(["openssl", "dgst", "-sha256", "-sign", key_path, f.name],
                             capture_output=True, check=True).stdout
    return f"{signing_input}.{_b64url(_der_to_raw(der))}"


class Client:
    """App Store Connect over HTTPS. The token is re-minted before it expires
    (Apple caps one at 20 minutes, and a processing wait can outlast that)."""

    def __init__(self, issuer, key_id, key_path):
        self.creds = (issuer, key_id, key_path)
        self.token, self.minted = None, 0.0

    def _auth(self):
        if self.token is None or time.monotonic() - self.minted > 600:
            self.token, self.minted = jwt(*self.creds), time.monotonic()
        return self.token

    def request(self, method, path, params=None, body=None):
        url = API + path + (("?" + urllib.parse.urlencode(params)) if params else "")
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(url, data=data, method=method, headers={
            "Authorization": f"Bearer {self._auth()}", "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                raw = r.read()
        except urllib.error.HTTPError as e:
            detail = e.read().decode(errors="replace")
            raise BetaError(f"{method} {path} → HTTP {e.code}: {detail[:600]}", status=e.code) from None
        return json.loads(raw) if raw.strip() else {}


# --- lookups --------------------------------------------------------------------
def app_id_for(client, bundle_id):
    apps = client.request("GET", "/v1/apps", {"filter[bundleId]": bundle_id})["data"]
    if not apps:
        raise BetaError(f"no App Store Connect app with bundle id {bundle_id}")
    return apps[0]["id"]


def find_build(client, app_id, platform, version, build_number):
    """Build `build_number` of marketing `version` on `platform`, or None. Both
    are matched: every build of a month shares its marketing version."""
    if not version or not build_number:
        raise BetaError("a build is looked up by marketing version and build number, both")
    params = {"filter[app]": app_id, "filter[preReleaseVersion.version]": version,
              "filter[preReleaseVersion.platform]": PLATFORMS[platform],
              "filter[version]": build_number, "sort": "-uploadedDate", "limit": 1}
    builds = client.request("GET", "/v1/builds", params)["data"]
    return builds[0] if builds else None


def label(version, build_number, platform):
    return f"{version} (build {build_number}, {platform})"


# --- the marketing version --------------------------------------------------------
# Ported from Tesser's scripts/asc.py (marketing / next_marketing / selftest).
# The marketing version (CFBundleShortVersionString), yy.m, from the App Store's
# state for the platform. TestFlight builds carry the number the next App Store
# submission will have: a month's builds are the next month's (27.1 all December),
# and when that month starts one of them may be submitted for review. An approved
# version moves the number on, to the later of the next one and the month after
# the one its review was submitted in (27.1 submitted in January gives 27.2; in
# March, 27.4); a rejected one doesn't (its fixes ship as more 27.1 builds).
# Apple's states are AppVersionState's (appVersionState) and the deprecated
# AppStoreVersionState's (appStoreState: READY_FOR_SALE there is
# READY_FOR_DISTRIBUTION here); PENDING_CONTRACT is approved, waiting on an
# agreement. A state in neither set stops everything rather than be guessed.
APPROVED = {"READY_FOR_SALE", "READY_FOR_DISTRIBUTION", "PENDING_DEVELOPER_RELEASE",
            "PENDING_APPLE_RELEASE", "PROCESSING_FOR_APP_STORE", "PROCESSING_FOR_DISTRIBUTION",
            "ACCEPTED", "PENDING_CONTRACT", "REPLACED_WITH_NEW_VERSION", "REMOVED_FROM_SALE",
            "DEVELOPER_REMOVED_FROM_SALE", "PREORDER_READY_FOR_SALE"}
OPEN = {"PREPARE_FOR_SUBMISSION", "READY_FOR_REVIEW", "WAITING_FOR_REVIEW", "IN_REVIEW",
        "REJECTED", "METADATA_REJECTED", "DEVELOPER_REJECTED", "INVALID_BINARY",
        "WAITING_FOR_EXPORT_COMPLIANCE"}


def ym(v):
    m = re.fullmatch(r"([0-9]{1,2})\.([1-9][0-9]?)", v or "")
    if not m or int(m[2]) > 12:
        raise ValueError(f"version '{v}' isn't yy.m")
    return int(m[1]), int(m[2])


def yym(t):
    return f"{t[0]}.{t[1]}"


def after(t):
    return (t[0] + 1, 1) if t[1] == 12 else (t[0], t[1] + 1)


def month(d):  # of a datetime in UTC
    return d.year % 100, d.month


def state_of(v):
    a = v["attributes"]
    return a.get("appVersionState") or a.get("appStoreState")


def next_marketing(versions, submitted, now):
    """The next marketing version and why, from one platform's App Store versions
    [(versionString, state, id)], the dates their review submissions were submitted
    {id: [aware datetimes]} and now (aware, UTC). No network: --selftest runs it.
    Raises ValueError for a state or a version it doesn't know."""
    approved, opened = [], []
    for v, state, vid in versions:
        if state in APPROVED:
            approved.append((ym(v), vid))
        elif state in OPEN:
            opened.append((ym(v), state))
        else:
            raise ValueError(f"version {v} is {state}, a state this doesn't know (approved or not?)")
    a = why = None
    if approved:
        top = max(t for t, _ in approved)
        a = after(top)
        dates = [d for t, vid in approved if t == top for d in submitted.get(vid, [])]
        if dates:
            d = max(dates).astimezone(datetime.timezone.utc)
            a = max(a, after(month(d)))
            why = f"{yym(top)} approved (submitted {d:%Y-%m-%d}): {yym(a)}"
        else:
            why = f"{yym(top)} approved (no submission date found): {yym(a)}"
    o = max(opened) if opened else None
    if not o and not a:
        n = after(month(now))
        return yym(n), f"nothing approved or open: the month after {now:%Y-%m}, {yym(n)}"
    why = ([f"open {yym(o[0])} ({o[1]})"] if o else []) + [why or "nothing approved"]
    return yym(max(t for t in (o and o[0], a) if t)), "; ".join(why)


def selftest(out=print):
    utc = datetime.timezone.utc

    def at(*a):
        return datetime.datetime(*a, tzinfo=utc)
    dec, jan, mar = at(2026, 12, 15), at(2027, 1, 5), at(2027, 3, 20)
    cases = [  # (versions, submitted, now, expected)
        ([], {}, dec, "27.1"),  # term.hut in December 2026: no App Store version yet
        ([], {}, at(2026, 12, 31, 23, 59), "27.1"),
        ([], {}, at(2027, 6, 30, 23, 59), "27.7"),
        ([("27.1", "PREPARE_FOR_SUBMISSION", "a")], {}, dec, "27.1"),
        ([("27.1", "IN_REVIEW", "a")], {"a": [at(2027, 1, 2)]}, jan, "27.1"),
        ([("27.1", "REJECTED", "a")], {"a": [at(2027, 1, 2)]}, jan, "27.1"),
        ([("27.1", "READY_FOR_DISTRIBUTION", "a")], {"a": [at(2027, 1, 2)]}, jan, "27.2"),
        ([("27.1", "READY_FOR_SALE", "a")], {"a": [at(2027, 1, 2), at(2027, 3, 3)]}, mar, "27.4"),
        ([("27.1", "PENDING_DEVELOPER_RELEASE", "a")], {}, mar, "27.2"),  # no date: +1
        ([("27.1", "READY_FOR_SALE", "a"), ("27.2", "PREPARE_FOR_SUBMISSION", "b")],
         {"a": [at(2027, 1, 2)]}, at(2027, 2, 1), "27.2"),
        ([("27.1", "READY_FOR_SALE", "a"), ("27.2", "PREPARE_FOR_SUBMISSION", "b")],
         {"a": [at(2027, 3, 3)]}, mar, "27.4"),  # the open 27.2 is renamed when submitted
        ([("26.12", "REPLACED_WITH_NEW_VERSION", "a"), ("27.1", "READY_FOR_SALE", "b")],
         {"a": [at(2026, 12, 1)], "b": [at(2027, 1, 2)]}, jan, "27.2"),
        ([("26.11", "READY_FOR_SALE", "a")], {"a": [at(2026, 11, 30, 23)]}, dec, "26.12"),
        ([("26.12", "READY_FOR_SALE", "a")],  # Dec 31 in California is Jan 1 in UTC
         {"a": [datetime.datetime.fromisoformat("2026-12-31T20:00:00-08:00")]}, jan, "27.2"),
    ]
    bad = 0
    for versions, submitted, now, want in cases:
        got, why = next_marketing(versions, submitted, now)
        if got != want:
            bad += 1
            out(f"FAIL {versions} at {now:%Y-%m-%d}: {got} ({why}), want {want}")
    for versions in ([("27.1", "NOT_APPLICABLE", "a")], [("1.0.1", "READY_FOR_SALE", "a")]):
        try:
            next_marketing(versions, {}, dec)
            bad += 1
            out(f"FAIL {versions}: no error")
        except ValueError:
            pass
    if (yym(after((26, 12))), yym(after((27, 1)))) != ("27.1", "27.2"):
        bad += 1
        out("FAIL after()")
    out(f"selftest: {len(cases) + 3 - bad} passed, {bad} failed")
    return bad


def submissions(client, app_id, platform):
    """{version id: [submitted dates]} from the app's review submissions on the
    platform (the first 200)."""
    got = client.request("GET", "/v1/reviewSubmissions", {
        "filter[app]": app_id, "filter[platform]": PLATFORMS[platform],
        "include": "appStoreVersionForReview", "limit": 200})
    out = {}
    for s in got.get("data", []):
        d = s.get("attributes", {}).get("submittedDate")
        if not d:
            continue
        rel = ((s.get("relationships") or {}).get("appStoreVersionForReview") or {}).get("data")
        ids = [rel["id"]] if rel else []
        if not ids:  # else the version is named only by the submission's items
            items = client.request("GET", f"/v1/reviewSubmissions/{s['id']}/items",
                                   {"include": "appStoreVersion", "limit": 50})
            ids = [(((i.get("relationships") or {}).get("appStoreVersion") or {}).get("data") or {}).get("id")
                   for i in items.get("data", [])]
        for i in filter(None, ids):
            out.setdefault(i, []).append(datetime.datetime.fromisoformat(d.replace("Z", "+00:00")))
    return out


def tested(client, app_id, platform):
    """The highest yy.m TestFlight has on the platform as (yy, m), or None. The
    old yy.m.N versions (26.12.15) aren't the scheme's and don't count."""
    got = client.request("GET", "/v1/preReleaseVersions", {
        "filter[app]": app_id, "filter[platform]": PLATFORMS[platform],
        "sort": "-version", "limit": 200})
    out = []
    for x in got["data"]:
        try:
            out.append(ym(x["attributes"]["version"]))
        except ValueError:
            pass
    return max(out, default=None)


def marketing(client, *, bundle_id, platform, now=None, log=print):
    """Read-only: the marketing version the next build on `platform` carries."""
    app_id = app_id_for(client, bundle_id)
    vs = client.request("GET", f"/v1/apps/{app_id}/appStoreVersions",
                        {"filter[platform]": PLATFORMS[platform], "limit": 200})["data"]
    rows = [(x["attributes"]["versionString"], state_of(x), x["id"]) for x in vs]
    dates = submissions(client, app_id, platform) if any(st in APPROVED for _, st, _ in rows) else {}
    try:
        v, why = next_marketing(rows, dates, now or datetime.datetime.now(datetime.timezone.utc))
    except ValueError as e:
        raise BetaError(f"{PLATFORMS[platform]}: {e}") from None
    floor = tested(client, app_id, platform)
    if floor and floor > ym(v):
        why = f"TestFlight already has {yym(floor)}, not going back to {v} ({why})"
        v = yym(floor)
    log(f"asc_beta: {PLATFORMS[platform]} marketing {v}: {why}")
    return v


# --- the step -------------------------------------------------------------------
def distribute(client, *, bundle_id, platform, version, build_number, group_name, notes,
               wait_seconds, interval=30, sleep=time.sleep, clock=time.monotonic, log=print,
               dry_run=False, submit=True):
    app_id = app_id_for(client, bundle_id)
    deadline = clock() + wait_seconds

    def wait_or_give_up(what):
        """Sleep one interval, or raise BetaPending once the ceiling is reached."""
        if clock() + interval > deadline:
            raise BetaPending(f"{what} — still processing after {wait_seconds}s; the upload succeeded, "
                              f"re-run the external step once App Store Connect finishes")
        log(f"  {what} — checking again in {interval}s")
        sleep(interval)

    # 1. the build, once processed and ready for beta testing
    while True:
        build = find_build(client, app_id, platform, version, build_number)
        state = build["attributes"]["processingState"] if build else "not yet received"
        name = label(version, build["attributes"].get("version") if build else build_number, platform)
        if state in ("INVALID", "FAILED"):
            raise BetaError(f"build {name} is {state} on App Store Connect — it can't be distributed; "
                            f"see the build's status (and Apple's email) in App Store Connect")
        if state == "VALID":
            detail = client.request("GET", f"/v1/builds/{build['id']}/buildBetaDetail").get("data") or {}
            beta = detail.get("attributes", {}).get("externalBuildState") or "unknown"
            if beta in ("PROCESSING_EXCEPTION", "EXPIRED"):
                raise BetaError(f"build {name} is VALID but its external beta state is {beta}")
            if beta != "PROCESSING":
                break
            state = "VALID, beta detail still PROCESSING"
        wait_or_give_up(f"build {name}: {state}")
    build_id = build["id"]
    log(f"  build {label(version, build["attributes"].get("version"), platform)}: VALID")

    # 2. the external group
    groups = client.request("GET", "/v1/betaGroups", {"filter[app]": app_id, "filter[name]": group_name})["data"]
    groups = [g for g in groups if g["attributes"]["name"].strip().lower() == group_name.strip().lower()]
    if not groups:
        raise BetaError(f"no TestFlight group named {group_name!r} for {bundle_id} — create it in App Store Connect")
    if groups[0]["attributes"].get("isInternalGroup"):
        raise BetaError(f"TestFlight group {group_name!r} is an internal group — external testers would not see the build")
    group_id = groups[0]["id"]

    result = {"build": build_id, "group": group_id, "added": False, "submitted": False}
    ref = {"type": "builds", "id": build_id}

    # 3. export compliance
    if build["attributes"].get("usesNonExemptEncryption") is None:
        log("  export compliance: unanswered → exempt (as Info.ios.plist declares)")
        if not dry_run:
            client.request("PATCH", f"/v1/builds/{build_id}",
                           body={"data": {**ref, "attributes": {"usesNonExemptEncryption": False}}})

    # 4. membership (a 404 is App Store Connect not ready yet: same poll, same ceiling)
    members = client.request("GET", f"/v1/betaGroups/{group_id}/relationships/builds", {"limit": 200})["data"]
    if any(m["id"] == build_id for m in members):
        log(f"  already in {group_name!r}")
    else:
        log(f"  adding to {group_name!r}")
        while not dry_run:
            try:
                client.request("POST", f"/v1/betaGroups/{group_id}/relationships/builds", body={"data": [ref]})
                break
            except BetaError as e:
                if e.status != 404:
                    raise
                wait_or_give_up(f"adding to {group_name!r}: App Store Connect answers 404 (not ready yet)")
        result["added"] = True

    # 5. beta app review
    submission = client.request("GET", f"/v1/builds/{build_id}/betaAppReviewSubmission").get("data")
    if submission:
        log(f"  beta review: {submission.get('attributes', {}).get('betaReviewState', 'submitted')}")
    elif not submit:
        log("  not submitting for Beta App Review (--no-submit)")
    else:
        log("  submitting for Beta App Review")
        if not dry_run:
            client.request("POST", "/v1/betaAppReviewSubmissions", body={"data": {
                "type": "betaAppReviewSubmissions", "relationships": {"build": {"data": ref}}}})
        result["submitted"] = True

    # 6. what to test
    if notes:
        locs = client.request("GET", f"/v1/builds/{build_id}/betaBuildLocalizations")["data"]
        en = next((l for l in locs if l["attributes"].get("locale") == "en-US"), None)
        log("  What to Test (en-US): " + ("update" if en else "create"))
        if not dry_run:
            if en:
                client.request("PATCH", f"/v1/betaBuildLocalizations/{en['id']}", body={"data": {
                    "type": "betaBuildLocalizations", "id": en["id"], "attributes": {"whatsNew": notes}}})
            else:
                client.request("POST", "/v1/betaBuildLocalizations", body={"data": {
                    "type": "betaBuildLocalizations", "attributes": {"locale": "en-US", "whatsNew": notes},
                    "relationships": {"build": {"data": ref}}}})
    return result


def check(client, *, bundle_id, platform, version, build_number, log=print):
    """Read-only: is the build on App Store Connect? Returns the build or None."""
    build = find_build(client, app_id_for(client, bundle_id), platform, version, build_number)
    if build:
        a = build["attributes"]
        log(f"present: App Store Connect has {version} (build {a['version']}, {platform}), "
            f"{a['processingState']}, uploaded {a.get('uploadedDate', '?')}")
    else:
        log(f"absent: App Store Connect has no {label(version, build_number, platform)}")
    return build


def _env_int(name, default):
    """$CONCH_TF_<name>, else $TERMHUT_TF_<name> (its name before the rename)."""
    for var in (f"CONCH_TF_{name}", f"TERMHUT_TF_{name}"):
        if os.environ.get(var):
            try:
                return int(os.environ[var])
            except ValueError:
                sys.exit(f"asc_beta: ${var} must be a number of seconds")
    return default


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    p.add_argument("--platform", choices=sorted(PLATFORMS), default="ios")
    p.add_argument("--version", default=None,
                   help="marketing version (CFBundleShortVersionString), e.g. 27.1")
    p.add_argument("--build", default=None,
                   help="build number (CFBundleVersion), the release ID, e.g. 261216.54.3")
    p.add_argument("--group", default=None, help="external TestFlight group name (required unless --check)")
    p.add_argument("--notes", default=None, help="What to Test (en-US)")
    p.add_argument("--no-submit", action="store_true",
                   help="add to the group but don't submit for Beta App Review")
    p.add_argument("--next-marketing", action="store_true",
                   help="read-only: print the marketing version the next build carries")
    p.add_argument("--selftest", action="store_true", help="check next_marketing offline")
    p.add_argument("--check", action="store_true",
                   help=f"read-only: report whether the build exists (exit 0) or not (exit {EXIT_ABSENT})")
    p.add_argument("--bundle-id", default="com.hutsonlabs.termhut")
    p.add_argument("--wait", type=int, default=_env_int("WAIT", 1500),
                   help="ceiling in seconds for App Store Connect processing (default $CONCH_TF_WAIT or 1500)")
    p.add_argument("--interval", type=int, default=_env_int("POLL", 30),
                   help="seconds between polls (default $CONCH_TF_POLL or 30)")
    p.add_argument("--dry-run", action="store_true", help="resolve and print the plan; mutate nothing")
    p.add_argument("--issuer", default=os.environ.get("APP_STORE_CONNECT_ISSUER_ID"))
    p.add_argument("--key-id", default=os.environ.get("APPLE_KEY_ID"))
    p.add_argument("--key-path", default=os.environ.get("APPLE_API_KEY_PATH"))
    a = p.parse_args(argv)
    if a.selftest:
        return 1 if selftest() else 0
    if not a.key_path and a.key_id:
        a.key_path = os.path.expanduser(f"~/.appstoreconnect/private_keys/AuthKey_{a.key_id}.p8")
    for name, var in (("issuer", "APP_STORE_CONNECT_ISSUER_ID"), ("key_id", "APPLE_KEY_ID"),
                      ("key_path", "APPLE_API_KEY_PATH")):
        if not getattr(a, name):
            p.error(f"--{name.replace('_', '-')} is required (or {var} in the environment)")
    if not a.next_marketing:
        if not a.version or not a.build:
            p.error("--version (marketing) and --build are both required")
        if not a.check and not a.group:
            p.error("--group is required (unless --check)")
    if a.interval < 1 or a.wait < 0:
        p.error("--interval must be at least 1 and --wait not negative")
    client = Client(a.issuer, a.key_id, a.key_path)
    try:
        if a.next_marketing:
            print(marketing(client, bundle_id=a.bundle_id, platform=a.platform,
                            log=lambda m: print(m, file=sys.stderr)))
            return 0
        if a.check:
            found = check(client, bundle_id=a.bundle_id, platform=a.platform, version=a.version,
                          build_number=a.build)
            return 0 if found else EXIT_ABSENT
        print(f"> TestFlight external group {a.group!r}: {label(a.version, a.build, a.platform)}"
              + (" [dry-run]" if a.dry_run else ""))
        result = distribute(client, bundle_id=a.bundle_id, platform=a.platform, version=a.version,
                            build_number=a.build, group_name=a.group, notes=a.notes,
                            wait_seconds=a.wait, interval=a.interval, dry_run=a.dry_run,
                            submit=not a.no_submit)
    except BetaPending as e:
        print(f"asc_beta: PENDING: {e}", file=sys.stderr)
        return EXIT_PENDING
    except BetaError as e:
        print(f"asc_beta: {e}", file=sys.stderr)
        return 1
    did = []
    if result["added"]:
        did.append(f"added to {a.group!r}")
    if result["submitted"]:
        did.append("submitted for Beta App Review")
    print(("would have: " if a.dry_run else "") + (", ".join(did) if did else "nothing to do — already distributed"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
