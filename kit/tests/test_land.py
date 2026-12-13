"""kit land, the kit-union-sorted / kit-regen merge drivers, and kit spaces issue verify (fake Spaces)."""
import importlib.util
import json
import os
import subprocess
import sys
import unittest
import urllib.parse
from pathlib import Path

from kittest import KitCase, REPO
from test_spaces import TOKEN, Forge, serve

def load(name, file):
    spec = importlib.util.spec_from_file_location(name, REPO / "bin" / file)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


land = load("land", "land.py")


class LandForge(Forge):
    """The fake Forgejo of test_spaces, plus label creation."""

    def handle(self, h, method):
        if method == "POST" and urllib.parse.urlparse(h.path).path == "/api/v1/repos/O/R/labels":
            data = json.loads(h.rfile.read(int(h.headers["Content-Length"])))
            self.requests.append((method, h.path, dict(h.headers), json.dumps(data).encode()))
            label = {"id": 100 + len(self.labels), "name": data["name"]}
            self.labels.append(label)
            return self.json(h, 201, label)
        return super().handle(h, method)

    def comments(self, n):
        return [json.loads(b)["body"] for m, p, _, b in self.requests
                if m == "POST" and urllib.parse.urlparse(p).path == f"/api/v1/repos/O/R/issues/{n}/comments"]


class AgentNumbersTest(unittest.TestCase):
    def test_plan_keys_follow_the_ledger_so_reruns_keep_them(self):
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            items = [{"kind": "agent", "what": "a"}, {"kind": "human", "what": "h"}, {"kind": "agent", "what": "b"}]
            self.assertEqual(land.ledger_add(d, "l.toml", "K-1", 1, items), items)
            self.assertEqual(land.agent_numbers(d, "l.toml", "K-1", [{"kind": "agent", "what": "b"}]), {"a": 1, "b": 2})
            self.assertEqual(land.agent_numbers(d, "l.toml", "K-1", [{"kind": "agent", "what": "c"}])["c"], 3)
            self.assertEqual(land.agent_numbers(d, "missing.toml", "K-1", [{"kind": "agent", "what": "c"}]), {"c": 1})


class UnionSortedTest(unittest.TestCase):
    def test_lines_union_resorted_and_deletions_kept(self):
        o = "# owners\n\n/a @x\n/b @y\n"
        a = "# owners\n\n/a @x\n/b @y\n/d @w\n"
        b = "# owners\n\n/a @x\n/c @z\n"  # deletes /b, adds /c
        self.assertEqual(land.union_sorted(o, a, b, "CODEOWNERS"), "# owners\n\n/a @x\n/c @z\n/d @w\n")

    def test_lines_with_a_comment_among_entries_is_a_conflict(self):
        self.assertIsNone(land.union_sorted("/a x\n", "/a x\n# s\n/b y\n", "/a x\n/c z\n", "CODEOWNERS"))

    def test_toml_array_of_tables(self):
        o = '# allowlist\n\n[[entry]]\npath = "a"\nwhy = "1"\n'
        a = o + '\n[[entry]]\npath = "c"\nwhy = "3"\n'
        b = o + '\n[[entry]]\npath = "b"\nwhy = "2"\n'
        r = land.union_sorted(o, a, b, "x.toml")
        self.assertEqual(r, '# allowlist\n\n[[entry]]\npath = "a"\nwhy = "1"\n\n[[entry]]\npath = "b"\nwhy = "2"\n\n'
                            '[[entry]]\npath = "c"\nwhy = "3"\n')

    def test_toml_tables_and_keys_in_one_table(self):
        o = '[crate.a]\nok = true\n\n[allow]\nx = "1"\n'
        a = '[crate.a]\nok = true\n\n[crate.c]\nok = true\n\n[allow]\nx = "1"\nz = "3"\n'
        b = '[allow]\nx = "1"\ny = "2"\n\n[crate.a]\nok = true\n\n[crate.b]\nok = false\n'
        self.assertEqual(land.union_sorted(o, a, b, "x.toml"),
                         '[allow]\nx = "1"\ny = "2"\nz = "3"\n\n[crate.a]\nok = true\n\n[crate.b]\nok = false\n\n'
                         '[crate.c]\nok = true\n')

    def test_toml_same_entry_changed_both_ways_is_a_conflict(self):
        o = '[[entry]]\npath = "a"\nwhy = "1"\n'
        self.assertIsNone(land.union_sorted(o, o.replace('"1"', '"2"'), o.replace('"1"', '"3"'), "x.toml"))
        t = '[t]\nk = "1"\n'
        self.assertIsNone(land.union_sorted(t, t.replace('"1"', '"2"'), t.replace('"1"', '"3"'), "x.toml"))

    def test_unparseable_toml_and_subtables_of_entries(self):
        self.assertIsNone(land.union_sorted("x = \n", "x = 1\n", "x = 2\n", "x.toml"))
        o = '[[e]]\nn = 1\n[e.sub]\nk = 1\n'
        self.assertIsNone(land.union_sorted(o, o + '[[e]]\nn = 2\n', o + '[[e]]\nn = 3\n', "x.toml"))

    def test_regen_command_from_merge_then_derive(self):
        cfg = {"merge": [{"path": "*.lock", "run": "cargo update -w --offline"}],
               "derive": [{"name": "site", "inputs": ["s/*"], "outputs": ["site/index.html"], "run": "build"}]}
        self.assertEqual(land.regen_command(cfg, "Cargo.lock"), "cargo update -w --offline")
        self.assertEqual(land.regen_command(cfg, "sub/Cargo.lock"), "cargo update -w --offline")
        self.assertEqual(land.regen_command(cfg, "site/index.html"), "build")
        self.assertIsNone(land.regen_command(cfg, "README"))


class AcceptanceTest(unittest.TestCase):
    BODY = ("## Why\n- [ ] not this `false`\n\n### Acceptance\n"
            "- [ ] 25 cases pass `cargo nextest run -p x`\n- [x] reviewed by hand\n"
            "* [ ] files `a.rs` and `b.rs` build with `true`\n\n### Verification\n- [ ] `nope`\n")

    def test_parse(self):
        items = land.acceptance(self.BODY)
        self.assertEqual([i["command"] for i in items], ["cargo nextest run -p x", None, "true"])
        self.assertEqual([i["checked"] for i in items], [False, True, False])

    def test_tick_passing_only(self):
        items = land.acceptance(self.BODY)
        items[0]["ok"], items[2]["ok"] = False, True
        t = land.tick(self.BODY, items)
        self.assertIn("- [ ] 25 cases pass", t)
        self.assertIn("* [x] files `a.rs`", t)
        self.assertIn("- [ ] not this", t)
        self.assertEqual(len(t), len(self.BODY))

    def test_deferred_and_issue_key(self):
        self.assertEqual(land.load_deferred(os.devnull), [])
        self.assertEqual(land.load_deferred(None), [])
        self.assertEqual(land.issue_key({"number": 3, "title": "M05-027: route it"}), "M05-027")
        self.assertEqual(land.issue_key({"number": 3, "title": "fix it"}), "#3")


class DriverCase(KitCase):
    def setUp(self):
        super().setUp()
        self.kit("merge-driver", "install", check=True)

    def two_worktrees(self, root):
        return self.worktree(root, "one"), self.worktree(root, "two")


class MergeDriversTest(DriverCase):
    def test_install_is_idempotent(self):
        self.kit("merge-driver", "install", check=True)
        cfg = self.git(self.tmp, "config", "--global", "--get-regexp", r"^merge\.kit-")
        self.assertEqual(len(cfg.splitlines()), 4)
        self.assertIn("merge-driver union-sorted %O %A %B %P", cfg)
        self.assertIn("merge-driver regen %O %A %B %P", cfg)

    def test_kit_merge_rebase_uses_union_sorted(self):
        root = self.repo(files={"CODEOWNERS": "/a @x\n", ".gitattributes": "CODEOWNERS merge=kit-union-sorted\n"})
        one, two = self.two_worktrees(root)
        self.commit(one, "CODEOWNERS", "/a @x\n/c @z\n")
        self.commit(two, "CODEOWNERS", "/a @x\n/b @y\n")
        self.kit("merge", cwd=one, check=True)
        r = self.kit("merge", cwd=two)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.git(root, "show", "main:CODEOWNERS"), "/a @x\n/b @y\n/c @z")

    def test_kit_merge_rebase_regenerates(self):
        gen = "import pathlib\nP = pathlib.Path\nP('gen.txt').write_text(''.join(sorted(p.read_text() for p in P('in').glob('*'))))\n"
        root = self.repo(files={"gen.py": gen, "in/a": "a\n", "gen.txt": "a\n", ".gitattributes": "gen.txt merge=kit-regen\n",
                                ".devkit.toml": f'[[merge]]\npath = "gen.txt"\nrun = "{sys.executable} gen.py"\n'})
        one, two = self.two_worktrees(root)
        for wt, name in ((one, "c"), (two, "b")):
            self.write(wt / "in" / name, f"{name}\n")
            subprocess.run([sys.executable, "gen.py"], cwd=wt, check=True)
            self.git(wt, "add", "-A")
            self.git(wt, "commit", "-qm", f"add {name}")
        self.kit("merge", cwd=one, check=True)
        r = self.kit("merge", cwd=two)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.git(root, "show", "main:gen.txt"), "a\nb\nc")
        self.assertEqual(self.git(root, "log", "--format=%s", "main").splitlines(), ["add b", "add c", "initial"])

    def test_regen_outside_rebase_is_a_conflict(self):
        root = self.repo(files={"gen.txt": "a\n", ".gitattributes": "gen.txt merge=kit-regen\n",
                                ".devkit.toml": '[[merge]]\npath = "gen.txt"\nrun = "true"\n'})
        self.git(root, "switch", "-qc", "side")
        self.commit(root, "gen.txt", "b\n")
        self.git(root, "switch", "-q", "main")
        self.commit(root, "gen.txt", "c\n")
        r = subprocess.run(["git", "-C", str(root), "merge", "side"], capture_output=True, text=True)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("<<<<<<<", (root / "gen.txt").read_text())


class LandCase(DriverCase):
    def setUp(self):
        super().setUp()
        self.forge = LandForge()
        self.forge.issues[4]["title"] = "M05-027: route BroadcastChannel"
        self.srv = serve(self.forge)
        self.addCleanup(self.srv.server_close)
        self.addCleanup(self.srv.shutdown)
        self.spaces_env = {"SPACES_HOST": f"http://127.0.0.1:{self.srv.server_address[1]}", "SPACES_REPO": "O/R",
                           "SPACES_TOKEN": TOKEN, "KIT_SECRET_BACKEND": "file"}
        manifest = ('[land]\ngate = "test ! -e BROKEN"\nenqueue = "cat >> ../../queue.jsonl"\n'
                    'ledger = "plan/deferred.toml"\n')
        self.root = self.repo(files={"f": "a\n", ".devkit.toml": manifest,
                                     ".gitattributes": "plan/deferred.toml merge=kit-union-sorted\n"})
        self.wt = self.worktree(self.root, "feat")

    def land(self, *args, cwd=None):
        r = self.kit("land", *args, cwd=cwd or self.wt, env=self.spaces_env)
        lines = r.stdout.strip().splitlines()
        return r, (json.loads(lines[-1]) if lines else None)

    def deferred(self, items):
        return self.write(self.tmp / "deferred.json", json.dumps(items))


class LandTest(LandCase):
    def test_lands_defers_and_closes(self):
        self.commit(self.wt, "x", "1\n", "M05-027: route it")
        items = [{"kind": "machine", "what": "fuzz ipc for 1h", "command": "cargo fuzz run ipc"},
                 {"kind": "after-engine", "what": "benchmark postMessage"},
                 {"kind": "agent", "what": "test the hub's reconnect path", "command": "cargo test -p hub"},
                 {"kind": "human", "what": "sign the release key"}]
        self.forge.issues[4]["milestone"] = {"id": 7, "title": "M1"}
        r, res = self.land("5", "--summary", "routed through the hub", "--deferred", self.deferred(items))
        self.assertEqual(r.returncode, 0, r.stderr)
        sha = self.git(self.root, "rev-parse", "main")
        self.assertEqual(res, {"sha": sha, "closed": True, "landed_partial": True,
                               "deferred_counts": {"machine": 1, "after-engine": 1, "agent": 1, "human": 1}})
        self.assertEqual(self.git(self.root, "log", "--format=%s", "main").splitlines(), ["M05-027: route it", "initial"])
        ledger = self.git(self.root, "show", "main:plan/deferred.toml")
        self.assertIn('[[M05-027]]\nwhat = "benchmark postMessage"\nkind = "after-engine"\nblocking = false\nissue = 5', ledger)
        self.assertIn('what = "sign the release key"\nkind = "human"', ledger)
        self.assertIn('what = "test the hub\'s reconnect path"\nkind = "agent"\nblocking = false\nissue = 5', ledger)
        queued = [json.loads(l) for l in (self.root / "queue.jsonl").read_text().splitlines()]
        self.assertEqual(queued, [{"kind": "machine", "what": "fuzz ipc for 1h", "command": "cargo fuzz run ipc",
                                   "issue": 5, "key": "M05-027", "sha": sha[:10]}])
        self.assertEqual(self.forge.issues[4]["state"], "closed")
        agent, human = self.forge.issues[-2:]
        self.assertEqual(agent["title"], "[M05-027-f1] test the hub's reconnect path")
        self.assertEqual(agent["state"], "open")
        self.assertEqual(agent["posted"]["milestone"], 7)
        self.assertEqual(agent["body"],
                         f"### Why\n\nDeferred from #5 (M05-027) when it landed in {sha[:10]}: repo work an agent "
                         "can do, left for a follow-up so the land didn't wait on it.\n\n"
                         "### What\n\ntest the hub's reconnect path\n\n"
                         "### Acceptance\n\n- [ ] test the hub's reconnect path `cargo test -p hub`\n"
                         "- [ ] the gate passes\n\n### Depends on\n\n#5\n\nPlan key: `M05-027-f1`\n")
        self.assertEqual([l["name"] for l in self.forge.labels][-2:], ["deferred:agent", "deferred:human"])
        self.assertEqual(agent["posted"]["labels"], [self.forge.labels[-2]["id"]])
        self.assertEqual(human["title"], "M05-027 deferred: human follow-up")
        self.assertEqual(human["posted"]["labels"], [self.forge.labels[-1]["id"]])
        self.assertNotIn("milestone", human["posted"])
        # the follow-up is what kit issues land reads: keyed by its title, depending on the landed issue
        issues = load("issues", "issues.py")
        self.assertEqual((issues.key_of(agent), issues.deps_of(agent["body"])), ("M05-027-f1", [5]))
        self.assertEqual(self.forge.comments(5), [
            f"Landed in {sha[:10]}: routed through the hub\n\nDeferred:\n"
            "- [machine] fuzz ipc for 1h (`cargo fuzz run ipc`): queued\n"
            "- [after-engine] benchmark postMessage: plan/deferred.toml\n"
            f"- [agent] test the hub's reconnect path (`cargo test -p hub`): plan/deferred.toml, #{agent['number']}\n"
            f"- [human] sign the release key: plan/deferred.toml, #{human['number']}\n"])

    def test_nothing_deferred_and_machine_without_enqueue(self):
        self.commit(self.wt, "x", "1\n")
        r, res = self.land("5", "--summary", "done")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertFalse(res["landed_partial"])
        self.assertTrue(self.forge.comments(5)[0].endswith("\n\nDeferred: none\n"))
        # no enqueue: a machine deferral becomes a deferred:machine issue
        self.commit(self.root, ".devkit.toml", "[land]\n")
        wt = self.worktree(self.root, "two")
        self.commit(wt, "y", "1\n")
        r, res = self.land("6", "--summary", "s", "--deferred", self.deferred([{"kind": "machine", "what": "miri"}]),
                           cwd=wt)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.forge.issues[-1]["title"], "#6 deferred: miri")
        self.assertEqual(self.forge.labels[-1]["name"], "deferred:machine")
        self.assertFalse((self.root / "deferred.toml").exists())

    def test_failing_gate_stops_before_merge(self):
        self.commit(self.wt, "BROKEN", "1\n")
        r, res = self.land("5", "--summary", "s")
        self.assertEqual(r.returncode, 1)
        self.assertEqual(res["error"], "gate failed before merge")
        self.assertEqual(self.git(self.root, "log", "--format=%s", "main"), "initial")
        self.assertEqual(self.forge.issues[4]["state"], "open")
        r, res = self.land("5", "--summary", "s", "--no-gate")
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_spaces_error_still_prints_json(self):
        self.commit(self.wt, "x", "1\n")
        r, res = self.land("5", "--summary", "s", "--repo", "O/missing")
        self.assertEqual(r.returncode, 1)
        self.assertIn("404", res["error"])
        self.assertFalse(res["closed"])

    def test_deferred_file_in_the_worktree_is_not_committed(self):
        self.commit(self.wt, "x", "1\n")
        self.write(self.wt / "deferred.json", json.dumps([{"kind": "after-engine", "what": "perf"}]))
        r, res = self.land("5", "--summary", "s", "--deferred", "deferred.json")
        self.assertEqual(r.returncode, 0, r.stderr)
        files = self.git(self.root, "ls-tree", "-r", "--name-only", "main").split()
        self.assertNotIn("deferred.json", files)
        self.assertIn("plan/deferred.toml", files)

    def test_bad_deferred_file(self):
        r, res = self.land("5", "--summary", "s", "--deferred", self.deferred([{"kind": "later", "what": "x"}]))
        self.assertEqual(r.returncode, 2)
        self.assertIn("bad deferred item", res["error"])

    def test_real_conflict_stops_then_rerun_lands(self):
        other = self.worktree(self.root, "other")
        self.commit(other, "f", "other\n")
        self.kit("merge", cwd=other, check=True)
        self.commit(self.wt, "f", "mine\n", "mine")
        r, res = self.land("5", "--summary", "s")
        self.assertEqual(r.returncode, 1)
        self.assertEqual(res["conflicts"], ["f"])
        self.assertEqual(self.forge.issues[4]["state"], "open")
        self.write(self.wt / "f", "both\n")
        self.git(self.wt, "add", "f")
        r, res = self.land("5", "--summary", "s")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.git(self.root, "show", "main:f"), "both")
        self.assertTrue(res["closed"])

    def test_ledger_conflict_resolves_itself(self):
        other = self.worktree(self.root, "other")
        self.commit(other, "y", "1\n")
        r, _ = self.land("6", "--summary", "s", "--deferred",
                         self.deferred([{"kind": "after-engine", "what": "perf A"}]), cwd=other)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.commit(self.wt, "x", "1\n")
        r, _ = self.land("5", "--summary", "s", "--deferred", self.deferred([{"kind": "after-engine", "what": "perf B"}]))
        self.assertEqual(r.returncode, 0, r.stderr)
        ledger = self.git(self.root, "show", "main:plan/deferred.toml")
        self.assertLess(ledger.index("[[\"#6\"]]"), ledger.index("[[M05-027]]"))
        self.assertIn("perf A", ledger)
        self.assertIn("perf B", ledger)

    def test_acceptance_items_verified_ticked_and_failures_deferred(self):
        self.forge.issues[4]["body"] = ("### Acceptance\n- [ ] x exists `test -e x`\n- [ ] long fuzz `false`\n"
                                        "- [ ] looks right\n")
        self.commit(self.wt, "x", "1\n")
        r, res = self.land("5", "--summary", "s")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(res["deferred_counts"], {"machine": 1, "after-engine": 0, "agent": 0, "human": 0})
        self.assertTrue(res["landed_partial"])
        self.assertEqual(self.forge.issues[4]["body"],
                         "### Acceptance\n- [x] x exists `test -e x`\n- [ ] long fuzz `false`\n- [ ] looks right\n")
        q = json.loads((self.root / "queue.jsonl").read_text())
        self.assertEqual((q["what"], q["command"]), ("acceptance: long fuzz `false`", "false"))


class VerifyCliTest(LandCase):
    def test_verify_and_tick(self):
        self.forge.issues[2]["body"] = "### Acceptance\n- [ ] ok `true`\n- [ ] bad `exit 3`\n- [ ] by eye\n"
        base = ["spaces", "issue", "verify", "3"]
        r = self.kit(*base, env=self.spaces_env)
        self.assertEqual(r.returncode, 1)
        self.assertIn("pass  ok `true`", r.stdout)
        self.assertIn("FAIL  bad `exit 3`  (exit 3)", r.stdout)
        self.assertIn("- [ ] ok", self.forge.issues[2]["body"])
        r = self.kit(*base, "--tick", "--json", env=self.spaces_env)
        self.assertEqual([i["ok"] for i in json.loads(r.stdout)], [True, False])
        self.assertEqual(self.forge.issues[2]["body"], "### Acceptance\n- [x] ok `true`\n- [ ] bad `exit 3`\n- [ ] by eye\n")
        r = self.kit("spaces", "issue", "verify", "4", env=self.spaces_env)
        self.assertEqual(r.returncode, 0)
        self.assertIn("no runnable acceptance items", r.stdout)


class AuditTest(KitCase):
    def test_flags_generated_files_without_driver(self):
        root = self.repo(files={"Cargo.lock": "x\n", "site/index.html": "y\n",
                                ".devkit.toml": '[[derive]]\nname = "s"\ninputs = []\noutputs = ["site/*"]\nrun = "b"\n'})
        rs = [sys.executable, str(REPO / "bin" / "repo-standard"), "audit", str(root)]
        out = subprocess.run(rs, capture_output=True, text=True).stdout
        self.assertIn("-(2)", out.splitlines()[1])
        self.write(root / ".gitattributes", "Cargo.lock merge=kit-regen\nsite/* merge=kit-regen\n")
        out = subprocess.run(rs, capture_output=True, text=True).stdout
        self.assertTrue(out.splitlines()[1].rstrip().endswith("Y"))


if __name__ == "__main__":
    unittest.main()
