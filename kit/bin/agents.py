#!/usr/bin/env python3
"""kit agents audit: where a repo's Claude Code agents spend their time, from the transcripts.

  kit agents audit [REPO] [--session ID] [--since DATE] [--until DATE] [--json]

Reads ~/.claude/projects/<REPO path, every non-alphanumeric char as '-'>/**/*.jsonl (plus the
dirs of sessions started in REPO/.worktrees/* or .claude/worktrees/*), main sessions and their
subagent transcripts (<session>/subagents/**/agent-*.jsonl). Reports agents, wall hours, median
tool calls per agent, Bash count and time by category, reruns of each check per agent, guard
refusals ("Refusing to run"), merge conflicts and their files, polling hours, agents that died on
an API error, and the share of agents with no final result.

It exists to measure a process change before and after, so the categories below are stable: a
change to CATEGORIES (or to what counts as a check, a poll or a final result) bumps
CATEGORIES_VERSION, which every --json report carries.

DATE is YYYY-MM-DD or an ISO timestamp (UTC); a transcript counts when it starts in the range.
"""
import json
import os
import re
import statistics
import sys
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

CATEGORIES_VERSION = 1

# (name, regex), first match wins, applied after leading `export X=..;`, `cd ..;` and `X=y ` are
# stripped. Keep names stable: reports from different dates are compared by name.
CATEGORIES = [
    ("scripts/gate", r"(^|/)scripts/gate\b"),
    ("scripts/context", r"(^|/)scripts/context\b"),
    ("scripts/check", r"(^|/)scripts/check(\.sh)?\b"),
    ("slot-fresh", r"slot-fresh"),
    ("kit land", r"\bkit land\b"),
    ("kit merge", r"\bkit merge\b"),
    ("spaces close", r"\bkit spaces issue close"),
    ("spaces show", r"\bkit spaces issue show"),
    ("spaces other", r"\bkit spaces\b"),
    ("kit other", r"^kit\b"),
    ("clippy", r"cargo (\+\S+ )?clippy"),
    ("fmt", r"cargo (\+\S+ )?fmt"),
    ("nextest", r"cargo (\+\S+ )?nextest"),
    ("cargo test --doc", r"cargo (\+\S+ )?test .*--doc"),
    ("cargo test", r"cargo (\+\S+ )?test"),
    ("cargo build", r"cargo (\+\S+ )?build"),
    ("cargo check", r"cargo (\+\S+ )?check"),
    ("cargo tree", r"cargo (\+\S+ )?tree"),
    ("cargo metadata", r"cargo (\+\S+ )?metadata"),
    ("xtask", r"cargo (\+\S+ )?(xtask|run -p xtask)"),
    ("cargo fuzz", r"cargo (\+\S+ )?fuzz"),
    ("cargo miri", r"miri"),
    ("cargo run", r"cargo (\+\S+ )?run"),
    ("cargo bench", r"cargo (\+\S+ )?bench"),
    ("install", r"cargo install|brew install|pip3? install|(npm|pnpm|bun) (i|install|add)\b"),
    ("cargo other", r"^cargo\b"),
    ("js test", r"^(npx |bunx )?(bun|npm|pnpm|yarn) (run )?test|^(npx |bunx )?(vitest|jest|playwright)\b"),
    ("js build", r"^(bun|npm|pnpm|yarn) (run )?(build|lint|typecheck|check)|^(npx |bunx )?(tsc|eslint)\b"),
    ("swift", r"^(swift|xcodebuild|xcrun)\b"),
    ("go", r"^go (test|build|vet|run)\b"),
    ("pytest", r"pytest|python3? -m unittest"),
    ("git log/show/diff", r"^git (log|show|diff|status|branch|rev-parse)"),
    ("git commit", r"^git (add|commit)"),
    ("git rebase", r"^git (rebase|merge|stash|checkout|switch|reset|cherry)"),
    ("git other", r"^git\b"),
    ("sleep/wait", r"^(sleep|wait|until|while)\b|\bsleep \d"),
    ("grep/rg", r"^(grep|rg|ag) "),
    ("find/ls", r"^(find|ls|tree|fd) "),
    ("cat/sed/head", r"^(cat|sed|head|tail|wc|awk) "),
    ("python", r"^python"),
    ("jq", r"\bjq\b"),
    ("du/df", r"^(du|df) "),
    ("kill/ps", r"(pkill|kill |ps |pgrep)"),
    ("rustup", r"rustup"),
]
_COMPILED = [(n, re.compile(p)) for n, p in CATEGORIES]
# Categories that are a pass/fail check: running one again in the same agent is a rerun.
CHECKS = {"scripts/gate", "scripts/check", "clippy", "fmt", "nextest", "cargo test --doc", "cargo test",
          "cargo build", "cargo check", "xtask", "js test", "js build", "swift", "go", "pytest"}
REFUSAL = "Refusing to run"  # in an error result: Claude Code's worktree isolation or a hook denied it
CONFLICT = re.compile(r"CONFLICT \([^)]*\): (?:Merge conflict in |.*?: )?(\S+)")
# A wait that only polls: a sleep, or a loop around one, or a blocking watch tool.
POLL_TOOLS = {"Monitor", "ScheduleWakeup"}


def category(cmd):
    c = (cmd or "").strip()
    c = re.sub(r"^(export [^;&]+(;|&&)\s*)+", "", c)
    c = re.sub(r"^(cd [^;&]+(;|&&)\s*)", "", c)
    c = re.sub(r"^([A-Z_][A-Z0-9_]*=\S+\s+)+", "", c)
    for name, rx in _COMPILED:
        if rx.search(c):
            return name
    first = c.split()[0] if c.split() else ""
    return "other:" + os.path.basename(first) if first else "other"


def is_poll(cmd):
    c = cmd or ""
    return bool(re.match(r"\s*sleep\b", c) or re.search(r"\b(while|until)\b[^\n]*\bsleep\b", c))


def project_dir_name(path):
    return re.sub(r"[^A-Za-z0-9]", "-", str(path))


def ts(s):
    try:
        return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()
    except (AttributeError, ValueError):
        return None


def parse_date(s):
    d = datetime.fromisoformat(s.replace("Z", "+00:00"))
    return (d if d.tzinfo else d.replace(tzinfo=timezone.utc)).timestamp()


def result_text(c):
    if isinstance(c, list):
        return " ".join(x.get("text", "") for x in c if isinstance(x, dict))
    return str(c or "")


def mine(path):
    """One transcript: its tool calls (with duration and output facts), span and final result."""
    uses, calls, t0, t1 = {}, [], None, None
    final, last_asst, died = None, None, None
    try:
        lines = open(path, encoding="utf-8", errors="replace")
    except OSError:
        return None
    with lines:
        for line in lines:
            try:
                r = json.loads(line)
            except ValueError:
                continue
            if not isinstance(r, dict):
                continue
            t = ts(r.get("timestamp"))
            if t is not None:
                t0 = t if t0 is None else min(t0, t)
                t1 = t if t1 is None else max(t1, t)
            m = r.get("message") if isinstance(r.get("message"), dict) else {}
            if r.get("type") == "assistant":
                last_asst = r
                if r.get("isApiErrorMessage") or r.get("apiError"):
                    died = r.get("apiError") or "api_error"
                else:
                    died = None
            content = m.get("content")
            if not isinstance(content, list):
                continue
            for b in content:
                if not isinstance(b, dict):
                    continue
                if b.get("type") == "tool_use":
                    d = {"tool": b.get("name"), "input": b.get("input") or {}, "t": t, "dt": 0.0,
                         "err": False, "out": ""}
                    uses[b.get("id")] = d
                    calls.append(d)
                    if b.get("name") == "StructuredOutput":
                        final = b.get("input") or {}
                elif b.get("type") == "tool_result" and b.get("tool_use_id") in uses:
                    d = uses[b["tool_use_id"]]
                    d["dt"] = (t - d["t"]) if (t and d["t"]) else 0.0
                    d["err"] = bool(b.get("is_error"))
                    d["out"] = result_text(b.get("content"))
    if final is None and last_asst and not died:
        msg = last_asst.get("message") or {}
        if msg.get("stop_reason") == "end_turn" and any(
                isinstance(b, dict) and b.get("type") == "text" for b in msg.get("content") or []):
            final = {"text": True}
    return {"file": str(path), "start": t0, "end": t1, "calls": calls, "final": final, "died": died}


def transcripts(projects, repo, session=None):
    """(kind, session id, path) for every transcript of repo: 'session' or 'agent' (a subagent)."""
    enc = project_dir_name(repo)
    dirs = [d for d in sorted(Path(projects).glob("*")) if d.is_dir() and (
        d.name == enc or d.name.startswith(enc + "--worktrees-") or d.name.startswith(enc + "--claude-worktrees-"))]
    out = []
    for d in dirs:
        for f in sorted(d.rglob("*.jsonl")):
            rel = f.relative_to(d).parts
            sid = rel[0][:-6] if len(rel) == 1 else rel[0]
            if session and not sid.startswith(session):
                continue
            out.append(("session" if len(rel) == 1 else "agent", sid, f))
    return out


def audit(projects, repo, session=None, since=None, until=None):
    units = []
    for kind, sid, f in transcripts(projects, repo, session):
        u = mine(f)
        if not u or u["start"] is None:
            continue
        if since is not None and u["start"] < since:
            continue
        if until is not None and u["start"] >= until:
            continue
        u.update(kind=kind, session=sid)
        units.append(u)
    agents = [u for u in units if u["kind"] == "agent"] or units  # a repo without subagents: its sessions
    bash_n, bash_s, bash_err = Counter(), Counter(), Counter()
    refusals, refusal_cats = 0, Counter()
    conflict_events, conflict_files = 0, Counter()
    poll_s = 0.0
    reruns = defaultdict(list)  # check -> reruns per agent that ran it
    agent_ids = {id(u) for u in agents}
    for u in units:
        per_check = Counter()
        for c in u["calls"]:
            out = c["out"]
            if c["tool"] in POLL_TOOLS:
                poll_s += c["dt"]
            refused = c["err"] and REFUSAL in out  # a denial, not output that quotes one
            if c["tool"] != "Bash":
                if refused:
                    refusals += 1
                    refusal_cats["(" + str(c["tool"]) + ")"] += 1
                continue
            cmd = c["input"].get("command", "") if isinstance(c["input"], dict) else ""
            k = category(cmd)
            bash_n[k] += 1
            bash_s[k] += c["dt"]
            bash_err[k] += c["err"]
            if is_poll(cmd):
                poll_s += c["dt"]
            if refused:
                refusals += 1
                refusal_cats[k] += 1
            files = CONFLICT.findall(out)
            if files:
                conflict_events += 1
                conflict_files.update(set(files))
            if k in CHECKS:
                per_check[k] += 1
        if id(u) in agent_ids:
            for k, n in per_check.items():
                reruns[k].append(n - 1)
    durs = [(u["end"] - u["start"]) for u in agents]
    ncalls = [len(u["calls"]) for u in agents]
    no_final = sum(1 for u in agents if u["final"] is None)
    starts = [u["start"] for u in units]
    ends = [u["end"] for u in units]
    iso = lambda t: datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ") if t else None
    return {
        "categories_version": CATEGORIES_VERSION,
        "repo": str(repo),
        "session": session,
        "range": {"first": iso(min(starts)) if starts else None, "last": iso(max(ends)) if ends else None},
        "sessions": sum(1 for u in units if u["kind"] == "session"),
        "agents": len(agents),
        "agent_wall_hours": round(sum(durs) / 3600, 2),
        "median_agent_minutes": round(statistics.median(durs) / 60, 1) if durs else 0,
        "median_calls_per_agent": statistics.median(ncalls) if ncalls else 0,
        "tool_calls": sum(len(u["calls"]) for u in units),
        "bash": {k: {"count": bash_n[k], "hours": round(bash_s[k] / 3600, 2), "errors": bash_err[k]}
                 for k in sorted(bash_n, key=lambda k: (-bash_s[k], -bash_n[k], k))},
        "check_reruns": {k: {"agents": len(v), "reruns": sum(v), "per_agent": round(sum(v) / len(v), 2)}
                         for k, v in sorted(reruns.items(), key=lambda kv: -sum(kv[1]))},
        "guard_refusals": {"count": refusals, "by_category": dict(refusal_cats.most_common())},
        "merge_conflicts": {"count": conflict_events, "files": dict(conflict_files.most_common())},
        "polling_hours": round(poll_s / 3600, 2),
        "died": sum(1 for u in agents if u["died"]),
        "no_final_result": {"count": no_final, "share": round(no_final / len(agents), 3) if agents else 0},
    }


def render(r, top=20):
    lines = [f"kit agents audit  {r['repo']}" + (f"  session {r['session']}" if r["session"] else "")
             + f"  (categories v{r['categories_version']})",
             f"range {r['range']['first']} .. {r['range']['last']}",
             f"sessions {r['sessions']}  agents {r['agents']}  agent wall {r['agent_wall_hours']}h  "
             f"median {r['median_agent_minutes']} min / {r['median_calls_per_agent']} calls per agent",
             f"no final result {r['no_final_result']['count']} ({r['no_final_result']['share']:.0%})  "
             f"died {r['died']}  polling {r['polling_hours']}h  guard refusals {r['guard_refusals']['count']}  "
             f"merge conflicts {r['merge_conflicts']['count']}", "",
             f"{'bash category':24}{'count':>7}{'hours':>8}{'errors':>8}"]
    for k, v in list(r["bash"].items())[:top]:
        lines.append(f"{k[:23]:24}{v['count']:>7}{v['hours']:>8.2f}{v['errors']:>8}")
    if len(r["bash"]) > top:
        rest = list(r["bash"].values())[top:]
        lines.append(f"{'(' + str(len(rest)) + ' more)':24}{sum(v['count'] for v in rest):>7}"
                     f"{sum(v['hours'] for v in rest):>8.2f}{sum(v['errors'] for v in rest):>8}")
    if r["check_reruns"]:
        lines += ["", f"{'check reruns':24}{'agents':>7}{'reruns':>8}{'/agent':>8}"]
        for k, v in r["check_reruns"].items():
            lines.append(f"{k[:23]:24}{v['agents']:>7}{v['reruns']:>8}{v['per_agent']:>8.2f}")
    if r["guard_refusals"]["by_category"]:
        lines += ["", "guard refusals: " + ", ".join(f"{k} {v}" for k, v in r["guard_refusals"]["by_category"].items())]
    if r["merge_conflicts"]["files"]:
        files = list(r["merge_conflicts"]["files"].items())
        lines += ["", "conflicted files: " + ", ".join(f"{k} {v}" for k, v in files[:10])
                  + (f", +{len(files) - 10} more" if len(files) > 10 else "")]
    return "\n".join(lines)


def repo_root(arg):
    """REPO as given, else the main checkout of the cwd's repo (worktree sessions are found from it)."""
    import subprocess
    p = Path(arg or os.getcwd()).expanduser().resolve()
    try:
        common = subprocess.run(["git", "-C", str(p), "rev-parse", "--path-format=absolute", "--git-common-dir"],
                                capture_output=True, text=True, check=True).stdout.strip()
        return Path(common).parent if common.endswith("/.git") else p
    except (subprocess.CalledProcessError, FileNotFoundError):
        return p


def main(argv):
    if not argv or argv[0] in ("-h", "--help") or argv[0] != "audit":
        print(__doc__)
        return 0 if not argv or argv[0] in ("-h", "--help") else 2
    rest, opts, pos = argv[1:], {}, []
    i = 0
    while i < len(rest):
        a = rest[i]
        if a in ("--session", "--since", "--until", "--projects"):
            if i + 1 >= len(rest):
                print(f"kit agents audit: {a} needs a value", file=sys.stderr)
                return 2
            opts[a[2:]] = rest[i + 1]
            i += 2
            continue
        if a == "--json":
            opts["json"] = True
        elif a.startswith("-"):
            print(f"kit agents audit: unknown option {a}", file=sys.stderr)
            return 2
        else:
            pos.append(a)
        i += 1
    try:
        since = parse_date(opts["since"]) if "since" in opts else None
        until = parse_date(opts["until"]) if "until" in opts else None
    except ValueError as e:
        print(f"kit agents audit: bad date: {e}", file=sys.stderr)
        return 2
    projects = Path(opts.get("projects") or os.environ.get("KIT_CLAUDE_PROJECTS")
                    or Path.home() / ".claude" / "projects")
    repo = repo_root(pos[0] if pos else None)
    r = audit(projects, repo, opts.get("session"), since, until)
    if not r["agents"]:
        print(f"kit agents audit: no transcripts for {repo} under {projects}/{project_dir_name(repo)}",
              file=sys.stderr)
    print(json.dumps(r, indent=1) if opts.get("json") else render(r))
    return 0


if __name__ == "__main__":
    args = sys.argv[1:]
    if args and args[0] == "agents":  # kit passes its command name first
        args = args[1:]
    sys.exit(main(args))
