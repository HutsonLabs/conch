"""Shared fixtures: throwaway repos, an isolated HOME and git config, and the kit binary as a process.

Nothing here touches the real ~/.claude, ~/.gitconfig or notifications, so the suite runs the same
on a laptop, the macOS runner and the Linux container.
"""
import atexit
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
CHECKOUT = REPO.parent


def kit_binary():
    """The kit binary under test: $KIT_BIN, else built here once (`cargo build -p hut-kit --bin kit`, a
    debug build in $CARGO_TARGET_DIR or src-tauri/target) and exported as KIT_BIN for the processes
    the tests start. kit is the Rust binary (src-tauri/crates/hut-kit); Python only runs these tests."""
    if os.environ.get("KIT_BIN"):
        return os.environ["KIT_BIN"]
    cargo = shutil.which("cargo")
    manifest = CHECKOUT / "src-tauri" / "Cargo.toml"
    if not cargo or not manifest.is_file():
        sys.exit("kit tests: set KIT_BIN to a kit binary, or run them in a term.hut checkout with cargo on PATH")
    r = subprocess.run([cargo, "build", "--manifest-path", str(manifest), "-p", "hut-kit", "--bin", "kit"],
                       stdout=sys.stderr, stdin=subprocess.DEVNULL)
    if r.returncode:
        sys.exit(f"kit tests: cargo build -p hut-kit failed (exit {r.returncode})")
    target = Path(os.environ.get("CARGO_TARGET_DIR") or CHECKOUT / "src-tauri" / "target")
    if not target.is_absolute():
        target = Path.cwd() / target
    os.environ["KIT_BIN"] = str(target / "debug" / "kit")
    return os.environ["KIT_BIN"]


KIT_BIN = kit_binary()
KIT_ARGV = [KIT_BIN]

# `kit` on the tests' PATH is the binary under test, for what runs it by name: kit/bin/repo-standard and
# kit/bin/spaces-migrate (`exec kit ...`), and the hooks and scripts kit itself writes.
KIT_PATH_DIR = tempfile.mkdtemp(prefix="kit-test-bin-")
os.symlink(KIT_BIN, os.path.join(KIT_PATH_DIR, "kit"))
atexit.register(shutil.rmtree, KIT_PATH_DIR, ignore_errors=True)


def common_dir(top):
    """The checkout's common git dir (where kit keeps its state, in devkit/)."""
    out = subprocess.run(["git", "-C", str(top), "rev-parse", "--path-format=absolute", "--git-common-dir"],
                         capture_output=True, text=True, check=True).stdout.strip()
    return Path(out)


def activity(root):
    """kit's activity markers (one JSON file per worktree in <common git dir>/devkit/activity/), by path."""
    d = common_dir(root) / "devkit" / "activity"
    out = {}
    for f in sorted(d.glob("*.json")) if d.is_dir() else []:
        try:
            rec = json.loads(f.read_text())
        except (OSError, ValueError):
            continue
        if isinstance(rec, dict) and rec.get("path"):
            out[rec["path"]] = rec
    return out


class KitCase(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="kit-test-")).resolve()
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        home = self.tmp / "home"
        home.mkdir()
        gitcfg = home / ".gitconfig"
        gitcfg.write_text("[user]\n\tname = kit test\n\temail = kit@test.invalid\n"
                          "[init]\n\tdefaultBranch = main\n[advice]\n\tdetachedHead = false\n")
        self.env = {
            "PATH": KIT_PATH_DIR + os.pathsep + os.environ.get("PATH", "/usr/bin:/bin"),
            "HOME": str(home),
            "GIT_CONFIG_GLOBAL": str(gitcfg),
            "GIT_CONFIG_NOSYSTEM": "1",
            "KIT_NO_NOTIFY": "1",
            "KIT_NO_SCHEDULE": "1",
            "XDG_CONFIG_HOME": str(home / ".config"),
            "CARGO_HOME": str(home / ".cargo"),  # kit install (ops) writes cargo's config
            "LANG": "C.UTF-8",
            "TMPDIR": str(self.tmp),
        }
        # Work happens in jj workspaces, and a repo starts using jj when it first needs one.
        self.env.update(JJ_CONFIG=str(self.write(self.tmp / "jjconfig.toml", "")), JJ_USER="kit test",
                        JJ_EMAIL="kit@test.invalid")
        self._saved = {k: os.environ.get(k) for k in self.env}
        os.environ.update(self.env)
        self.addCleanup(self._restore_env)
        self.home = home

    def _restore_env(self):
        for k, v in self._saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

    # ---- git ----
    def git(self, cwd, *args, check=True, input=None):
        r = subprocess.run(["git", "-C", str(cwd), *args], capture_output=True, text=True, input=input)
        if check and r.returncode:
            raise AssertionError(f"git {' '.join(args)} failed: {r.stderr}")
        return r.stdout.strip()

    def repo(self, name="repo", files=None):
        """A fresh repo on main with one commit."""
        root = self.tmp / name
        root.mkdir()
        self.git(root, "init", "-q", "-b", "main")
        for rel, text in (files or {"README": "hello\n"}).items():
            self.write(root / rel, text)
        self.git(root, "add", "-A")
        self.git(root, "commit", "-q", "-m", "initial")
        return root

    def write(self, path, text):
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
        return path

    def commit(self, cwd, rel, text, msg=None):
        self.write(Path(cwd) / rel, text)
        self.git(cwd, "add", rel)
        self.git(cwd, "commit", "-q", "-m", msg or f"edit {rel}")
        return self.git(cwd, "rev-parse", "HEAD")

    def worktree(self, root, name, base="main"):
        path = root / ".worktrees" / name
        self.git(root, "worktree", "add", "-q", "-b", f"worktree-{name}", str(path), base)
        return path

    # ---- a subagent, as Claude Code records it ----
    def agent(self, worktree=None, agent="a1", entries=(), inherited=None):
        """The files Claude Code keeps for a subagent (its transcript and the `.meta.json` beside it) and the
        fields its SubagentStop names them by. `worktree`: the one made for it; None: it works in its
        parent's (`inherited`: a parent that is itself a subagent in a worktree)."""
        t = self.tmp / "session" / "subagents" / f"agent-{agent}.jsonl"
        entries = entries or [{"type": "assistant", "message": {"content": [{"type": "text", "text": "done"}],
                                                                "stop_reason": "end_turn"}}]
        self.write(t, "".join(json.dumps(e) + "\n" for e in entries))
        meta = {"agentType": "general-purpose"}
        if worktree:
            meta.update(worktreePath=str(worktree), spawnedWithWorktree=True)
        if inherited:
            meta.update(inheritedWorktreePath=str(inherited), spawnedWithWorktree=True)
        self.write(t.with_name(f"agent-{agent}.meta.json"), json.dumps(meta))
        return {"agent_id": agent, "agent_transcript_path": str(t), "transcript_path": str(self.tmp / "session.jsonl")}

    # ---- fakes ----
    def fake_launchctl(self, gui=True, gui_bootstrap=True):
        """A launchctl on PATH that logs its calls to $HOME/launchctl.log and keeps loaded labels in
        $HOME/launchd/. gui=False: no Aqua session (gui/<uid> missing, as over SSH to a headless Mac);
        gui_bootstrap=False: gui/<uid> prints but bootstrap into it fails with 125. As the real one, user/<uid>
        only takes Background-session agents (5 otherwise) and gui/<uid> only Aqua ones."""
        fake = self.write(self.tmp / "fakebin" / "launchctl", f"""#!/bin/sh
echo "$*" >> "$HOME/launchctl.log"
st="$HOME/launchd"; mkdir -p "$st"
gui={1 if gui else 0}; guiboot={1 if gui_bootstrap else 0}
nogui() {{ echo "Bootstrap failed: 125: Domain does not support specified action" >&2; exit 125; }}
case "$1" in
  print)
    case "$2" in
      gui/*/*|user/*/*) f="$st/$(echo "$2" | tr / _)"; [ -f "$f" ] && {{ echo "state = running"; exit 0; }}; exit 113 ;;
      gui/*) [ $gui = 1 ] && exit 0; echo "Could not find domain" >&2; exit 113 ;;
      *) exit 0 ;;
    esac ;;
  bootout) f="$st/$(echo "$2" | tr / _)"; [ -f "$f" ] && {{ rm "$f"; exit 0; }}; exit 3 ;;
  bootstrap)
    case "$2" in
      gui/*) [ $gui = 1 ] && [ $guiboot = 1 ] || nogui
             grep -q "<string>Background</string>" "$3" && {{ echo "Bootstrap failed: 5: Input/output error" >&2; exit 5; }} ;;
      user/*) grep -q "LimitLoadToSessionType</key><string>Background" "$3" || {{ echo "Bootstrap failed: 5: Input/output error" >&2; exit 5; }} ;;
    esac
    label=$(basename "$3" .plist); touch "$st/$(echo "$2/$label" | tr / _)"; exit 0 ;;
esac
""")
        fake.chmod(0o755)
        os.environ["PATH"] = f"{fake.parent}:{os.environ['PATH']}"
        return self.home / "launchctl.log"

    def launchd_loaded(self):
        st = self.home / "launchd"
        return sorted(p.name.replace("_", "/") for p in st.iterdir()) if st.is_dir() else []

    # ---- kit ----
    def kit(self, *args, cwd=None, input=None, check=False, env=None):
        e = dict(os.environ)
        e.update(env or {})
        data = json.dumps(input) if isinstance(input, (dict, list)) else input
        r = subprocess.run([*KIT_ARGV, *map(str, args)], cwd=str(cwd or self.tmp),
                           capture_output=True, text=True, input=data, env=e, timeout=120)
        if check and r.returncode:
            raise AssertionError(f"kit {' '.join(map(str, args))} exited {r.returncode}\n"
                                 f"stdout: {r.stdout}\nstderr: {r.stderr}")
        return r
