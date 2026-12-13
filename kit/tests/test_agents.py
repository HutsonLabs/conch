"""kit agents audit: transcript mining over fixture jsonl (tests/fixtures/agents), never real transcripts.

The categories, polls and project dir names are hut-kit's own tests (ops/agents.rs); these run the CLI."""
import json
import unittest

from kittest import REPO, KitCase

FIX = REPO / "tests" / "fixtures" / "agents"


class AuditTest(KitCase):
    def audit(self, *args, json_out=True):
        r = self.kit("agents", "audit", "/fixture/repo", "--projects", str(FIX), *args,
                     *(["--json"] if json_out else []), check=True)
        return json.loads(r.stdout) if json_out else r.stdout

    def test_counts_subagents_as_agents_and_finds_worktree_sessions(self):
        r = self.audit()
        self.assertEqual(r["categories_version"], 1)
        self.assertEqual(r["sessions"], 2)  # the main session and one started in .worktrees/wt
        self.assertEqual(r["agents"], 2)    # a workflow agent and a plain subagent
        self.assertEqual(r["median_calls_per_agent"], 6)
        self.assertNotIn("cargo build", r["bash"])  # -fixture-repo-other is another repo

    def test_bash_categories_and_reruns(self):
        r = self.audit()
        self.assertEqual(r["bash"]["scripts/gate"], {"count": 2, "hours": 0.14, "errors": 1})
        self.assertEqual(r["check_reruns"]["clippy"], {"agents": 1, "reruns": 2, "per_agent": 2.0})
        self.assertEqual(r["check_reruns"]["scripts/gate"]["reruns"], 1)
        self.assertEqual(r["check_reruns"]["cargo test"]["reruns"], 0)

    def test_refusals_conflicts_polling_and_finals(self):
        r = self.audit()
        self.assertEqual(r["guard_refusals"]["count"], 1)  # the quoted one in grep output doesn't count
        self.assertEqual(r["merge_conflicts"], {"count": 1, "files": {"src/lib.rs": 1, "Cargo.lock": 1}})
        self.assertEqual(r["polling_hours"], round((600 + 600 + 120) / 3600, 2))
        self.assertEqual(r["died"], 1)
        self.assertEqual(r["no_final_result"], {"count": 1, "share": 0.5})

    def test_session_and_date_filters(self):
        r = self.audit("--session", "s2")
        self.assertEqual((r["sessions"], r["agents"]), (1, 1))  # no subagents: the session is the agent
        r = self.audit("--since", "2026-11-20T10:30:00Z")
        self.assertEqual(r["sessions"], 1)
        self.assertEqual(r["bash"], {"sleep/wait": {"count": 1, "hours": 0.03, "errors": 0}})

    def test_table(self):
        out = self.audit(json_out=False)
        self.assertIn("categories v1", out)
        self.assertIn("conflicted files: ", out)


if __name__ == "__main__":
    unittest.main()
