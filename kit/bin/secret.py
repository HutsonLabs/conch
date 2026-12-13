#!/usr/bin/env python3
"""kit secret: secrets in the OS keychain, never in argv, files you commit, or output.

    kit secret get NAME                       the value on stdout (no trailing newline); exit 1 if missing
    kit secret set NAME [--from FILE] [--note TEXT]   the value from FILE or stdin, never from argv
    kit secret list [--json]                  names, notes and where each lives; never values
    kit secret rm NAME
    kit secret import [NAME FILE]             copy legacy token files into the store (they stay put)
    kit secret run NAME[=ENVVAR]... -- CMD [ARG...]   run CMD with the secrets in its environment

Where values live:
  macOS   the login keychain through /usr/bin/security (service "devkit", account NAME). The value
          goes in on security's stdin (`security -i`, hex-encoded with -X), never on its argv,
          so `ps` can't see it.
  Linux   the Secret Service through secret-tool (it reads the value from stdin), if installed.
  file    $XDG_CONFIG_HOME/devkit/secrets/NAME, mode 0600 in a 0700 directory: the fallback when
          neither is there or reachable (a launchd Background session can't open the login
          keychain), and the only backend with KIT_SECRET_BACKEND=file (the tests).

get looks in the keychain, then the file store, then the secret's legacy file (the index's
`legacy` path, or the known ones below), so nothing breaks before `kit secret import`.

The index, $XDG_CONFIG_HOME/devkit/secrets.toml, holds names and notes only (other tools read it
to show which secrets exist):

    [secret.spaces]
    note = "Spaces API token"
    legacy = "/Users/me/code/.spaces-tok"

Known legacy files (`kit secret import` with no arguments copies each one that exists):
  spaces=~/code/.spaces-tok  site=~/code/.site-tok  hearth-admin=~/code/hearth/admin-key
  hardcover=~/code/hearth/hardcover-api-key
"""
import argparse
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tomllib
from pathlib import Path

SERVICE = "devkit"
NAME_RE = re.compile(r"^[A-Za-z0-9_-]+$")
SECURITY = "/usr/bin/security"
# name: (path under HOME, note)
KNOWN = {
    "spaces": ("code/.spaces-tok", "Spaces (spaces.hutson.cloud) API token"),
    "site": ("code/.site-tok", "site deploy token"),
    "hearth-admin": ("code/hearth/admin-key", "Hearth admin login"),
    "hardcover": ("code/hearth/hardcover-api-key", "Hardcover API key"),
}


class Missing(Exception):
    pass


class Unavailable(Exception):
    """The backend exists but can't be used from here (locked keychain, no D-Bus session)."""


def config_dir():
    return Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config") / "devkit"


def index_path():
    return config_dir() / "secrets.toml"


def check_name(name):
    if not NAME_RE.match(name or ""):
        raise SystemExit(f"kit secret: bad name {name!r} (letters, digits, - and _ only)")
    return name


# ---------- index: names, notes, legacy paths; never values ----------

def read_index():
    try:
        data = tomllib.loads(index_path().read_text())
    except FileNotFoundError:
        return {}
    except tomllib.TOMLDecodeError as e:
        raise SystemExit(f"kit secret: {index_path()}: {e}")
    return {k: dict(v) for k, v in (data.get("secret") or {}).items() if isinstance(v, dict)}


def toml_str(s):
    out = []
    for ch in str(s):
        if ch in '"\\':
            out.append("\\" + ch)
        elif ch == "\n":
            out.append("\\n")
        elif ch == "\t":
            out.append("\\t")
        elif ord(ch) < 0x20 or ord(ch) == 0x7F:
            out.append(f"\\u{ord(ch):04x}")
        else:
            out.append(ch)
    return '"' + "".join(out) + '"'


def write_index(entries):
    lines = ["# kit secret: names and notes only; values are in the keychain or file store (kit secret get NAME).", ""]
    for name in sorted(entries):
        lines.append(f"[secret.{name}]")
        for key in ("note", "legacy"):
            if entries[name].get(key):
                lines.append(f"{key} = {toml_str(entries[name][key])}")
        for key, val in sorted(entries[name].items()):
            if key not in ("note", "legacy") and isinstance(val, str):
                lines.append(f"{key} = {toml_str(val)}")
        lines.append("")
    p = index_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_name(p.name + ".tmp")
    tmp.write_text("\n".join(lines))
    tmp.replace(p)


def update_index(name, note=None, legacy=None, remove=False):
    entries = read_index()
    if remove:
        if entries.pop(name, None) is None:
            return
    else:
        e = entries.setdefault(name, {})
        if note:
            e["note"] = note
        elif not e.get("note") and name in KNOWN:
            e["note"] = KNOWN[name][1]
        if legacy:
            e["legacy"] = str(legacy)
    write_index(entries)


def legacy_path(name):
    e = read_index().get(name) or {}
    if e.get("legacy"):
        return Path(e["legacy"]).expanduser()
    if name in KNOWN:
        return Path.home() / KNOWN[name][0]
    return None


def clean(value):
    """Values are stored without trailing whitespace (a token file's newline breaks headers)."""
    return value.rstrip()


# ---------- backends ----------

class FileStore:
    name = "file"

    def dir(self):
        return config_dir() / "secrets"

    def get(self, name):
        try:
            return (self.dir() / name).read_text()
        except FileNotFoundError:
            raise Missing(name)

    def has(self, name):
        return (self.dir() / name).is_file()

    def set(self, name, value):
        d = self.dir()
        d.mkdir(parents=True, exist_ok=True)
        os.chmod(d, 0o700)
        tmp = d / f".{name}.tmp"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(value)
        os.chmod(tmp, 0o600)
        tmp.replace(d / name)

    def rm(self, name):
        try:
            (self.dir() / name).unlink()
            return True
        except FileNotFoundError:
            return False


class Keychain:
    """The login keychain via /usr/bin/security. Values go in through `security -i` on stdin."""
    name = "keychain"
    NOT_FOUND = 44  # errSecItemNotFound as security's exit status

    def run(self, args, input=None):
        return subprocess.run([SECURITY, *args], input=input, capture_output=True, text=True)

    def fail(self, r, what):
        msg = (r.stderr or r.stdout).strip()
        if "User interaction is not allowed" in msg or "-25308" in msg or "-25293" in msg:
            raise Unavailable("the login keychain can't be opened from this session (a launchd "
                              "Background session, or the keychain is locked)")
        raise RuntimeError(f"security {what}: {msg or f'exit {r.returncode}'}")

    @staticmethod
    def parse(stderr):
        """The value from `find-generic-password -g`'s stderr: `password: "text"` or `password: 0xHEX  "..."`."""
        for line in stderr.splitlines():
            if not line.startswith("password:"):
                continue
            rest = line[len("password:"):].strip()
            if not rest:
                return ""
            if rest.startswith("0x"):
                return bytes.fromhex(rest[2:].split()[0]).decode("utf-8", "replace")
            if rest.startswith('"') and rest.endswith('"'):
                return rest[1:-1]
            return rest
        return None

    def get(self, name):
        r = self.run(["find-generic-password", "-s", SERVICE, "-a", name, "-g"])
        if r.returncode == self.NOT_FOUND:
            raise Missing(name)
        if r.returncode:
            self.fail(r, "find-generic-password")
        value = self.parse(r.stderr)
        if value is None:
            raise RuntimeError("security find-generic-password: no password in its output")
        return value

    def has(self, name):
        r = self.run(["find-generic-password", "-s", SERVICE, "-a", name])
        if r.returncode == self.NOT_FOUND:
            return False
        if r.returncode:
            self.fail(r, "find-generic-password")
        return True

    def set(self, name, value):
        # One command line on stdin: the name is [A-Za-z0-9_-] and the value hex, so no quoting.
        line = (f"add-generic-password -U -s {SERVICE} -a {name} -l devkit-{name} "
                f"-X {value.encode().hex()}\n")
        r = self.run(["-i"], input=line)
        if r.returncode or "returned" in r.stderr:
            self.fail(r, "add-generic-password")

    def rm(self, name):
        r = self.run(["delete-generic-password", "-s", SERVICE, "-a", name])
        if r.returncode == self.NOT_FOUND:
            return False
        if r.returncode:
            self.fail(r, "delete-generic-password")
        return True


class SecretTool:
    """The freedesktop Secret Service via secret-tool, which reads the value from stdin."""
    name = "secret-tool"

    def run(self, args, input=None):
        return subprocess.run(["secret-tool", *args], input=input, capture_output=True, text=True)

    def attrs(self, name):
        return ["service", SERVICE, "account", name]

    def fail(self, r, what):
        raise Unavailable(f"secret-tool {what}: {(r.stderr or r.stdout).strip() or f'exit {r.returncode}'}")

    def get(self, name):
        r = self.run(["lookup", *self.attrs(name)])
        if r.returncode == 0:
            return r.stdout
        if r.stderr.strip():
            self.fail(r, "lookup")
        raise Missing(name)

    def has(self, name):
        try:
            self.get(name)
            return True
        except Missing:
            return False

    def set(self, name, value):
        r = self.run(["store", f"--label=devkit {name}", *self.attrs(name)], input=value)
        if r.returncode:
            self.fail(r, "store")

    def rm(self, name):
        had = self.has(name)
        r = self.run(["clear", *self.attrs(name)])
        if r.returncode and r.stderr.strip():
            self.fail(r, "clear")
        return had


def primary():
    """The backend values go to: KIT_SECRET_BACKEND (file|keychain|secret-tool), else the platform's."""
    forced = os.environ.get("KIT_SECRET_BACKEND", "").strip()
    if forced == "file":
        return FileStore()
    if forced == "keychain":
        return Keychain()
    if forced == "secret-tool":
        return SecretTool()
    if forced:
        raise SystemExit(f"kit secret: KIT_SECRET_BACKEND={forced}: use file, keychain or secret-tool")
    if platform.system() == "Darwin" and os.access(SECURITY, os.X_OK):
        return Keychain()
    if shutil.which("secret-tool"):
        return SecretTool()
    return FileStore()


def stores():
    p = primary()
    return [p] if isinstance(p, FileStore) else [p, FileStore()]


# ---------- the API other modules use ----------

def lookup(name):
    """(value, where) or raises Missing. where is the backend name, or the legacy file's path."""
    check_name(name)
    unavailable = None
    for s in stores():
        try:
            return clean(s.get(name)), s.name
        except Missing:
            pass
        except Unavailable as e:
            unavailable = e
    lp = legacy_path(name)
    if lp and lp.is_file():
        return clean(lp.read_text()), str(lp)
    msg = f"no secret {name!r}"
    if unavailable:
        msg += f" ({unavailable})"
    raise Missing(msg)


def get(name):
    """The secret's value (trailing whitespace stripped). Raises Missing."""
    return lookup(name)[0]


def put(name, value, note=None, legacy=None):
    """Stores value under name; returns where it went. Never logs the value."""
    check_name(name)
    value = clean(value)
    if not value:
        raise SystemExit(f"kit secret: refusing to store an empty value for {name}")
    where = None
    for s in stores():
        try:
            s.set(name, value)
            where = s.name
            break
        except Unavailable as e:
            print(f"kit secret: {e}; storing {name} in the file store instead", file=sys.stderr)
    # A stale copy elsewhere would shadow or outlive the new value.
    for s in stores():
        if s.name != where:
            try:
                s.rm(name)
            except (Unavailable, RuntimeError):
                pass
    update_index(name, note=note, legacy=legacy)
    return where


def remove(name):
    check_name(name)
    gone = False
    for s in stores():
        try:
            gone = s.rm(name) or gone
        except Unavailable as e:
            print(f"kit secret: {e}", file=sys.stderr)
    had = name in read_index()
    update_index(name, remove=True)
    return gone or had


def where(name):
    for s in stores():
        try:
            if s.has(name):
                return s.name
        except (Unavailable, RuntimeError):
            pass
    lp = legacy_path(name)
    if lp and lp.is_file():
        return "legacy file"
    return None


def entries():
    """[{name, note, legacy, stored}] for every indexed, stored or known-legacy secret."""
    idx = read_index()
    names = set(idx)
    fs = FileStore().dir()
    if fs.is_dir():
        names |= {p.name for p in fs.iterdir() if NAME_RE.match(p.name)}
    names |= {n for n, (rel, _) in KNOWN.items() if (Path.home() / rel).is_file()}
    out = []
    for n in sorted(names):
        e = idx.get(n, {})
        out.append({"name": n, "note": e.get("note") or (KNOWN[n][1] if n in KNOWN else ""),
                    "legacy": e.get("legacy") or "", "stored": where(n)})
    return out


# ---------- the CLI ----------

def cmd_get(a):
    try:
        value = get(a.name)
    except Missing as e:
        print(f"kit secret: {e}. Store it with: kit secret set {a.name} < FILE", file=sys.stderr)
        return 1
    sys.stdout.write(value)
    sys.stdout.flush()
    return 0


def cmd_set(a):
    if a.source:
        try:
            value = Path(a.source).expanduser().read_text()
        except OSError as e:
            raise SystemExit(f"kit secret: {e}")
    else:
        if sys.stdin.isatty():
            print(f"Value for {a.name} (end with Ctrl-D):", file=sys.stderr)
        value = sys.stdin.read()
    w = put(a.name, value, note=a.note)
    print(f"kit secret: stored {a.name} ({w})", file=sys.stderr)
    return 0


def cmd_list(a):
    rows = entries()
    if a.json:
        print(json.dumps(rows, indent=2))
        return 0
    if not rows:
        print("no secrets (kit secret import, or kit secret set NAME < FILE)")
        return 0
    w = max(len(r["name"]) for r in rows)
    for r in rows:
        stored = r["stored"] or "missing"
        print(f"{r['name']:<{w}}  {stored:<11}  {r['note']}")
    return 0


def cmd_rm(a):
    if remove(a.name):
        print(f"kit secret: removed {a.name}", file=sys.stderr)
        return 0
    print(f"kit secret: no secret {a.name!r}", file=sys.stderr)
    return 1


def import_one(name, path):
    path = Path(path).expanduser().absolute()
    if not path.is_file():
        return "absent"
    try:
        value = clean(path.read_text())
    except (OSError, UnicodeDecodeError) as e:
        return f"unreadable ({e.__class__.__name__})"
    if not value:
        return "empty"
    stored = None
    for s in stores():
        try:
            stored = clean(s.get(name))
            break
        except (Missing, Unavailable):
            pass
    if stored == value:
        update_index(name, legacy=path)
        return "unchanged"
    w = put(name, value, legacy=path)
    return f"{'updated' if stored is not None else 'imported'} ({w})"


def cmd_import(a):
    if a.name:
        if not a.file:
            raise SystemExit("usage: kit secret import NAME FILE")
        check_name(a.name)
        status = import_one(a.name, a.file)
        print(f"{a.name}: {status} from {a.file}")
        return 0 if status not in ("absent", "empty") and not status.startswith("unreadable") else 1
    for name, (rel, _) in KNOWN.items():
        path = Path.home() / rel
        print(f"{name}: {import_one(name, path)}  {path}")
    print("The files stay where they are; delete them once nothing reads them.")
    return 0


def cmd_run(a):
    pairs, cmd = a.pairs, a.cmd
    if cmd and cmd[0] == "--":
        cmd = cmd[1:]
    if not pairs or not cmd:
        raise SystemExit("usage: kit secret run NAME[=ENVVAR]... -- CMD [ARG...]")
    env = dict(os.environ)
    for p in pairs:
        name, _, var = p.partition("=")
        var = var or name.upper().replace("-", "_")
        try:
            env[var] = get(name)
        except Missing as e:
            print(f"kit secret: {e}", file=sys.stderr)
            return 1
    try:
        os.execvpe(cmd[0], cmd, env)
    except OSError as e:
        print(f"kit secret: {cmd[0]}: {e.strerror}", file=sys.stderr)
        return 127


def main(argv):
    p = argparse.ArgumentParser(prog="kit secret", description=__doc__.split("\n")[0],
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    g = sub.add_parser("get")
    g.add_argument("name")
    s = sub.add_parser("set")
    s.add_argument("name")
    s.add_argument("--from", dest="source", metavar="FILE")
    s.add_argument("--note")
    ls = sub.add_parser("list")
    ls.add_argument("--json", action="store_true")
    r = sub.add_parser("rm")
    r.add_argument("name")
    im = sub.add_parser("import")
    im.add_argument("name", nargs="?")
    im.add_argument("file", nargs="?")
    run = sub.add_parser("run")
    run.add_argument("pairs", nargs="*", metavar="NAME[=ENVVAR]")
    run.add_argument("cmd", nargs=argparse.REMAINDER)
    if argv and argv[0] in ("-h", "--help", "help"):
        print(__doc__)
        return 0
    if argv and argv[0] == "run":  # argparse can't split NAME=VAR... from -- CMD on its own
        rest = argv[1:]
        i = rest.index("--") if "--" in rest else len(rest)
        return cmd_run(argparse.Namespace(pairs=rest[:i], cmd=rest[i + 1:]))
    a = p.parse_args(argv)
    try:
        return {"get": cmd_get, "set": cmd_set, "list": cmd_list, "rm": cmd_rm,
                "import": cmd_import}[a.cmd](a)
    except RuntimeError as e:
        print(f"kit secret: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    args = sys.argv[1:]
    if args and args[0] == "secret":  # kit passes its command name first
        args = args[1:]
    sys.exit(main(args))
