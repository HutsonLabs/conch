"""The epic flow (bin/epic.py and its hooks in kit, tidy and the guard): main moves only by PR, work lands
on a branch named for its Jira epic, every commit names a child issue. Jira is a local fake server,
gh a fake on PATH, origin a bare repo under an owner listed in epics.toml."""
import json
import os
import re
import shutil
import subprocess
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from kittest import KitCase


class FakeJira:
    """Just enough of Jira Cloud's REST API v3: get an issue, create one, search children by parent."""

    def __init__(self):
        self.issues = {"QF-1": {"summary": "Big feature", "type": "Epic", "parent": None},
                       "QF-9": {"summary": "Other epic's task", "type": "Task", "parent": "QF-50"},
                       "QF-50": {"summary": "Other epic", "type": "Epic", "parent": None}}
        self.next, self.created = 100, []
        fake = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def reply(self, code, data):
                body = json.dumps(data).encode()
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                m = re.match(r"/rest/api/3/issue/([^?]+)", self.path)
                i = m and fake.issues.get(m.group(1))
                if not i:
                    return self.reply(404, {"errorMessages": ["Issue does not exist"]})
                self.reply(200, {"key": m.group(1), "fields": fake.fields(i)})

            def do_POST(self):
                data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                if self.path == "/rest/api/3/issue":
                    f = data["fields"]
                    key = f"{f['project']['key']}-{fake.next}"
                    fake.next += 1
                    fake.issues[key] = {"summary": f["summary"], "type": f["issuetype"]["name"],
                                        "parent": (f.get("parent") or {}).get("key")}
                    fake.created.append(key)
                    return self.reply(201, {"key": key})
                if self.path == "/rest/api/3/search/jql":
                    parent = re.match(r"parent = (\S+)", data["jql"]).group(1)
                    return self.reply(200, {"isLast": True, "issues": [
                        {"key": k, "fields": fake.fields(v)} for k, v in fake.issues.items() if v["parent"] == parent]})
                self.reply(404, {})

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"

    @staticmethod
    def fields(i):
        return {"summary": i["summary"], "issuetype": {"name": i["type"]}, "status": {"name": "To Do"},
                "parent": {"key": i["parent"]} if i["parent"] else None}


class EpicCase(KitCase):
    def setUp(self):
        super().setUp()
        self.jira = FakeJira()
        self.addCleanup(self.jira.server.shutdown)
        self.write(self.home / ".config" / "devkit" / "epics.toml",
                   f'owners = ["qflowsystems"]\n[jira]\nsite = "{self.jira.url}"\nemail = "me@test.invalid"\n'
                   f'project = "QF"\n')
        os.environ["JIRA_API_TOKEN"] = "test-token"
        self.addCleanup(os.environ.pop, "JIRA_API_TOKEN", None)
        self.ghlog = self.tmp / "gh.log"
        gh = self.write(self.tmp / "fakebin" / "gh", f"""#!/bin/sh
echo "$*" >> {self.ghlog}
case "$1 $2" in
  "pr list") if [ -f {self.tmp}/pr-open ]; then echo '[{{"url":"https://github.test/pr/7","isDraft":true,"state":"OPEN"}}]'; else echo '[]'; fi ;;
  "pr create") touch {self.tmp}/pr-open; echo https://github.test/pr/7 ;;
  "pr ready") echo ok ;;
esac
""")
        gh.chmod(0o755)
        os.environ["PATH"] = f"{gh.parent}:{os.environ['PATH']}"
        self.root = self.repo(files={"f": "a\n"})
        self.origin = self.tmp / "qflowsystems" / "repo.git"
        self.origin.parent.mkdir()
        self.git(self.tmp, "init", "-q", "--bare", "-b", "main", str(self.origin))
        self.git(self.root, "remote", "add", "origin", str(self.origin))
        self.git(self.root, "push", "-q", "-u", "origin", "main")
        self.git(self.root, "remote", "set-head", "origin", "main")

    def remote_heads(self):
        out = self.git(self.origin, "for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads/")
        return dict(l.split() for l in out.splitlines())

    def epic_checkout(self, epic):
        """A git worktree on the epic's branch, as kit made one before epics were only branches."""
        wt = self.root / ".worktrees" / epic
        self.git(self.root, "worktree", "add", "-q", str(wt), epic)
        return wt

    def start(self, *args):
        return self.kit("epic", "start", *args, cwd=self.root, check=True)

    def guard(self, command, cwd=None):
        r = self.kit("hook", "guard", cwd=cwd or self.root,
                     input={"tool_name": "Bash", "cwd": str(cwd or self.root), "tool_input": {"command": command}})
        return json.loads(r.stdout)["hookSpecificOutput"]["permissionDecisionReason"] if r.stdout.strip() else None


class FlowTest(EpicCase):
    def test_owner_listed_takes_the_epic_flow_and_main_is_home(self):
        r = self.kit("main", cwd=self.root, check=True)
        self.assertIn("main  (epic flow, no active epic", r.stdout)

    def test_unlisted_owner_keeps_the_main_flow(self):
        self.write(self.home / ".config" / "devkit" / "epics.toml", 'owners = ["someoneelse"]\n')
        self.assertIn("(detected)", self.kit("main", cwd=self.root, check=True).stdout)

    def test_devkit_toml_flow_wins(self):
        self.write(self.root / ".devkit.toml", 'flow = "main"\n')
        self.assertNotIn("epic flow", self.kit("main", cwd=self.root, check=True).stdout)


class StartTest(EpicCase):
    def test_start_existing_epic_makes_branch_and_pr_and_pins_it(self):
        r = self.start("QF-1")
        self.assertIn("draft PR: https://github.test/pr/7", r.stdout)
        self.assertFalse((self.root / ".worktrees" / "QF-1").exists(), "an epic is a branch, checked out nowhere")
        self.assertEqual(self.git(self.root, "log", "-1", "--format=%s", "QF-1"), "QF-1: start epic: Big feature")
        self.assertIn("QF-1", self.remote_heads())
        self.assertEqual(self.remote_heads()["main"], self.git(self.root, "rev-parse", "main"))
        self.assertIn("pr create --draft --base main --head QF-1 --title QF-1: Big feature", self.ghlog.read_text())
        self.assertIn("QF-1  (the active epic", self.kit("main", cwd=self.root, check=True).stdout)
        self.assertEqual(self.git(self.root, "branch", "--show-current"), "main")

    def test_start_new_files_the_epic(self):
        r = self.start("--new", "Brand new thing", "--no-pr")
        self.assertIn("filed epic QF-100", r.stdout)
        self.assertEqual(self.jira.issues["QF-100"]["type"], "Epic")
        self.assertEqual(self.git(self.root, "log", "-1", "--format=%s", "QF-100"), "QF-100: start epic: Brand new thing")

    def test_start_refuses_a_non_epic(self):
        r = self.kit("epic", "start", "QF-9", cwd=self.root)
        self.assertEqual(r.returncode, 1)
        self.assertIn("not an Epic", r.stderr)

    def test_task_files_a_child_and_prints_its_key(self):
        self.start("QF-1", "--no-pr")
        r = self.kit("epic", "task", "Do a thing", cwd=self.root, check=True)
        self.assertEqual(r.stdout.strip(), "QF-100")
        self.assertEqual(self.jira.issues["QF-100"]["parent"], "QF-1")


class MergeTest(EpicCase):
    def setUp(self):
        super().setUp()
        self.start("QF-1")

    def test_merge_files_a_child_for_an_unprefixed_commit(self):
        wt = self.worktree(self.root, "a", base="QF-1")
        self.commit(wt, "x", "x\n", "Add the x file")
        self.kit("merge", "worktree-a", cwd=self.root, check=True)
        self.assertEqual(self.git(self.root, "log", "-1", "--format=%s", "QF-1"), "QF-100: Add the x file")
        self.assertEqual(self.jira.issues["QF-100"], {"summary": "Add the x file", "type": "Task", "parent": "QF-1"})
        self.assertEqual(self.git(self.root, "rev-parse", "main"), self.git(self.root, "rev-parse", "origin/main"))

    def test_merge_keeps_a_child_key(self):
        self.kit("epic", "task", "Thing", cwd=self.root, check=True)
        wt = self.worktree(self.root, "b", base="QF-1")
        self.commit(wt, "y", "y\n", "QF-100: the thing")
        self.kit("merge", "worktree-b", cwd=self.root, check=True)
        self.assertEqual(self.git(self.root, "log", "-1", "--format=%s", "QF-1"), "QF-100: the thing")
        self.assertEqual(self.jira.created, ["QF-100"])

    def test_merge_refuses_another_epics_child(self):
        wt = self.worktree(self.root, "c", base="QF-1")
        self.commit(wt, "z", "z\n", "QF-9: not ours")
        r = self.kit("merge", "worktree-c", cwd=self.root)
        self.assertEqual(r.returncode, 1)
        self.assertIn("QF-9 is not a child of QF-1", r.stderr)

    def test_merge_refuses_main_with_no_epic(self):
        self.kit("epic", "stop", cwd=self.root, check=True)
        wt = self.worktree(self.root, "d")
        self.commit(wt, "d", "d\n")
        r = self.kit("merge", "worktree-d", cwd=self.root)
        self.assertEqual(r.returncode, 2)
        self.assertIn("only by pull request", r.stderr)


class PushTest(EpicCase):
    def test_push_pushes_the_epic_never_main(self):
        self.start("QF-1")
        main_before = self.remote_heads()["main"]
        wt = self.worktree(self.root, "a", base="QF-1")
        self.commit(wt, "x", "x\n", "Add x")
        self.kit("merge", "worktree-a", cwd=self.root, check=True)
        r = self.kit("push", cwd=self.root, check=True)
        self.assertIn("pushed QF-1", r.stdout)
        self.assertIn("PR: https://github.test/pr/7", r.stdout)
        self.assertEqual(self.remote_heads()["QF-1"], self.git(self.root, "rev-parse", "QF-1"))
        self.assertEqual(self.remote_heads()["main"], main_before)

    def test_push_refuses_an_unprefixed_commit_on_the_epic(self):
        self.start("QF-1")
        self.commit(self.epic_checkout("QF-1"), "q", "q\n", "sneaky")
        r = self.kit("push", cwd=self.root)
        self.assertEqual(r.returncode, 1)
        self.assertIn("sneaky  (no child issue key)", r.stderr)

    def test_push_without_an_epic_refuses(self):
        r = self.kit("push", cwd=self.root)
        self.assertEqual(r.returncode, 2)
        self.assertIn("only by pull request", r.stderr)

    def test_tidy_never_pushes_main_and_keeps_a_fresh_epic(self):
        self.start("QF-1")
        self.kit("epic", "stop", cwd=self.root, check=True)
        self.commit(self.root, "m", "m\n", "on main")
        before = self.remote_heads()
        r = self.kit("tidy", cwd=self.root)
        self.assertIn("moves only by pull request", r.stdout)
        self.assertEqual(self.remote_heads(), before)
        self.assertTrue(self.git(self.root, "rev-parse", "-q", "--verify", "refs/heads/QF-1"))


class GuardTest(EpicCase):
    def test_commit_on_main_is_denied(self):
        self.assertIn("moves only by pull request", self.guard("git commit -m 'x'"))

    def test_push_to_main_is_denied(self):
        self.assertIn("moves only by pull request", self.guard("git push origin main"))
        self.assertIn("moves only by pull request", self.guard("git push origin HEAD:refs/heads/main"))

    def test_commit_on_the_epic_needs_a_child_key(self):
        self.start("QF-1", "--no-pr")
        wt = self.epic_checkout("QF-1")
        self.assertIn("Jira child issue", self.guard("git commit -m 'no key'", cwd=wt))
        self.assertIsNone(self.guard("git commit -m 'QF-100: keyed'", cwd=wt))

    def test_switching_the_main_checkout_to_the_epic_is_denied(self):
        self.start("QF-1", "--no-pr")
        self.assertIn("`git switch`", self.guard("git switch QF-1"))


class NoTrackerTest(EpicCase):
    """The epic flow with no [jira]: an epic is just a branch, named freely, and commits need no key."""

    def setUp(self):
        super().setUp()
        self.write(self.home / ".config" / "devkit" / "epics.toml", 'owners = ["qflowsystems"]\n')

    def test_start_new_names_the_branch_after_the_summary(self):
        self.start("--new", "Faster, better search")
        self.assertEqual(self.git(self.root, "log", "-1", "--format=%s", "faster-better-search"), "start epic: Faster, better search")
        self.assertIn("--head faster-better-search --title Faster, better search", self.ghlog.read_text())
        self.assertIn("faster-better-search  (the active epic", self.kit("main", cwd=self.root, check=True).stdout)
        self.assertIn("epic faster-better-search: Faster, better search",
                      self.kit("epic", "status", cwd=self.root, check=True).stdout)
        self.assertEqual(self.jira.created, [])

    def test_merge_and_push_need_no_key(self):
        self.start("search", "--no-pr")
        main_before = self.remote_heads()["main"]
        wt = self.worktree(self.root, "a", base="search")
        self.commit(wt, "x", "x\n", "Add x")
        self.kit("merge", "worktree-a", cwd=self.root, check=True)
        self.assertEqual(self.git(self.root, "log", "-1", "--format=%s", "search"), "Add x")
        self.assertIn("pushed search", self.kit("push", cwd=self.root, check=True).stdout)
        self.assertEqual(self.remote_heads()["search"], self.git(self.root, "rev-parse", "search"))
        self.assertEqual(self.remote_heads()["main"], main_before)

    def test_guard_still_protects_main_but_asks_for_no_key(self):
        self.start("search", "--no-pr")
        self.assertIsNone(self.guard("git commit -m 'no key'", cwd=self.epic_checkout("search")))
        self.assertIn("`git push`", self.guard("git push origin main"))

    def test_task_says_there_is_no_tracker(self):
        self.start("search", "--no-pr")
        r = self.kit("epic", "task", "Thing", cwd=self.root)
        self.assertEqual(r.returncode, 1)
        self.assertIn("no tracker", r.stderr)

    def test_start_refuses_main(self):
        self.assertIn("not a branch name", self.kit("epic", "start", "main", cwd=self.root).stderr)


@unittest.skipUnless(shutil.which("jj"), "jj isn't installed")
class JjEpicTest(EpicCase):
    """An epic in a jj repo: agent work lands from jj workspaces, while the epic's branch stays checked out
    in its own git worktree."""

    def setUp(self):
        super().setUp()
        cfg = self.write(self.tmp / "jjconfig.toml", "")
        extra = {"JJ_CONFIG": str(cfg), "JJ_USER": "kit test", "JJ_EMAIL": "kit@test.invalid", "KIT_JJ": shutil.which("jj")}
        self._saved.update({k: os.environ.get(k) for k in extra if k not in self._saved})
        os.environ.update(extra)
        self.kit("jj", "adopt", self.root, check=True)

    def ws(self, name):
        r = self.kit("hook", "worktree-create", input={"name": name, "cwd": str(self.root)},
                     env={"CLAUDE_PROJECT_DIR": str(self.root)}, check=True)
        return Path(r.stdout.strip().splitlines()[-1])

    def jj(self, cwd, *args):
        return subprocess.run([shutil.which("jj"), "--no-pager", "--color=never", *args], cwd=str(cwd),
                              capture_output=True, text=True, check=True).stdout.strip()

    def trunk(self):
        return self.jj(self.root, "config", "get", 'revset-aliases."trunk()"')

    def test_trunk_follows_the_epic(self):
        self.assertIn('"main"', self.trunk())
        self.start("QF-1", "--no-pr")
        self.assertIn('"QF-1"', self.trunk())
        self.kit("epic", "stop", cwd=self.root, check=True)
        self.assertIn('"main"', self.trunk())

    def test_landing_carries_the_epics_worktree_along(self):
        self.start("QF-1", "--no-pr")
        epic = self.epic_checkout("QF-1")
        a = self.ws("a")
        self.write(a / "x", "x\n")
        self.jj(a, "describe", "-m", "Add x")
        self.kit("merge", "a", cwd=self.root, check=True)
        self.assertEqual(self.git(epic, "branch", "--show-current"), "QF-1")
        self.assertEqual(self.git(epic, "log", "-1", "--format=%s"), "QF-100: Add x")
        self.assertEqual(self.git(epic, "status", "--porcelain"), "")
        self.assertEqual((epic / "x").read_text(), "x\n")

    def test_a_stack_is_one_commit_only_where_each_would_need_an_issue(self):
        self.start("QF-1", "--no-pr")
        for name, toml, want in (("a", None, 1), ("b", 'owners = ["qflowsystems"]\n', 2)):
            if toml:
                self.write(self.home / ".config" / "devkit" / "epics.toml", toml)
            before = self.git(self.root, "rev-parse", "QF-1")
            ws = self.ws(name)
            for f in ("x", "y"):
                self.write(ws / f"{name}{f}", "1\n")
                self.jj(ws, "commit", "-m", f"Add {name}{f}")
            self.kit("merge", name, cwd=self.root, check=True)
            self.assertEqual(int(self.git(self.root, "rev-list", "--count", f"{before}..QF-1")), want)

    def test_landing_never_overwrites_edits_in_the_epics_worktree(self):
        self.start("QF-1", "--no-pr")
        epic = self.epic_checkout("QF-1")
        a = self.ws("a")
        self.write(a / "x", "theirs\n")
        self.jj(a, "describe", "-m", "Add x")
        self.write(epic / "x", "mine\n")
        before = self.git(self.root, "rev-parse", "QF-1")
        r = self.kit("merge", "a", cwd=self.root)
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn(str(epic), r.stderr)
        self.assertEqual((epic / "x").read_text(), "mine\n")
        self.assertEqual(self.git(self.root, "rev-parse", "QF-1"), before)
        self.assertTrue((a / "x").exists())


if __name__ == "__main__":
    unittest.main()
