#!/usr/bin/env python3
"""kit issues land: pack a milestone's open issues for the land-issues workflow.

  kit issues land --milestone M [--max-land N] [--json] [--dry-run]

Reads `kit spaces issues --milestone M --json`, takes each issue's key from a leading "[KEY]" in
its title (else "#N") and its dependencies from the "#N" references under a "Depends on" heading
(or a "Depends on: ..." line) in its body. A dependency inside the batch orders the launches; one
outside it must be closed, else the issue (and whatever depends on it) is left out as blocked.
Issues carrying a label in `skip_labels` under [land] in .devkit.toml (default ["deferred:human"])
need a person, not an agent: they are left out and listed as skipped, with the label.

Prints the workflow's args ({"packed": "key|number|dep,dep" lines, plus maxLand and extraRules,
the latter from `rules` under [land] in .devkit.toml}) and how to start the workflow, which
`kit install` links into ~/.claude/workflows/land-issues.js: in Claude Code, from the repo,
"/land-issues with the args in <file>". The args are written to
<git-common-dir>/devkit/land-issues/<M>.json; --dry-run writes nothing and shows the launch
waves; --json prints only the args.
"""
import json
import os
import re
import subprocess
import sys
import tomllib
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent
KEY = re.compile(r"^\s*\[([^\]\s]+)\]")
REF = re.compile(r"(?<![\w/])#(\d+)\b")
HEADING = re.compile(r"^\s*(#{1,6}\s+|\*\*)?\s*depends on\b\s*(\*\*)?\s*:?\s*(.*)$", re.I)
NEXT_SECTION = re.compile(r"^\s*(#{1,6}\s+\S|\*\*[^*]+\*\*\s*$)")


def spaces(*args):
    out = subprocess.run([sys.executable, str(HERE / "spaces.py"), "spaces", *args, "--json"],
                         capture_output=True, text=True)
    if out.returncode:
        raise SystemExit(out.stderr.strip() or f"kit spaces {' '.join(args)} failed")
    return json.loads(out.stdout)


def key_of(issue):
    m = KEY.match(issue.get("title") or "")
    return m.group(1) if m else f"#{issue['number']}"


def deps_of(body):
    """Issue numbers under the body's "Depends on" heading, or on a "Depends on: ..." line."""
    nums, inside = [], False
    for line in (body or "").splitlines():
        h = HEADING.match(line)
        if h:
            same_line = REF.findall(h.group(3))
            nums += same_line
            inside = not same_line  # "Depends on: #4, #5" is the whole list; a heading has it below
            continue
        if inside and NEXT_SECTION.match(line):
            inside = False
        if inside:
            nums += REF.findall(line)
    return sorted({int(n) for n in nums})


def skip_label(issue, skip_labels):
    """The first of the issue's labels that keeps it out of the batch, else None."""
    names = [l.get("name") if isinstance(l, dict) else l for l in issue.get("labels") or []]
    return next((n for n in names if n in skip_labels), None)


def plan(issues, state_of):
    """(ready, blocked): ready = [{key, num, deps: [keys]}] in launch order; blocked = [(issue, why)].

    state_of(n) gives 'open'/'closed' for an issue outside the batch."""
    by_num = {i["number"]: i for i in issues}
    deps = {i["number"]: [d for d in deps_of(i.get("body")) if d != i["number"]] for i in issues}
    outside = sorted({d for ds in deps.values() for d in ds if d not in by_num})
    states = dict(zip(outside, map(state_of, outside))) if outside else {}
    blocked = {}
    for n, ds in deps.items():
        open_out = [d for d in ds if d not in by_num and states.get(d) != "closed"]
        if open_out:
            blocked[n] = "waits on " + ", ".join(f"#{d}" for d in open_out) + " (outside the batch, not closed)"
    # topological waves; whatever never becomes ready (a blocked dep, a cycle) is blocked
    ready, placed, waves = [], set(), []
    pending = [n for n in sorted(by_num) if n not in blocked]
    while pending:
        wave = [n for n in pending if all(d in placed or d not in by_num for d in deps[n])]
        if not wave:
            break
        waves.append(wave)
        placed.update(wave)
        pending = [n for n in pending if n not in placed]
    for n in pending:
        bad = [d for d in deps[n] if d in by_num and d not in placed]
        blocked[n] = "waits on " + ", ".join(f"#{d}" for d in bad) + (
            " (blocked)" if any(d in blocked for d in bad) else " (a cycle)")
    for w, wave in enumerate(waves):
        for n in wave:
            ready.append({"key": key_of(by_num[n]), "num": n, "wave": w,
                          "deps": [key_of(by_num[d]) for d in deps[n] if d in by_num]})
    return ready, [(by_num[n], why) for n, why in sorted(blocked.items())]


def pack(ready):
    return "\n".join(f"{r['key']}|{r['num']}|{','.join(r['deps'])}" for r in ready)


def git(*args, cwd=None):
    return subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True).stdout.strip()


def land_config(top):
    """The [land] table of the repo's .devkit.toml (worktree first, then the main checkout)."""
    for base in (top, Path(git("rev-parse", "--path-format=absolute", "--git-common-dir", cwd=top)).parent):
        f = Path(base) / ".devkit.toml"
        if f.is_file():
            try:
                return tomllib.loads(f.read_text()).get("land") or {}
            except tomllib.TOMLDecodeError:
                return {}
    return {}


def main(argv):
    if not argv or argv[0] in ("-h", "--help") or argv[0] != "land":
        print(__doc__)
        return 0 if not argv or argv[0] in ("-h", "--help") else 2
    rest, milestone, max_land = argv[1:], None, None
    try:
        if "--milestone" in rest:
            milestone = rest[rest.index("--milestone") + 1]
        if "--max-land" in rest:
            max_land = int(rest[rest.index("--max-land") + 1])
    except (IndexError, ValueError):
        print("kit issues land: --milestone M and --max-land N take a value", file=sys.stderr)
        return 2
    if not milestone:
        print("kit issues land: --milestone M is required", file=sys.stderr)
        return 2
    top = git("rev-parse", "--show-toplevel") or os.getcwd()
    land = land_config(top)
    skip_labels = land.get("skip_labels", ["deferred:human"])
    issues, skipped = [], []
    for i in spaces("issues", "--milestone", milestone):
        if i.get("pull_request"):
            continue
        label = skip_label(i, skip_labels)
        (skipped.append((i, label)) if label else issues.append(i))
    with ThreadPoolExecutor(8) as pool:
        cache = {i["number"]: pool.submit(lambda: "open") for i, _ in skipped}  # open, not in the batch

        def state_of(n):
            if n not in cache:
                cache[n] = pool.submit(lambda: spaces("issue", "show", str(n)).get("state"))
            return cache[n].result()
        ready, blocked = plan(issues, state_of)
    args = {"packed": pack(ready)}
    if max_land:
        args["maxLand"] = max_land
    rules = land.get("rules")
    if rules:
        args["extraRules"] = rules.strip()
    if "--json" in rest:
        print(json.dumps(args))
        return 0
    print(f"milestone {milestone}: {len(issues) + len(skipped)} open, {len(ready)} to land, "
          f"{len(blocked)} blocked, {len(skipped)} skipped")
    for i, label in skipped:
        print(f"  skipped #{i['number']} {key_of(i)}: labelled {label}, needs a person")
    for i, why in blocked:
        print(f"  blocked #{i['number']} {key_of(i)}: {why}")
    if "--dry-run" in rest:
        waves = {}
        for r in ready:
            waves.setdefault(r["wave"], []).append(r["key"])
        for w, keys in waves.items():
            print(f"  wave {w + 1}: {' '.join(keys)}")
        print("\nargs (dry run, not written):\n" + json.dumps(args))
        return 0
    if not ready:
        return 1
    common = Path(git("rev-parse", "--path-format=absolute", "--git-common-dir", cwd=top))
    out = common / "devkit" / "land-issues" / f"{re.sub(r'[^A-Za-z0-9._-]', '_', milestone)}.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(args, indent=1) + "\n")
    print(f"\nargs: {out}\n{json.dumps(args)}\n")
    print(f"Start it in Claude Code, in {top}:\n  /land-issues with the args in {out}\n"
          "It halts when an agent dies (usage limit, API error); rerun this command later and pass its\n"
          "`resume` map as args.resume to continue partial branches.")
    return 0


if __name__ == "__main__":
    args = sys.argv[1:]
    if args and args[0] == "issues":  # kit passes its command name first
        args = args[1:]
    sys.exit(main(args))
