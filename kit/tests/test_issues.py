"""kit issues land (packing a milestone) and the land-issues workflow's scheduling, run under node with a fake agent()."""
import importlib.util
import json
import shutil
import subprocess
import unittest

from kittest import REPO

spec = importlib.util.spec_from_file_location("issues", REPO / "bin" / "issues.py")
issues = importlib.util.module_from_spec(spec)
spec.loader.exec_module(issues)

WORKFLOW = REPO / "claude" / "workflows" / "land-issues.js"


def issue(n, title, body=""):
    return {"number": n, "title": title, "body": body, "state": "open"}


class PackTest(unittest.TestCase):
    def test_deps_from_heading_or_line(self):
        body = "Why.\n\n### Depends on\n- #12 (M01-002)\n- #13\n\n### Notes\nsee #99\n"
        self.assertEqual(issues.deps_of(body), [12, 13])
        self.assertEqual(issues.deps_of("**Depends on:** #4, #5\n\nlater #6"), [4, 5])
        self.assertEqual(issues.deps_of("no deps, mentions #7"), [])

    def test_keys_order_and_blocking(self):
        batch = [
            issue(10, "[M01-001] base"),
            issue(11, "[M01-002] on base", "### Depends on\n- #10\n- #3\n"),  # #3 closed: fine
            issue(12, "plain title", "Depends on: #11"),
            issue(13, "[M01-004] blocked", "### Depends on\n- #4\n"),  # #4 open outside the batch
            issue(14, "[M01-005] on blocked", "### Depends on\n- #13\n"),
            issue(15, "[M01-006] cycle a", "Depends on: #16"),
            issue(16, "[M01-007] cycle b", "Depends on: #15"),
        ]
        ready, blocked = issues.plan(batch, {3: "closed", 4: "open"}.get)
        self.assertEqual(issues.pack(ready), "M01-001|10|\nM01-002|11|M01-001\n#12|12|M01-002")
        self.assertEqual([r["wave"] for r in ready], [0, 1, 2])
        why = {i["number"]: w for i, w in blocked}
        self.assertEqual(sorted(why), [13, 14, 15, 16])
        self.assertIn("#4 (outside the batch", why[13])
        self.assertIn("(blocked)", why[14])
        self.assertIn("(a cycle)", why[15])

    def test_skip_labels_leave_issues_out_and_dry_run_says_why(self):
        import contextlib, io
        from unittest import mock
        human = {"name": "deferred:human", "id": 1}
        batch = [issue(20, "[M04-001] agent work"),
                 dict(issue(21, "[M04-002] needs a person"), labels=[human]),
                 dict(issue(22, "[M04-003] waits on the person", "Depends on: #21"), labels=[]),
                 dict(issue(23, "[M04-004] custom skip"), labels=[{"name": "blocked:legal"}])]
        self.assertEqual(issues.skip_label(batch[1], ["deferred:human"]), "deferred:human")
        self.assertIsNone(issues.skip_label(batch[0], ["deferred:human"]))

        def run(land):
            out = io.StringIO()
            with mock.patch.object(issues, "spaces", lambda *a: batch if a[0] == "issues" else {"state": "open"}), \
                    mock.patch.object(issues, "land_config", lambda top: land), contextlib.redirect_stdout(out):
                self.assertEqual(issues.main(["land", "--milestone", "M04", "--dry-run"]), 0)
            return out.getvalue()

        text = run({})  # default: deferred:human only
        self.assertIn("skipped #21 M04-002: labelled deferred:human", text)
        self.assertIn("blocked #22 M04-003: waits on #21", text)
        packed = json.loads(text.split("not written):\n")[1])["packed"]
        self.assertEqual(packed, "M04-001|20|\nM04-004|23|")
        text = run({"skip_labels": ["blocked:legal"]})
        self.assertIn("skipped #23 M04-004: labelled blocked:legal", text)
        self.assertNotIn("skipped #21", text)


HARNESS = r"""
const fs = require('fs')
const [file, json] = process.argv.slice(-2)
const [src, scenario] = [fs.readFileSync(file, "utf8"), JSON.parse(json)]
const calls = []
const logs = []
globalThis.args = scenario.args
globalThis.log = m => logs.push(m)
// scenario.replies[key] = list of replies, one per attempt: {result} | {die: msg} | {delay}
globalThis.agent = (prompt, opts) => {
  const key = opts.label.split(' ')[0]
  const n = calls.filter(c => c.key === key).length
  calls.push({ key, label: opts.label, prompt })
  const r = (scenario.replies[key] || [])[n] || { result: null }
  return new Promise((res, rej) => setTimeout(() => r.die ? rej(new Error(r.die)) : res(r.result), r.delay || 1))
}
const body = src.replace(/^export const meta/m, 'const meta')
const run = new Function(`return (async () => {\n${body}\n})()`)
run().then(out => console.log(JSON.stringify({ out, calls, logs })), e => { console.error(e); process.exit(1) })
"""

LAND = lambda sha, **deferred: {"status": "landed", "land": {"sha": sha, "closed": True, "deferred_counts": deferred}}


@unittest.skipUnless(shutil.which("node"), "node not installed")
class WorkflowTest(unittest.TestCase):
    def run_wf(self, packed, replies, **args):
        scenario = {"args": {"packed": packed, **args}, "replies": replies}
        out = subprocess.run(["node", "-e", HARNESS, "--", str(WORKFLOW), json.dumps(scenario)],
                             capture_output=True, text=True)
        self.assertEqual(out.returncode, 0, out.stderr)
        return json.loads(out.stdout)

    def test_a_dead_agent_halts_without_retry(self):
        r = self.run_wf("A|1|\nB|2|A\nC|3|", {"A": [{"die": "usage limit"}], "C": [{"result": LAND("c1"), "delay": 5}]})
        self.assertEqual([c["key"] for c in r["calls"]].count("A"), 1)
        self.assertTrue(r["out"]["halted"].startswith("A:"))
        self.assertEqual(r["out"]["unstarted"], ["B"])
        self.assertEqual({x["key"]: x["status"] for x in r["out"]["results"]}, {"A": "died", "C": "landed"})

    def test_partial_resumes_from_its_branch_and_deferrals_make_landed_partial(self):
        r = self.run_wf("A|1|", {"A": [{"result": {"status": "partial", "branch": "worktree-a"}},
                                       {"result": LAND("a2", human=1)}]})
        self.assertNotIn("git reset --hard", r["calls"][0]["prompt"])
        self.assertIn("git reset --hard worktree-a", r["calls"][1]["prompt"])
        self.assertEqual(r["out"]["results"], [{"key": "A", "num": 1, "status": "landed_partial", "sha": "a2",
                                                "deferred": {"human": 1}, "notes": ""}])
        self.assertEqual(r["out"]["resume"], {})

    def test_status_comes_from_kit_land_not_the_agent(self):
        claim = {"status": "landed", "notes": "trust me"}  # no kit land JSON
        r = self.run_wf("A|1|\nB|2|A", {"A": [{"result": claim}, {"result": claim}]})
        self.assertIn("previous attempt failed: trust me", r["calls"][1]["prompt"])
        self.assertEqual([x["status"] for x in r["out"]["results"]], ["failed", "skipped"])

    def test_max_land_extra_rules_and_concurrency(self):
        packed = "\n".join(f"K{n}|{n}|" for n in range(6))
        r = self.run_wf(packed, {f"K{n}": [{"result": LAND(f"s{n}")}] for n in range(6)},
                        maxLand=2, extraRules="Use slot dirs.")
        self.assertEqual(len(r["calls"]), 2)
        self.assertIn("Repo rules:\nUse slot dirs.", r["calls"][0]["prompt"])
        self.assertIn("kit land 0 --summary", r["calls"][0]["prompt"])
        r = self.run_wf(packed, {f"K{n}": [{"result": LAND(f"s{n}"), "delay": 3}] for n in range(6)})
        self.assertEqual(r["out"]["landed"], 6)
        slots = [c["prompt"].split("slot is ")[1][0] for c in r["calls"]]
        self.assertEqual(sorted(set(slots)), ["0", "1", "2", "3"])  # 4 at a time


if __name__ == "__main__":
    unittest.main()
