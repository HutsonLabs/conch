"""Several landings at once, and main moving under one: nothing that landed leaves main, nothing unlanded is
deleted, and what `[land] check` passed is what main becomes."""
import fcntl
import json
import os
import random
import signal
import subprocess
import sys
import threading
import time
import unittest

from kittest import KitCase
from test_jj import JJ, JjCase

SESSION = "s1"
CHECK = '[land]\ncheck = "echo run >> $KIT_LAND_ROOT/.git/runs; sleep 0.3; test ! -e BROKEN"\n'


def together(jobs):
    """Runs the callables at once; their results, in order."""
    out = [None] * len(jobs)

    def go(i):
        out[i] = jobs[i]()
    ts = [threading.Thread(target=go, args=(i,)) for i in range(len(jobs))]
    for t in ts:
        t.start()
    for t in ts:
        t.join()
    return out


class ConcurrentCases:
    """A subclass gives setup_repo(manifest), make(name), work(wt, rel, text), commit_on_main(rel, text)."""

    N = 5

    def files(self, ref="main"):
        return set(self.git(self.root, "ls-tree", "--name-only", ref).split())

    def lock(self):
        return self.root / ".git" / "devkit" / "landing.lock"

    def landers(self, n=N):
        wts = {f"w{i}": self.make(f"w{i}") for i in range(n)}
        for name, wt in wts.items():
            self.work(wt, name, "1\n")
        return wts

    def assertAllIn(self, wts):
        self.assertLessEqual(set(wts), self.files())
        for name in wts:  # one commit each, none dropped or doubled
            self.assertEqual(self.git(self.root, "log", "--format=%s", "main", "--", name).splitlines(), [f"add {name}"])
        self.settled()

    def settled(self):
        """The main checkout followed main and has no stray edits."""
        self.assertEqual(self.git(self.root, "status", "--porcelain", "--untracked-files=no"), "")
        self.assertEqual(self.git(self.root, "rev-parse", "HEAD"), self.git(self.root, "rev-parse", "main"))

    def merge_all(self, manifest):
        self.setup_repo(manifest)
        wts = self.landers()
        rs = together([lambda wt=wt: self.kit("merge", cwd=wt) for wt in wts.values()])
        for r in rs:
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertAllIn(wts)

    def stop_all(self, manifest):
        self.setup_repo(manifest)
        wts = self.landers()
        fields = {n: self.agent(wt, "a-" + n) for n, wt in wts.items()}

        def stop(n):
            data = {"cwd": str(wts[n]), "session_id": SESSION, "last_assistant_message": "done", **fields[n]}
            return self.kit("hook", "subagent-stop", input=data, cwd=self.root)
        for r in together([lambda n=n: stop(n) for n in wts]):
            self.assertIn("landed", json.loads(r.stdout).get("systemMessage", ""), r.stdout + r.stderr)
        self.assertAllIn(wts)
        self.assertEqual([w for w in wts.values() if w.exists()], [])

    def test_merges_at_once(self):
        self.merge_all("")

    def test_merges_at_once_with_a_check(self):
        self.merge_all(CHECK)

    def test_agents_ending_at_once(self):
        self.stop_all("")

    def test_agents_ending_at_once_with_a_check(self):
        self.stop_all(CHECK)

    def test_one_that_fails_its_check_does_not_hold_the_others(self):
        self.setup_repo(CHECK)
        wts = self.landers(3)
        self.work(wts["w1"], "BROKEN", "1\n")
        rs = together([lambda wt=wt: self.kit("merge", cwd=wt) for wt in wts.values()])
        self.assertEqual([r.returncode for r in rs], [0, 3, 0], [r.stderr for r in rs])
        self.assertLessEqual({"w0", "w2"}, self.files())
        self.assertFalse({"w1", "BROKEN"} & self.files())
        self.assertEqual((wts["w1"] / "w1").read_text(), "1\n")

    def test_main_moving_under_a_check_is_landed_on_and_checked_again(self):
        # Another writer (not kit, so not under its lock) lands while the check runs.
        self.setup_repo('[land]\ncheck = "sh $KIT_LAND_ROOT/.git/mv.sh"\n')
        wt = self.make("feat")
        self.work(wt, "x", "1\n")
        self.write(self.root / ".git" / "mv.sh", self.mover("OTHERS"))
        r = self.kit("merge", cwd=wt)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(self.git(self.root, "log", "--format=%s", "main").splitlines()[:2], ["add x", "OTHERS"])
        self.assertLessEqual({"x", "OTHERS"}, self.files())
        self.assertEqual((self.root / ".git" / "runs").read_text().split(), ["run", "run"])

    def test_the_check_refuses_what_it_makes_with_the_new_main(self):
        # Each passes alone; what the other writer landed meanwhile makes the two fail together.
        self.setup_repo('[land]\ncheck = "sh $KIT_LAND_ROOT/.git/mv.sh; ! { test -e x && test -e OTHERS; }"\n')
        wt = self.make("feat")
        self.work(wt, "x", "1\n")
        self.write(self.root / ".git" / "mv.sh", self.mover("OTHERS"))
        r = self.kit("merge", cwd=wt)
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        self.assertEqual(self.git(self.root, "log", "-1", "--format=%s", "main"), "OTHERS")
        self.assertEqual((wt / "x").read_text(), "1\n")

    def test_a_crashed_lander_does_not_hold_the_rest(self):
        self.setup_repo("")
        wt = self.make("feat")
        self.work(wt, "x", "1\n")
        self.lock().parent.mkdir(exist_ok=True)
        p = subprocess.Popen([sys.executable, "-c", "import fcntl,sys,time\nf=open(sys.argv[1],'a')\n"
                              "fcntl.flock(f,fcntl.LOCK_EX)\nprint('held',flush=True)\ntime.sleep(60)", str(self.lock())],
                             stdout=subprocess.PIPE, text=True)
        self.addCleanup(p.stdout.close)
        self.assertEqual(p.stdout.readline(), "held\n")
        t = threading.Timer(3.0, p.send_signal, (signal.SIGKILL,))
        t.start()
        r = self.kit("merge", cwd=wt)
        t.join()
        p.wait()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("waiting", r.stderr)
        self.assertIn("x", self.files())

    def held(self):
        self.lock().parent.mkdir(exist_ok=True)
        f = open(self.lock(), "a")
        self.addCleanup(f.close)
        fcntl.flock(f, fcntl.LOCK_EX)
        return f

    def test_a_lander_that_never_lets_go_is_waited_for_only_so_long(self):
        self.setup_repo("")
        wt = self.make("feat")
        self.work(wt, "x", "1\n")
        before = self.git(self.root, "rev-parse", "main")
        f = self.held()
        env = {"KIT_LAND_WAIT": "1"}
        r = self.kit("merge", cwd=wt, env=env)
        self.assertEqual(r.returncode, 1, r.stdout)
        self.assertIn("rerun when it is done", r.stderr)
        # An agent is asked to finish again, and is let go in the end with the work kept and named.
        data = {"cwd": str(wt), "session_id": SESSION, "last_assistant_message": "done", **self.agent(wt, "a1")}
        seen = []
        for _ in range(12):
            out = json.loads(self.kit("hook", "subagent-stop", input=data, cwd=self.root, env={"KIT_LAND_WAIT": "0"}).stdout)
            seen.append(out)
            if "decision" not in out:
                break
            self.assertIn("another landing", out["reason"])
        self.assertGreater(len(seen), 4)
        self.assertIn("kit merge", seen[-1]["systemMessage"])
        self.assertNotIn("decision", seen[-1])
        self.assertEqual(self.git(self.root, "rev-parse", "main"), before)
        self.assertEqual((wt / "x").read_text(), "1\n")
        f.close()
        self.assertIn("landed", self.kit("hook", "subagent-stop", input=data, cwd=self.root).stdout)

    def test_the_same_work_landed_twice_at_once_lands_once(self):
        self.setup_repo(CHECK)
        wt = self.make("feat")
        self.work(wt, "x", "1\n")
        rs = together([lambda: self.kit("merge", "--keep", cwd=wt)] * 3)
        self.assertEqual([r.returncode for r in rs], [0, 0, 0], [r.stdout + r.stderr for r in rs])
        self.assertEqual(self.git(self.root, "log", "--format=%s", "main").splitlines().count("add x"), 1)


class GitConcurrentTest(ConcurrentCases, KitCase):
    def setup_repo(self, manifest):
        self.root = self.repo(files={"f": "a\n", ".devkit.toml": manifest})

    def make(self, name):
        return self.worktree(self.root, name)

    def work(self, wt, rel, text):
        self.commit(wt, rel, text, f"add {rel}")

    def mover(self, name):
        return (f"echo run >> {self.root}/.git/runs\ncd {self.root}\ntest -e {name} && exit 0\n"
                f"echo 1 > {name}\ngit add {name}\ngit commit -qm {name}\n")

    def test_commits_made_on_main_while_agents_land_stay(self):
        self.setup_repo("")
        wts = self.landers()
        stop = threading.Event()
        made = []

        def human():
            while not stop.is_set():
                n = f"h{len(made)}"
                self.write(self.root / n, "1\n")
                self.git(self.root, "add", n, check=False)
                r = subprocess.run(["git", "-C", str(self.root), "commit", "-qm", f"add {n}"], capture_output=True, text=True)
                if r.returncode == 0:
                    made.append(n)
                stop.wait(random.uniform(0.1, 2))
        t = threading.Thread(target=human)
        t.start()
        rs = together([lambda wt=wt: self.kit("merge", cwd=wt) for wt in wts.values()])
        stop.set()
        t.join()
        landed = [n for n, r in zip(wts, rs) if r.returncode == 0]
        self.assertLessEqual(set(landed), self.files())
        # Committed while jj had HEAD off main, one goes on main all the same, or the landing says it didn't.
        beside = [n for n in made if n not in self.files() and not any(f'"add {n}"' in r.stderr for r in rs)]
        self.assertEqual(beside, [])
        for n, r in zip(wts, rs):  # one that couldn't said so, and its work is there
            if r.returncode:
                self.assertTrue(r.stderr)
                self.assertEqual((wts[n] / n).read_text(), "1\n")
        self.assertGreater(len(landed), 0, [r.stderr for r in rs])

    def test_main_moving_where_nobody_has_it_checked_out(self):
        self.setup_repo('[land]\ncheck = "sh $KIT_LAND_ROOT/.git/mv.sh"\n')
        self.git(self.root, "checkout", "-q", "-b", "elsewhere")
        wt = self.make("feat")
        self.work(wt, "x", "1\n")
        self.write(self.root / ".git" / "mv.sh", f"cd {self.root}\ngit log --format=%s main | grep -q OTHERS && exit 0\n"
                   "c=$(git commit-tree main^{tree} -p main -m OTHERS)\ngit update-ref refs/heads/main $c\n")
        r = self.kit("merge", cwd=wt)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.git(self.root, "log", "--format=%s", "main").splitlines(), ["add x", "OTHERS", "initial"])

    def test_a_commit_taken_off_main_meanwhile_does_not_come_back(self):
        self.setup_repo("")
        self.commit(self.root, ".devkit.toml", '[land]\ncheck = "sh $KIT_LAND_ROOT/.git/mv.sh"\n')
        self.commit(self.root, "oops", "1\n", "OOPS")
        wt = self.make("feat")
        self.work(wt, "x", "1\n")
        self.write(self.root / ".git" / "mv.sh", f"cd {self.root}\ntest -e oops && git reset -q --hard HEAD~1\nexit 0\n")
        r = self.kit("merge", cwd=wt)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.git(self.root, "log", "--format=%s", "main").splitlines(),
                         ["add x", "edit .devkit.toml", "initial"])

    def test_a_commit_made_in_the_worktree_while_it_lands_is_kept_with_its_worktree(self):
        self.setup_repo('[land]\ncheck = "sh $KIT_LAND_ROOT/.git/late.sh"\n')
        wt = self.make("feat")
        self.work(wt, "x", "1\n")
        self.write(self.root / ".git" / "late.sh", f"cd {wt}\necho 1 > late\ngit add late\ngit commit -qm LATE\n")
        r = self.kit("merge", "worktree-feat", cwd=self.root)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("x", self.files())
        self.assertNotIn("late", self.files())
        self.assertEqual((wt / "late").read_text(), "1\n")
        self.assertIn("kept", r.stdout + r.stderr)


class JjConcurrentTest(ConcurrentCases, JjCase):
    def setup_repo(self, manifest):
        self.root = self.repo("many", files={"f": "a\n", ".devkit.toml": manifest})
        self.adopt(self.root)

    def make(self, name):
        return self.ws(name, self.root)

    def work(self, wt, rel, text):
        self.change(wt, rel, text, f"add {rel}")

    def mover(self, name):
        return (f"echo run >> {self.root}/.git/runs\ncd {self.root}\ntest -e {name} && exit 0\n"
                f"echo 1 > {name}\n{JJ} --quiet commit -m {name} || exit 1\n{JJ} --quiet bookmark set main -r @- || exit 1\n")

    def test_main_moved_by_plain_git(self):
        self.setup_repo('[land]\ncheck = "sh $KIT_LAND_ROOT/.git/mv.sh"\n')
        wt = self.make("feat")
        self.work(wt, "x", "1\n")
        self.write(self.root / ".git" / "mv.sh", f"cd {self.root}\ngit log --format=%s main | grep -q OTHERS && exit 0\n"
                   "c=$(git commit-tree main^{tree} -p main -m OTHERS)\ngit update-ref refs/heads/main $c\n")
        r = self.kit("merge", cwd=wt)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.git(self.root, "log", "--format=%s", "main").splitlines(), ["add x", "OTHERS", "initial"])

    def test_main_moved_by_another_jj_at_the_same_moment(self):
        # Both read the same operation: jj merges the two into a conflicted main, and neither is lost.
        self.setup_repo("")
        wt = self.make("feat")
        self.work(wt, "x", "1\n")
        self.write(self.root / "o", "1\n")
        self.jj(self.root, "commit", "-m", "OTHERS")
        other = self.jj(self.root, "log", "--no-graph", "-r", "@-", "-T", "commit_id")
        done = self.tmp / "raced"
        fake = self.write(self.tmp / "fakejj", f"""#!/bin/sh
case "$*" in *"bookmark move"*|*"bookmark set main"*)
  if [ ! -e {done} ]; then
    touch {done}
    op=$({JJ} --ignore-working-copy op log --no-graph -n1 -T 'id.short()')
    {JJ} --ignore-working-copy --quiet bookmark set main -r {other}
    exec {JJ} --at-op $op "$@"
  fi;; esac
exec {JJ} "$@"
""")
        fake.chmod(0o755)
        r = self.kit("merge", cwd=wt, env={"KIT_JJ": str(fake)})
        self.assertTrue(done.exists())
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn("conflict", self.jj(self.root, "bookmark", "list", "main"))
        self.assertEqual(self.git(self.root, "log", "--format=%s", "main").splitlines(), ["add x", "OTHERS", "initial"])

    def test_git_and_jj_worktrees_landing_at_once(self):
        # A git worktree from before adoption beside jj workspaces.
        self.setup_repo("")
        wts = self.landers(3)
        for i in range(2):
            wt = self.worktree(self.root, f"g{i}")
            self.commit(wt, f"g{i}", "1\n", f"add g{i}")
            wts[f"g{i}"] = wt
        rs = together([lambda wt=wt: self.kit("merge", cwd=wt) for wt in wts.values()])
        self.assertEqual([r.returncode for r in rs], [0] * 5, [r.stderr for r in rs])
        self.assertAllIn(wts)


if __name__ == "__main__":
    unittest.main()
