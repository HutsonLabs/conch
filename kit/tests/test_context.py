"""Session context: SessionStart lines (other sessions' files, machines, secrets, release, trace) and
UserPromptSubmit checks (other sessions changed, duplicate prompt, intent hints)."""
import json
import time
import unittest

from kittest import KitCase, load_kit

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

    def test_log_is_trimmed(self):
        k = load_kit()
        root = self.repo()
        for i in range(k.DUP_KEEP + 20):
            k.duplicate_prompt(f"a long enough prompt number {i}", "s", root)
        f = self.home / ".local" / "state" / "devkit" / "prompts.jsonl"
        self.assertEqual(len(f.read_text().splitlines()), k.DUP_KEEP)


class IntentTest(ContextCase):
    def hint(self, text):
        return load_kit().intent_hint(text) or ""

    def test_release(self):
        for t in ("cut a new release", "OK ship it", "Build and release v2", "release now please",
                  "can you cut a release of bear browser"):
            self.assertIn("kit release", self.hint(t), t)

    def test_cleanup(self):
        for t in ("clean up the merged branches", "purge old worktrees", "merge and purge",
                  "prune all the stale branches and worktrees"):
            self.assertIn("kit tidy --land", self.hint(t), t)

    def test_sync(self):
        for t in ("push to main", "get main up to date", "make sure main and origin agree", "push it all to origin"):
            self.assertIn("kit push", self.hint(t), t)

    def test_device(self):
        for t in ("install on my appletv", "install the build on the iphone", "install it to my apple tv"):
            self.assertIn("kit deploy", self.hint(t), t)

    def test_copy_to_a_named_host(self):
        self.write(self.home / ".config" / "devkit" / "hosts.toml", HOSTS)
        self.assertIn("kit host NAME", self.hint("copy the app to the laptop"))
        self.assertIn("kit host NAME", self.hint("scp the dmg to m1pro64"))
        self.assertEqual(self.hint("copy the text to the clipboard"), "")

    def test_ordinary_prompts_get_nothing(self):
        for t in ("fix the release notes typo in the README", "why is the build red?", "rename main.rs",
                  "the release page looks off", "what's the update?"):
            self.assertEqual(self.hint(t), "", t)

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
