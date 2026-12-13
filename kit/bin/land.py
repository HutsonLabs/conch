#!/usr/bin/env python3
"""kit land and kit merge-driver: close an issue the same way every time; merge what merges itself.

    kit land N --summary TEXT [--deferred FILE.json|-] [--no-gate] [-m MSG] [--repo O/R] [--host H]
    kit merge-driver install                       register kit-union-sorted and kit-regen in global git config
    kit merge-driver union-sorted|regen O A B P    what git runs (%O %A %B %P) for a path whose
                                                   .gitattributes says merge=kit-union-sorted|kit-regen
    kit merge-driver jj-union-sorted|jj-regen BASE LEFT RIGHT OUTPUT PATH
                                                   the same, as jj merge tools (kit install defines them)
    kit merge-driver finish [DIR]                  run the regen commands recorded during a rebase, amend

kit land, from an agent's worktree: run [land].gate (unless --no-gate; a failure stops it), `kit merge`
(retrying through rebase conflicts: paths with a kit driver are resolved here, a real conflict stops
with the paths listed), the gate again on the merged result, the issue's runnable acceptance items
(`kit spaces issue verify`; a failing one becomes a machine deferral), the deferrals, then
`kit spaces issue close N` with `Landed in <sha>: <summary>` and a `Deferred:` list. The last line
on stdout is JSON: {sha, closed, deferred_counts, landed_partial}; landed_partial is true if
anything was deferred.

Deferrals never block landing or closing and never wait on a person. Each item of the JSON list is
{"kind": "machine"|"after-engine"|"agent"|"human", "what": "...", "command": "optional"}:
  machine       piped as one JSON line to [land].enqueue (e.g. queue it on the always-on mini);
                without one, or if it fails, filed as an issue labelled deferred:machine
  after-engine  appended to [land].ledger (TOML, committed with the land) under the issue key
  agent         repo work an agent can do (tests, refactors, features, docs, fixes): appended to the
                ledger, plus an open issue "[KEY-fN] what" in the landed issue's milestone, labelled
                deferred:agent, shaped Why / What / Acceptance / Depends on #N, so the next
                /land-issues run picks it up. Code follow-ups are always agent, never human.
  human         only what needs a person's authority or credentials (signing keys, sign-offs):
                appended to the ledger (blocking = false), plus one issue labelled deferred:human

.devkit.toml:
  [land]
  gate = "scripts/gate --affected --fix"     # before and after the merge
  enqueue = "cargo xtask campaign enqueue"   # reads one JSON item on stdin
  ledger = "plan/deferred.toml"              # default deferred.toml

  [[merge]]                                  # kit-regen: how to regenerate a generated file
  path = "Cargo.lock"                        # glob; '*' crosses '/'
  run = "cargo update -w --offline"
"""
import argparse
import contextlib
import fnmatch
import importlib.machinery
import importlib.util
import json
import os
import re
import shlex
import subprocess
import sys
import tomllib
from datetime import date
from pathlib import Path

HERE = Path(__file__).resolve().parent
MANIFEST = ".devkit.toml"
KINDS = ("machine", "after-engine", "agent", "human")
LATER = ("after-engine", "agent", "human")  # kinds that go in the ledger
DRIVERS = {"kit-union-sorted": ("union-sorted", "kit: union of both sides' entries, re-sorted"),
           "kit-regen": ("regen", "kit: regenerate with the owning [[merge]]/[[derive]] command")}
DEFAULT_LEDGER = "deferred.toml"
VERIFY_TIMEOUT = 600


def err(*a):
    print(*a, file=sys.stderr, flush=True)


def git(cwd, *args, check=False, input=None, env=None):
    e = {**os.environ, **(env or {})}
    return subprocess.run(["git", "-C", str(cwd), *args], capture_output=True, text=True, input=input, env=e,
                          check=check)


def out(cwd, *args):
    r = git(cwd, *args)
    return r.stdout.strip() if r.returncode == 0 else None


def toplevel(cwd):
    t = out(cwd, "rev-parse", "--show-toplevel")
    return Path(t) if t else None


def git_dir(cwd):
    return Path(out(cwd, "rev-parse", "--absolute-git-dir"))


def config(top):
    m = Path(top) / MANIFEST
    try:
        return tomllib.loads(m.read_text()) if m.is_file() else {}
    except tomllib.TOMLDecodeError as e:
        err(f"kit: {m}: {e}")
        return {}


def rebasing(top):
    d = git_dir(top)
    return (d / "rebase-merge").is_dir() or (d / "rebase-apply").is_dir()


# ---------- kit-union-sorted ----------

def pick3(o, a, b):
    """The usual three-way choice for one unit; (ok, value)."""
    if a == b:
        return True, a
    if o == a:
        return True, b
    if o == b:
        return True, a
    return False, None


def set3(o, a, b):
    """Entries on either side, minus those either side deleted from the base; order of first sight."""
    so, sa, sb = set(o), set(a), set(b)
    return [e for e in dict.fromkeys(a + b) if not (e in so and (e not in sa or e not in sb))]


def split_head(text):
    """(leading comment/blank lines, entry lines) of a line-oriented file; None if a comment comes later."""
    lines = text.splitlines()
    i = 0
    while i < len(lines) and (not lines[i].strip() or lines[i].lstrip().startswith("#")):
        i += 1
    head = lines[:i]
    while head and not head[-1].strip():
        head.pop()
    body = [l.rstrip() for l in lines[i:] if l.strip()]
    if any(l.lstrip().startswith("#") for l in body):
        return None
    return head, body


def union_lines(o, a, b):
    parts = [split_head(t) for t in (o, a, b)]
    if None in parts:
        return None
    ok, head = pick3(*(p[0] for p in parts))
    if not ok:
        return None
    body = sorted(set3(*(p[1] for p in parts)))
    return "\n".join(head + ([""] if head and body else []) + body) + "\n"


HEADER = re.compile(r"^(\[\[?)\s*([^\[\]]+?)\s*\]\]?\s*(?:#.*)?$")


def toml_sections(text):
    """(preamble lines, [(name, is_array, header line, body lines)]); None if it isn't TOML."""
    try:
        tomllib.loads(text)
    except tomllib.TOMLDecodeError:
        return None
    pre, secs = [], []
    for line in text.splitlines():
        m = HEADER.match(line)
        if m:
            secs.append((m.group(2).replace(" ", ""), m.group(1) == "[[", line.strip(), []))
        elif secs:
            secs[-1][3].append(line)
        else:
            pre.append(line)
    clean = lambda ls: tuple(l.rstrip() for l in ls if l.strip())
    return clean(pre), [(n, arr, h, clean(b)) for n, arr, h, b in secs]


def first_key(body):
    return next((l for l in body if not l.lstrip().startswith("#")), "")


def merge_table(o, a, b):
    """Three-way merge of one plain table's body (tuples of lines, None when absent)."""
    ok, v = pick3(o, a, b)
    if ok:
        return True, v
    if a is None or b is None or any(l.lstrip().startswith("#") for l in (o or ()) + a + b):
        return False, None  # deleted on one side and edited on the other, or comments to place
    return True, tuple(sorted(set3(list(o or ()), list(a), list(b))))


def union_toml(o, a, b):
    parsed = [toml_sections(t) for t in (o, a, b)]
    if None in parsed:
        return None
    for _, secs in parsed:  # a sub-table of an array-of-tables entry can't be moved on its own
        arrays = {n for n, arr, _, _ in secs if arr}
        if any(n != x and n.startswith(x + ".") for n, _, _, _ in secs for x in arrays):
            return None
    ok, pre = merge_table(*(p[0] for p in parsed))
    if not ok:
        return None
    tables = [{n: (h, body) for n, arr, h, body in secs if not arr} for _, secs in parsed]
    entries = [[(n, h, body) for n, arr, h, body in secs if arr] for _, secs in parsed]
    out = []
    for name in dict.fromkeys(list(tables[1]) + list(tables[2])):
        hdr = (tables[1].get(name) or tables[2].get(name))[0]
        ok, body = merge_table(*(t[name][1] if name in t else None for t in tables))
        if not ok:
            return None
        if body is not None:
            out.append((name, first_key(body), hdr, body))
    for n, h, body in set3(*entries):
        out.append((n, first_key(body), h, body))
    # Two entries both sides changed differently end up side by side: that's a conflict, not a union.
    keys = [(n, k) for n, k, _, _ in out]
    side = lambda i: [(n, first_key(b)) for n, _, b in entries[i]]
    if any(keys.count(k) > max(side(1).count(k), side(2).count(k), 1) for k in set(keys)):
        return None
    out.sort(key=lambda e: (e[0], e[1]))
    blocks = (["\n".join(pre)] if pre else []) + ["\n".join((h,) + body) for _, _, h, body in out]
    text = "\n\n".join(blocks) + "\n"
    try:
        tomllib.loads(text)
    except tomllib.TOMLDecodeError:
        return None
    return text


def union_sorted(o, a, b, path):
    """The merged text, or None when the file isn't in a shape this can merge."""
    return union_toml(o, a, b) if path.endswith(".toml") else union_lines(o, a, b)


# ---------- kit-regen ----------

def regen_command(cfg, path):
    """The command that regenerates path: a [[merge]] entry, else a [[derive]] whose outputs hold it."""
    globs = lambda v: [v] if isinstance(v, str) else list(v or [])
    for m in cfg.get("merge", []):
        if any(fnmatch.fnmatchcase(path, g) for g in globs(m.get("path"))):
            return m.get("run")
    for d in cfg.get("derive", []):
        if any(fnmatch.fnmatchcase(path, g) for g in globs(d.get("outputs"))):
            return d.get("run")
    return None


def pending_file(top):
    d = git_dir(top) / "devkit"
    d.mkdir(exist_ok=True)
    return d / "regen-pending.json"


def record_regen(top, path, run):
    f = pending_file(top)
    items = json.loads(f.read_text()) if f.is_file() else []
    if {"path": path, "run": run} not in items:
        items.append({"path": path, "run": run})
    f.write_text(json.dumps(items))


def finish_regen(top, log=err):
    """After a rebase that kit-regen resolved: run each recorded command, amend what it changed."""
    top = Path(top)
    f = git_dir(top) / "devkit" / "regen-pending.json"
    if not f.is_file() or rebasing(top):
        return []
    done = run_regen(top, f, log)
    if done:
        git(top, "add", "--", *done)
    if done and git(top, "diff", "--cached", "--quiet").returncode:
        git(top, "commit", "-q", "--amend", "--no-edit", env={"GIT_EDITOR": "true"})
        log(f"kit-regen: regenerated {', '.join(done)}")
    return done


def run_regen(top, f, log=err):
    """Runs each command recorded in f (once per command) in top; returns the paths regenerated."""
    items = json.loads(f.read_text() or "[]")
    f.unlink()
    done = []
    for run in dict.fromkeys(i["run"] for i in items):
        paths = [i["path"] for i in items if i["run"] == run]
        r = subprocess.run(run, shell=True, cwd=top, capture_output=True, text=True)
        if r.returncode:
            log(f"kit-regen: `{run}` failed (exit {r.returncode}); {', '.join(paths)} kept as on the target branch, "
                f"so main's verify will catch it.\n{r.stdout}{r.stderr}".rstrip())
            continue
        done += paths
    return done


def finish_regen_jj(top, log=err):
    """finish_regen for a jj workspace: run the commands jj-regen recorded; the caller squashes the
    files they changed (now in @) into the landed change."""
    f = git_dir(top) / "devkit" / "regen-pending.json"
    if not f.is_file():
        return []
    done = run_regen(Path(top), f, log)
    if done:
        log(f"kit-regen: regenerated {', '.join(done)}")
    return done


def conflict_markers(a, o, b):
    """Leave git's usual conflict in A; exit status like a driver's."""
    return 1 if git(".", "merge-file", "-L", "ours", "-L", "base", "-L", "theirs", a, o, b).returncode else 0


def read(p):
    try:
        return Path(p).read_text()
    except (OSError, UnicodeDecodeError):
        return None


def driver(kind, o, a, b, path, cwd="."):
    """A git merge driver: the result in A, exit 0 when it merged cleanly."""
    if kind == "union-sorted":
        texts = [read(p) for p in (o, a, b)]
        merged = union_sorted(*texts, path) if None not in texts else None
        if merged is None:
            err(f"kit-union-sorted: {path} isn't one sorted entry per line/table; left as a normal conflict")
            return conflict_markers(a, o, b)
        Path(a).write_text(merged)
        return 0
    if kind == "regen":
        top = toplevel(cwd) or Path(cwd)
        run = regen_command(config(top), path)
        if not run:
            err(f"kit-regen: no [[merge]] or [[derive]] in {MANIFEST} owns {path}; left as a normal conflict")
            return conflict_markers(a, o, b)
        if not rebasing(top):
            err(f"kit-regen: {path} conflicts outside a rebase; resolve it with `{run}` after the merge")
            return conflict_markers(a, o, b)
        record_regen(top, path, run)  # A (the branch rebased onto) stays; `kit merge` regenerates after
        return 0
    err(f"kit merge-driver: unknown driver {kind!r}")
    return 2


def jj_driver(kind, base, left, right, output, path, cwd="."):
    """The same drivers as jj merge tools (`jj resolve --tool kit-union-sorted|kit-regen`): the result
    goes to output; a non-zero exit makes jj leave the path conflicted. In a jj rebase, left is the
    destination (target's side) and right the change being rebased, so regen keeps left, as kit-regen
    keeps the branch rebased onto, and records the command for kit merge to run once it's rebased."""
    if kind == "jj-union-sorted":
        texts = [read(p) for p in (base, left, right)]
        merged = union_sorted(*texts, path) if None not in texts else None
        if merged is None:
            err(f"kit-union-sorted: {path} isn't one sorted entry per line/table; left conflicted")
            return 1
        Path(output).write_text(merged)
        return 0
    if kind == "jj-regen":
        top = toplevel(cwd) or Path(cwd)
        run = regen_command(config(top), path)
        if not run:
            err(f"kit-regen: no [[merge]] or [[derive]] in {MANIFEST} owns {path}; left conflicted")
            return 1
        Path(output).write_bytes(Path(left).read_bytes())
        record_regen(top, path, run)
        return 0
    err(f"kit merge-driver: unknown driver {kind!r}")
    return 2


def register_drivers(run):
    """Global git config for both drivers; run is how to invoke kit (quoted). Idempotent."""
    for name, (kind, desc) in DRIVERS.items():
        for k, v in (("name", desc), ("driver", f"{run} merge-driver {kind} %O %A %B %P")):
            subprocess.run(["git", "config", "--global", f"merge.{name}.{k}", v], check=True, cwd="/")
    return list(DRIVERS)


def attr_driver(top, path):
    v = (out(top, "check-attr", "merge", "--", path) or "").rsplit(": ", 1)[-1]
    return v if v in DRIVERS else None


def unmerged(top):
    r = out(top, "diff", "--name-only", "--diff-filter=U", "-z")
    return [p for p in (r or "").split("\0") if p]


def resolve_open(top):
    """Resolves the open rebase's conflicts that a kit driver owns; returns the paths left."""
    left = []
    for path in unmerged(top):
        name = attr_driver(top, path)
        if not name:
            left.append(path)
            continue
        o, a, b = (git(top, "show", f":{n}:{path}").stdout for n in (1, 2, 3))  # "" when a side lacks it
        if name == "kit-union-sorted":
            merged = union_sorted(o, a, b, path)
        else:
            run = regen_command(config(top), path)
            merged = a if run else None
            if run:
                record_regen(top, path, run)
        if merged is None:
            left.append(path)
            continue
        (Path(top) / path).write_text(merged)
        git(top, "add", "--", path)
    return left


# ---------- acceptance items (kit spaces issue verify) ----------

BOX = re.compile(r"^(\s*[-*+]\s+\[)([ xX])(\]\s+)(.*)$")
HEADING = re.compile(r"^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$")


def acceptance(body):
    """Checkboxes under the `### Acceptance` heading: [{line, checked, text, command}]; command is the last
    backticked span on the line, None when there is none (not runnable)."""
    items, inside, level = [], False, 0
    for n, line in enumerate((body or "").splitlines()):
        h = HEADING.match(line)
        if h:
            if inside and len(h.group(1)) <= level:
                break
            if not inside and h.group(2).lower().startswith("acceptance"):
                inside, level = True, len(h.group(1))
            continue
        m = BOX.match(line) if inside else None
        if m:
            spans = re.findall(r"`([^`]+)`", m.group(4))
            items.append({"line": n, "checked": m.group(2) != " ", "text": m.group(4).strip(),
                          "command": spans[-1].strip() if spans else None})
    return items


def run_items(items, cwd, timeout=VERIFY_TIMEOUT, log=err):
    """Runs each runnable item; adds ok (bool) and exit to it. Returns the runnable ones."""
    runnable = [i for i in items if i["command"]]
    for i in runnable:
        try:
            r = subprocess.run(i["command"], shell=True, cwd=cwd, capture_output=True, text=True, timeout=timeout)
            i["exit"], i["ok"] = r.returncode, r.returncode == 0
            i["output"] = (r.stdout + r.stderr)[-2000:]
        except subprocess.TimeoutExpired:
            i["exit"], i["ok"], i["output"] = None, False, f"timed out after {timeout}s"
        log(f"{'pass' if i['ok'] else 'FAIL'}  {i['text']}" +
            ("" if i["ok"] else f"  ({'timeout' if i['exit'] is None else 'exit ' + str(i['exit'])})"))
    return runnable


def tick(body, items):
    """The body with each passing item's box ticked."""
    lines = body.splitlines(keepends=True)
    for i in items:
        if i.get("ok"):
            m = BOX.match(lines[i["line"]].rstrip("\r\n"))
            if m and m.group(2) == " ":
                end = lines[i["line"]][len(lines[i["line"]].rstrip("\r\n")):]
                lines[i["line"]] = f"{m.group(1)}x{m.group(3)}{m.group(4)}{end}"
    return "".join(lines)


def verify_issue(s, number, cwd, do_tick=False, timeout=VERIFY_TIMEOUT, log=err):
    """Runs issue #number's runnable acceptance items in cwd; ticks the passing ones with do_tick."""
    issue = s.get(s.r(f"/issues/{number}"))
    body = issue.get("body") or ""
    runnable = run_items(acceptance(body), cwd, timeout, log)
    ticked = tick(body, runnable)
    if do_tick and ticked != body:
        s.call("PATCH", s.r(f"/issues/{number}"), {"body": ticked})
    return runnable


def cmd_verify(s, a):
    """`kit spaces issue verify N [--tick] [--timeout S]`; exit 1 when an item fails."""
    runnable = verify_issue(s, a.number, os.getcwd(), a.tick, a.timeout, log=(lambda *x: None) if a.json else print)
    if a.json:
        print(json.dumps([{k: i[k] for k in ("text", "command", "ok", "exit")} for i in runnable], indent=2))
    elif not runnable:
        print(f"#{a.number}: no runnable acceptance items (a checkbox under ### Acceptance with a `command`)")
    else:
        n = sum(i["ok"] for i in runnable)
        print(f"{n}/{len(runnable)} passed" + ("; passing boxes ticked" if a.tick and n else ""))
    return 0 if all(i["ok"] for i in runnable) else 1


# ---------- deferrals ----------

def load_deferred(src):
    if not src:
        return []
    text = sys.stdin.read() if src == "-" else Path(src).read_text()
    items = json.loads(text) if text.strip() else []
    if isinstance(items, dict):
        items = items.get("deferred", [])
    if not isinstance(items, list):
        raise ValueError("the deferred file must be a JSON list of {kind, what, command?}")
    for i in items:
        if not isinstance(i, dict) or i.get("kind") not in KINDS or not str(i.get("what") or "").strip():
            raise ValueError(f"bad deferred item {i!r}: needs kind ({'|'.join(KINDS)}) and what")
    return [{"kind": i["kind"], "what": str(i["what"]).strip(), **({"command": i["command"]} if i.get("command") else {})}
            for i in items]


def issue_key(issue):
    m = re.search(r"\b([A-Z][A-Z0-9]*-\d+)\b", issue.get("title") or "")
    return m.group(1) if m else f"#{issue['number']}"


def toml_str(s):
    return json.dumps(str(s), ensure_ascii=False)


def toml_key(k):
    return k if re.fullmatch(r"[A-Za-z0-9_-]+", k) else toml_str(k)


def ledger_add(top, ledger, key, number, items):
    """Appends items under [[KEY]] in the ledger, skipping ones already there. Returns the new ones."""
    path = Path(top) / ledger
    text = path.read_text() if path.is_file() else ""
    try:
        have = tomllib.loads(text).get(key, []) if text else []
    except tomllib.TOMLDecodeError as e:
        err(f"kit land: {ledger} doesn't parse ({e}); appending anyway")
        have = []
    seen = {(h.get("kind"), h.get("what")) for h in have if isinstance(h, dict)}
    new = [i for i in items if (i["kind"], i["what"]) not in seen]
    if not new:
        return []
    if not text:
        text = "# Deferred work, written by `kit land`: one [[ISSUE-KEY]] entry per item. None of it blocks.\n"
    blocks = []
    for i in new:
        lines = [f"[[{toml_key(key)}]]", f"what = {toml_str(i['what'])}", f"kind = {toml_str(i['kind'])}",
                 "blocking = false", f"issue = {int(number)}", f"deferred = {toml_str(date.today().isoformat())}"]
        if i.get("command"):
            lines.append(f"command = {toml_str(i['command'])}")
        blocks.append("\n".join(lines))
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text.rstrip("\n") + "\n\n" + "\n\n".join(blocks) + "\n")
    return new


def ensure_labels(s, names):
    """Label ids, creating repo labels that don't exist yet."""
    have = {l["name"]: l["id"] for l in s.paged(s.r("/labels"))}
    try:
        for l in s.paged(f"/orgs/{s.repo.split('/')[0]}/labels"):
            have.setdefault(l["name"], l["id"])
    except Exception:
        pass
    for n in names:
        if n not in have:
            have[n] = s.call("POST", s.r("/labels"), {"name": n, "color": "#8a8a8a",
                                                     "description": "kit land: deferred, never blocking"})["id"]
    return [have[n] for n in names]


def file_issue(s, title, body, label, milestone=None):
    """Get-or-create an open issue by title; returns its number."""
    for i in s.paged(s.r("/issues?state=open&type=issues")):
        if i["title"] == title:
            return i["number"]
    data = {"title": title, "body": body, "labels": ensure_labels(s, [label])}
    if milestone:
        data["milestone"] = milestone
    return s.call("POST", s.r("/issues"), data)["number"]


def agent_numbers(top, ledger, key, items):
    """{what: N} for the plan keys KEY-fN of agent follow-ups: N is the item's place among the issue's
    agent entries in the ledger, so a rerun (or a later land of the same issue) keeps its numbers."""
    try:
        have = tomllib.loads((Path(top) / ledger).read_text()).get(key, [])
    except (OSError, tomllib.TOMLDecodeError):
        have = []
    whats = [h.get("what") for h in have if isinstance(h, dict) and h.get("kind") == "agent"]
    whats += [i["what"] for i in items if i["what"] not in whats]
    return {w: n for n, w in enumerate(whats, 1)}


def agent_issue(n, key, sha, plan_key, i):
    """The body of an agent follow-up, in the repo's issue shape."""
    check = f"- [ ] {i['what']}" + (f" `{i['command']}`" if i.get("command") else "")
    return (f"### Why\n\nDeferred from #{n} ({key}) when it landed in {sha}: repo work an agent can do, "
            f"left for a follow-up so the land didn't wait on it.\n\n"
            f"### What\n\n{i['what']}\n\n"
            f"### Acceptance\n\n{check}\n- [ ] the gate passes\n\n"
            f"### Depends on\n\n#{n}\n\n"
            f"Plan key: `{plan_key}`\n")


def enqueue(top, cmd, item):
    r = subprocess.run(cmd, shell=True, cwd=top, input=json.dumps(item) + "\n", capture_output=True, text=True)
    if r.returncode:
        err(f"kit land: [land].enqueue failed (exit {r.returncode}): {(r.stdout + r.stderr).strip()[-500:]}")
    return r.returncode == 0


def handle_deferred(s, top, land_cfg, issue, key, sha, items, ledger):
    """Routes each deferral; returns one line per item for the closing comment."""
    lines, n = [], issue["number"]
    milestone = (issue.get("milestone") or {}).get("id")
    numbers = agent_numbers(top, ledger, key, [i for i in items if i["kind"] == "agent"])
    for i in items:
        cmd = f" (`{i['command']}`)" if i.get("command") else ""
        if i["kind"] == "machine":
            item = {**i, "issue": n, "key": key, "sha": sha}
            if land_cfg.get("enqueue") and enqueue(top, land_cfg["enqueue"], item):
                lines.append(f"- [machine] {i['what']}{cmd}: queued")
            else:
                body = (f"Deferred from #{n} ({key}), landed in {sha}.\n\n{i['what']}\n"
                        + (f"\n```\n{i['command']}\n```\n" if i.get("command") else "")
                        + "\nA machine can run this (`kind: machine`); it doesn't block anything.\n")
                num = file_issue(s, f"{key} deferred: {i['what']}"[:200], body, "deferred:machine")
                lines.append(f"- [machine] {i['what']}{cmd}: #{num}")
        elif i["kind"] == "agent":
            plan_key = f"{key}-f{numbers[i['what']]}"
            num = file_issue(s, f"[{plan_key}] {i['what']}"[:200], agent_issue(n, key, sha, plan_key, i),
                             "deferred:agent", milestone)
            lines.append(f"- [agent] {i['what']}{cmd}: {ledger}, #{num}")
        else:
            lines.append(f"- [{i['kind']}] {i['what']}{cmd}: {ledger}")
    humans = [i for i in items if i["kind"] == "human"]
    if humans:
        body = (f"Left for a person when #{n} ({key}) landed in {sha}. None of it blocks development; "
                f"each is also in `{ledger}`.\n\n" + "\n".join(f"- [ ] {i['what']}" for i in humans) + "\n")
        num = file_issue(s, f"{key} deferred: human follow-up", body, "deferred:human")
        lines = [l + (f", #{num}" if l.startswith("- [human]") else "") for l in lines]
    return lines


def comment(sha, summary, lines):
    return f"Landed in {sha}: {summary.strip()}\n\nDeferred:" + ("\n" + "\n".join(lines) if lines else " none") + "\n"


# ---------- kit land ----------

def kit_module():
    loader = importlib.machinery.SourceFileLoader("kit", str(HERE / "kit"))
    spec = importlib.util.spec_from_loader("kit", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


def run_gate(top, cmd, when):
    err(f"kit land: gate ({when}): {cmd}")
    return subprocess.run(cmd, shell=True, cwd=top, stdout=sys.stderr, stderr=sys.stderr).returncode == 0


def spaces_client(repo=None, host=None):
    import spaces
    return spaces.client(argparse.Namespace(repo=repo, host=host, json=False))


def land(argv, client=spaces_client):
    p = argparse.ArgumentParser(prog="kit land", description="merge, gate, verify, defer and close, in one shape")
    p.add_argument("issue", type=int)
    p.add_argument("--summary", required=True)
    p.add_argument("--deferred", metavar="FILE.json")
    p.add_argument("--no-gate", action="store_true")
    p.add_argument("-m", "--message", help="commit message for kit merge")
    p.add_argument("--repo")
    p.add_argument("--host")
    a = p.parse_args(argv)
    result = {"sha": None, "closed": False, "deferred_counts": dict.fromkeys(KINDS, 0), "landed_partial": False}

    def done(code, **extra):
        print(json.dumps({**result, **extra}))
        return code

    try:
        return land_steps(a, result, done, client)
    except Exception as e:  # Spaces down, a git error: still one JSON line, and what already happened
        err(f"kit land: {e!r}")
        return done(1, error=str(e) or repr(e))
    except SystemExit as e:  # spaces.die (no token, no repo)
        return done(e.code if isinstance(e.code, int) else 1, error="see stderr")


def land_steps(a, result, done, client):
    top = toplevel(os.getcwd())
    if not top:
        return done(2, error="not in a git checkout")
    try:
        items = load_deferred(a.deferred)
    except (OSError, ValueError) as e:
        return done(2, error=f"--deferred: {e}")
    if a.deferred and a.deferred != "-":  # consumed: an untracked file in the checkout isn't committed with the work
        f = Path(a.deferred).resolve()
        if f.is_relative_to(top.resolve()) and git(top, "ls-files", "--error-unmatch", "--", str(f)).returncode:
            f.unlink()
    cfg = config(top)
    land_cfg = cfg.get("land", {})
    gate = None if a.no_gate else land_cfg.get("gate")
    ledger = land_cfg.get("ledger") or DEFAULT_LEDGER
    s = client(a.repo, a.host)
    issue = s.get(s.r(f"/issues/{a.issue}"))
    key = issue_key(issue)
    kit = kit_module()

    if rebasing(top):  # a rerun after resolving a conflict by hand
        left = resolve_open(top)
        if left:
            err("kit land: the rebase still has conflicts:\n" + "\n".join(f"  {x}" for x in left))
            return done(1, error="conflict", conflicts=left)
        r = git(top, "rebase", "--continue", env={"GIT_EDITOR": "true"})
        if r.returncode and not unmerged(top):
            return done(1, error=f"git rebase --continue: {(r.stdout + r.stderr).strip()}")
    elif gate and not run_gate(top, gate, "before merge"):
        return done(1, error="gate failed before merge")

    later = [i for i in items if i["kind"] in LATER]
    if later and not rebasing(top):
        ledger_add(top, ledger, key, a.issue, later)

    for _ in range(6):  # a conflict a kit driver owns, or main moving under us, is retried
        if rebasing(top):
            left = resolve_open(top)
            if left:
                err(f"kit land: real conflicts rebasing onto {kit.integration(kit.root_of(top))}; resolve them, "
                    f"`git add` them, then rerun kit land (it continues the rebase):\n"
                    + "\n".join(f"  {x}" for x in left))
                return done(1, error="conflict", conflicts=left)
            git(top, "rebase", "--continue", env={"GIT_EDITOR": "true"})
            continue
        with contextlib.redirect_stdout(sys.stderr):
            rc = kit.merge(top, None, a.message, None, keep=True, cwd=str(top))
        if rc == 0:
            break
        if rc != 1:
            return done(rc, error="kit merge failed")
        if (Path(top) / ".jj").is_dir():  # jj: conflicts stay recorded in the changes; retrying can't help
            left = kit.jj().conflicts(top, kit.integration(kit.root_of(top)))
            paths = sorted({p for c in left for p in c["paths"]})
            return done(1, error="conflict" if paths else "kit merge failed", **({"conflicts": paths} if paths else {}))
    else:
        return done(1, error="kit merge kept failing")
    root = kit.root_of(top)
    sha = kit.rev(root, kit.integration(root))
    result["sha"] = sha

    if gate and not run_gate(top, gate, "after merge"):
        err(f"kit land: main is red at {sha[:10]}: fix it forward, then rerun kit land {a.issue}")
        return done(1, error="gate failed after merge")

    body = issue.get("body") or ""
    if any(i["command"] for i in acceptance(body)):
        err(f"kit land: verifying #{a.issue}'s acceptance items")
        runnable = run_items(acceptance(body), top)
        for i in runnable:
            if not i["ok"]:
                items.append({"kind": "machine", "what": f"acceptance: {i['text']}", "command": i["command"]})
        ticked = tick(body, runnable)
        if ticked != body:
            s.call("PATCH", s.r(f"/issues/{a.issue}"), {"body": ticked})

    lines = handle_deferred(s, top, land_cfg, issue, key, sha[:10], items, ledger)
    for i in items:
        result["deferred_counts"][i["kind"]] += 1
    result["landed_partial"] = bool(items)
    s.call("POST", s.r(f"/issues/{a.issue}/comments"), {"body": comment(sha[:10], a.summary, lines)})
    s.call("PATCH", s.r(f"/issues/{a.issue}"), {"state": "closed"})
    result["closed"] = True
    err(f"kit land: closed #{a.issue} ({key}), landed in {sha[:10]}")
    return done(0)


def merge_driver(argv):
    if not argv:
        print(__doc__)
        return 2
    if argv[0] == "install":
        run = " ".join(shlex.quote(x) for x in (sys.executable, str(HERE / "kit")))
        for name in register_drivers(run):
            print(f"merge.{name}.driver registered (global git config)")
        return 0
    if argv[0] == "finish":
        top = toplevel(argv[1] if len(argv) > 1 else os.getcwd())
        for p in finish_regen(top):
            print(f"regenerated {p}")
        return 0
    if argv[0].startswith("jj-") and len(argv) == 6:
        return jj_driver(*argv)
    if len(argv) != 5:
        err("usage: kit merge-driver union-sorted|regen %O %A %B %P, or jj-union-sorted|jj-regen "
            "$base $left $right $output $path")
        return 2
    return driver(*argv)


def main(argv):
    if not argv or argv[0] in ("-h", "--help"):
        print(__doc__)
        return 0
    cmd, rest = argv[0], argv[1:]
    if cmd == "land":
        if not rest or rest[0] in ("-h", "--help"):
            print(__doc__)
            return 0
        return land(rest)
    if cmd == "merge-driver":
        return merge_driver(rest)
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except KeyboardInterrupt:
        sys.exit(130)
