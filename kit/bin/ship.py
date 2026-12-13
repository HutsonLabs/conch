#!/usr/bin/env python3
"""kit release / deploy: cut a release and put builds on devices, in one command each, no sleep loops.

    kit release [--dry-run] [--no-devices] [--version V]
    kit deploy [--dry-run] [TARGET...]

kit release, from the main checkout on the integration branch with a clean tree:
  1. `kit push`, so origin's integration branch is local's
  2. the repo's release step ([release] run), with KIT_RELEASE_VERSION set and {version} filled in
     when --version is given
  3. reads the version (--version, else [release] version), then pushes what the step made that
     origin lacks: the integration branch (`kit push`) and the tag (v{version})
  4. with spaces: `kit spaces release-check V` (blocks until the Release run is green, the Spaces
     release exists and registry :latest is V), then `kit spaces latest V`; both get `--tag T`
     (the filled [release] tag) when tag isn't the default v{version}
  5. deploys each of [release] devices, once the release is green
One line per step, then `released V: spaces ✓ latest ✓ tv ✓ iphone ✗ (reason)`, a desktop
notification (unless KIT_NO_NOTIFY), and a nonzero exit if anything failed.

kit deploy TARGET... runs [[device]] entries (no TARGET: [release] devices, else every device).

.devkit.toml:

    [release]
    run = "scripts/spaces.sh release"   # the repo's own release step (tag, push, CI builds)
    version = "Cargo.toml:workspace.package.version"   # FILE:key.path (.toml/.json), a file
                                        # holding it, a [[value]] name, or "sh:COMMAND"
    spaces = true                       # wait for release-check, then mark it latest
    devices = ["tv", "iphone"]          # [[device]] names deployed after a green release
    tag = "v{version}"                  # pushed after run if only local, and the tag release-check
                                        # and latest look for (default v{version})
    wait = 3600                         # optional: release-check --wait seconds

    [[device]]                          # a command
    name = "tv"
    run = "scripts/install-device.sh tv"

    [[device]]                          # a Mac app, copied to a named host (hosts.toml) or "local"
    name = "beta"
    kind = "mac-app"
    build = "macos/build.sh"            # optional, any kind: run first
    app = "macos/build/Bear Beta.app"
    host = "m1pro64"
    dest = "/Applications/Bear Beta.app"   # default /Applications/<app name>
    relaunch = true                     # default true: open it again after the swap

    [[device]]                          # an iPhone/iPad or Apple TV app, via devicectl
    name = "iphone"
    kind = "ios"                        # or "tvos"
    app = "apple/build/Build/Products/Debug-iphoneos/Hearth.app"   # a glob picks the newest
    device = "iPhone 17 Pro"            # devicectl name or identifier
    bundle_id = "com.hutsonlabs.hearth" # optional: launch it after installing

Without [release] the step is found, in this order: a `release` skill in .claude/skills (its
path is printed and kit exits 2: follow it), scripts/release.sh ({version} passed as its
argument), scripts/spaces.sh release. spaces defaults to true when .workflows/release.yml exists.
The version defaults to Cargo.toml's workspace.package.version or package.version, package.json's
version, a [[value]] named "version", or a VERSION file.
"""
import argparse
import glob
import importlib.machinery
import importlib.util
import json
import os
import re
import shlex
import subprocess
import sys
import tempfile
import tomllib
import uuid
from pathlib import Path

HERE = Path(__file__).resolve().parent
OK, BAD = "✓", "✗"


def _load(name, path):
    loader = importlib.machinery.SourceFileLoader(name, str(path))
    spec = importlib.util.spec_from_loader(name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


_mods = {}


def kit():
    if "kit" not in _mods:
        _mods["kit"] = _load("kit", HERE / "kit")
    return _mods["kit"]


def hosts():
    if "hosts" not in _mods:
        _mods["hosts"] = _load("devkit_hosts", HERE / "hosts.py")
    return _mods["hosts"]


def kit_argv(*args):
    """kit as a subprocess (KIT_BIN overrides it, for tests)."""
    override = os.environ.get("KIT_BIN")
    return [override, *args] if override else [sys.executable, str(HERE / "kit"), *args]


def say(msg):
    print(f"kit: {msg}", flush=True)


def sh(cmd, cwd, env=None):
    """A repo command, output streamed to ours; its exit code."""
    e = {**os.environ, **(env or {})}
    return subprocess.run(cmd, shell=True, cwd=str(cwd), env=e).returncode


def last_line(text):
    lines = [l.strip() for l in (text or "").splitlines() if l.strip()]
    return lines[-1][:160] if lines else ""


# ---------- the version ----------

def dig(data, path):
    for k in path.split("."):
        if not isinstance(data, dict) or k not in data:
            return None
        data = data[k]
    return data if isinstance(data, (str, int, float)) else None


def read_file_key(top, spec):
    rel, _, path = spec.partition(":")
    p = top / rel
    if not p.is_file():
        return None
    if rel.endswith(".toml"):
        data = tomllib.loads(p.read_text())
    elif rel.endswith(".json"):
        data = json.loads(p.read_text())
    else:
        raise ValueError(f"version = {spec!r}: FILE:key needs a .toml or .json file")
    v = dig(data, path)
    return str(v) if v is not None else None


def read_value(top, cfg, name):
    for v in cfg.get("value", []):
        if v.get("name") == name:
            src = v["source"]
            m = re.search(src["pattern"], (top / src["file"]).read_text())
            return m.group(1) if m else None
    return None


def read_version(top, cfg, spec=None):
    """The version being released, from spec (see the module doc) or the usual places; None if unknown."""
    if spec:
        if spec.startswith("sh:"):
            r = subprocess.run(spec[3:], shell=True, cwd=str(top), capture_output=True, text=True)
            return r.stdout.strip() or None if r.returncode == 0 else None
        if ":" in spec:
            return read_file_key(top, spec)
        if any(v.get("name") == spec for v in cfg.get("value", [])):
            return read_value(top, cfg, spec)
        p = top / spec
        if p.is_file():
            return p.read_text().strip() or None
        raise ValueError(f"version = {spec!r}: not FILE:key, a [[value]], a file or sh:COMMAND")
    for s in ("Cargo.toml:workspace.package.version", "Cargo.toml:package.version", "package.json:version"):
        v = read_file_key(top, s)
        if v:
            return v
    v = read_value(top, cfg, "version")
    if v:
        return v
    p = top / "VERSION"
    return p.read_text().strip() or None if p.is_file() else None


# ---------- what to run ----------

def release_config(top, cfg):
    """[release] filled in with defaults, autodetected without one. Keys: run, version, spaces,
    devices, tag, wait, source; or skill (a path to follow); or None (nothing found)."""
    rel = cfg.get("release")
    spaces_default = (top / ".workflows" / "release.yml").is_file()
    if rel is None:
        skill = top / ".claude" / "skills" / "release" / "SKILL.md"
        if skill.is_file():
            return {"skill": skill}
        if (top / "scripts" / "release.sh").is_file():
            rel, source = {"run": "scripts/release.sh {version}"}, "found scripts/release.sh"
        elif (top / "scripts" / "spaces.sh").is_file() and re.search(
                r"^\s*release\)", (top / "scripts" / "spaces.sh").read_text(), re.M):
            rel, source = {"run": "scripts/spaces.sh release"}, "found scripts/spaces.sh release"
        else:
            return None
    else:
        source = ".devkit.toml [release]"
    if not rel.get("run"):
        raise ValueError("[release] needs run = \"<the repo's release command>\"")
    return {"run": rel["run"], "version": rel.get("version"), "spaces": rel.get("spaces", spaces_default),
            "devices": list(rel.get("devices", [])), "tag": rel.get("tag", "v{version}"),
            "wait": rel.get("wait"), "source": source}


def candidates(top):
    """Release-looking scripts, as hints when nothing is configured."""
    found = set()
    for pat in ("*release*.sh", "*/*release*.sh", "*/*/*release*.sh"):
        found |= {str(Path(p).relative_to(top)) for p in glob.glob(str(top / pat))}
    return sorted(f for f in found if not f.startswith((".worktrees", "node_modules")))


def fill(cmd, version):
    return cmd.replace("{version}", shlex.quote(version) if version else "").rstrip()


# ---------- devices ----------

def devices(cfg):
    return {d["name"]: d for d in cfg.get("device", []) if d.get("name")}


def kind_of(d):
    return d.get("kind") or ("run" if d.get("run") else None)


def find_app(top, d):
    pattern = str(top / d["app"]) if not os.path.isabs(d["app"]) else d["app"]
    if glob.has_magic(pattern):
        hits = sorted(glob.glob(pattern), key=lambda p: os.path.getmtime(p))
        return Path(hits[-1]) if hits else None
    return Path(pattern) if Path(pattern).exists() else None


def describe(d):
    k = kind_of(d)
    pre = f"{d['build']}; then " if d.get("build") else ""
    if k == "run":
        return pre + d["run"]
    if k == "mac-app":
        return pre + f"copy {d.get('app')} to {d.get('host', 'local')}:{mac_dest(d)}" + \
            (" and reopen it" if d.get("relaunch", True) else "")
    if k in ("ios", "tvos"):
        return pre + f"devicectl install {d.get('app')} on {d.get('device')!r}" + \
            (f", launch {d['bundle_id']}" if d.get("bundle_id") else "")
    return f"unknown kind {k!r}"


def mac_dest(d):
    return d.get("dest") or f"/Applications/{Path(d.get('app', 'App.app')).name}"


# Run on the target Mac (over ssh, or locally) with: SRC DEST RELAUNCH. SRC is a zip made by
# `ditto -c -k --keepParent` or an .app; ditto keeps signatures, xattrs and symlinks either way.
# The new app is staged beside DEST, the running one quit, and the two swapped with mv.
SWAP = r'''set -e
src=$1 dest=$2 relaunch=$3
stage="$(dirname "$dest")/.$(basename "$dest").kit-new"
rm -rf "$stage"; mkdir -p "$stage/new"
case "$src" in
  *.zip) ditto -x -k "$src" "$stage/new"; rm -f "$src" ;;
  *) ditto "$src" "$stage/new/$(basename "$src")" ;;
esac
new=$(find "$stage/new" -maxdepth 1 -name '*.app' | head -n 1)
[ -n "$new" ] || { echo "no .app in the copy" >&2; rm -rf "$stage"; exit 1; }
running() { pgrep -f "$dest/Contents/MacOS/" >/dev/null 2>&1; }
if running; then
  osascript -e "tell application \"$dest\" to quit" >/dev/null 2>&1 || true
  i=0
  while running; do
    i=$((i + 1))
    if [ $i -gt 30 ]; then pkill -f "$dest/Contents/MacOS/" || true; sleep 1; break; fi
    sleep 0.5
  done
  echo "quit the running app"
fi
[ -e "$dest" ] && mv "$dest" "$stage/old"
mv "$new" "$dest" || { [ -e "$stage/old" ] && mv "$stage/old" "$dest"; exit 1; }
rm -rf "$stage"
if xattr -p com.apple.quarantine "$dest" >/dev/null 2>&1; then
  xattr -dr com.apple.quarantine "$dest"; echo "cleared quarantine"
fi
codesign --verify --deep --strict "$dest" >/dev/null 2>&1 || echo "warning: codesign --verify failed for $dest"
if [ "$relaunch" = 1 ]; then open "$dest"; echo "reopened"; fi
'''


def deploy_mac_app(top, d):
    app = find_app(top, d)
    if not app:
        return False, f"no app at {d.get('app')} (build it, or set build =)"
    dest = mac_dest(d)
    relaunch = "1" if d.get("relaunch", True) else "0"
    host = d.get("host", "local")
    H = hosts()
    if H.is_local(host):
        r = subprocess.run(["/bin/sh", "-c", SWAP, "kit-deploy", str(app), dest, relaunch],
                           capture_output=True, text=True)
        where = "local"
    else:
        tgt, entry, msg = H.resolve(host)
        if not tgt:
            return False, msg
        where = f"{entry['name']} {tgt}"
        with tempfile.TemporaryDirectory(prefix="kit-deploy-") as tmp:
            z = Path(tmp) / "app.zip"
            r = subprocess.run(["ditto", "-c", "-k", "--keepParent", str(app), str(z)],
                               capture_output=True, text=True)
            if r.returncode:
                return False, f"ditto -c: {last_line(r.stderr) or r.returncode}"
            remote = f"/tmp/kit-deploy-{uuid.uuid4().hex[:12]}.zip"
            port = ["-P", str(entry["port"])] if entry["port"] != 22 else []
            r = subprocess.run(["scp", "-q", *H.SSH_OPTS, *port, str(z), f"{tgt}:{remote}"],
                               capture_output=True, text=True)
            if r.returncode:
                return False, f"scp to {tgt}: {last_line(r.stderr) or r.returncode}"
        remote_cmd = " ".join(shlex.quote(a) for a in ["/bin/sh", "-c", SWAP, "kit-deploy", remote, dest, relaunch])
        r = subprocess.run(H.ssh_argv(entry, tgt, [remote_cmd]), capture_output=True, text=True)
    for line in (r.stdout or "").splitlines():
        if line.strip():
            print(f"    {line.strip()}", flush=True)
    if r.returncode:
        return False, f"swap on {where}: {last_line(r.stderr) or 'exit ' + str(r.returncode)}"
    return True, f"{where}:{dest}"


def deploy_device_app(top, d):
    app = find_app(top, d)
    if not app:
        return False, f"no app at {d.get('app')} (build it, or set build =)"
    if not d.get("device"):
        return False, "no device = (a devicectl name or identifier)"
    r = subprocess.run(["xcrun", "devicectl", "device", "install", "app", "--device", d["device"], str(app)],
                       capture_output=True, text=True)
    if r.returncode:
        why = last_line(r.stderr) or last_line(r.stdout) or f"exit {r.returncode}"
        return False, f"install on {d['device']!r}: {why} (paired devices: xcrun devicectl list devices)"
    if d.get("bundle_id") and d.get("launch", True):
        r = subprocess.run(["xcrun", "devicectl", "device", "process", "launch", "--device", d["device"],
                            "--terminate-existing", d["bundle_id"]], capture_output=True, text=True)
        if r.returncode:
            return False, f"installed, but launch failed: {last_line(r.stderr) or r.returncode}"
    return True, d["device"]


def deploy_one(top, d):
    """(ok, detail) for one [[device]]."""
    k = kind_of(d)
    if k not in ("run", "mac-app", "ios", "tvos"):
        return False, f"unknown kind {k!r} (run, mac-app, ios, tvos)"
    if d.get("build"):
        rc = sh(d["build"], top)
        if rc:
            return False, f"build exit {rc}"
    if k == "run":
        rc = sh(d["run"], top)
        return (rc == 0), (f"exit {rc}" if rc else "")
    if k == "mac-app":
        return deploy_mac_app(top, d)
    return deploy_device_app(top, d)


def deploy_all(top, cfg, names, results):
    known = devices(cfg)
    for n in names:
        d = known.get(n)
        if not d:
            results.append((n, False, f"no [[device]] named {n!r} in .devkit.toml"))
            say(f"deploy {n} {BAD} (no such [[device]])")
            continue
        say(f"deploy {n}: {describe(d)}")
        ok, detail = deploy_one(top, d)
        say(f"deploy {n} {OK if ok else BAD}" + (f" ({detail})" if detail else ""))
        results.append((n, ok, detail))


def summary(results):
    return " ".join(f"{n} {OK if ok else BAD}" + ("" if ok or not why else f" ({why})")
                    for n, ok, why in results)


def notify(title, msg):
    try:
        kit().notify(title, msg)
    except Exception:
        pass


# ---------- commands ----------

def cmd_deploy(argv):
    ap = argparse.ArgumentParser(prog="kit deploy", description="install builds on devices ([[device]])")
    ap.add_argument("targets", nargs="*")
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args(argv)
    K = kit()
    top = K.toplevel(Path.cwd())
    if not top:
        print("kit deploy: not in a git checkout", file=sys.stderr)
        return 2
    cfg = K.load(top) or {}
    known = devices(cfg)
    names = a.targets or (cfg.get("release") or {}).get("devices") or list(known)
    if not names:
        print("kit deploy: no [[device]] in .devkit.toml (see `kit deploy --help` or bin/ship.py)",
              file=sys.stderr)
        return 2
    if a.dry_run:
        for n in names:
            print(f"deploy {n}: {describe(known[n]) if n in known else 'no such [[device]]'}")
        return 0
    results = []
    deploy_all(top, cfg, names, results)
    line = f"deployed: {summary(results)}"
    print(line)
    bad = any(not ok for _, ok, _ in results)
    notify("kit deploy" + (" failed" if bad else ""), line)
    return 1 if bad else 0


def refuse(msg):
    print(f"kit release: {msg}", file=sys.stderr)
    return 1


def cmd_release(argv):
    ap = argparse.ArgumentParser(prog="kit release", description="cut a release, wait for it, deploy")
    ap.add_argument("--dry-run", action="store_true", help="print the plan")
    ap.add_argument("--no-devices", action="store_true", help="skip [release] devices")
    ap.add_argument("--version", help="the version to release (else read after the release step)")
    a = ap.parse_args(argv)
    K = kit()
    top = K.toplevel(Path.cwd())
    if not top:
        return refuse("not in a git checkout")
    root = K.root_of(top)
    if top.resolve() != root.resolve():
        return refuse(f"run it from the main checkout ({root}), not a worktree: land this work with "
                      f"`kit merge` first, then `cd {root} && kit release`")
    want = K.integration(root)
    branch = K.git(root, "rev-parse", "--abbrev-ref", "HEAD", check=False)
    if branch != want:
        return refuse(f"{root} is on {branch}, not the integration branch {want}; releases are cut "
                      f"from {want} (`kit merge` your work into it first)")
    cfg = K.load(root) or {}
    try:
        rel = release_config(root, cfg)
    except ValueError as e:
        return refuse(str(e))
    if rel is None:
        hint = "; ".join(candidates(root)) or "none"
        return refuse("no release step: add [release] run = \"<command>\" to .devkit.toml "
                      f"(release-looking scripts here: {hint})")
    if "skill" in rel:
        print(f"kit release: this repo releases with a skill; follow {rel['skill']}")
        return 2
    dirty = K.git(root, "status", "--porcelain", check=False)
    if dirty:
        return refuse("the tree isn't clean; commit (or `kit merge`) first:\n" + dirty)

    version = a.version
    run = fill(rel["run"], version)
    devs = [] if a.no_devices else rel["devices"]
    if a.dry_run:
        known = devices(cfg)
        print(f"kit release plan ({rel['source']}, {root} on {want}):")
        print(f"  1. kit push ({want} to origin)")
        print(f"  2. {run}" + (f"   [KIT_RELEASE_VERSION={version}]" if version else ""))
        try:
            now = version or read_version(root, cfg, rel["version"])
        except ValueError as e:
            now = f"? ({e})"
        print(f"  3. version: {now or '?'}" + ("" if version else " (read again after step 2)")
              + f"; push {want} and tag {rel['tag'].replace('{version}', str(now or '?'))} if only local")
        n = 4
        if rel["spaces"]:
            tag_arg = "" if rel["tag"] == "v{version}" else f" --tag {rel['tag'].replace('{version}', 'V')}"
            print(f"  {n}. kit spaces release-check V{tag_arg}, then kit spaces latest V{tag_arg}")
            n += 1
        for d in devs:
            print(f"  {n}. deploy {d}: {describe(known[d]) if d in known else 'no such [[device]]'}")
            n += 1
        return 0

    steps = []  # (label, ok, reason)

    def finish(released):
        if released:
            line = f"released {version}: " + (summary(steps) or "done")
        else:
            line = "release failed: " + summary(steps)
        print(line, flush=True)
        bad = any(not ok for _, ok, _ in steps)
        notify("kit release" + (" failed" if bad else ""), line)
        return 1 if bad else 0

    say(f"release from {root} on {want} ({rel['source']})")
    rc = subprocess.run(kit_argv("push"), cwd=str(root)).returncode
    say(f"push {OK if rc == 0 else BAD}")
    if rc:
        steps.append(("push", False, f"kit push exit {rc}"))
        return finish(False)

    say(f"run: {run}")
    rc = sh(run, root, {"KIT_RELEASE_VERSION": version} if version else None)
    say(f"run {OK if rc == 0 else BAD}" + (f" (exit {rc})" if rc else ""))
    if rc:
        steps.append(("run", False, f"exit {rc}"))
        return finish(False)

    if not version:
        try:
            version = read_version(root, cfg, rel["version"])
        except ValueError as e:
            steps.append(("version", False, str(e)))
            return finish(False)
    if not version:
        if rel["spaces"]:
            steps.append(("version", False, "unknown: set [release] version or pass --version"))
            return finish(False)
        version = "?"
    say(f"version {version}")

    # What the release step made but left local (a release commit, a tag) reaches origin.
    rc = subprocess.run(kit_argv("push"), cwd=str(root), capture_output=True, text=True).returncode
    if rc:
        steps.append(("push", False, f"kit push exit {rc} after the release step"))
        return finish(False)
    if version != "?":
        tag = rel["tag"].replace("{version}", version)
        if K.git(root, "rev-parse", "-q", "--verify", f"refs/tags/{tag}", check=False):
            remote = K.git(root, "ls-remote", "--tags", "origin", f"refs/tags/{tag}", check=False)
            if remote == "":
                r = K.run_git(root, "push", "origin", f"refs/tags/{tag}")
                say(f"tag {tag} pushed {OK if r.returncode == 0 else BAD}")
                if r.returncode:
                    steps.append(("tag", False, last_line(r.stderr)))
                    return finish(False)

    green = True
    if rel["spaces"]:
        wait = ["--wait", str(rel["wait"])] if rel.get("wait") else []
        # The default v{version} is what spaces finds on its own (vV, then V); any other tag is passed.
        tag = [] if rel["tag"] == "v{version}" else ["--tag", rel["tag"].replace("{version}", version)]
        say(f"waiting for the Spaces release {version} (kit spaces release-check)")
        rc = subprocess.run(kit_argv("spaces", "release-check", version, *wait, *tag), cwd=str(root)).returncode
        steps.append(("spaces", rc == 0, f"release-check exit {rc}"))
        say(f"spaces {OK if rc == 0 else BAD}")
        green = rc == 0
        if green:
            rc = subprocess.run(kit_argv("spaces", "latest", version, *tag), cwd=str(root)).returncode
            steps.append(("latest", rc == 0, f"exit {rc}"))
            say(f"latest {OK if rc == 0 else BAD}")
    if devs:
        if green:
            deploy_all(root, cfg, devs, steps)
        else:
            steps.extend((d, False, "skipped: release not green") for d in devs)
    return finish(True)


def main(argv):
    cmd, rest = (argv[0], argv[1:]) if argv else ("release", [])
    if any(x in ("-h", "--help", "help") for x in rest[:1]):
        print(__doc__)
        return 0
    if cmd == "release":
        return cmd_release(rest)
    if cmd == "deploy":
        return cmd_deploy(rest)
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
