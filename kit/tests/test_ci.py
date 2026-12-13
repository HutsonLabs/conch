"""kit ci: GitHub Actions timings and findings, from fixtures (no network)."""
import importlib.util
import json
import os
import stat
import unittest

from kittest import KitCase, REPO

spec = importlib.util.spec_from_file_location("ci", REPO / "bin" / "ci.py")
ci = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ci)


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


class AnalyzeTest(unittest.TestCase):
    def test_chain_queue_disk_critical(self):
        r = ci.analyze([chained(1), chained(2)])["ci"]
        self.assertEqual(r["runs"], 2)
        self.assertAlmostEqual(r["wall"], 85 * 60)
        self.assertAlmostEqual(r["queue"], 20 * 60)
        kinds = {f["kind"]: f["text"] for f in r["findings"]}
        self.assertIn("e2e starts when rust ends (2 of 2 runs)", kinds["chain"])
        self.assertIn("Free disk space", kinds["disk"])
        self.assertIn("rust → e2e sets the wall time", kinds["critical"])
        self.assertIn("cargo test", kinds["critical"])
        self.assertNotIn("duplicate", kinds)
        self.assertEqual(r["jobs"][0]["name"], "e2e")  # slowest first

    def test_parallel_jobs_are_no_chain(self):
        data = [(run(1), [job("a", 0, 0, 10), job("b", 0, 0, 12)])]
        r = ci.analyze(data)["ci"]
        self.assertEqual([f["kind"] for f in r["findings"]], ["critical"])

    def test_duplicate_push_and_pull_request(self):
        data = [(run(1, "push", "abc"), [job("verify", 0, 0, 5)]),
                (run(2, "pull_request", "abc"), [job("verify", 0, 0, 5)])]
        f = ci.analyze(data)["ci"]["findings"]
        self.assertEqual(f[0]["kind"], "duplicate")
        self.assertIn("github.head_ref || github.ref_name", f[0]["text"])

    def test_job_waiting_for_a_runner(self):
        data = [(run(1), [job("verify", 0, 37, 50), job("shard", 0, 1, 20)])]
        texts = [f["text"] for f in ci.analyze(data)["ci"]["findings"] if f["kind"] == "queue"]
        self.assertTrue(any(x.startswith("verify: waited 37m00s") for x in texts), texts)

    def test_uneven_shards(self):
        data = [(run(1), [job("a11y (1/2)", 0, 0, 24), job("a11y (2/2)", 0, 0, 14)])]
        f = {x["kind"]: x["text"] for x in ci.analyze(data)["ci"]["findings"]}
        self.assertIn("a11y (1/2) 24m00s vs a11y (2/2) 14m00s", f["shards"])

    def test_skipped_and_unstarted_jobs_are_ignored(self):
        skipped = {"name": "deploy", "created_at": t(0), "started_at": None, "completed_at": None,
                   "conclusion": "skipped", "steps": []}
        never = dict(skipped, started_at="0001-01-01T00:00:00Z", conclusion=None)
        r = ci.analyze([(run(1), [job("a", 0, 0, 3), skipped, never])])["ci"]
        self.assertEqual([j["name"] for j in r["jobs"]], ["a"])

    def test_render(self):
        out = ci.render(ci.analyze([chained(1)]))
        self.assertIn("ci: 1 runs, wall 85m00s (median), of it 20m00s queued", out)
        self.assertIn("[chain]", out)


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
