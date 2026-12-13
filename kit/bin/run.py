#!/usr/bin/env python3
"""kit run: run a script or long command so it ends when its work does, never later.

    kit run [--timeout 20m] [--idle 5m] [--done RE] [--fail RE] [--ready RE] [--tail 40] [--log PATH] [--raw]
            -- CMD...

One word after `--` runs as `bash -c WORD`; more run as an argv. The command gets its own process
group, no stdin, and its output goes to a log (default <checkout>/.scratch/runs/<time>-<name>.log),
never to kit run's own stdout, so a leftover child can't keep a background task open. Output is
unbuffered: PYTHONUNBUFFERED=1 (unless set) and, where stdbuf exists, `stdbuf -oL -eL`, whose
LD_PRELOAD reaches every descendant, so `python x.py | grep -v y` logs lines as they come rather
than in 4K blocks (--raw turns both off). kit run prints the log path, waits, then prints the log's last --tail lines and one status line:

    kit run: <reason> · exit N · <duration> · log PATH

It ends at the first of:
  the command exits        leftover group members are stopped at once; exit = the command's
  --done RE in the output  2s to exit on its own, then the group is stopped; exit 0
  --fail RE in the output  the group is stopped; exit 1
  --ready RE in the output the group is left running (a server) and its pid printed; exit 0
  --idle (no new output and no CPU use) or --timeout   the group is stopped; exit 124
When --idle passes without output, kit run checks the group's CPU time since output last came: if
it used more than 2% of that window (at least 1s) the command is working, not hung, so kit run
says so on its own stdout (not the log, so --done/--fail/--ready never see it) and waits another
--idle. --timeout is the hard cap.
Durations: 30s, 5m, 2h, 1d or plain seconds; 0 turns that limit off. SIGTERM/SIGINT to kit run
stop the group too. Stopping is SIGTERM to the group, then SIGKILL after 3s.
"""
import argparse
import os
import re
import shutil
import signal
import subprocess
import sys
import time
from collections import deque
from pathlib import Path

POLL = 0.3
GRACE = 3
DONE_GRACE = 2


def parse_age(text):
    m = re.fullmatch(r"(\d+)([smhd]?)", str(text).strip())
    if not m:
        raise argparse.ArgumentTypeError(f"bad duration {text!r}: use e.g. 30s, 5m, 2h")
    return int(m.group(1)) * {"": 1, "s": 1, "m": 60, "h": 3600, "d": 86400}[m.group(2)]


def human(seconds):
    s = int(seconds)
    if s < 60:
        return f"{s}s"
    if s < 3600:
        return f"{s // 60}m{s % 60:02d}s"
    return f"{s // 3600}h{s % 3600 // 60:02d}m"


def scratch(cwd):
    """<checkout>/.scratch (or <cwd>/.scratch outside git), gitignored by its own .gitignore."""
    r = subprocess.run(["git", "-C", str(cwd), "rev-parse", "--show-toplevel"], capture_output=True, text=True)
    d = Path(r.stdout.strip() if r.returncode == 0 else cwd) / ".scratch"
    d.mkdir(parents=True, exist_ok=True)
    if not (d / ".gitignore").exists():
        (d / ".gitignore").write_text("*\n")
    return d


def default_log(cwd, cmd):
    name = re.sub(r"[^A-Za-z0-9]+", "-", " ".join(cmd))[:40].strip("-") or "run"
    d = scratch(cwd) / "runs"
    d.mkdir(exist_ok=True)
    return d / f"{time.strftime('%Y%m%d-%H%M%S')}-{name}.log"


def group_alive(pgid):
    try:
        os.killpg(pgid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def stop_group(proc, grace=GRACE):
    """SIGTERM to the command's process group, SIGKILL to whatever is left after grace seconds."""
    pgid = proc.pid
    try:
        os.killpg(pgid, signal.SIGTERM)
    except ProcessLookupError:
        return
    deadline = time.time() + grace
    while time.time() < deadline:
        proc.poll()  # reap the leader so a zombie doesn't count as alive
        if not group_alive(pgid):
            return
        time.sleep(0.05)
    try:
        os.killpg(pgid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    proc.poll()


def parse_cputime(text):
    """ps TIME ([dd-]hh:mm:ss, mm:ss.xx) in seconds."""
    days, _, rest = text.strip().rpartition("-")
    secs = 0.0
    for part in rest.split(":"):
        secs = secs * 60 + float(part)
    return secs + (int(days) * 86400 if days else 0)


def group_cpu(pgid):
    """CPU seconds (user+system, plus reaped children's) used by the live members of process group pgid."""
    if Path("/proc/self/stat").exists():
        tick, total = os.sysconf("SC_CLK_TCK"), 0
        for d in os.listdir("/proc"):
            if not d.isdigit():
                continue
            try:
                f = Path(f"/proc/{d}/stat").read_text().rsplit(")", 1)[1].split()
            except (OSError, IndexError):
                continue
            if int(f[2]) == pgid:  # fields after the name: state ppid pgrp ... utime(11) stime cutime cstime
                total += sum(int(x) for x in f[11:15])
        return total / tick
    try:
        r = subprocess.run(["ps", "-A", "-o", "pgid=,time="], capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        return None
    total = 0.0
    for line in r.stdout.splitlines():
        parts = line.split()
        if len(parts) == 2 and parts[0] == str(pgid):
            try:
                total += parse_cputime(parts[1])
            except ValueError:
                pass
    return total


def busy(used, window):
    """Whether `used` CPU seconds over a `window` of silence means the command is working."""
    return used > max(1.0, 0.02 * window)


def tail(path, n):
    if n <= 0:
        return []
    with open(path, "rb") as f:
        return [l.decode(errors="replace").rstrip("\n") for l in deque(f, maxlen=n)]


class Stopped(Exception):
    pass


def run(cmd, timeout=1200, idle=300, done=None, fail=None, ready=None, log=None, cwd=None, out=sys.stdout,
        raw=False):
    """Runs cmd to its end (see the module doc); returns (exit code, reason, log path)."""
    cwd = Path(cwd or os.getcwd())
    argv = ["bash", "-c", cmd[0]] if len(cmd) == 1 else list(cmd)
    env = dict(os.environ)
    if not raw:
        env.setdefault("PYTHONUNBUFFERED", "1")
        stdbuf = shutil.which("stdbuf")
        if stdbuf:
            argv = [stdbuf, "-oL", "-eL", *argv]
    log = Path(log) if log else default_log(cwd, cmd)
    log.parent.mkdir(parents=True, exist_ok=True)
    pats = {k: re.compile(v) for k, v in (("done", done), ("fail", fail), ("ready", ready)) if v}
    print(f"kit run: log {log}", file=out, flush=True)

    def interrupted(signum, frame):
        raise Stopped(signal.Signals(signum).name)

    old = {s: signal.signal(s, interrupted) for s in (signal.SIGTERM, signal.SIGINT)}
    start = last = time.time()
    with open(log, "wb") as logf:
        proc = subprocess.Popen(argv, cwd=cwd, stdin=subprocess.DEVNULL, stdout=logf, stderr=subprocess.STDOUT,
                                start_new_session=True, env=env)
    code, reason, buf = None, None, ""
    try:
        # CPU baseline for --idle: taken at start, when output comes (at most every idle/4 s), at each idle check
        base, base_t = (group_cpu(proc.pid), start) if idle else (None, start)
        with open(log, "rb") as reader:
            while code is None:
                chunk = reader.read()
                now = time.time()
                if chunk:
                    last = now
                    if idle and now - base_t > idle / 4:
                        base, base_t = group_cpu(proc.pid), now
                    buf += chunk.decode(errors="replace")
                    lines = buf.split("\n")
                    buf = lines[-1][-4096:]
                    hit = {k for k, p in pats.items() for line in lines if p.search(line)}
                    if "fail" in hit:
                        stop_group(proc)
                        code, reason = 1, "--fail matched"
                    elif "done" in hit:
                        try:
                            proc.wait(DONE_GRACE)
                        except subprocess.TimeoutExpired:
                            pass
                        stop_group(proc)
                        code, reason = 0, "--done matched"
                    elif "ready" in hit:
                        print(f"kit run: left running, process group {proc.pid} (stop: kill -- -{proc.pid})",
                              file=out)
                        code, reason = 0, "--ready matched"
                    if code is not None:
                        break
                rc = proc.poll()
                if rc is not None:
                    if group_alive(proc.pid):
                        stop_group(proc)
                    code, reason = (rc if rc >= 0 else 128 - rc), "exited"
                elif idle and now - last > idle:
                    cpu = group_cpu(proc.pid)
                    if cpu is not None and base is not None and busy(cpu - base, now - base_t):
                        print(f"kit run: no output for {human(now - last)} but the command used {cpu - base:.0f}s "
                              f"CPU; still waiting (--timeout still applies)", file=out, flush=True)
                        last, base, base_t = now, cpu, now
                    else:
                        stop_group(proc)
                        code, reason = 124, f"no output for {human(idle)}"
                elif timeout and now - start > timeout:
                    stop_group(proc)
                    code, reason = 124, f"timed out after {human(timeout)}"
                else:
                    time.sleep(POLL)
    except Stopped as e:
        stop_group(proc)
        code, reason = 128 + getattr(signal, str(e)), f"stopped by {e}"
    finally:
        for s, h in old.items():
            signal.signal(s, h)
    return code, f"{reason} · exit {code} · {human(time.time() - start)}", log


def main(argv):
    p = argparse.ArgumentParser(prog="kit run", description="Run a command so it ends when its work does.")
    p.add_argument("--timeout", type=parse_age, default=parse_age("20m"))
    p.add_argument("--idle", type=parse_age, default=parse_age("5m"))
    p.add_argument("--done")
    p.add_argument("--fail")
    p.add_argument("--ready")
    p.add_argument("--tail", type=int, default=40)
    p.add_argument("--log")
    p.add_argument("--raw", action="store_true", help="no PYTHONUNBUFFERED, no stdbuf")
    p.add_argument("cmd", nargs=argparse.REMAINDER)
    a = p.parse_args(argv)
    cmd = a.cmd[1:] if a.cmd[:1] == ["--"] else a.cmd
    if not cmd:
        p.error("name a command after --")
    code, status, log = run(cmd, a.timeout, a.idle, a.done, a.fail, a.ready, a.log, raw=a.raw)
    for line in tail(log, a.tail):
        print(line)
    print(f"kit run: {status} · log {log}", flush=True)
    return code


if __name__ == "__main__":
    args = sys.argv[1:]
    if args[:1] == ["run"]:  # kit dispatches as `run.py run ...`
        args = args[1:]
    sys.exit(main(args))
