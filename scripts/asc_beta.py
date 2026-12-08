#!/usr/bin/env python3
"""Put an uploaded build in front of external TestFlight testers.

    scripts/asc_beta.py --version 26.12.7 [--build 26.12.7] \
        --group "public beta" [--notes "What to test"] [--no-submit] \
        [--wait 1500] [--interval 30] [--dry-run] [--platform ios] \
        [--issuer <ASC issuer id> --key-id <ASC key id> --key-path <AuthKey.p8>]
    scripts/asc_beta.py --check --version 26.12.7 [--build 26.12.7]

Called by scripts/testflight.sh (`--external`, and `--check` before it
archives); ported from iceberg's scripts/asc_beta.py. The upload alone reaches
only internal testers; this is the App Store Connect side of "public beta":

  1. find the build — the newest upload of --version for the platform, or
     exactly --build when given — and poll it until App Store Connect has
     finished processing it: processingState VALID and its beta detail no
     longer PROCESSING. INVALID / FAILED / PROCESSING_EXCEPTION fail at once.
     The poll is bounded (--wait, default 1500s or $TERMHUT_TF_WAIT) at a
     fixed interval (--interval, default 30s or $TERMHUT_TF_POLL); a build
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
import json
import os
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


def find_build(client, app_id, platform, version, build_number=None):
    """The newest build of marketing `version` on `platform` (exactly
    `build_number` when given), or None."""
    params = {"filter[app]": app_id, "filter[preReleaseVersion.version]": version,
              "filter[preReleaseVersion.platform]": PLATFORMS[platform],
              "sort": "-uploadedDate", "limit": 1}
    if build_number:
        params["filter[version]"] = build_number
    builds = client.request("GET", "/v1/builds", params)["data"]
    return builds[0] if builds else None


def label(version, build_number, platform):
    return f"{version} ({'build ' + build_number if build_number else 'any build'}, {platform})"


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
    try:
        return int(os.environ.get(name) or default)
    except ValueError:
        sys.exit(f"asc_beta: ${name} must be a number of seconds")


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    p.add_argument("--platform", choices=sorted(PLATFORMS), default="ios")
    p.add_argument("--version", required=True, help="tauri.conf.json version, e.g. 26.12.7")
    p.add_argument("--build", default=None,
                   help="CFBundleVersion; default: the newest build of --version")
    p.add_argument("--group", default=None, help="external TestFlight group name (required unless --check)")
    p.add_argument("--notes", default=None, help="What to Test (en-US)")
    p.add_argument("--no-submit", action="store_true",
                   help="add to the group but don't submit for Beta App Review")
    p.add_argument("--check", action="store_true",
                   help=f"read-only: report whether the build exists (exit 0) or not (exit {EXIT_ABSENT})")
    p.add_argument("--bundle-id", default="com.hutsonlabs.termhut")
    p.add_argument("--wait", type=int, default=_env_int("TERMHUT_TF_WAIT", 1500),
                   help="ceiling in seconds for App Store Connect processing (default $TERMHUT_TF_WAIT or 1500)")
    p.add_argument("--interval", type=int, default=_env_int("TERMHUT_TF_POLL", 30),
                   help="seconds between polls (default $TERMHUT_TF_POLL or 30)")
    p.add_argument("--dry-run", action="store_true", help="resolve and print the plan; mutate nothing")
    p.add_argument("--issuer", default=os.environ.get("APP_STORE_CONNECT_ISSUER_ID"))
    p.add_argument("--key-id", default=os.environ.get("APPLE_KEY_ID"))
    p.add_argument("--key-path", default=os.environ.get("APPLE_API_KEY_PATH"))
    a = p.parse_args(argv)
    if not a.key_path and a.key_id:
        a.key_path = os.path.expanduser(f"~/.appstoreconnect/private_keys/AuthKey_{a.key_id}.p8")
    for name, var in (("issuer", "APP_STORE_CONNECT_ISSUER_ID"), ("key_id", "APPLE_KEY_ID"),
                      ("key_path", "APPLE_API_KEY_PATH")):
        if not getattr(a, name):
            p.error(f"--{name.replace('_', '-')} is required (or {var} in the environment)")
    if not a.check and not a.group:
        p.error("--group is required (unless --check)")
    if a.interval < 1 or a.wait < 0:
        p.error("--interval must be at least 1 and --wait not negative")
    client = Client(a.issuer, a.key_id, a.key_path)
    try:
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
