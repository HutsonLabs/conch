#!/usr/bin/env python3
"""Put an uploaded build in front of external TestFlight testers.

    scripts/asc_beta.py --version 26.10.9 --build 261010.1449 \
        --group "public beta" [--notes "What to test"] [--no-submit] [--wait 1500] \
        [--dry-run] [--platform ios] \
        [--issuer <ASC issuer id> --key-id <ASC key id> --key-path <AuthKey.p8>]

Called by scripts/testflight.sh after `xcodebuild -exportArchive` has delivered
the build (`--external`); ported from iceberg's scripts/asc_beta.py. The upload
alone reaches only internal testers; this is the App Store Connect side of
"public beta":

  1. wait for App Store Connect to finish processing the build (VALID);
  2. answer export compliance if it is still unanswered, mirroring
     ITSAppUsesNonExemptEncryption=false in src-tauri/Info.ios.plist (every
     upload carries that key, so this is a fallback that rarely fires);
  3. add the build to the named EXTERNAL beta group (refuses an internal group of
     the same name — that is the mistake this exists to prevent);
  4. submit it for Beta App Review when it has no submission yet (the first build
     of a version needs one; later ones are usually waved through) — unless
     --no-submit, e.g. while the reviewer's demo server isn't up yet;
  5. write "What to Test" (en-US) from --notes when given.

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


class BetaError(Exception):
    pass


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


def jwt(issuer: str, key_id: str, key_path: str, ttl: int = 900) -> str:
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
    def __init__(self, token: str):
        self.token = token

    def request(self, method, path, params=None, body=None):
        url = API + path + (("?" + urllib.parse.urlencode(params)) if params else "")
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(url, data=data, method=method, headers={
            "Authorization": f"Bearer {self.token}", "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                raw = r.read()
        except urllib.error.HTTPError as e:
            detail = e.read().decode(errors="replace")
            raise BetaError(f"{method} {path} → HTTP {e.code}: {detail[:600]}") from None
        return json.loads(raw) if raw.strip() else {}


# --- the step -------------------------------------------------------------------
def distribute(client, *, bundle_id, platform, version, build_number, group_name, notes,
               wait_seconds, sleep=time.sleep, log=print, dry_run=False, submit=True):
    apps = client.request("GET", "/v1/apps", {"filter[bundleId]": bundle_id})["data"]
    if not apps:
        raise BetaError(f"no App Store Connect app with bundle id {bundle_id}")
    app_id = apps[0]["id"]

    # 1. the build, once processed
    params = {"filter[app]": app_id, "filter[version]": build_number,
              "filter[preReleaseVersion.version]": version,
              "filter[preReleaseVersion.platform]": PLATFORMS[platform], "limit": 1}
    deadline = time.monotonic() + wait_seconds
    interval = 30
    while True:
        builds = client.request("GET", "/v1/builds", params)["data"]
        state = builds[0]["attributes"]["processingState"] if builds else "not yet received"
        if state == "VALID":
            build = builds[0]
            break
        if state in ("INVALID", "FAILED"):
            raise BetaError(f"build {version} ({build_number}, {platform}) is {state} on App Store Connect")
        if time.monotonic() >= deadline:
            raise BetaError(f"build {version} ({build_number}, {platform}) is still processing ({state}) — "
                            f"re-run once App Store Connect finishes")
        log(f"  build {version} ({build_number}, {platform}): {state} — waiting {interval}s")
        sleep(interval)
    build_id = build["id"]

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

    # 4. membership
    members = client.request("GET", f"/v1/betaGroups/{group_id}/relationships/builds", {"limit": 200})["data"]
    if any(m["id"] == build_id for m in members):
        log(f"  already in {group_name!r}")
    else:
        log(f"  adding to {group_name!r}")
        if not dry_run:
            client.request("POST", f"/v1/betaGroups/{group_id}/relationships/builds", body={"data": [ref]})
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


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    p.add_argument("--platform", choices=sorted(PLATFORMS), default="ios")
    p.add_argument("--version", required=True, help="tauri.conf.json version, e.g. 26.10.9")
    p.add_argument("--build", required=True, help="CFBundleVersion, e.g. 261010.1449")
    p.add_argument("--group", required=True, help="external TestFlight group name")
    p.add_argument("--notes", default=None, help="What to Test (en-US)")
    p.add_argument("--no-submit", action="store_true",
                   help="add to the group but don't submit for Beta App Review")
    p.add_argument("--bundle-id", default="com.hutsonlabs.termhut")
    p.add_argument("--wait", type=int, default=1500, help="seconds to wait for processing")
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
    client = Client(jwt(a.issuer, a.key_id, a.key_path))
    print(f"> TestFlight external group {a.group!r}: {a.version} ({a.build}, {a.platform})"
          + (" [dry-run]" if a.dry_run else ""))
    try:
        result = distribute(client, bundle_id=a.bundle_id, platform=a.platform, version=a.version,
                            build_number=a.build, group_name=a.group, notes=a.notes,
                            wait_seconds=a.wait, dry_run=a.dry_run, submit=not a.no_submit)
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
