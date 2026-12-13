#!/usr/bin/env python3
"""kit ci: where a repo's GitHub Actions time goes, and what usually fixes it.

    kit ci [--runs N] [--branch B] [--workflow NAME] [--repo OWNER/NAME] [--json]

Reads the last N completed runs through `gh api` (the repo of the current checkout unless
--repo), then prints, per workflow: the run's wall time and how much of it was queueing, each
job's median time and its median wait for a runner, the slowest steps, and findings:

  duplicate   a push and a pull_request run built the same commit (one concurrency group for
              both: `${{ github.workflow }}-${{ github.head_ref || github.ref_name }}`)
  queue       runs or jobs waited for a runner (a capped self-hosted pool, or a concurrency
              group that queues instead of cancelling)
  chain       a job started only when another finished (`needs:`): fine for an artifact, waste
              when the later job builds everything itself
  disk        a "free disk" step took over a minute (start the delete in the background)
  shards      a sharded job's shards differ by over 30%: the slowest one sets the time
  critical    the jobs that set the run's wall time, and the slowest step on that path

Needs `gh` (authenticated). Stdlib only, like kit.
"""
import argparse
import json
import re
import statistics
import subprocess
import sys
from collections import defaultdict
from datetime import datetime


def ts(s):
    """GitHub's timestamps; None for steps and jobs that never ran (null or year 1)."""
    if not s or s.startswith("0001"):
        return None
    return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()


def span(a, b):
    a, b = ts(a), ts(b)
    return b - a if a is not None and b is not None and b >= a else None


def fmt(sec):
    if sec is None:
        return "-"
    sec = int(round(sec))
    return f"{sec // 60}m{sec % 60:02d}s" if sec >= 60 else f"{sec}s"


def median(xs):
    xs = [x for x in xs if x is not None]
    return statistics.median(xs) if xs else None


def gh(path):
    r = subprocess.run(["gh", "api", path], capture_output=True, text=True)
    if r.returncode:
        sys.exit(f"kit ci: gh api {path} failed: {r.stderr.strip() or r.stdout.strip()}")
    return json.loads(r.stdout)


def fetch(repo, runs, branch=None, workflow=None):
    """[(run, [job, ...]), ...]: the newest completed runs and their jobs."""
    q = f"repos/{repo}/actions/runs?status=completed&per_page={min(100, runs * 3)}"
    if branch:
        q += f"&branch={branch}"
    found = [r for r in gh(q)["workflow_runs"] if not workflow or r["name"] == workflow][:runs]
    return [(r, gh(f"repos/{repo}/actions/runs/{r['id']}/jobs?per_page=100")["jobs"]) for r in found]


def analyze(data, chain_gap=30, queue_warn=300, disk_warn=60):
    """Per-workflow summary and findings from fetch()'s result. Pure, so tests feed it fixtures."""
    by_wf = defaultdict(list)
    for run, jobs in data:
        by_wf[run["name"]].append((run, jobs))
    out = {}
    for wf, runs in by_wf.items():
        walls, queues, findings = [], [], []
        job_time, job_wait, step_time = defaultdict(list), defaultdict(list), defaultdict(list)
        chains, critical = defaultdict(int), defaultdict(int)
        for run, jobs in runs:
            ran = [j for j in jobs if ts(j.get("started_at")) and ts(j.get("completed_at"))
                   and j.get("conclusion") != "skipped"]
            if not ran:
                continue
            first = min(ts(j["started_at"]) for j in ran)
            last = max(ts(j["completed_at"]) for j in ran)
            created = ts(run["created_at"])
            walls.append(last - created)
            queues.append(first - created)
            for j in ran:
                name = j["name"]
                job_time[name].append(span(j["started_at"], j["completed_at"]))
                job_wait[name].append(span(j.get("created_at"), j["started_at"]))
                for s in j.get("steps") or []:
                    step_time[(name, s["name"])].append(span(s.get("started_at"), s.get("completed_at")))
                # A job that started within chain_gap of another's end, well after the run began, waited for it.
                start = ts(j["started_at"])
                if start - first > 120:
                    for k in ran:
                        if k is not j and 0 <= start - ts(k["completed_at"]) <= chain_gap:
                            chains[(k["name"], name)] += 1
            critical[max(ran, key=lambda j: ts(j["completed_at"]))["name"]] += 1
        if not walls:
            continue
        jobs = sorted(((n, median(t), median(job_wait[n]), len(t)) for n, t in job_time.items()),
                      key=lambda x: -(x[1] or 0))
        steps = sorted(((j, s, median(t)) for (j, s), t in step_time.items() if median(t)),
                       key=lambda x: -x[2])

        # Findings, most expensive first.
        shas = defaultdict(set)
        for run, _ in runs:
            shas[run["head_sha"]].add(run["event"])
        dup = sum(1 for ev in shas.values() if {"push", "pull_request"} <= ev)
        if dup:
            findings.append({"kind": "duplicate", "text":
                             f"{dup} commit(s) ran both on push and on pull_request: one concurrency group for both, "
                             "group: ${{ github.workflow }}-${{ github.head_ref || github.ref_name }}"})
        if (median(queues) or 0) > queue_warn:
            findings.append({"kind": "queue", "text":
                             f"runs waited {fmt(median(queues))} (median) before their first job started: "
                             "a capped runner pool or a concurrency group that queues"})
        for n, _, wait, _ in jobs:
            if (wait or 0) > queue_warn and n not in {b for (_, b) in chains}:
                findings.append({"kind": "queue", "text": f"{n}: waited {fmt(wait)} (median) for a runner"})
        for (a, b), count in sorted(chains.items(), key=lambda x: -x[1]):
            if count * 2 >= len(walls):
                findings.append({"kind": "chain", "text":
                                 f"{b} starts when {a} ends ({count} of {len(walls)} runs): if it builds what it "
                                 f"runs itself, drop the needs and save {fmt(median(job_time[a]))}"})
        for j, s, t in steps:
            if "disk" in s.lower() and t > disk_warn:
                findings.append({"kind": "disk", "text":
                                 f"{j} › {s}: {fmt(t)}; start the delete in the background "
                                 "(sudo sh -c 'nohup rm -rf ... > /dev/null 2>&1 &')"})
        shards = defaultdict(list)
        for n, t, _, _ in jobs:
            m = re.search(r"\((\d+)/(\d+)\)", n)
            if m and t:
                shards[(re.sub(r"\s*\(\d+/\d+\)", "", n), m.group(2))].append((t, n))
        for (base, total), ts_ in shards.items():
            hi, lo = max(ts_), min(ts_)
            if len(ts_) > 1 and hi[0] > 1.3 * lo[0] and hi[0] - lo[0] > 120:
                findings.append({"kind": "shards", "text":
                                 f"{base}: shards are uneven, {hi[1]} {fmt(hi[0])} vs {lo[1]} {fmt(lo[0])}; "
                                 "split by duration, not by count, and the slowest shard sets the time"})
        # The job that ends last; when it only waits on another (needs:), the path runs through that one.
        crit = max(critical, key=critical.get)
        path = [crit]
        while True:
            ups = [(c, a) for (a, b), c in chains.items() if b == path[0] and a not in path]
            if not ups:
                break
            path.insert(0, max(ups)[1])
        slow = next((x for x in steps if x[0] in path), None)  # steps are sorted, slowest first
        findings.append({"kind": "critical", "text": f"{' → '.join(path)} sets the wall time in {critical[crit]} of "
                         f"{len(walls)} runs" + (f"; the slowest step on it is {slow[0]} › {slow[1]} ({fmt(slow[2])})"
                                                 if slow else "")})
        out[wf] = {
            "runs": len(walls), "wall": median(walls), "queue": median(queues),
            "jobs": [{"name": n, "median": t, "wait": w, "runs": c} for n, t, w, c in jobs],
            "steps": [{"job": j, "step": s, "median": t} for j, s, t in steps[:10]],
            "findings": findings,
        }
    return out


def render(report):
    lines = []
    for wf, r in report.items():
        lines.append(f"{wf}: {r['runs']} runs, wall {fmt(r['wall'])} (median), of it {fmt(r['queue'])} queued")
        lines.append(f"  {'job':<48} {'median':>8} {'waited':>8}")
        for j in r["jobs"]:
            lines.append(f"  {j['name'][:48]:<48} {fmt(j['median']):>8} {fmt(j['wait']):>8}")
        lines.append("  slowest steps:")
        for s in r["steps"]:
            lines.append(f"    {fmt(s['median']):>7}  {s['job'][:30]} › {s['step'][:70]}")
        lines.append("  findings:")
        for f in r["findings"]:
            lines.append(f"    [{f['kind']}] {f['text']}")
        lines.append("")
    return "\n".join(lines) or "no completed runs"


def main(argv):
    p = argparse.ArgumentParser(prog="kit ci", description=__doc__.split("\n\n")[0])
    p.add_argument("--runs", type=int, default=10)
    p.add_argument("--branch")
    p.add_argument("--workflow")
    p.add_argument("--repo", help="OWNER/NAME (default: this checkout's GitHub repo)")
    p.add_argument("--json", action="store_true")
    a = p.parse_args(argv)
    repo = a.repo
    if not repo:
        r = subprocess.run(["gh", "repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"],
                           capture_output=True, text=True)
        if r.returncode:
            sys.exit("kit ci: not a GitHub checkout (or gh is not signed in); pass --repo OWNER/NAME")
        repo = r.stdout.strip()
    report = analyze(fetch(repo, a.runs, a.branch, a.workflow))
    print(json.dumps(report, indent=1) if a.json else render(report))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
