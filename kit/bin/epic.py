#!/usr/bin/env python3
"""kit epic: work on a Jira epic in a repo whose main moves only by pull request (the epic flow).

  kit epic start KEY [--no-pr]                 an existing epic: its branch, worktree, draft PR; make it active
  kit epic start --new SUMMARY [--body TEXT]   file a new epic in Jira first, then the same
  kit epic task SUMMARY [--body TEXT] [--type T]   file a child issue under the active epic; prints its key
  kit epic status                              the active epic, its branch, PR and child issues
  kit epic ready                               mark the epic's draft PR ready for review
  kit epic stop                                no active epic (branch, worktree and PR stay)

The epic flow (kit's flow(): `flow = "epic"` in .devkit.toml, or origin's owner listed in `owners` in
~/.config/devkit/epics.toml): the main checkout stays on main, which kit never lands on or pushes.
Work happens on a branch named for the epic (QF-123), in <repo>/.worktrees/QF-123, opened as a draft
PR into main. `kit epic start` makes that branch the clone's integration branch, so agent worktrees
branch from it, `kit merge` lands on it and `kit push` pushes it (and opens the PR if it is missing).

Every commit on the epic starts with the key of a Jira child issue of the epic ("QF-124: what
changed"). `kit merge` files a child (summary: the commit subject) for a commit that names none and
prefixes the message with its key; `kit push` refuses commits whose key is not a child of the epic.

~/.config/devkit/epics.toml:
  owners = ["qflowsystems"]           # origin owners whose repos take the epic flow
  [jira]
  site = "https://example.atlassian.net"
  email = "you@example.com"           # the Atlassian account the API token belongs to
  project = "QF"                      # where new epics and child issues are filed
  child_type = "Task"                 # issue type of child issues (default Task)

Token: $JIRA_API_TOKEN, else `kit secret get jira` (an Atlassian API token:
https://id.atlassian.com/manage-profile/security/api-tokens; store it with `kit secret set jira`).
PRs go through `gh`, authenticated for origin's host.
"""
import base64
import json
import os
import re
import subprocess
import sys
import urllib.parse
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import secret  # noqa: E402  (bin/secret.py)
import spaces  # noqa: E402  (bin/spaces.py: its http transport)


def load_kit():
    if "kit" in sys.modules:
        return sys.modules["kit"]
    import importlib.machinery
    import importlib.util
    loader = importlib.machinery.SourceFileLoader("kit", str(HERE / "kit"))
    spec = importlib.util.spec_from_loader("kit", loader)
    mod = importlib.util.module_from_spec(spec)
    sys.modules["kit"] = mod
    loader.exec_module(mod)
    return mod


kit = load_kit()
PREFIX = re.compile(r"^\s*\[?([A-Z][A-Z0-9_]+-\d+)\]?(?:[:\s]\s*|$)")
START = "start epic"  # the subject of the commit `kit epic start` opens a branch with: "<EPIC>: start epic: ..."
NET = {"GIT_TERMINAL_PROMPT": "0", "GIT_SSH_COMMAND": os.environ.get("GIT_SSH_COMMAND")
       or "ssh -o BatchMode=yes -o ConnectTimeout=10"}


class EpicError(Exception):
    pass


# ---------- Jira ----------

class Jira:
    def __init__(self):
        c = kit.epics_config().get("jira") or {}
        self.site = (os.environ.get("KIT_JIRA_SITE") or c.get("site") or "").rstrip("/")
        self.email = c.get("email") or ""
        self.project = c.get("project") or ""
        self.child_type = c.get("child_type") or "Task"
        if not self.site or not self.email:
            raise EpicError("Jira isn't set up: add [jira] site and email (and project) to ~/.config/devkit/epics.toml")
        self._token = None
        self._children = {}

    def token(self):
        if self._token is None:
            t = os.environ.get("JIRA_API_TOKEN", "").strip()
            if not t:
                try:
                    t = secret.get("jira")
                except secret.Missing as e:
                    raise EpicError(f"{e}: store an Atlassian API token with `kit secret set jira` "
                                    f"(https://id.atlassian.com/manage-profile/security/api-tokens)")
            self._token = t
        return self._token

    def call(self, method, path, data=None, missing_ok=False):
        auth = base64.b64encode(f"{self.email}:{self.token()}".encode()).decode()
        headers = {"Authorization": f"Basic {auth}", "Accept": "application/json"}
        body = None
        if data is not None:
            headers["Content-Type"] = "application/json"
            body = json.dumps(data).encode()
        try:
            status, _, out = spaces.http(method, self.site + path, headers, body, timeout=30)
        except ConnectionError as e:
            raise EpicError(f"Jira unreachable: {e}")
        if status == 404 and missing_ok:
            return None
        if status >= 300:
            try:
                err = json.loads(out)
                why = "; ".join(err.get("errorMessages") or []) or json.dumps(err.get("errors") or err)
            except ValueError:
                why = out[:200].decode(errors="replace")
            raise EpicError(f"Jira {method} {path.split('?')[0]}: HTTP {status}: {why}")
        return json.loads(out) if out.strip() else {}

    def url(self, key):
        return f"{self.site}/browse/{key}"

    def issue(self, key):
        """{key, summary, type, parent, status} or None."""
        q = urllib.parse.urlencode({"fields": "summary,issuetype,parent,status"})
        r = self.call("GET", f"/rest/api/3/issue/{urllib.parse.quote(key)}?{q}", missing_ok=True)
        if not r:
            return None
        f = r.get("fields") or {}
        return {"key": r.get("key", key), "summary": f.get("summary") or "",
                "type": (f.get("issuetype") or {}).get("name") or "",
                "parent": (f.get("parent") or {}).get("key"),
                "status": (f.get("status") or {}).get("name") or ""}

    def create(self, summary, kind, parent=None, body=None, project=None):
        project = project or self.project
        if not project:
            raise EpicError("no Jira project: set project under [jira] in ~/.config/devkit/epics.toml")
        fields = {"project": {"key": project}, "summary": one_line(summary)[:250], "issuetype": {"name": kind}}
        if parent:
            fields["parent"] = {"key": parent}
        if body and body.strip():
            fields["description"] = adf(body)
        return self.call("POST", "/rest/api/3/issue", {"fields": fields})["key"]

    def children(self, epic):
        """{key: {summary, status}} of the epic's child issues (cached for this process)."""
        if epic not in self._children:
            out, token = {}, None
            while True:
                q = {"jql": f"parent = {epic} ORDER BY key ASC", "fields": ["summary", "status"], "maxResults": 100}
                if token:
                    q["nextPageToken"] = token
                r = self.call("POST", "/rest/api/3/search/jql", q)
                for i in r.get("issues") or []:
                    f = i.get("fields") or {}
                    out[i["key"]] = {"summary": f.get("summary") or "", "status": (f.get("status") or {}).get("name") or ""}
                token = r.get("nextPageToken")
                if r.get("isLast", True) or not token:
                    break
            self._children[epic] = out
        return self._children[epic]


_jira = None


def jira():
    global _jira
    if _jira is None:
        _jira = Jira()
    return _jira


def one_line(text):
    return " ".join((text or "").split())


def adf(text):
    """Plain text as an Atlassian document: one paragraph per blank-line-separated block."""
    paras = [p.strip() for p in re.split(r"\n\s*\n", text.strip()) if p.strip()]
    content = []
    for p in paras:
        parts = []
        for i, line in enumerate(p.splitlines()):
            if i:
                parts.append({"type": "hardBreak"})
            if line:
                parts.append({"type": "text", "text": line})
        content.append({"type": "paragraph", "content": parts})
    return {"type": "doc", "version": 1, "content": content}


# ---------- the commit rule ----------

def key_of(subject):
    m = PREFIX.match(subject or "")
    return m.group(1) if m else None


def is_start(epic, subject):
    return (subject or "").startswith(f"{epic}: {START}")


def check_child(epic, key):
    """Raises EpicError unless key is a child issue of epic."""
    j = jira()
    if key in j.children(epic):
        return
    issue = j.issue(key)
    if not issue:
        raise EpicError(f"{key} is not a Jira issue (or this account can't see it)")
    if issue["parent"] != epic:
        raise EpicError(f"{key} is not a child of {epic} (its parent: {issue['parent'] or 'none'}). "
                        f"Start the commit with a child of {epic}: `kit epic task \"Summary\"` files one")
    j.children(epic)[key] = {"summary": issue["summary"], "status": issue["status"]}


def prefixed(root, epic, msg):
    """msg, starting with the key of a child issue of epic: kept if it names one; else a child is filed
    in Jira (summary: the subject, description: the body) and its key put in front. Raises EpicError."""
    subject, _, body = (msg or "").strip().partition("\n")
    key = key_of(subject)
    if key and key != epic:
        check_child(epic, key)
        return msg
    if key == epic:  # the epic itself is no task: file a child for what the commit says
        subject = PREFIX.sub("", subject, count=1).strip() or subject
    if not subject.strip():
        raise EpicError("empty commit message: nothing to name the Jira child issue after")
    j = jira()
    child = j.create(subject, j.child_type, parent=epic, body=body)
    j.children(epic)[child] = {"summary": subject, "status": ""}
    print(f"kit: filed {child} under {epic}: {one_line(subject)[:80]} ({j.url(child)})", file=sys.stderr)
    return f"{child}: {subject}" + (f"\n{body}" if body else "")


def check_subjects(root, epic, subjects):
    """Raises EpicError naming every subject that doesn't start with a child of epic."""
    bad = []
    for s in subjects:
        key = key_of(s)
        if key == epic and is_start(epic, s):
            continue
        if not key or key == epic:
            bad.append(f"  {s}  (no child issue key)")
            continue
        try:
            check_child(epic, key)
        except EpicError as e:
            bad.append(f"  {s}  ({e})")
    if bad:
        raise EpicError(f"commits on {epic} must each start with the key of a Jira child issue of {epic} "
                        f"(`kit epic task \"Summary\"` files one; reword with `git rebase -i` or land through "
                        f"`kit merge`, which files them):\n" + "\n".join(bad))


def check_branch(root, epic, base):
    """check_subjects for every non-merge commit on epic's branch that base (origin/main) lacks."""
    subjects = (kit.git(root, "log", "--no-merges", "--reverse", "--format=%s", f"{base}..refs/heads/{epic}",
                        check=False) or "").splitlines()
    check_subjects(root, epic, subjects)
    return len(subjects)


# ---------- git and gh ----------

def gh(root, *args):
    try:
        return subprocess.run(["gh", *args], cwd=str(root), capture_output=True, text=True, timeout=60)
    except FileNotFoundError:
        raise EpicError("`gh` isn't installed: https://cli.github.com, then `gh auth login`")
    except subprocess.TimeoutExpired:
        raise EpicError(f"gh {' '.join(args[:2])} timed out")


def find_pr(root, epic):
    r = gh(root, "pr", "list", "--head", epic, "--state", "open", "--json", "url,isDraft", "--limit", "1")
    if r.returncode:
        raise EpicError(f"gh pr list: {(r.stderr or r.stdout).strip()}")
    prs = json.loads(r.stdout or "[]")
    return prs[0]["url"] if prs else None


def ensure_pr(root, epic, summary=None):
    """The epic's open PR into main (a new draft if there is none); its URL, kept in git config."""
    url = find_pr(root, epic)
    if not url:
        home = kit.home_branch(root)
        summary = summary or kit.git(root, "config", f"branch.{epic}.devkitEpicSummary", check=False) or epic
        body = (f"Jira epic: [{epic}]({jira().url(epic)})\n\n"
                f"Opened by `kit epic start`. Each commit starts with the key of a Jira child issue of {epic}; "
                f"`kit epic status` lists them.")
        r = gh(root, "pr", "create", "--draft", "--base", home, "--head", epic, "--title", f"{epic}: {summary}",
               "--body", body)
        if r.returncode:
            raise EpicError(f"gh pr create: {(r.stderr or r.stdout).strip()}")
        url = (r.stdout.strip().splitlines() or [""])[-1]
    kit.run_git(root, "config", f"branch.{epic}.devkitPr", url)
    return url


def push_branch(root, epic):
    r = kit.run_git(root, "push", "--quiet", "-u", "origin", f"refs/heads/{epic}:refs/heads/{epic}", env=NET, timeout=180)
    if r.returncode:
        raise EpicError(f"pushing {epic} to origin failed: {(r.stderr or r.stdout).strip().splitlines()[-1:]}")


def holder(root, branch):
    return next((w["path"] for w in kit.worktrees(root) if w["branch"] == branch and w["path"].is_dir()), None)


# ---------- commands ----------

def need_epic_flow(root):
    if kit.flow(root) != "epic":
        raise EpicError(f"{root.name} lands on {kit.integration(root)} directly (its flow is \"main\"); kit epic is "
                        f"for repos whose main moves only by PR (`owners` in ~/.config/devkit/epics.toml, or "
                        f"`flow = \"epic\"` in .devkit.toml)")


def start(root, key=None, new=None, body=None, pr=True):
    need_epic_flow(root)
    j = jira()
    home = kit.home_branch(root)
    if new:
        key = j.create(new, "Epic", body=body)
        summary = one_line(new)
        print(f"filed epic {key}: {summary} ({j.url(key)})")
    else:
        if not kit.EPIC_KEY.fullmatch(key or ""):
            raise EpicError(f"not a Jira key: {key!r} (like QF-123)")
        issue = j.issue(key)
        if not issue:
            raise EpicError(f"{key} is not a Jira issue (or this account can't see it)")
        if issue["type"].lower() != "epic":
            raise EpicError(f"{key} is a {issue['type'] or 'non-epic'}, not an Epic: name its epic"
                            + (f" ({issue['parent']})" if issue["parent"] else "") + ", or `--new` for a new one")
        summary = issue["summary"]
    for ref in (home, key):
        r = kit.run_git(root, "fetch", "--quiet", "--no-tags", "origin",
                        f"+refs/heads/{ref}:refs/remotes/origin/{ref}", env=NET, timeout=180)
        if r.returncode and ref == home:
            raise EpicError(f"fetching origin/{home} failed: {(r.stderr or r.stdout).strip()}")
    if not kit.rev(root, f"refs/heads/{key}"):
        if kit.rev(root, f"refs/remotes/origin/{key}"):
            kit.git(root, "branch", "--track", key, f"origin/{key}")
        else:
            base = f"origin/{home}" if kit.rev(root, f"refs/remotes/origin/{home}") else home
            kit.git(root, "branch", "--no-track", key, base)
    path = holder(root, key)
    if not path:
        path = root / ".worktrees" / key
        r = kit.run_git(root, "worktree", "add", str(path), key)
        if r.returncode:
            raise EpicError(f"git worktree add {path}: {(r.stderr or r.stdout).strip()}")
        kit.spawn("setup-worktree", path, log=kit.state_dir(root, common=True) / "setup.log")
    base = f"refs/remotes/origin/{home}" if kit.rev(root, f"refs/remotes/origin/{home}") else f"refs/heads/{home}"
    if not kit.ahead_count(root, f"refs/heads/{key}", base):  # GitHub opens no PR for a branch with no commits
        kit.git(path, "commit", "-q", "--allow-empty", "-m", f"{key}: {START}: {summary}\n\n{j.url(key)}")
    kit.git(root, "config", "devkit.mainPinned", key)
    kit.git(root, "config", f"branch.{key}.devkitEpicSummary", summary)
    print(f"epic {key}: {summary}\n  branch {key}, worktree {path}\n  active: agent worktrees branch from {key}, "
          f"kit merge lands on it, kit push pushes it")
    if not pr:
        return 0
    push_branch(root, key)
    print(f"  draft PR: {ensure_pr(root, key, summary)}")
    return 0


def task(root, summary, body=None, kind=None):
    need_epic_flow(root)
    epic = kit.active_epic(root)
    if not epic:
        raise EpicError("no active epic: `kit epic start KEY` first")
    j = jira()
    key = j.create(summary, kind or j.child_type, parent=epic, body=body)
    print(key)
    print(f"filed {key} under {epic}: {one_line(summary)} ({j.url(key)}); start its commits with \"{key}: \"",
          file=sys.stderr)
    return 0


def status(root):
    need_epic_flow(root)
    epic, home = kit.active_epic(root), kit.home_branch(root)
    if not epic:
        print(f"no active epic; {root.name}'s {home} moves only by PR. `kit epic start KEY` (or --new SUMMARY)")
        return 0
    j = jira()
    issue = j.issue(epic) or {"summary": "", "status": "?"}
    base = f"refs/remotes/origin/{home}"
    print(f"epic {epic}: {issue['summary']} [{issue['status']}] {j.url(epic)}")
    print(f"  branch {epic} at {holder(root, epic) or '(no worktree)'}: "
          f"↑{kit.ahead_count(root, f'refs/heads/{epic}', base)} ↓{kit.ahead_count(root, base, f'refs/heads/{epic}')} "
          f"origin/{home}")
    r = gh(root, "pr", "list", "--head", epic, "--state", "all", "--json", "url,state,isDraft", "--limit", "1")
    prs = json.loads(r.stdout or "[]") if r.returncode == 0 else []
    print(f"  PR: {prs[0]['url']} ({'draft' if prs[0]['isDraft'] else prs[0]['state'].lower()})" if prs else
          "  PR: none (kit push opens one)")
    kids = j.children(epic)
    print(f"  {len(kids)} child issue(s):")
    for k, v in kids.items():
        print(f"    {k} [{v['status']}] {v['summary']}")
    try:
        n = check_branch(root, epic, base)
        print(f"  {n} commit(s) not on origin/{home}, each naming a child of {epic}")
    except EpicError as e:
        print(f"  {e}")
    return 0


def ready(root):
    need_epic_flow(root)
    epic = kit.active_epic(root)
    if not epic:
        raise EpicError("no active epic")
    url = find_pr(root, epic)
    if not url:
        raise EpicError(f"{epic} has no open PR: `kit push` opens one")
    r = gh(root, "pr", "ready", url)
    if r.returncode:
        raise EpicError(f"gh pr ready: {(r.stderr or r.stdout).strip()}")
    print(f"{url} is ready for review")
    return 0


def stop(root):
    epic = kit.active_epic(root)
    kit.run_git(root, "config", "--unset", "devkit.mainPinned")
    print(f"no active epic{f' (was {epic}; its branch, worktree and PR stay)' if epic else ''}")
    return 0


def main(argv):
    if argv and argv[0] == "epic":
        argv = argv[1:]
    if not argv or argv[0] in ("-h", "--help"):
        print(__doc__)
        return 0
    cmd, rest = argv[0], argv[1:]
    top = kit.toplevel(os.getcwd())
    if not top:
        print("kit epic: not in a git checkout", file=sys.stderr)
        return 2
    root = kit.root_of(top)

    def opt(name):
        if name in rest:
            i = rest.index(name)
            if i + 1 >= len(rest):
                raise EpicError(f"{name} needs a value")
            val = rest[i + 1]
            del rest[i:i + 2]
            return val
        return None

    try:
        if cmd == "start":
            body, new = opt("--body"), opt("--new")
            no_pr = "--no-pr" in rest
            args = [a for a in rest if not a.startswith("--")]
            if not new and len(args) != 1:
                raise EpicError("kit epic start KEY | --new SUMMARY [--body TEXT]")
            return start(root, args[0] if not new else None, new, body, pr=not no_pr)
        if cmd == "task":
            body, kind = opt("--body"), opt("--type")
            if not rest:
                raise EpicError("kit epic task SUMMARY [--body TEXT] [--type TYPE]")
            return task(root, " ".join(rest), body, kind)
        if cmd == "status":
            return status(root)
        if cmd == "ready":
            return ready(root)
        if cmd == "stop":
            return stop(root)
    except EpicError as e:
        print(f"kit epic: {e}", file=sys.stderr)
        return 1
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
