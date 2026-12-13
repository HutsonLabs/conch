#!/usr/bin/env python3
"""kit sign: one Apple code-signing keychain for every repo, unlocked with a kit secret (macOS).

    kit sign unlock [--quiet]           unlock the keychain and put it on the user search list
    kit sign identity KIND [--team ID]  the SHA-1 of the one identity of KIND in it (stdout)
                                        KIND: developer-id | distribution | development
    kit sign status                     path, exists, locked, on the search list, secret, identities
    kit sign path                       the keychain's path

Repos sign through this instead of keeping their own keychain and unlock code:

    kit sign unlock --quiet
    codesign --keychain "$(kit sign path)" -s "$(kit sign identity developer-id)" --options runtime App.app

The keychain is ~/Library/Keychains/apple-signing.keychain-db (KIT_SIGN_KEYCHAIN overrides), and
its password is the kit secret apple-signing (KIT_SIGN_SECRET overrides), read in-process (keychain,
then file store; a launchd Background session such as a CI runner can't open the login keychain,
so keep it in the file store there: KIT_SECRET_BACKEND=file kit secret set apple-signing). The
password reaches /usr/bin/security on its stdin (`security -i`), never its argv or any output.

unlock is idempotent and fast, so CI can call it before every signing step: it unlocks (which also
restarts the keychain's auto-lock timer) and prepends the keychain to the user search list when
it isn't there, keeping the other entries (gone /var/folders temp keychains are dropped, and an
entry that is several paths joined by spaces is split back into them). It exits 1 with a message
when the keychain file or the secret is missing.

identity matches the name prefix ("Developer ID Application:", "Apple Distribution:", "Apple
Development:") in `security find-identity -v -p codesigning KEYCHAIN`; --team keeps identities
whose team ID (the certificate's OU, which an Apple Development name doesn't show) matches. None,
or more than one, exits 1.

One-time setup on a Mac (the password is typed at security's prompts, never on a command line):

    kit secret set apple-signing --note "apple-signing.keychain-db password"   # type it, then Ctrl-D
    KC=~/Library/Keychains/apple-signing.keychain-db
    security create-keychain "$KC"                               # prompts for the password
    security set-keychain-settings -lut 3600 "$KC"               # auto-lock after 1h and on sleep
    security import FILE.p12 -k "$KC" -T /usr/bin/codesign -T /usr/bin/productbuild   # prompts for the .p12's password
    security set-key-partition-list -S apple-tool:,apple:,codesign: -s "$KC"           # prompts for the keychain password
    kit sign unlock && kit sign status

Repeat the import and partition-list steps for each .p12 (Developer ID Application, Apple
Distribution, Apple Development). On a CI host whose runner is a launchd Background session, store
the secret with KIT_SECRET_BACKEND=file.
"""
import argparse
import os
import re
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import secret  # noqa: E402  (bin/secret.py)

KINDS = {
    "developer-id": "Developer ID Application:",
    "distribution": "Apple Distribution:",
    "development": "Apple Development:",
}
IDENTITY_RE = re.compile(r'^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"(.*)"\s*$')
OU_OID = bytes.fromhex("060355040B")  # OID 2.5.4.11, organizationalUnitName


class Fail(Exception):
    pass


def security_bin():
    return os.environ.get("KIT_SIGN_SECURITY") or "/usr/bin/security"


def keychain_path():
    return Path(os.environ.get("KIT_SIGN_KEYCHAIN") or "~/Library/Keychains/apple-signing.keychain-db").expanduser()


def secret_name():
    return os.environ.get("KIT_SIGN_SECRET") or "apple-signing"


def security(args, input=None):
    return subprocess.run([security_bin(), *args], input=input, capture_output=True, text=True)


def same(a, b):
    return os.path.realpath(os.path.expanduser(str(a))) == os.path.realpath(os.path.expanduser(str(b)))


# ---------- the user search list ----------

def search_list():
    r = security(["list-keychains", "-d", "user"])
    if r.returncode:
        raise Fail(f"security list-keychains: {(r.stderr or r.stdout).strip() or f'exit {r.returncode}'}")
    out = []
    for line in r.stdout.splitlines():
        line = line.strip()
        if len(line) >= 2 and line[0] == line[-1] == '"':
            out.append(line[1:-1])
        elif line:
            out.append(line)
    return out


def split_entry(e):
    """An entry that is several existing paths joined by spaces (a mis-quoted `list-keychains -s`), split; else [e]."""
    if not os.path.exists(e) and " " in e:
        parts = e.split(" ")
        if all(os.path.exists(p) for p in parts):
            return parts
    return [e]


def repaired(entries, kc):
    """The search list with kc on it (first, unless it's there already) and the other entries in order:
    joined paths split, gone /var/folders temp keychains and duplicates dropped."""
    out = [] if any(same(e, kc) for e in entries) else [str(kc)]
    for e in entries:
        for p in split_entry(e):
            if not os.path.exists(p) and os.path.realpath(p).startswith(("/var/folders/", "/private/var/folders/")):
                continue
            if any(same(p, q) for q in out):
                continue
            out.append(p)
    return out


def ensure_search_list(kc):
    """Puts kc on the user search list (first) if it isn't on it, and repairs the list. True if it changed."""
    entries = search_list()
    new = repaired(entries, kc)
    if new == entries:
        return False
    r = security(["list-keychains", "-d", "user", "-s", *new])
    if r.returncode:
        raise Fail(f"security list-keychains -s: {(r.stderr or r.stdout).strip() or f'exit {r.returncode}'}")
    return True


# ---------- lock state and unlock ----------

def is_unlocked(kc):
    """show-keychain-info fails ("User interaction is not allowed") while the keychain is locked."""
    return security(["show-keychain-info", str(kc)]).returncode == 0


def quote(s):
    """A double-quoted word for `security -i`'s line parser (backslash escapes \\ and \")."""
    return '"' + s.replace("\\", "\\\\").replace('"', '\\"') + '"'


def unlock(kc, password):
    if not password or any(c in password for c in "\n\r\0"):
        raise Fail(f"the {secret_name()} secret is empty or has a newline; security -i can't take it")
    line = f"unlock-keychain -p {quote(password)} {quote(str(kc))}\n"
    r = security(["-i"], input=line)
    if r.returncode or "returned" in r.stderr:
        msg = (r.stderr or r.stdout).replace(password, "***").strip()
        if "passphrase" in msg or "-25293" in msg:
            msg = f"wrong password for {kc} in the {secret_name()} secret ({msg.splitlines()[0]})"
        raise Fail(f"security unlock-keychain: {msg or f'exit {r.returncode}'}")


def password():
    try:
        return secret.get(secret_name())
    except secret.Missing as e:
        raise Fail(f"{e}. Store the keychain's password with: kit secret set {secret_name()} "
                   "(KIT_SECRET_BACKEND=file on a CI host); see kit sign --help")


def require_keychain(kc):
    if not kc.is_file():
        raise Fail(f"no keychain at {kc} (KIT_SIGN_KEYCHAIN overrides the path); "
                   "see kit sign --help for the one-time setup")


# ---------- identities ----------

def identities(kc):
    """[(sha1, name)] of the valid code-signing identities in kc, in security's order."""
    r = security(["find-identity", "-v", "-p", "codesigning", str(kc)])
    if r.returncode:
        raise Fail(f"security find-identity: {(r.stderr or r.stdout).strip() or f'exit {r.returncode}'}")
    out, seen = [], set()
    for line in r.stdout.splitlines():
        m = IDENTITY_RE.match(line)
        if m and m.group(1).upper() not in seen:
            seen.add(m.group(1).upper())
            out.append((m.group(1).upper(), m.group(2)))
    return out


def ou_of(subject_der):
    i = subject_der.find(OU_OID)
    if i < 0:
        return None
    j = i + len(OU_OID)
    if j + 2 > len(subject_der):
        return None
    n = subject_der[j + 1]
    return subject_der[j + 2:j + 2 + n].decode("utf-8", "replace") if n < 0x80 else None


def teams(kc):
    """{sha1: team ID} from each certificate's subject OU (`security find-certificate -a -Z`)."""
    r = security(["find-certificate", "-a", "-Z", str(kc)])
    out, sha = {}, None
    for line in r.stdout.splitlines():
        if line.startswith("SHA-1 hash:"):
            sha = line.split(":", 1)[1].strip().upper()
        m = re.match(r'\s*"subj"<blob>=0x([0-9A-Fa-f]+)', line)
        if m and sha:
            team = ou_of(bytes.fromhex(m.group(1)))
            if team:
                out[sha] = team
    return out


def name_team(name):
    m = re.search(r"\(([A-Z0-9]{10})\)\s*$", name)
    return m.group(1) if m else None


def pick(kc, kind, team=None):
    prefix = KINDS[kind]
    found = [(h, n) for h, n in identities(kc) if n.startswith(prefix)]
    if team and found:
        t = teams(kc)
        found = [(h, n) for h, n in found if team in (t.get(h), name_team(n))]
    if not found:
        raise Fail(f"no valid {prefix[:-1]} identity{f' for team {team}' if team else ''} in {kc}")
    if len(found) > 1:
        names = "; ".join(f"{h} {n}" for h, n in found)
        hint = "" if team else " (pick one with --team TEAMID)"
        raise Fail(f"{len(found)} {prefix[:-1]} identities in {kc}{hint}: {names}")
    return found[0][0]


# ---------- the CLI ----------

def cmd_unlock(a):
    kc = keychain_path()
    require_keychain(kc)
    unlock(kc, password())
    changed = ensure_search_list(kc)
    if not a.quiet:
        print(f"kit sign: unlocked {kc}" + ("; updated the user search list" if changed else ""),
              file=sys.stderr)
    return 0


def cmd_identity(a):
    kc = keychain_path()
    require_keychain(kc)
    print(pick(kc, a.kind, a.team))
    return 0


def cmd_status(a):
    kc = keychain_path()
    exists = kc.is_file()
    print(f"keychain:    {kc}")
    print(f"exists:      {'yes' if exists else 'no'}")
    if exists:
        print(f"state:       {'unlocked' if is_unlocked(kc) else 'locked'}")
    try:
        entries = search_list()
        on = any(same(e, kc) for e in entries)
        print(f"search list: {'yes' if on else 'no (kit sign unlock adds it)'}")
        for e in entries:
            if len(split_entry(e)) > 1:
                print(f"             one entry is several paths joined (kit sign unlock splits it): {e}")
            elif not os.path.exists(e):
                print(f"             entry for a missing file: {e}")
    except Fail as e:
        print(f"search list: unknown ({e})")
    where = secret.where(secret_name())
    print(f"secret:      {secret_name()} ({where})" if where else
          f"secret:      {secret_name()} missing (kit secret set {secret_name()})")
    if exists:
        try:
            ids = identities(kc)
        except Fail as e:
            print(f"identities:  unknown ({e})")
            return 1
        t = teams(kc) if ids else {}
        print(f"identities:  {len(ids) or 'none'}")
        for h, n in ids:
            team = t.get(h)
            print(f"  {h}  {n}" + (f"  [team {team}]" if team and team != name_team(n) else ""))
    return 0 if exists and where else 1


def cmd_path(a):
    print(keychain_path())
    return 0


def main(argv):
    if not argv or argv[0] in ("-h", "--help", "help"):
        print(__doc__)
        return 0
    p = argparse.ArgumentParser(prog="kit sign", description=__doc__.split("\n")[0])
    sub = p.add_subparsers(dest="cmd", required=True)
    u = sub.add_parser("unlock")
    u.add_argument("--quiet", "-q", action="store_true")
    i = sub.add_parser("identity")
    i.add_argument("kind", choices=sorted(KINDS))
    i.add_argument("--team", metavar="TEAMID")
    sub.add_parser("status")
    sub.add_parser("path")
    a = p.parse_args(argv)
    if a.cmd != "path" and not os.access(security_bin(), os.X_OK):
        print(f"kit sign: needs macOS's {security_bin()}", file=sys.stderr)
        return 1
    try:
        return {"unlock": cmd_unlock, "identity": cmd_identity, "status": cmd_status,
                "path": cmd_path}[a.cmd](a)
    except (Fail, RuntimeError) as e:
        print(f"kit sign: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    args = sys.argv[1:]
    if args and args[0] == "sign":  # kit passes its command name first
        args = args[1:]
    sys.exit(main(args))
