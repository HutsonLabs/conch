"""The land-issues workflow's scheduling, run under node with a fake agent(). `kit issues land` (packing a
milestone: dependencies, waves, skip labels, the dry-run text) is hut-kit's own tests (ops/issues.rs)."""
import json
import shutil
import subprocess
import unittest

from kittest import REPO

WORKFLOW = REPO / "claude" / "workflows" / "land-issues.js"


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
