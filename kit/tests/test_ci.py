"""kit ci: GitHub Actions timings and findings, from fixtures (no network). The analysis itself (chains,
queues, shards, duplicates) is hut-kit's own tests (ops/ci.rs)."""
import json
import os
import stat
import unittest

from kittest import KitCase


def t(minutes):
    """A timestamp `minutes` after 2026-11-12T01:00:00Z (negative minutes are earlier)."""
    s = int(3600 + minutes * 60)
    return f"2026-11-12T{s // 3600:02d}:{s // 60 % 60:02d}:{s % 60:02d}Z"


def job(name, created, start, end, steps=()):
    return {"name": name, "created_at": t(created), "started_at": t(start), "completed_at": t(end),
            "conclusion": "success",
            "steps": [{"name": n, "started_at": t(a), "completed_at": t(b)} for n, a, b in steps]}


def run(i, event="pull_request", sha=None, created=0, name="ci"):
    return {"id": i, "name": name, "event": event, "head_sha": sha or f"sha{i}", "created_at": t(created)}


def chained(i, **kw):
    """rust 0-30, e2e 30-65 after it (needs:), web 0-17; the run was created 20 minutes before."""
    return (run(i, created=-20, **kw), [
        job("rust", -20, 0, 30, [("Free disk space", 0, 2), ("cargo test", 5, 29)]),
        job("e2e", -20, 30.2, 65, [("build", 31, 42), ("dom", 42, 52)]),
        job("web", -20, 0, 17, [("test", 2, 16)]),
    ])


class CliTest(KitCase):
    def test_kit_ci_through_gh(self):
        bindir = self.tmp / "bin"
        bindir.mkdir()
        runs = {"workflow_runs": [chained(1)[0]]}
        jobs = {"jobs": chained(1)[1]}
        (self.tmp / "runs.json").write_text(json.dumps(runs))
        (self.tmp / "jobs.json").write_text(json.dumps(jobs))
        gh = bindir / "gh"
        gh.write_text(f"""#!/bin/sh
case "$2" in
  */jobs*) cat '{self.tmp}/jobs.json' ;;
  *) cat '{self.tmp}/runs.json' ;;
esac
""")
        gh.chmod(gh.stat().st_mode | stat.S_IEXEC)
        path = f"{bindir}{os.pathsep}{os.environ.get('PATH', '/usr/bin:/bin')}"
        r = self.kit("ci", "--repo", "o/r", "--json", check=True, env={"PATH": path})
        report = json.loads(r.stdout)
        self.assertEqual(report["ci"]["runs"], 1)
        self.assertTrue(any(f["kind"] == "chain" for f in report["ci"]["findings"]))


if __name__ == "__main__":
    unittest.main()
