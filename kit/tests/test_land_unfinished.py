"""What the stop hooks and kit merge must never land: the work of an agent that is still going, and
someone's bookmarked, parked changes under it."""
import json
import os
import shlex
import threading
import time
import unittest
from pathlib import Path

from kittest import KitCase
from test_jj import JjCase


def entry(kind, stop=None, *blocks, **extra):
    content = [{"type": b, **({"text": "x"} if b == "text" else {})} for b in blocks]
    return {"type": kind, "message": {"role": kind, "content": content, "stop_reason": stop}, **extra}


ASKED = entry("user", None, "text")
CALLING = entry("assistant", "tool_use", "text")  # the text before a tool call that is still being written
RESULT = entry("user", None, "tool_result")
DONE = entry("assistant", "end_turn", "text")


def call(name, i):
    return {"type": "assistant", "message": {"role": "assistant", "id": "m1", "stop_reason": "tool_use",
                                             "content": [{"type": "tool_use", "id": i, "name": name, "input": {}}]}}


def result(i, **extra):
    return {"type": "user", "message": {"role": "user", "content": [
        {"type": "tool_result", "tool_use_id": i, "content": "x", **extra}]}}


ANSWER = call("StructuredOutput", "t9")  # how an agent with an output schema ends: no reply follows
ACCEPTED = {"type": "attachment", "attachment": {"type": "structured_output", "toolUseID": "t9", "data": {}}}
SESSION = "s1"


class UnfinishedCases:
    """An agent worktree `agent-ag1` with one change in it. A subclass gives self.root, self.wt and self.main()."""

    def stop(self, *entries, path=None, agent="ag1", **extra):
        subagents = self.tmp / "session" / "subagents"
        t = subagents / "agent-ag1.jsonl"
        self.agent(self.wt, "ag1", entries or (DONE,))
        if agent != "ag1":
            self.agent(None, agent, (DONE,))
        if entries:
            self.write(t, "".join(json.dumps(e) + "\n" for e in entries))
        data = {"cwd": str(self.wt), "session_id": "s1", "agent_id": agent, "last_assistant_message": "a summary",
                "transcript_path": str(self.tmp / "session.jsonl"), "agent_transcript_path": str(path or t), **extra}
        r = self.kit("hook", "subagent-stop", input=data, cwd=self.root)
        return json.loads(r.stdout) if r.stdout.strip() else {}

    def assertHeld(self, out):
        self.assertNotIn("decision", out)
        self.assertIn("not landed", out.get("systemMessage", ""))
        self.assertEqual(self.main(), self.before)
        self.assertEqual((self.wt / "x").read_text(), "1\n")

    def test_a_finished_agent_lands(self):
        self.assertIn("landed", self.stop(ASKED, CALLING, RESULT, DONE).get("systemMessage", ""))
        self.assertNotEqual(self.main(), self.before)

    def test_a_summary_written_mid_task_does_not_land(self):
        # Claude Code writes a compaction summary beside the running agent and fires SubagentStop for it.
        self.assertHeld(self.stop(ASKED, CALLING))
        self.assertHeld(self.stop(ASKED, CALLING, RESULT))
        self.assertHeld(self.stop(ASKED, DONE, ASKED))
        self.assertIn("landed", self.stop(ASKED, CALLING, RESULT, DONE).get("systemMessage", ""))

    def test_a_worktree_with_nothing_to_land_stays_while_its_agent_works(self):
        self.drop_work()
        self.stop(ASKED, CALLING)
        self.assertTrue(self.wt.exists())
        self.stop(ASKED, DONE)
        self.assertFalse(self.wt.exists())

    def test_another_agent_ending_in_the_worktree_does_not_land_it(self):
        other = self.tmp / "session" / "subagents" / "agent-other.jsonl"
        self.write(other, json.dumps(DONE) + "\n")
        self.assertHeld(self.stop(ASKED, CALLING, path=other, agent="other"))

    def test_an_unreadable_transcript_does_not_land(self):
        self.assertHeld(self.stop(path=self.tmp / "nope.jsonl"))

    def test_an_agent_waiting_for_its_background_command_does_not_land(self):
        started = {**RESULT, "toolUseResult": {"backgroundTaskId": "b1"}}
        def running(i):
            return [{"id": i, "type": "shell", "status": "running"}]
        self.assertHeld(self.stop(ASKED, CALLING, started, DONE, background_tasks=running("b1")))
        out = self.stop(ASKED, CALLING, started, DONE, background_tasks=running("someone-elses"))
        self.assertIn("landed", out.get("systemMessage", ""))


    # An agent with an output schema ends in a StructuredOutput call.
    def test_a_structured_output_ends_the_work(self):
        self.assertIn("landed", self.stop(ASKED, ANSWER, ACCEPTED, result("t9")).get("systemMessage", ""))
        self.assertNotEqual(self.main(), self.before)

    def test_a_structured_output_whose_result_is_not_written_yet_ends_the_work(self):
        self.assertIn("landed", self.stop(ASKED, CALLING, RESULT, ANSWER).get("systemMessage", ""))
        self.assertNotEqual(self.main(), self.before)

    def test_a_refused_structured_output_does_not_end_the_work(self):
        bad = result("t9", is_error=True)
        self.assertHeld(self.stop(ASKED, ANSWER, bad))
        self.assertHeld(self.stop(ASKED, ANSWER, ACCEPTED, result("t9"), ASKED))  # asked for more since
        self.assertIn("landed", self.stop(ASKED, ANSWER, bad, call("StructuredOutput", "t10"), result("t10"))["systemMessage"])

    def test_a_structured_output_refused_while_the_hook_reads_does_not_end_the_work(self):
        t = self.tmp / "session" / "subagents" / "agent-ag1.jsonl"

        def late():
            time.sleep(0.7)
            with open(t, "a") as f:
                f.write(json.dumps(result("t9", is_error=True)) + "\n")
        w = threading.Thread(target=late)
        w.start()
        out = self.stop(ASKED, ANSWER)
        w.join()
        self.assertHeld(out)

    def test_a_structured_output_beside_a_running_call_does_not_end_the_work(self):
        self.assertHeld(self.stop(ASKED, call("Bash", "t8"), ANSWER, result("t9")))
        self.assertIn("landed", self.stop(ASKED, call("Bash", "t8"), ANSWER, result("t8"), result("t9"))["systemMessage"])

    # One that hands its report back ends in a SubagentHandback call, whose result entry says it ends the turn.
    def test_a_handback_ends_the_work(self):
        back = {**result("t7"), "toolEndsTurn": True}
        self.assertHeld(self.stop(ASKED, call("SubagentHandback", "t7"), {**result("t7", is_error=True), "toolEndsTurn": True}))
        self.assertHeld(self.stop(ASKED, call("SubagentHandback", "t7"), result("t7")))  # nothing says it ended the turn
        self.assertHeld(self.stop(ASKED, call("Bash", "t8"), call("SubagentHandback", "t7"), back))  # a call beside it runs
        self.assertHeld(self.stop(ASKED, call("SubagentHandback", "t7"), back, ASKED))  # asked for more since
        self.assertIn("landed", self.stop(ASKED, call("SubagentHandback", "t7"), back)["systemMessage"])
        self.assertNotEqual(self.main(), self.before)

    def test_only_a_newline_ends_a_transcript_line(self):
        # JSON may hold U+2028, U+2029 and U+0085 as they are, and Claude Code writes them so.
        path = self.tmp / "session" / "subagents" / "raw.jsonl"

        def stop(*entries, **extra):
            self.write(path, "".join(json.dumps(e, ensure_ascii=False) + "\n" for e in entries))
            return self.stop(path=path, **extra)
        for c in "\u2028\u2029\u0085":
            started = {**RESULT, "toolUseResult": {"backgroundTaskId": "b1", "stdout": f"a{c}b"}}
            self.assertHeld(stop(ASKED, started, DONE, background_tasks=[{"id": "b1", "type": "shell", "status": "running"}]))
        said = entry("assistant", "end_turn", "text")
        said["message"]["content"][0]["text"] = "a\u2028b\u2029c\u0085d"
        self.assertIn("landed", stop(ASKED, CALLING, RESULT, said).get("systemMessage", ""))
        self.assertNotEqual(self.main(), self.before)

    def test_an_agent_cut_off_by_an_api_error_does_not_land(self):
        # "You've hit your limit": Claude Code writes it as a last assistant message.
        cut = {**entry("assistant", "stop_sequence", "text"), "isApiErrorMessage": True, "error": "rate_limit"}
        self.assertHeld(self.stop(ASKED, CALLING, RESULT, cut))
        self.assertIn("landed", self.stop(ASKED, CALLING, RESULT, cut, ASKED, DONE)["systemMessage"])

    def test_held_work_says_how_to_land_it(self):
        self.assertIn("kit merge", self.stop(ASKED, CALLING)["systemMessage"])

    # Whose worktree it is. A session's own (`claude --worktree channels`) is where its helpers end too.
    def named(self, name="channels"):
        wt = self.make(name)
        self.fill(wt)
        return wt

    def end_in(self, wt, fields):
        data = {"cwd": str(wt), "session_id": SESSION, "last_assistant_message": "done", **fields}
        r = self.kit("hook", "subagent-stop", input=data, cwd=self.root)
        return json.loads(r.stdout) if r.stdout.strip() else {}

    def assertKept(self, wt, out):
        self.assertNotIn("decision", out)
        self.assertEqual(self.main(), self.before)
        self.assertEqual((wt / "h").read_text(), "half\n")

    def test_a_helper_ending_in_the_sessions_worktree_does_not_land_it(self):
        wt = self.named()
        out = self.end_in(wt, self.agent(None, "helper"))
        self.assertKept(wt, out)
        self.assertIn("not landed", out["systemMessage"])
        # The session's own stop is what lands it.
        t = self.write(self.tmp / "session.jsonl", json.dumps(DONE) + "\n")
        r = self.kit("hook", "stop", input={"cwd": str(wt), "session_id": SESSION, "transcript_path": str(t),
                                            "last_assistant_message": "done"}, cwd=wt)
        self.assertIn("landed", json.loads(r.stdout)["systemMessage"])
        self.assertTrue(wt.exists())

    def test_a_helper_of_a_subagent_does_not_land_its_parents_worktree(self):
        wt = self.named("wf_1-1")
        self.assertKept(wt, self.end_in(wt, self.agent(None, "helper", inherited=wt)))

    def test_a_helper_with_nothing_to_land_says_nothing_and_removes_nothing(self):
        wt = self.make("channels")
        self.assertEqual(self.end_in(wt, self.agent(None, "helper")), {})
        self.assertTrue(wt.exists())

    def test_an_agent_nobody_can_place_is_held_and_says_how_to_land(self):
        wt = self.named()
        fields = self.agent(None, "who")
        Path(fields["agent_transcript_path"][:-len(".jsonl")] + ".meta.json").unlink()
        for f in (fields, {"agent_id": "who"}):
            out = self.end_in(wt, f)
            self.assertKept(wt, out)
            self.assertIn("kit merge", out["systemMessage"])

    def test_the_agent_a_named_worktree_was_made_for_lands_it(self):
        for name in ("wf_1-1", "feat"):
            wt = self.make(name)
            self.write(wt / name, "1\n")
            self.save(wt)
            out = self.end_in(wt, self.agent(wt, "a-" + name))
            self.assertIn("landed", out.get("systemMessage", ""), name)
            self.assertFalse(wt.exists())

    def session_stop(self, wt, *tasks, active=False, entries=None):
        """The Stop of the session that runs in `wt`, which started a dev server (b1), a build (b2) and an agent (ag9)."""
        ids = [{"backgroundTaskId": "b1"}, {"backgroundTaskId": "b2"}, {"agentId": "ag9"}]
        entries = entries or [ASKED, *({**RESULT, "toolUseResult": i} for i in ids), DONE]
        t = self.write(self.tmp / "session.jsonl", "".join(json.dumps(e) + "\n" for e in entries))
        r = self.kit("hook", "stop", cwd=wt, input={
            "cwd": str(wt), "session_id": SESSION, "transcript_path": str(t), "last_assistant_message": "done",
            "stop_hook_active": active, "background_tasks": list(tasks)})
        return json.loads(r.stdout) if r.stdout.strip() else {}

    def test_a_session_is_told_once_which_task_holds_its_work_and_how_to_land_it(self):
        wt = self.named()
        server = {"id": "b1", "type": "shell", "status": "running", "description": "Dev server", "command": "npm run dev"}
        build = {"id": "b2", "type": "shell", "status": "running", "description": "Build"}
        out = self.session_stop(wt, server)
        self.assertEqual(out.get("decision"), "block", out)
        for words in ("b1", "npm run dev", "TaskStop", "finish again"):
            self.assertIn(words, out["reason"])
        self.assertNotIn("kit merge", out["reason"])  # that would land it under the task, and remove the worktree
        # Told: the retry and every later turn get the note, another task or not.
        for tasks, active in (([server], True), ([server], False), ([server, build], False)):
            out = self.session_stop(wt, *tasks, active=active)
            self.assertKept(wt, out)
            self.assertIn("npm run dev", out["systemMessage"])
        self.assertIn("Build", out["systemMessage"])
        # The task stopped, as it was told: the work lands, and the session keeps its worktree.
        self.assertIn("landed", self.session_stop(wt)["systemMessage"])
        self.assertNotEqual(self.main(), self.before)
        self.assertTrue(wt.exists())
        # Another hold is told of again.
        self.write(wt / "h2", "1\n")
        self.save(wt)
        self.assertEqual(self.session_stop(wt, server).get("decision"), "block")

    def test_a_session_with_unfinished_work_is_not_told_to_stop_it(self):
        wt = self.named()
        server = {"id": "b1", "type": "shell", "status": "running", "command": "npm run dev"}
        helper = {"id": "ag9", "type": "subagent", "status": "running", "description": "a helper"}
        self.assertKept(wt, self.session_stop(wt, helper))
        self.assertKept(wt, self.session_stop(wt, server, helper))
        self.assertKept(wt, self.session_stop(wt, server, entries=[ASKED, CALLING]))
        # A retry of some other block isn't blocked, and doesn't use up the telling.
        self.assertKept(wt, self.session_stop(wt, server, active=True))
        self.assertEqual(self.session_stop(wt, server).get("decision"), "block")

    def test_a_session_with_nothing_to_land_hears_nothing_of_its_tasks(self):
        self.assertEqual(self.session_stop(self.make("channels"), {"id": "b1", "type": "shell", "status": "running"}), {})

    def test_a_claude_run_inside_an_agents_worktree_does_not_land_it(self):
        # An agent that starts `claude -p` in its worktree: another session, ending mid-task.
        self.own(self.wt, "the-parent")
        r = self.kit("hook", "stop", input={"cwd": str(self.wt), "session_id": SESSION, "last_assistant_message": "hi"},
                     cwd=self.wt)
        self.assertHeld(json.loads(r.stdout))

    def test_the_parent_stopping_in_a_running_agents_worktree_does_not_land_it(self):
        self.own(self.wt, SESSION)
        r = self.kit("hook", "stop", input={"cwd": str(self.wt), "session_id": SESSION, "last_assistant_message": "hi",
                                            "background_tasks": [{"id": "ag1", "type": "subagent", "status": "running"}]},
                     cwd=self.wt)
        self.assertHeld(json.loads(r.stdout))


class GitUnfinishedTest(UnfinishedCases, KitCase):
    def setUp(self):
        super().setUp()
        self.root = self.repo(files={"f": "a\n"})
        self.wt = self.worktree(self.root, "agent-ag1")
        self.commit(self.wt, "x", "1\n")
        self.before = self.main()

    def make(self, name):
        return self.worktree(self.root, name)

    def save(self, wt):
        self.git(wt, "add", "-A")
        self.git(wt, "commit", "-qm", "work")

    def fill(self, wt):
        self.commit(wt, "h", "half\n")

    def own(self, wt, session):
        self.git(self.root, "config", f"branch.worktree-{wt.name}.claudeSession", session)

    def drop_work(self):
        self.git(self.wt, "reset", "-q", "--hard", "main")

    def main(self):
        return self.git(self.root, "rev-parse", "main")


class JjUnfinishedTest(UnfinishedCases, JjCase):
    def setUp(self):
        super().setUp()
        self.root = self.repo("unfinished", files={"f": "a\n"})
        self.adopt(self.root)
        self.wt = self.ws("agent-ag1", self.root)
        self.change(self.wt, "x", "1\n", "add x")
        self.before = self.main()

    def main(self):
        return self.git(self.root, "rev-parse", "main")

    def drop_work(self):
        self.jj(self.wt, "new", "main")

    def make(self, name):
        return self.ws(name, self.root)

    def save(self, wt):
        self.jj(wt, "commit", "-m", "work")

    def fill(self, wt):
        self.change(wt, "h", "half\n", "half")

    def own(self, wt, session):
        self.git(self.root, "config", f"devkitWorkspace.{wt.name}.claudeSession", session)

    def bookmarks(self):
        return self.jj(self.root, "bookmark", "list", "-T", 'name ++ " " ++ normal_target.commit_id() ++ "\\n"')

    def review(self):
        return [b for b in self.bookmarks().splitlines() if b.startswith("review/")]

    def park(self):
        """Two changes another workspace made and bookmarked for review, with the agent's own on top."""
        other = self.ws("other", self.root)
        for n in ("one", "two"):
            self.change(other, n, "1\n", "add " + n)
            self.jj(other, "bookmark", "create", "review/" + n, "-r", "@-")
        self.jj(self.wt, "new", "review/two")
        self.change(self.wt, "z", "1\n", "add z")

    def test_someone_elses_parked_changes_are_not_landed_nor_their_bookmarks_moved(self):
        self.park()
        before = self.bookmarks()
        out = self.stop(ASKED, DONE)
        self.assertEqual(out.get("decision"), "block", out)  # the agent can fix it: told once
        self.assertIn("review/one, review/two", out["reason"])
        out = self.stop(ASKED, DONE, stop_hook_active=True)
        self.assertNotIn("decision", out)
        self.assertIn("not landed", out["systemMessage"])
        for args in ((), ("--no-squash",)):
            r = self.kit("merge", *args, "agent-ag1", cwd=self.root)
            self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
            self.assertIn("review/one, review/two", r.stderr)
        self.assertEqual((self.main(), self.bookmarks()), (self.before, before))
        jobs = json.loads(self.kit("jobs", "--json", cwd=self.root).stdout)["jobs"]
        self.assertTrue(jobs)
        for j in jobs:
            self.assertNotIn("[land] check", j["note"])

    def test_the_command_it_names_lands_the_agents_own_changes_alone(self):
        self.park()
        parked = self.review()
        why = self.stop(ASKED, DONE)["reason"]
        cmd = next(c for c in why.split("`") if c.startswith("jj rebase"))
        self.jj(self.wt, *shlex.split(cmd)[1:])
        self.assertIn("landed", self.stop(ASKED, DONE).get("systemMessage", ""))
        self.assertEqual(self.git(self.root, "ls-tree", "--name-only", "main").split(), ["f", "z"])
        self.assertEqual(self.review(), parked)

    def test_parked_changes_land_when_asked_for(self):
        self.park()
        r = self.kit("merge", "--parked", "agent-ag1", cwd=self.root)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.git(self.root, "ls-tree", "--name-only", "main").split(), ["f", "one", "two", "z"])

    def test_the_agents_own_bookmarks_do_not_hold_its_work(self):
        self.jj(self.wt, "bookmark", "create", "mine", "-r", "@-")
        self.change(self.wt, "y", "1\n", "add y")
        self.jj(self.wt, "bookmark", "create", "tip", "-r", "@-")
        self.assertIn("landed", self.stop(ASKED, DONE).get("systemMessage", ""))
        self.assertEqual(self.git(self.root, "ls-tree", "--name-only", "main").split(), ["f", "x", "y"])

    def follow(self, words):
        """Run every command `words` gives, as an agent that takes it at its word."""
        for c in words.split("`")[1::2]:
            tool, *args = shlex.split(c)
            self.jj(self.wt, *args) if tool == "jj" else self.kit(*args, cwd=self.wt)

    def test_work_whose_origin_jj_dropped_is_not_called_someone_elses(self):
        self.jj(self.wt, "bookmark", "create", "mine", "-r", "@-")
        self.jj(self.wt, "op", "abandon", "@----..@-")  # what made it: the snapshot, the description, the new @
        r = self.kit("merge", "agent-ag1", cwd=self.root)
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        self.assertIn("(mine)", r.stderr)
        why = self.stop(ASKED, DONE)["reason"]
        for words in (r.stderr, why):
            for wrong in ("made in another workspace", "not agent-ag1's", "it has none", "jj new", "jj rebase"):
                self.assertNotIn(wrong, words)
        self.assertIn("kit merge --parked agent-ag1", why)
        # Left alone, it is kept; followed, it lands.
        self.assertHeld(self.stop(ASKED, DONE, stop_hook_active=True))
        self.follow(why)
        self.stop(ASKED, DONE)
        self.assertEqual(self.git(self.root, "ls-tree", "--name-only", "main").split(), ["f", "x"])

    def test_a_workspace_with_only_parked_changes_is_not_told_to_leave_them(self):
        self.park()
        self.jj(self.wt, "new", "review/two")  # its own change is elsewhere now
        why = self.stop(ASKED, DONE)["reason"]
        self.assertIn("review/one, review/two", why)
        self.assertNotIn("jj new", why)
        self.stop(ASKED, DONE)
        self.assertTrue(self.wt.exists())
        self.assertEqual(self.main(), self.before)

    def test_its_own_change_under_a_parked_one_is_not_left_behind(self):
        other = self.ws("other", self.root)
        self.jj(other, "new", self.jj(self.wt, "log", "--no-graph", "-r", "@-", "-T", "commit_id"))
        self.change(other, "one", "1\n", "add one")
        self.jj(other, "bookmark", "create", "review/one", "-r", "@-")
        self.jj(self.wt, "new", "review/one")
        self.change(self.wt, "z", "1\n", "add z")
        why = self.stop(ASKED, DONE)["reason"]
        self.assertIn("review/one", why)
        self.assertNotIn("jj rebase", why)  # z alone would land, and x go with the worktree
        self.follow(why)
        self.assertEqual(self.git(self.root, "ls-tree", "--name-only", "main").split(), ["f", "one", "x", "z"])

    def test_a_feature_target_behind_main_does_not_advise_deleting_main(self):
        self.jj(self.root, "bookmark", "create", "feature", "-r", "main")
        self.write(self.root / "m", "1\n")
        self.jj(self.root, "commit", "-m", "on main")
        self.jj(self.root, "bookmark", "set", "main", "-r", "@-")
        self.git(self.root, "symbolic-ref", "HEAD", "refs/heads/main")
        wt = self.make("late")
        self.change(wt, "y", "1\n", "add y")
        r = self.kit("merge", "--onto", "feature", cwd=wt)
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        self.assertNotIn("delete", r.stderr)
        self.assertIn("feature is behind main", r.stderr)
        cmd = next(c for c in r.stderr.split("`") if c.startswith("jj rebase"))
        self.jj(wt, *shlex.split(cmd)[1:])
        r = self.kit("merge", "--onto", "feature", cwd=wt)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.git(self.root, "ls-tree", "--name-only", "feature").split(), ["f", "y"])

    def test_a_pr_repo_keeps_updating_its_own_bookmark(self):
        self.git(self.tmp, "init", "-q", "--bare", "-b", "main", "origin.git")
        self.git(self.root, "remote", "add", "origin", str(self.tmp / "origin.git"))
        self.git(self.root, "push", "-q", "-u", "origin", "main")
        self.write(self.root / ".devkit.toml", "[land]\npr = true\n")
        gh = self.write(self.tmp / "ghbin" / "gh", "#!/bin/sh\ncase \"$*\" in *'pr list'*) echo '[]';; "
                                                   "*'pr create'*) echo https://x.invalid/pull/1;; esac\n")
        gh.chmod(0o755)
        env = {"PATH": f"{gh.parent}:{os.environ['PATH']}"}
        subjects = ["add x"]
        for f in ("", "one", "two"):
            if f:
                self.change(self.wt, f, "1\n", "add " + f)
                subjects.insert(0, "add " + f)
            r = self.kit("merge", "agent-ag1", cwd=self.root, env=env)
            self.assertEqual(r.returncode, 0, r.stderr)
            data = {"cwd": str(self.wt), "session_id": SESSION, "last_assistant_message": "done", **self.agent(self.wt, "ag1")}
            out = json.loads(self.kit("hook", "subagent-stop", input=data, cwd=self.root, env=env).stdout)
            self.assertIn("draft PR", out["systemMessage"])
            log = self.git(self.tmp / "origin.git", "log", "--format=%s", "pr/agent-ag1").splitlines()
            self.assertEqual(log, subjects + ["initial"])
        self.assertEqual(self.main(), self.before)

    def test_a_conflicted_main_holds_the_work(self):
        # jj can't say what main is, so it can't say the workspace has nothing to land either.
        old = self.jj(self.root, "op", "log", "--no-graph", "-n1", "-T", "id.short()")
        self.jj(self.root, "new", "main")
        for n in ("p", "q"):
            self.write(self.root / n, "1\n")
            self.jj(self.root, "commit", "-m", n)
        self.jj(self.root, "bookmark", "set", "main", "-r", "@--")
        self.jj(self.root, "--at-op", old, "bookmark", "set", "main", "-r", self.jj(
            self.wt, "log", "--no-graph", "-r", "@-", "-T", "commit_id"))
        self.assertIn("conflict", self.jj(self.root, "bookmark", "list", "main"))
        r = self.kit("merge", "agent-ag1", cwd=self.root)
        self.assertNotEqual(r.returncode, 0, r.stdout)
        self.assertIn("main is conflicted", r.stderr)
        self.stop(ASKED, DONE)
        self.assertTrue(self.wt.exists())

    def test_squashing_lands_the_tree_the_stack_ends_in(self):
        # Added in one change and deleted in a later one: the squash must not bring it back.
        self.change(self.wt, "x", "2\n", "edit x")
        (self.wt / "x").unlink()
        self.change(self.wt, "y", "1\n", "drop x")
        r = self.kit("merge", cwd=self.wt)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.git(self.root, "ls-tree", "--name-only", "main").split(), ["f", "y"])


if __name__ == "__main__":
    unittest.main()
