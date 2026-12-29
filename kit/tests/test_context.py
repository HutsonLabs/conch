"""Session context: SessionStart lines (other sessions' files, machines, secrets, release, trace) and
UserPromptSubmit checks (other sessions changed, duplicate prompt, intent hints)."""
import json
import time
import unittest

from kittest import KitCase

HOSTS = """
[host.m1pro64]
user = "hutson"
addrs = ["100.120.62.38", "laptop.local"]
note = "Bear Beta test Mac; apps go to /Applications"
aliases = ["laptop"]

[host.nas]
user = "homelab"
addrs = ["100.76.70.121"]
"""
SECRETS = """
[secret.spaces]
note = "Spaces API token"

[secret.hardcover]
note = "x"
"""


class ContextCase(KitCase):
    def setUp(self):
        super().setUp()
        self.env["KIT_TAILSCALE_IP"] = "100.9.9.9"
        self.env["CLAUDE_CODE_DISABLE_CLAUDE_MDS"] = ""
        # kit's rules are in CLAUDE.md, so the hooks don't repeat them (RulesTest covers the rest)
        self.claude_md = self.write(self.home / ".claude" / "CLAUDE.md",
                                    "<!-- devkit:begin -->\nrules\n<!-- devkit:end -->\n")

    def context(self, cwd, session="s1"):
        r = self.kit("hook", "context", input={"session_id": session, "cwd": str(cwd),
                                               "hook_event_name": "SessionStart"}, env=self.env)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stderr, "")
        return r.stdout

    def prompt(self, cwd, text="look at the thing please", session="s1"):
        r = self.kit("hook", "prompt", input={"session_id": session, "cwd": str(cwd), "prompt": text,
                                              "hook_event_name": "UserPromptSubmit"}, env=self.env)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stderr, "")
        return r.stdout


class StartTest(ContextCase):
    def test_a_plain_repo_says_nothing(self):
        self.assertEqual(self.context(self.repo()), "")

    def test_machines_and_secrets_from_user_config(self):
        self.write(self.home / ".config" / "devkit" / "hosts.toml", HOSTS)
        self.write(self.home / ".config" / "devkit" / "secrets.toml", SECRETS)
        out = self.context(self.repo())
        self.assertIn("machines: m1pro64=hutson@100.120.62.38 (Bear Beta test Mac), nas=homelab@100.76.70.121", out)
        self.assertIn("`kit host NAME`", out)
        self.assertIn("secrets: spaces, hardcover", out)
        self.assertIn("TOKEN=$(kit secret get spaces)", out)
        self.assertNotIn("Spaces API token", out)

    def test_broken_config_is_skipped_not_fatal(self):
        self.write(self.home / ".config" / "devkit" / "hosts.toml", "[host.x\n")
        self.assertEqual(self.context(self.repo()), "")

    def test_release_and_trace_lines_from_the_manifest(self):
        root = self.repo(files={".devkit.toml": '[release]\nrun = "scripts/release.sh"\ndevices = ["tv", "iphone"]\n'
                                                '[trace]\nhost = "0.0.0.0"\nport = 4400\n'})
        out = self.context(root)
        self.assertIn("release: `kit release` (runs scripts/release.sh, waits for Spaces + :latest, deploys tv, iphone)",
                      out)
        self.assertIn("trace: http://100.9.9.9:4400/ (tailscale), http://127.0.0.1:4400/", out)

    def test_trace_on_loopback_has_no_tailscale_url(self):
        out = self.context(self.repo(files={".devkit.toml": "[trace]\nport = 4401\n"}))
        self.assertIn("trace: http://127.0.0.1:4401/", out)
        self.assertNotIn("100.9.9.9", out)

    def test_at_most_six_lines(self):
        self.write(self.home / ".config" / "devkit" / "hosts.toml", HOSTS)
        self.write(self.home / ".config" / "devkit" / "secrets.toml", SECRETS)
        root = self.repo(files={".devkit.toml": '[release]\nrun = "x"\n[trace]\nport = 1\n'})
        st = root / ".git" / "devkit"
        st.mkdir(exist_ok=True)
        (st / "verify.json").write_text(json.dumps({"status": "red", "sha": "a" * 40, "failed": ["tests"]}))
        wt = self.worktree(root, "feat")
        self.prompt(wt, session="s2")
        lines = self.context(root).strip().splitlines()
        self.assertEqual(len(lines), 6, lines)
        self.assertIn("is red", lines[0])


class RulesTest(ContextCase):
    """The rules the guard enforces reach every session and subagent that CLAUDE.md doesn't."""

    def subagent(self, cwd, **env):
        r = self.kit("hook", "subagent-start", input={"session_id": "s1", "agent_id": "a1", "cwd": str(cwd),
                                                      "agent_type": "general-purpose",
                                                      "hook_event_name": "SubagentStart"}, env={**self.env, **env})
        self.assertEqual((r.returncode, r.stderr), (0, ""))
        if not r.stdout.strip():
            return ""
        out = json.loads(r.stdout)["hookSpecificOutput"]
        self.assertEqual(out["hookEventName"], "SubagentStart")
        return out["additionalContext"]

    def test_sent_without_the_claude_md_block(self):
        self.claude_md.unlink()
        root = self.repo()
        for text in (self.context(root), self.subagent(root)):
            self.assertIn(".scratch/", text)
            self.assertIn("kit merge", text)
            self.assertLessEqual(len(text.strip().splitlines()), 25)

    def test_sent_when_claude_md_is_turned_off(self):
        root = self.repo()
        self.assertEqual(self.subagent(root), "")
        self.assertIn(".scratch/", self.subagent(root, CLAUDE_CODE_DISABLE_CLAUDE_MDS="1"))
        self.env["CLAUDE_CODE_DISABLE_CLAUDE_MDS"] = "1"
        self.assertIn(".scratch/", self.context(root))

    def test_each_audience_gets_its_own_worktree_rule(self):
        self.claude_md.unlink()
        root = self.repo()
        self.assertIn("isolation", self.context(root))
        sub = self.subagent(self.worktree(root, "x"))
        self.assertIn("commit", sub)
        self.assertNotIn("isolation: \"worktree\"", sub)

    def test_jj_rules_only_in_a_jj_repo(self):
        self.claude_md.unlink()
        root = self.repo()
        self.assertNotIn("jj describe", self.context(root) + self.subagent(root))
        (root / ".jj").mkdir()
        self.assertIn("jj describe -m", self.context(root))
        self.assertIn("jj describe -m", self.subagent(root))

    def test_nothing_outside_git_or_on_a_prompt(self):
        self.claude_md.unlink()
        self.assertEqual(self.subagent(self.tmp) + self.context(self.tmp), "")
        self.assertEqual(self.prompt(self.repo()), "")


class PeersTest(ContextCase):
    def setUp(self):
        super().setUp()
        self.root = self.repo()
        self.wt = self.worktree(self.root, "feat")
        self.commit(self.wt, "src/a.py", "a\n")
        self.write(self.wt / "README", "edited, not committed\n")
        self.prompt(self.wt, session="peer-session-1")  # the other session marks its worktree working

    def test_start_lists_other_sessions_and_their_files(self):
        out = self.context(self.root)
        self.assertIn("1 other live session in repo: peer-ses in .worktrees/feat (worktree-feat): README, src/a.py",
                      out)
        self.assertIn("don't edit these files", out)

    def test_own_session_is_not_a_peer(self):
        self.assertNotIn("other live session", self.context(self.wt, session="peer-session-1"))

    def test_prompt_repeats_only_when_the_set_changed(self):
        self.context(self.root)
        self.assertNotIn("other live session", self.prompt(self.root))
        self.commit(self.wt, "src/b.py", "b\n")
        self.assertIn("src/b.py", self.prompt(self.root))
        self.assertNotIn("other live session", self.prompt(self.root))

    def test_prompt_mentions_a_new_session(self):
        self.context(self.root)
        other = self.worktree(self.root, "other")
        self.prompt(other, session="peer-session-2")
        out = self.prompt(self.root)
        self.assertIn("2 other live sessions", out)
        self.assertIn("no changes yet", out)

    def test_ended_session_drops_out(self):
        self.kit("hook", "session-end", input={"session_id": "peer-session-1", "cwd": str(self.wt)})
        self.assertNotIn("other live session", self.context(self.root))

    def test_file_list_is_capped(self):
        for i in range(10):
            self.write(self.wt / f"f{i}.txt", "x\n")
        self.git(self.wt, "add", "-A")
        self.assertIn("+4 more", self.context(self.root))


class DuplicateTest(ContextCase):
    TEXT = "Start the design site and give me the tailscale ip:port"

    def test_same_prompt_in_another_session_is_flagged(self):
        a, b = self.repo("a"), self.repo("b")
        self.assertNotIn("exact request", self.prompt(a, self.TEXT, session="aaaaaaaa-1111"))
        out = self.prompt(b, "  start the design site and give me the TAILSCALE ip:port ", session="bbbb")
        self.assertIn("This exact request was also sent to session aaaaaaaa in a ", out)
        self.assertIn("kit list", out)

    def test_same_session_or_short_or_old_is_not(self):
        root = self.repo()
        self.prompt(root, self.TEXT, session="s1")
        self.assertNotIn("exact request", self.prompt(root, self.TEXT, session="s1"))
        self.prompt(root, "what's the update?", session="s1")
        self.assertNotIn("exact request", self.prompt(root, "what's the update?", session="s2"))
        f = self.home / ".local" / "state" / "devkit" / "prompts.jsonl"
        recs = [json.loads(l) for l in f.read_text().splitlines()]
        for r in recs:
            r["t"] -= 600
        f.write_text("".join(json.dumps(r) + "\n" for r in recs))
        self.assertNotIn("exact request", self.prompt(root, self.TEXT, session="s3"))


class IntentTest(ContextCase):
    """The hints themselves are hooks/prompt.rs's unit tests (release, cleanup, sync, device, hosts)."""

    def test_prompt_hook_prints_the_hint(self):
        self.assertIn("kit release", self.prompt(self.repo(), "cut a new release for testflight"))


class FastTest(ContextCase):
    def test_context_is_fast(self):
        root = self.repo(files={".devkit.toml": "[trace]\nport = 1\n"})
        self.write(self.home / ".config" / "devkit" / "hosts.toml", HOSTS)
        t = time.time()
        self.context(root)
        self.assertLess(time.time() - t, 2.0)


if __name__ == "__main__":
    unittest.main()
