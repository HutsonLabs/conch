"""Shared fixtures: throwaway repos, an isolated HOME and git config, and kit as a module or a process.

Nothing here touches the real ~/.claude, ~/.gitconfig or notifications, so the suite runs the same
on a laptop, the macOS runner and the Linux container.
"""
import importlib.machinery
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
KIT = REPO / "bin" / "kit"
# KIT_BIN: a kit binary to run instead of the Python kit (the Rust port, src-tauri/crates/hut-kit;
# scripts/kit-parity.sh). Tests that load_kit() or run bin/*.py directly still test the Python.
KIT_ARGV = [os.environ["KIT_BIN"]] if os.environ.get("KIT_BIN") else [sys.executable, str(KIT)]


def load_kit():
    loader = importlib.machinery.SourceFileLoader("kit", str(KIT))
    spec = importlib.util.spec_from_loader("kit", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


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
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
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
