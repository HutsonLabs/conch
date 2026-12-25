#!/usr/bin/env python3
r"""Hermetic behavioral test for scripts/asc_beta.py — the App Store Connect step
that puts an uploaded build in front of external TestFlight testers.

Run: python3 scripts/test_asc_beta.py   (exits non-zero on any failure)

Everything the script does against App Store Connect goes through one
`client.request(method, path, params, body)` seam; this test drives the real
`distribute()` with a scripted fake and checks the exact calls it makes. What is
pinned:

  1. it waits for the build to finish processing (polls until VALID), and fails
     loudly on INVALID/FAILED instead of adding a broken build to the group;
  2. the group must exist AND be external — an internal group of the same name
     is refused (that is the "did it reach the public beta?" mistake);
  3. the build is added to the group exactly once (already a member → no POST);
  4. a Beta App Review submission is created only when the build has none;
  5. "What to Test" is written when notes are given (create, or patch en-US);
  6. export compliance is set when App Store Connect has no answer yet, and left
     alone when it does;
  7. --no-submit (submit=False) adds to the group but never submits for review;
  8. the wait is a bounded poll (interval, ceiling) that also waits out a beta
     detail still PROCESSING and a 404 on the group POST, and ends PENDING
     (BetaPending, not an error) with nothing added or submitted;
  9. the build is looked up by marketing version AND build number, always
     (every build of a month shares its marketing version); check() is that
     lookup, read-only;
 10. the marketing version: next_marketing's offline selftest, and
     marketing() reading the platform's App Store versions (and, once one is
     approved, its review submissions) without mutating anything.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import asc_beta  # noqa: E402

APP = {"data": [{"type": "apps", "id": "APP1"}]}


def build(state, encryption=None):
    return {"data": [{"type": "builds", "id": "B1", "attributes": {
        "processingState": state, "usesNonExemptEncryption": encryption}}]}


def beta_detail(state="READY_FOR_BETA_SUBMISSION"):
    return {"data": {"type": "buildBetaDetails", "id": "B1", "attributes": {"externalBuildState": state}}}


def group(internal=False, name="public beta"):
    return {"data": [{"type": "betaGroups", "id": "G1",
                      "attributes": {"name": name, "isInternalGroup": internal}}]}


class Fake:
    """Scripted responses keyed by (method, path); each key pops in order."""

    def __init__(self, responses):
        self.responses = {k: list(v) for k, v in responses.items()}
        self.calls = []

    def request(self, method, path, params=None, body=None):
        self.calls.append((method, path, params, body))
        queue = self.responses.get((method, path))
        if not queue:
            raise AssertionError(f"unexpected {method} {path}")
        r = queue.pop(0)
        if isinstance(r, Exception):
            raise r
        return r


def paths(fake, method):
    return [p for m, p, _, _ in fake.calls if m == method]


def run(responses, **kw):
    fake = Fake(responses)
    args = dict(bundle_id="com.hutsonlabs.termhut", platform="ios", version="26.10.9",
                build_number="261010.1449", group_name="public beta", notes=None,
                wait_seconds=10, interval=1, sleep=lambda s: None, log=lambda *_: None)
    args.update(kw)
    result = asc_beta.distribute(fake, **args)
    return fake, result


PASS = 0
FAIL = 0


def check(name, ok, detail=""):
    global PASS, FAIL
    if ok:
        PASS += 1
        print(f"PASS [{name}]")
    else:
        FAIL += 1
        print(f"FAIL [{name}] {detail}")


BASE = {
    ("GET", "/v1/apps"): [APP],
    ("GET", "/v1/builds/B1/buildBetaDetail"): [beta_detail()] * 5,
    ("GET", "/v1/betaGroups"): [group()],
    ("GET", "/v1/betaGroups/G1/relationships/builds"): [{"data": []}],
    ("POST", "/v1/betaGroups/G1/relationships/builds"): [{}],
    ("GET", "/v1/builds/B1/betaAppReviewSubmission"): [{"data": None}],
    ("POST", "/v1/betaAppReviewSubmissions"): [{"data": {"id": "S1"}}],
}

# 1. waits through PROCESSING, then proceeds
fake, result = run({**BASE, ("GET", "/v1/builds"): [build("PROCESSING"), build("VALID", False)]})
check("polls until the build is VALID", paths(fake, "GET").count("/v1/builds") == 2)
check("adds the build to the group", ("POST", "/v1/betaGroups/G1/relationships/builds", None,
      {"data": [{"type": "builds", "id": "B1"}]}) in fake.calls)
check("submits for beta review when there is no submission",
      any(p == "/v1/betaAppReviewSubmissions" and b["data"]["relationships"]["build"]["data"]["id"] == "B1"
          for m, p, _, b in fake.calls if m == "POST"))
check("reports what it did", result == {"build": "B1", "group": "G1", "added": True, "submitted": True})

# 1b. a build that failed processing is refused
try:
    run({**BASE, ("GET", "/v1/builds"): [build("INVALID")]})
    check("refuses an INVALID build", False, "no error raised")
except asc_beta.BetaError as e:
    check("refuses an INVALID build", "INVALID" in str(e), str(e))

# 1c. still processing after the wait budget → clear error, nothing mutated
try:
    fake = Fake({**BASE, ("GET", "/v1/builds"): [build("PROCESSING")] * 50})
    asc_beta.distribute(fake, bundle_id="com.hutsonlabs.termhut", platform="ios", version="26.10.9",
                        build_number="261010.1449", group_name="public beta", notes=None,
                        wait_seconds=0, sleep=lambda s: None, log=lambda *_: None)
    check("gives up after the wait budget", False, "no error raised")
except asc_beta.BetaPending as e:
    check("gives up after the wait budget", "still processing" in str(e) and not paths(fake, "POST"), str(e))


class Clock:
    """A fake monotonic clock that sleep() advances."""

    def __init__(self):
        self.t = 0.0
        self.sleeps = []

    def __call__(self):
        return self.t

    def sleep(self, s):
        self.sleeps.append(s)
        self.t += s


# 1d. polls at --interval and gives up at the --wait ceiling, never sooner, never later
clk = Clock()
try:
    run({**BASE, ("GET", "/v1/builds"): [{"data": []}] * 50}, wait_seconds=120, interval=30,
        sleep=clk.sleep, clock=clk)
    check("bounded poll at the interval", False, "no error raised")
except asc_beta.BetaPending as e:
    check("bounded poll at the interval", clk.sleeps == [30, 30, 30, 30] and "not yet received" in str(e),
          f"{clk.sleeps} {e}")

# 1e. VALID but the beta detail still PROCESSING → keep polling, then proceed
fake, result = run({**BASE, ("GET", "/v1/builds"): [build("VALID", False)] * 2,
                    ("GET", "/v1/builds/B1/buildBetaDetail"): [beta_detail("PROCESSING"), beta_detail()]})
check("waits for the beta detail to leave PROCESSING",
      paths(fake, "GET").count("/v1/builds/B1/buildBetaDetail") == 2 and result["added"])

# 1f. FAILED processing is refused, PROCESSING_EXCEPTION too
for st, responses in (("FAILED", {("GET", "/v1/builds"): [build("FAILED")]}),
                      ("PROCESSING_EXCEPTION", {("GET", "/v1/builds"): [build("VALID", False)],
                                                ("GET", "/v1/builds/B1/buildBetaDetail"): [
                                                    beta_detail("PROCESSING_EXCEPTION")]})):
    try:
        run({**BASE, **responses})
        check(f"refuses {st}", False, "no error raised")
    except asc_beta.BetaPending as e:
        check(f"refuses {st}", False, f"pending, not an error: {e}")
    except asc_beta.BetaError as e:
        check(f"refuses {st}", st in str(e), str(e))

# 1g. a 404 on the group POST is "not ready yet": retried on the poll; at the ceiling → pending
err404 = asc_beta.BetaError("POST → HTTP 404", status=404)
fake, result = run({**BASE, ("GET", "/v1/builds"): [build("VALID", False)],
                    ("POST", "/v1/betaGroups/G1/relationships/builds"): [err404, {}]})
check("retries the group POST after a 404",
      paths(fake, "POST").count("/v1/betaGroups/G1/relationships/builds") == 2 and result["submitted"])
clk = Clock()
try:
    fake = Fake({**BASE, ("GET", "/v1/builds"): [build("VALID", False)],
                 ("POST", "/v1/betaGroups/G1/relationships/builds"): [err404] * 50})
    asc_beta.distribute(fake, bundle_id="com.hutsonlabs.termhut", platform="ios", version="26.10.9",
                        build_number="261010.1449", group_name="public beta", notes=None, wait_seconds=90,
                        interval=30, sleep=clk.sleep, clock=clk, log=lambda *_: None)
    check("a 404 past the ceiling is pending", False, "no error raised")
except asc_beta.BetaPending:
    check("a 404 past the ceiling is pending, never submitted",
          "/v1/betaAppReviewSubmissions" not in paths(fake, "POST"))
try:
    run({**BASE, ("GET", "/v1/builds"): [build("VALID", False)],
         ("POST", "/v1/betaGroups/G1/relationships/builds"): [asc_beta.BetaError("HTTP 409", status=409)]})
    check("other HTTP errors are not retried", False, "no error raised")
except asc_beta.BetaPending:
    check("other HTTP errors are not retried", False, "pending")
except asc_beta.BetaError as e:
    check("other HTTP errors are not retried", "409" in str(e))

# 1h. the lookup: by marketing version and build number, both, always
fake, _ = run({**BASE, ("GET", "/v1/builds"): [build("VALID", False)]}, version="27.1",
              build_number="261216.54.3")
q = next(p for m, path, p, _ in fake.calls if path == "/v1/builds")
check("looks the build up by marketing version and build number",
      q.get("filter[preReleaseVersion.version]") == "27.1" and q.get("filter[version]") == "261216.54.3"
      and q.get("filter[preReleaseVersion.platform]") == "IOS", str(q))
for v, b in (("27.1", None), (None, "261216.54.3")):
    try:
        run({**BASE, ("GET", "/v1/builds"): [build("VALID", False)]}, version=v, build_number=b)
        check(f"refuses a lookup without both ({v}, {b})", False, "no error raised")
    except asc_beta.BetaError as e:
        check(f"refuses a lookup without both ({v}, {b})", "both" in str(e), str(e))

# 1i. --check: read-only, present or absent
fake = Fake({("GET", "/v1/apps"): [APP], ("GET", "/v1/builds"): [
    {"data": [{"type": "builds", "id": "B1", "attributes": {"version": "26.10.9", "processingState": "VALID"}}]}]})
found = asc_beta.check(fake, bundle_id="x", platform="ios", version="27.1", build_number="261216.54.3",
                       log=lambda *_: None)
check("--check finds a present build", found and found["id"] == "B1" and not paths(fake, "POST"))
fake = Fake({("GET", "/v1/apps"): [APP], ("GET", "/v1/builds"): [{"data": []}]})
check("--check reports an absent build",
      asc_beta.check(fake, bundle_id="x", platform="ios", version="27.1", build_number="261216.55.4",
                     log=lambda *_: None) is None)

# 2. group must be external
try:
    run({**BASE, ("GET", "/v1/builds"): [build("VALID", False)], ("GET", "/v1/betaGroups"): [group(internal=True)]})
    check("refuses an internal group", False, "no error raised")
except asc_beta.BetaError as e:
    check("refuses an internal group", "internal" in str(e), str(e))
try:
    run({**BASE, ("GET", "/v1/builds"): [build("VALID", False)], ("GET", "/v1/betaGroups"): [{"data": []}]})
    check("refuses a missing group", False, "no error raised")
except asc_beta.BetaError as e:
    check("refuses a missing group", "public beta" in str(e), str(e))

# 3. already in the group → no second add
fake, result = run({**BASE, ("GET", "/v1/builds"): [build("VALID", False)],
                    ("GET", "/v1/betaGroups/G1/relationships/builds"): [{"data": [{"type": "builds", "id": "B1"}]}]})
check("does not re-add a build already in the group",
      "/v1/betaGroups/G1/relationships/builds" not in paths(fake, "POST") and result["added"] is False)

# 4. already submitted → no second submission
fake, result = run({**BASE, ("GET", "/v1/builds"): [build("VALID", False)],
                    ("GET", "/v1/builds/B1/betaAppReviewSubmission"): [
                        {"data": {"id": "S0", "attributes": {"betaReviewState": "WAITING_FOR_REVIEW"}}}]})
check("does not resubmit a build already in review",
      "/v1/betaAppReviewSubmissions" not in paths(fake, "POST") and result["submitted"] is False)

# 5. notes → What to Test (create when no en-US localization, patch when there is one)
fake, _ = run({**BASE, ("GET", "/v1/builds"): [build("VALID", False)],
               ("GET", "/v1/builds/B1/betaBuildLocalizations"): [{"data": []}],
               ("POST", "/v1/betaBuildLocalizations"): [{}]}, notes="Try the server list.")
created = [b for m, p, _, b in fake.calls if m == "POST" and p == "/v1/betaBuildLocalizations"]
check("creates the en-US What to Test", created and created[0]["data"]["attributes"] == {
    "locale": "en-US", "whatsNew": "Try the server list."})
fake, _ = run({**BASE, ("GET", "/v1/builds"): [build("VALID", False)],
               ("GET", "/v1/builds/B1/betaBuildLocalizations"): [
                   {"data": [{"type": "betaBuildLocalizations", "id": "L1", "attributes": {"locale": "en-US"}}]}],
               ("PATCH", "/v1/betaBuildLocalizations/L1"): [{}]}, notes="Second pass.")
check("patches an existing en-US What to Test",
      ("PATCH", "/v1/betaBuildLocalizations/L1") in [(m, p) for m, p, _, _ in fake.calls])
fake, _ = run({**BASE, ("GET", "/v1/builds"): [build("VALID", False)]})
check("writes no What to Test without notes", not any("betaBuildLocalizations" in p for p in paths(fake, "GET") + paths(fake, "POST")))

# 6. export compliance
fake, _ = run({**BASE, ("GET", "/v1/builds"): [build("VALID", None)], ("PATCH", "/v1/builds/B1"): [{}]})
patched = [b for m, p, _, b in fake.calls if m == "PATCH" and p == "/v1/builds/B1"]
check("answers export compliance when App Store Connect has none",
      patched and patched[0]["data"]["attributes"] == {"usesNonExemptEncryption": False})
fake, _ = run({**BASE, ("GET", "/v1/builds"): [build("VALID", False)]})
check("leaves an answered export compliance alone", "/v1/builds/B1" not in [p for m, p, _, _ in fake.calls if m == "PATCH"])

# 7. --no-submit → added to the group, never submitted
fake, result = run({**BASE, ("GET", "/v1/builds"): [build("VALID", False)]}, submit=False)
check("--no-submit adds but does not submit",
      "/v1/betaAppReviewSubmissions" not in paths(fake, "POST") and result["added"] is True
      and result["submitted"] is False)

# 8. dry run mutates nothing
fake, result = run({**BASE, ("GET", "/v1/builds"): [build("VALID", None)],
                    ("GET", "/v1/builds/B1/betaBuildLocalizations"): [{"data": []}]}, dry_run=True, notes="x")
check("--dry-run makes no POST or PATCH", not paths(fake, "POST") and not paths(fake, "PATCH"),
      str([c[:2] for c in fake.calls]))

# 10. the marketing version
check("next_marketing selftest", asc_beta.selftest(out=lambda *_: None) == 0)
import datetime  # noqa: E402
DEC = datetime.datetime(2026, 12, 16, tzinfo=datetime.timezone.utc)
fake = Fake({("GET", "/v1/apps"): [APP], ("GET", "/v1/apps/APP1/appStoreVersions"): [{"data": []}],
             ("GET", "/v1/preReleaseVersions"): [{"data": []}]})
v = asc_beta.marketing(fake, bundle_id="x", platform="ios", now=DEC, log=lambda *_: None)
check("no App Store version yet: December 2026 is 27.1", v == "27.1", v)
q = next(p for m, path, p, _ in fake.calls if path == "/v1/apps/APP1/appStoreVersions")
check("asks for the platform's versions", q.get("filter[platform]") == "IOS", str(q))
check("doesn't ask for review submissions with nothing approved",
      "/v1/reviewSubmissions" not in paths(fake, "GET"))
fake = Fake({("GET", "/v1/apps"): [APP], ("GET", "/v1/apps/APP1/appStoreVersions"): [{"data": [
    {"id": "V1", "attributes": {"versionString": "27.1", "appVersionState": "READY_FOR_DISTRIBUTION"}}]}],
    ("GET", "/v1/preReleaseVersions"): [{"data": [{"attributes": {"version": "27.1"}}]}],
    ("GET", "/v1/reviewSubmissions"): [{"data": [{"id": "R1", "attributes": {"submittedDate": "2027-03-03T10:00:00Z"},
                                                   "relationships": {"appStoreVersionForReview": {"data": {"id": "V1"}}}}]}]})
v = asc_beta.marketing(fake, bundle_id="x", platform="ios", now=datetime.datetime(2027, 3, 20, tzinfo=datetime.timezone.utc),
                       log=lambda *_: None)
check("approved 27.1, submitted in March: 27.4", v == "27.4" and not paths(fake, "POST"), v)
fake = Fake({("GET", "/v1/apps"): [APP], ("GET", "/v1/apps/APP1/appStoreVersions"): [{"data": [
    {"id": "V1", "attributes": {"versionString": "27.1", "appVersionState": "NOT_APPLICABLE"}}]}]})
try:
    asc_beta.marketing(fake, bundle_id="x", platform="ios", now=DEC, log=lambda *_: None)
    check("an unknown state fails, not guessed", False, "no error raised")
except asc_beta.BetaError as e:
    check("an unknown state fails, not guessed", "NOT_APPLICABLE" in str(e), str(e))
for tf, want in ((["27.1", "26.12.15", "26.12"], "27.1"), (["26.12.15", "26.11.14"], "26.12")):
    fake = Fake({("GET", "/v1/apps"): [APP], ("GET", "/v1/apps/APP1/appStoreVersions"): [{"data": [
        {"id": "V1", "attributes": {"versionString": "26.12", "appVersionState": "PREPARE_FOR_SUBMISSION"}}]}],
        ("GET", "/v1/preReleaseVersions"): [{"data": [{"attributes": {"version": x}} for x in tf]}]})
    v = asc_beta.marketing(fake, bundle_id="x", platform="ios", now=DEC, log=lambda *_: None)
    check(f"26.12 left open, TestFlight has {tf[0]}: {want}", v == want, v)

print(f"\n{PASS}/{PASS + FAIL} passed")
sys.exit(1 if FAIL else 0)
