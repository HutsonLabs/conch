"""kit run (bin/run.py): a command ends when its work does: exit, --done/--fail/--ready, idle, timeout."""
import os
import shutil
import signal
import subprocess
import sys
import time
import unittest

from kittest import REPO, KitCase


class RunTest(KitCase):
    def run_kit(self, *args, timeout=30):
        start = time.time()
        r = subprocess.run([sys.executable, str(REPO / "bin" / "run.py"), "run", *args], cwd=self.root,
                           capture_output=True, text=True, timeout=timeout)
        return r, time.time() - start

    def setUp(self):
        super().setUp()
        self.root = self.repo()

    def status(self, r):
        return r.stdout.strip().splitlines()[-1]

    def test_exit_code_tail_and_log_in_scratch(self):
        r, _ = self.run_kit("--tail", "2", "--", "echo one; echo two; echo three; exit 3")
        self.assertEqual(r.returncode, 3)
        lines = r.stdout.strip().splitlines()
        self.assertEqual(lines[1:3], ["two", "three"])
        self.assertRegex(lines[-1], r"^kit run: exited · exit 3 · \d+s · log .*/\.scratch/runs/.*\.log$")
        self.assertTrue((self.root / ".scratch/.gitignore").is_file())
        self.assertEqual(self.git(self.root, "status", "--porcelain"), "")

    def test_argv_form(self):
        r, _ = self.run_kit("--", "sh", "-c", "echo $0-ok", "argv")
        self.assertEqual(r.returncode, 0)
        self.assertIn("argv-ok", r.stdout)

    def test_a_leftover_child_does_not_keep_it_waiting(self):
        pidfile = self.root / "child.pid"
        r, took = self.run_kit("--", f"sleep 300 & echo $! > {pidfile}; echo finished")
        self.assertEqual(r.returncode, 0)
        self.assertLess(took, 10)
        pid = int(pidfile.read_text())
        time.sleep(0.2)
        with self.assertRaises(ProcessLookupError):
            os.kill(pid, 0)

    def test_done_stops_a_command_that_would_hang(self):
        r, took = self.run_kit("--done", "^all done$", "--", "echo working; echo all done; sleep 300")
        self.assertEqual(r.returncode, 0)
        self.assertLess(took, 15)
        self.assertIn("--done matched", self.status(r))

    def test_fail_pattern(self):
        r, _ = self.run_kit("--fail", "FAILED", "--", "echo 'tests FAILED'; sleep 300")
        self.assertEqual(r.returncode, 1)
        self.assertIn("--fail matched", self.status(r))

    def test_idle_and_timeout(self):
        r, took = self.run_kit("--idle", "1", "--", "echo start; sleep 300")
        self.assertEqual(r.returncode, 124)
        self.assertIn("no output for 1s", self.status(r))
        self.assertLess(took, 15)
        r, _ = self.run_kit("--timeout", "1", "--idle", "0", "--", "while true; do echo tick; sleep 0.2; done")
        self.assertEqual(r.returncode, 124)
        self.assertIn("timed out after 1s", self.status(r))

    @unittest.skipUnless(shutil.which("stdbuf"), "no stdbuf")
    def test_a_filtered_pipeline_is_line_buffered(self):
        # Gaps of 1.5s pass --idle 2 only if each line reaches the log as it's printed: block-buffered,
        # python and grep would hold all of it until exit, 3s of silence.
        py = 'import time\nfor c in "xyz":\n    print(c)\n    time.sleep(1.5)'
        r, _ = self.run_kit("--idle", "2", "--", f"python3 -c '{py}' | grep -v zz")
        self.assertEqual(r.returncode, 0, r.stdout)
        self.assertIn("exited", self.status(r))
        self.assertEqual(r.stdout.strip().splitlines()[1:4], ["x", "y", "z"])

    def test_raw_leaves_python_buffered(self):
        r, _ = self.run_kit("--raw", "--", "sh", "-c", 'echo "${PYTHONUNBUFFERED:-unset}"')
        self.assertIn("unset", r.stdout)
        r, _ = self.run_kit("--", "sh", "-c", 'echo "${PYTHONUNBUFFERED:-unset}"')
        self.assertIn("\n1\n", r.stdout)

    def test_a_silent_busy_command_is_not_idle(self):
        py = 'import time\nt = time.time()\nwhile time.time() - t < 4: pass\nprint("done")'
        r, _ = self.run_kit("--idle", "2", "--timeout", "20", "--", "python3", "-c", py)
        self.assertEqual(r.returncode, 0, r.stdout)
        self.assertIn("done", r.stdout)
        self.assertIn("exited", self.status(r))
        self.assertIn("CPU; still waiting", r.stdout)

    def test_a_silent_sleeping_command_is_idle(self):
        r, took = self.run_kit("--idle", "1", "--", "sleep 5")
        self.assertEqual(r.returncode, 124)
        self.assertIn("no output for 1s", self.status(r))
        self.assertLess(took, 5)

    def test_cputime_formats(self):
        sys.path.insert(0, str(REPO / "bin"))
        from run import parse_cputime
        self.assertEqual(parse_cputime("00:01:02"), 62)
        self.assertEqual(parse_cputime("1-00:00:01"), 86401)
        self.assertAlmostEqual(parse_cputime("2:03.50"), 123.5)

    def test_ready_leaves_the_server_running(self):
        r, took = self.run_kit("--ready", "listening", "--", "echo listening; sleep 300")
        self.assertEqual(r.returncode, 0)
        self.assertLess(took, 10)
        pgid = int(r.stdout.split("process group ")[1].split()[0])
        os.killpg(pgid, 0)  # still there
        os.killpg(pgid, signal.SIGKILL)

    def test_sigterm_stops_the_group(self):
        pidfile = self.root / "p.pid"
        p = subprocess.Popen([sys.executable, str(REPO / "bin" / "run.py"), "run", "--",
                              f"echo $$ > {pidfile}; sleep 300"], cwd=self.root, stdout=subprocess.PIPE, text=True)
        deadline = time.time() + 10
        while not (pidfile.is_file() and pidfile.read_text().strip()) and time.time() < deadline:
            time.sleep(0.05)
        p.send_signal(signal.SIGTERM)
        out, _ = p.communicate(timeout=15)
        self.assertEqual(p.returncode, 128 + signal.SIGTERM)
        self.assertIn("stopped by SIGTERM", out)
        time.sleep(0.2)
        with self.assertRaises(ProcessLookupError):
            os.kill(int(pidfile.read_text()), 0)

    def test_kit_dispatches_run(self):
        r = self.kit("run", "--", "echo via-kit", cwd=self.root)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("via-kit", r.stdout)


if __name__ == "__main__":
    unittest.main()
