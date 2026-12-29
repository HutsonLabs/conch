"""The Claude Code worktree hooks, implemented in kit: WorktreeCreate, WorktreeRemove, Stop (#2)."""
import json
import unittest

from kittest import REPO, KitCase


class CreateTest(KitCase):
    def create(self, root, name, session="s1", cwd=None, env=None):
        r = self.kit("hook", "worktree-create", cwd=cwd or root,
                     input={"name": name, "session_id": session, "cwd": str(cwd or root)},
                     env={"CLAUDE_PROJECT_DIR": str(cwd or root), **(env or {})})
        self.assertEqual(r.returncode, 0, r.stderr)
        return r

    def test_a_repo_without_jj_starts_using_it_and_gets_a_workspace(self):
        root = self.repo()
        self.assertFalse((root / ".jj").exists())
        r = self.create(root, "feat")
        path = root / ".worktrees" / "feat"
        self.assertEqual(r.stdout.strip().splitlines()[-1], str(path))
        self.assertIn("uses jj now", r.stderr)
        self.assertTrue((root / ".jj").is_dir() and (path / ".jj").is_dir())
        self.assertEqual(self.git(root, "branch", "--show-current"), "main")
        self.assertEqual(self.git(root, "branch", "--list", "worktree-*"), "")
        self.assertEqual(self.git(root, "config", "devkitWorkspace.feat.claudeSession"), "s1")
        self.assertEqual(self.git(path, "rev-parse", "HEAD"), self.git(root, "rev-parse", "main"))

    def test_without_jj_it_fails_and_says_why(self):
        root = self.repo()
        r = self.kit("hook", "worktree-create", input={"cwd": str(root), "name": "feat", "session_id": "s1"},
                     env={"KIT_JJ": str(self.tmp / "none"), "PATH": "/usr/bin:/bin"})
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("jj", r.stderr)
        self.assertFalse((root / ".jj").exists())
        self.assertFalse((root / ".worktrees" / "feat").exists())

    def test_only_the_path_goes_to_stdout(self):
        root = self.repo()
        r = self.create(root, "feat")
        self.assertEqual(r.stdout.strip(), str(root / ".worktrees" / "feat"))

    def test_existing_worktree_is_resumed(self):
        root = self.repo()
        self.create(root, "feat")
        r = self.create(root, "feat")
        self.assertEqual(r.stdout.strip().splitlines()[-1], str(root / ".worktrees" / "feat"))

    def test_from_inside_another_worktree_creates_under_the_main_checkout(self):
        root = self.repo()
        self.create(root, "a")
        r = self.create(root, "b", cwd=root / ".worktrees" / "a")
        self.assertEqual(r.stdout.strip().splitlines()[-1], str(root / ".worktrees" / "b"))

    def test_bases_on_origin_when_origin_is_ahead(self):
        root = self.repo()
        origin = self.tmp / "origin.git"
        self.git(self.tmp, "init", "-q", "--bare", str(origin))
        self.git(root, "remote", "add", "origin", str(origin))
        self.git(root, "push", "-q", "origin", "main")
        other = self.tmp / "other"
        self.git(self.tmp, "clone", "-q", str(origin), str(other))
        ahead = self.commit(other, "x", "from elsewhere\n")
        self.git(other, "push", "-q", "origin", "main")
        path = self.create(root, "feat").stdout.strip().splitlines()[-1]
        self.assertEqual(self.git(path, "rev-parse", "HEAD"), ahead)

    def test_bases_on_local_main_when_it_has_unpushed_work(self):
        root = self.repo()
        origin = self.tmp / "origin.git"
        self.git(self.tmp, "init", "-q", "--bare", str(origin))
        self.git(root, "remote", "add", "origin", str(origin))
        self.git(root, "push", "-q", "origin", "main")
        local = self.commit(root, "y", "landed locally\n")
        path = self.create(root, "feat").stdout.strip().splitlines()[-1]
        self.assertEqual(self.git(path, "rev-parse", "HEAD"), local)


class RemoveTest(KitCase):
    def remove(self, path):
        return self.kit("hook", "worktree-remove", input={"worktree_path": str(path)})

    def test_dirty_worktree_is_kept(self):
        root = self.repo()
        wt = self.worktree(root, "feat")
        self.write(wt / "new.txt", "wip\n")
        r = self.remove(wt)
        self.assertEqual(r.returncode, 1)
        self.assertTrue(wt.exists())
        self.assertIn("uncommitted", r.stderr)

    def test_merged_branch_is_deleted_with_the_worktree(self):
        root = self.repo()
        wt = self.worktree(root, "feat")
        self.commit(wt, "f", "done\n")
        self.git(root, "merge", "-q", "--ff-only", "worktree-feat")
        r = self.remove(wt)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertFalse(wt.exists())
        self.assertEqual(self.git(root, "branch", "--list", "worktree-feat"), "")

    def test_unmerged_branch_is_kept(self):
        root = self.repo()
        wt = self.worktree(root, "feat")
        self.commit(wt, "f", "not landed\n")
        r = self.remove(wt)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertFalse(wt.exists())
        self.assertNotEqual(self.git(root, "branch", "--list", "worktree-feat"), "")
        self.assertIn("not merged", r.stderr)

    def test_nested_name_leaves_no_empty_parents(self):
        root = self.repo()
        wt = self.worktree(root, "team/feat")
        self.remove(wt)
        self.assertFalse((root / ".worktrees" / "team").exists())


class StopTest(KitCase):
    def stop(self, root, cwd, session="s1", active=False, **extra):
        r = self.kit("hook", "stop", input={"session_id": session, "cwd": str(cwd), "stop_hook_active": active,
                                            **extra})
        self.assertEqual(r.returncode, 0, r.stderr)
        return json.loads(r.stdout) if r.stdout.strip() else None

    def owned(self, root, name, session="s1"):
        wt = self.worktree(root, name)
        self.git(root, "config", f"branch.worktree-{name}.claudeSession", session)
        return wt

    def test_blocks_once_for_unmerged_work_in_an_owned_worktree(self):
        root = self.repo()
        wt = self.owned(root, "feat")
        self.commit(wt, "f", "x\n")
        out = self.stop(root, root)
        self.assertEqual(out["decision"], "block")
        self.assertIn("worktree-feat", out["reason"])
        self.assertIn("1 commit(s) not in main", out["reason"])
        self.assertIn("kit merge", out["reason"])
        again = self.stop(root, root, active=True)
        self.assertNotIn("decision", again)
        self.assertIn("worktree-feat", again["systemMessage"])

    def test_uncommitted_changes_block(self):
        root = self.repo()
        wt = self.owned(root, "feat")
        self.write(wt / "wip", "x\n")
        out = self.stop(root, root)
        self.assertIn("uncommitted changes", out["reason"])

    def test_merged_work_passes(self):
        root = self.repo()
        wt = self.owned(root, "feat")
        self.commit(wt, "f", "x\n")
        self.git(root, "merge", "-q", "--squash", "worktree-feat")
        self.git(root, "commit", "-q", "-m", "squashed")
        self.assertIsNone(self.stop(root, root))

    @staticmethod
    def task(agent, status="running", kind="subagent"):
        """A background_tasks entry, as Claude Code 2.1.358 sends it (id: the agent's)."""
        return {"id": agent, "type": kind, "status": status, "description": "x", "agent_type": "general-purpose"}

    def test_a_running_agents_worktree_does_not_block(self):
        root = self.repo()
        wt = self.owned(root, "agent-a1b2")
        self.commit(wt, "f", "x\n")
        self.assertIsNone(self.stop(root, root, background_tasks=[self.task("a1b2")]))
        # done, gone from the list, another agent, or not an agent: it blocks as before
        out = self.stop(root, root, background_tasks=[self.task("a1b2", status="completed"), self.task("a1b"),
                                                      self.task("a1b2", kind="shell")])
        self.assertEqual(out["decision"], "block")

    def test_only_the_running_agents_worktree_is_skipped(self):
        root = self.repo()
        for name in ("agent-a1", "agent-b2"):
            self.commit(self.owned(root, name), "f", "x\n")
        out = self.stop(root, root, background_tasks=[self.task("a1")])
        self.assertIn("agent-b2", out["reason"])
        self.assertNotIn("agent-a1", out["reason"])

    def test_the_same_state_blocks_once_not_once_a_turn(self):
        root = self.repo()
        wt = self.owned(root, "feat")
        self.commit(wt, "f", "x\n")
        self.assertEqual(self.stop(root, root)["decision"], "block")
        self.assertIn("systemMessage", self.stop(root, root, active=True))
        self.assertIsNone(self.stop(root, root))  # the next turn: nothing changed
        self.commit(wt, "g", "y\n")
        self.assertEqual(self.stop(root, root)["decision"], "block")
        self.assertIsNone(self.stop(root, root))
        self.write(wt / "wip", "z\n")
        self.assertIn("uncommitted changes", self.stop(root, root)["reason"])

    def test_a_new_worktree_blocks_after_a_reported_one(self):
        root = self.repo()
        self.commit(self.owned(root, "one"), "f", "x\n")
        self.stop(root, root)
        self.commit(self.owned(root, "two"), "g", "x\n")
        self.assertIn("worktree-two", self.stop(root, root)["reason"])

    def test_each_session_is_told_once(self):
        root = self.repo()
        wt = self.owned(root, "feat")
        self.commit(wt, "f", "x\n")
        self.stop(root, root)
        self.git(root, "config", "branch.worktree-feat.claudeSession", "s2")
        self.assertEqual(self.stop(root, root, session="s2")["decision"], "block")

    def test_other_sessions_work_does_not_block(self):
        root = self.repo()
        wt = self.owned(root, "feat", session="other")
        self.commit(wt, "f", "x\n")
        self.assertIsNone(self.stop(root, root))

    def test_the_worktree_you_run_in_lands_and_stays(self):
        root = self.repo()
        wt = self.owned(root, "feat", session="other")
        self.commit(wt, "f", "x\n", msg="add f")
        out = self.stop(root, wt)
        self.assertNotIn("decision", out)
        self.assertIn("landed worktree-feat in main", out["systemMessage"])
        self.assertEqual(self.git(root, "log", "-1", "--format=%s", "main"), "add f")
        self.assertTrue(wt.is_dir())  # the session is still in it

    def test_outside_git_is_silent(self):
        self.assertIsNone(self.stop(self.tmp, self.tmp))


class SubagentStopTest(KitCase):
    def stop(self, cwd, active=False, **extra):
        r = self.kit("hook", "subagent-stop", input={"session_id": "s1", **self.agent(cwd), "cwd": str(cwd),
                                                     "stop_hook_active": active, **extra})
        self.assertEqual(r.returncode, 0, r.stderr)
        return json.loads(r.stdout) if r.stdout.strip() else None

    def test_committed_work_lands_and_the_worktree_goes(self):
        root = self.repo()
        wt = self.worktree(root, "feat")
        self.commit(wt, "f", "x\n", msg="add f")
        out = self.stop(wt)
        self.assertIn("landed worktree-feat in main", out["systemMessage"])
        self.assertEqual(self.git(root, "log", "-1", "--format=%s", "main"), "add f")
        self.assertFalse(wt.exists())
        self.assertEqual(self.git(root, "branch", "--list", "worktree-feat"), "")

    def test_uncommitted_work_blocks_once_then_stays(self):
        root = self.repo()
        wt = self.worktree(root, "feat")
        self.write(wt / "wip", "x\n")
        out = self.stop(wt)
        self.assertEqual(out["decision"], "block")
        self.assertIn("uncommitted changes", out["reason"])
        out = self.stop(wt, active=True, last_assistant_message="Add the wip file\n\nmore")
        self.assertIn("worktree-feat not landed", out["systemMessage"])
        self.assertEqual(self.git(root, "log", "-1", "--format=%s", "main"), "initial")
        self.assertEqual((wt / "wip").read_text(), "x\n")

    def test_merged_clean_worktree_is_removed(self):
        root = self.repo()
        wt = self.worktree(root, "feat")
        self.assertIsNone(self.stop(wt))
        self.assertFalse(wt.exists())

    def test_a_conflict_blocks_a_few_times_then_lets_go(self):
        root = self.repo()
        wt = self.worktree(root, "feat")
        self.commit(wt, "README", "mine\n")
        self.commit(root, "README", "theirs\n")
        for _ in range(3):
            self.assertEqual(self.stop(wt)["decision"], "block")
        out = self.stop(wt)
        self.assertNotIn("decision", out)
        self.assertIn("still isn't in main", out["systemMessage"])
        self.assertTrue(wt.is_dir())

    def test_outside_a_worktree_is_silent(self):
        root = self.repo()
        self.assertIsNone(self.stop(root))
        self.assertIsNone(self.stop(self.tmp))


class ReplyCapTest(KitCase):
    def stop(self, root, text=None, active=False, transcript=None, env=None):
        data = {"session_id": "sess12345678", "cwd": str(root), "stop_hook_active": active}
        if text is not None:
            data["last_assistant_message"] = text
        if transcript:
            data["transcript_path"] = str(transcript)
        r = self.kit("hook", "stop", input=data, env=env)
        self.assertEqual(r.returncode, 0, r.stderr)
        return json.loads(r.stdout) if r.stdout.strip() else None

    def saved(self, root):
        return sorted((root / ".responses").glob("*.md"))

    def test_short_reply_passes(self):
        root = self.repo()
        self.assertIsNone(self.stop(root, "done\nresult: x"))
        self.assertFalse((root / ".responses").exists())

    def test_long_reply_is_saved_and_blocks_once(self):
        root = self.repo()
        text = "\n".join(f"line {i}" for i in range(60))
        out = self.stop(root, text)
        self.assertEqual(out["decision"], "block")
        (path,) = self.saved(root)
        self.assertEqual(path.read_text(), text + "\n")
        self.assertIn("60 lines (limit 40)", out["reason"])
        self.assertIn(str(path), out["reason"])
        self.assertTrue(path.name.endswith("-sess1234.md"))
        self.assertEqual((root / ".responses/.gitignore").read_text(), "*\n")
        self.assertEqual(self.git(root, "status", "--porcelain"), "")
        again = self.stop(root, text, active=True)
        self.assertNotIn("decision", again)
        self.assertEqual(len(self.saved(root)), 2)
        self.assertIn(".responses", again["systemMessage"])

    def test_chars_limit_and_overrides(self):
        root = self.repo()
        self.assertEqual(self.stop(root, "x" * 5000)["decision"], "block")
        self.assertIsNone(self.stop(root, "x" * 5000, env={"KIT_RESPONSE_MAX_CHARS": "9000"}))
        self.assertEqual(self.stop(root, "a\nb\nc", env={"KIT_RESPONSE_MAX_LINES": "2"})["decision"], "block")
        self.write(self.home / ".config/devkit/responses.toml", "enabled = false\n")
        self.assertIsNone(self.stop(root, "x" * 5000))

    def test_saved_in_the_main_checkout_from_a_worktree(self):
        root = self.repo()
        wt = self.worktree(root, "feat")
        out = self.stop(wt, "\n".join("x" * 3 for _ in range(50)))
        self.assertEqual(out["decision"], "block")
        self.assertEqual(len(self.saved(root)), 1)

    def test_reply_from_the_transcript(self):
        root = self.repo()
        long = "\n".join(f"l{i}" for i in range(45))
        entries = [{"type": "user", "message": {"content": "do it"}},
                   {"type": "assistant", "message": {"content": [{"type": "text", "text": "working"},
                                                                 {"type": "tool_use", "name": "Bash"}]}},
                   {"type": "user", "message": {"content": [{"type": "tool_result"}]}},
                   {"type": "assistant", "message": {"content": [{"type": "text", "text": long}]}}]
        t = self.write(self.tmp / "t.jsonl", "\n".join(json.dumps(e) for e in entries) + "\n")
        self.assertEqual(self.stop(root, transcript=t)["decision"], "block")
        (path,) = self.saved(root)
        self.assertEqual(path.read_text(), long + "\n")


class NoShellHooksTest(unittest.TestCase):
    def test_hooks_live_in_kit_only(self):
        self.assertEqual(sorted(REPO.glob("hooks/*.sh")), [])


if __name__ == "__main__":
    unittest.main()
