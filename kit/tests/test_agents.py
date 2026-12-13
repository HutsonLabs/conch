"""kit agents audit: transcript mining over fixture jsonl (tests/fixtures/agents), never real transcripts."""
import importlib.util
import json
import subprocess
import sys
import unittest

from kittest import REPO

spec = importlib.util.spec_from_file_location("agents", REPO / "bin" / "agents.py")
agents = importlib.util.module_from_spec(spec)
spec.loader.exec_module(agents)

FIX = REPO / "tests" / "fixtures" / "agents"


class CategoryTest(unittest.TestCase):
    def test_prefixes_are_stripped_before_matching(self):
        self.assertEqual(agents.category("export CARGO_TARGET_DIR=/x; cargo clippy -- -D warnings"), "clippy")
        self.assertEqual(agents.category("cd /r && scripts/gate --affected"), "scripts/gate")
        self.assertEqual(agents.category("RUST_LOG=1 cargo nextest run -p a"), "nextest")
        self.assertEqual(agents.category("cargo test --doc -p a"), "cargo test --doc")
        self.assertEqual(agents.category("kit land 3 --summary x"), "kit land")
        self.assertEqual(agents.category("frobnicate --x"), "other:frobnicate")

    def test_polls(self):
        self.assertTrue(agents.is_poll("sleep 30"))
        self.assertTrue(agents.is_poll("until test -f x; do sleep 5; done"))
        self.assertFalse(agents.is_poll("cargo test"))

    def test_project_dir_name(self):
        self.assertEqual(agents.project_dir_name("/Users/me/code/kodiak"), "-Users-me-code-kodiak")
        self.assertEqual(agents.project_dir_name("/r/.worktrees/x"), "-r--worktrees-x")


class AuditTest(unittest.TestCase):
    def setUp(self):
        self.r = agents.audit(FIX, "/fixture/repo")

    def test_counts_subagents_as_agents_and_finds_worktree_sessions(self):
        r = self.r
        self.assertEqual(r["categories_version"], agents.CATEGORIES_VERSION)
        self.assertEqual(r["sessions"], 2)  # the main session and one started in .worktrees/wt
        self.assertEqual(r["agents"], 2)    # a workflow agent and a plain subagent
        self.assertEqual(r["median_calls_per_agent"], 6)
        self.assertNotIn("cargo build", r["bash"])  # -fixture-repo-other is another repo

    def test_bash_categories_and_reruns(self):
        r = self.r
        self.assertEqual(r["bash"]["scripts/gate"], {"count": 2, "hours": 0.14, "errors": 1})
        self.assertEqual(r["check_reruns"]["clippy"], {"agents": 1, "reruns": 2, "per_agent": 2.0})
        self.assertEqual(r["check_reruns"]["scripts/gate"]["reruns"], 1)
        self.assertEqual(r["check_reruns"]["cargo test"]["reruns"], 0)

    def test_refusals_conflicts_polling_and_finals(self):
        r = self.r
        self.assertEqual(r["guard_refusals"]["count"], 1)  # the quoted one in grep output doesn't count
        self.assertEqual(r["merge_conflicts"], {"count": 1, "files": {"src/lib.rs": 1, "Cargo.lock": 1}})
        self.assertEqual(r["polling_hours"], round((600 + 600 + 120) / 3600, 2))
        self.assertEqual(r["died"], 1)
        self.assertEqual(r["no_final_result"], {"count": 1, "share": 0.5})

    def test_session_and_date_filters(self):
        r = agents.audit(FIX, "/fixture/repo", session="s2")
        self.assertEqual((r["sessions"], r["agents"]), (1, 1))  # no subagents: the session is the agent
        r = agents.audit(FIX, "/fixture/repo", since=agents.parse_date("2026-11-20T10:30:00Z"))
        self.assertEqual(r["sessions"], 1)
        self.assertEqual(r["bash"], {"sleep/wait": {"count": 1, "hours": 0.03, "errors": 0}})

    def test_cli_table_and_json(self):
        run = lambda *a: subprocess.run([sys.executable, str(REPO / "bin" / "agents.py"), "agents", "audit",
                                         "/fixture/repo", "--projects", str(FIX), *a],
                                        capture_output=True, text=True, check=True).stdout
        self.assertIn("categories v1", run())
        self.assertIn("conflicted files: ", run())
        self.assertEqual(json.loads(run("--json"))["agents"], 2)


if __name__ == "__main__":
    unittest.main()
