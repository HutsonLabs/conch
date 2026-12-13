#!/usr/bin/env python3
"""kit hosts / host / ssh: named machines, so nobody retypes (or guesses) a user@address.

    kit hosts [--json]          every host: name, user@first-addr, aliases, note
    kit host NAME               user@addr for the first reachable address (exit 1 if none)
    kit ssh NAME [CMD...]       ssh to it (BatchMode=yes, ConnectTimeout=5)

The machines live in $XDG_CONFIG_HOME/devkit/hosts.toml (default ~/.config/devkit/hosts.toml):

    [host.m1pro64]
    user = "hutson"
    addrs = ["100.120.62.38", "laptop.local"]   # tried in order
    note = "Bear Beta test Mac; apps go to /Applications"
    aliases = ["laptop"]
    # port = 22                                  # optional, for ssh and the reachability probe

An address is reachable when a TCP connect to its ssh port succeeds within 1.5 s; every address
is probed at once and the first reachable one in the listed order wins. NAME may be an alias.
bin/ship.py imports this module for [[device]] host = "NAME". Stdlib only, like kit.
"""
import json
import os
import socket
import subprocess
import sys
import tomllib
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

TIMEOUT = 1.5
SSH_OPTS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5"]


def config_path():
    base = os.environ.get("XDG_CONFIG_HOME") or str(Path.home() / ".config")
    return Path(base) / "devkit" / "hosts.toml"


def load_hosts(path=None):
    """{name: entry}; each entry has name, user, addrs, note, aliases, port. {} without a file."""
    p = Path(path) if path else config_path()
    if not p.is_file():
        return {}
    data = tomllib.loads(p.read_text())
    out = {}
    for name, h in (data.get("host") or {}).items():
        out[name] = {"name": name, "user": h.get("user"), "addrs": list(h.get("addrs") or []),
                     "note": h.get("note", ""), "aliases": list(h.get("aliases") or []),
                     "port": int(h.get("port", 22))}
    return out


def find(name, hosts):
    """The entry NAME names, by name or alias, case-insensitively; None if none."""
    n = name.lower()
    for h in hosts.values():
        if h["name"].lower() == n or n in (a.lower() for a in h["aliases"]):
            return h
    return None


def can_connect(addr, port=22, timeout=TIMEOUT):
    try:
        with socket.create_connection((addr, port), timeout=timeout):
            return True
    except OSError:
        return False


def reachable(addrs, port=22, timeout=TIMEOUT):
    """The first address, in order, that accepts a TCP connection on port; probed in parallel."""
    if not addrs:
        return None
    with ThreadPoolExecutor(max_workers=len(addrs)) as pool:
        futures = [pool.submit(can_connect, a, port, timeout) for a in addrs]
        for addr, f in zip(addrs, futures):
            if f.result():
                return addr
    return None


def target(entry, addr):
    return f"{entry['user']}@{addr}" if entry.get("user") else addr


def local_names():
    """Names and addresses this machine answers to (best effort, no network)."""
    names = {"local", "localhost", "127.0.0.1", "::1"}
    for n in (socket.gethostname(), _run(["scutil", "--get", "LocalHostName"])):
        if n:
            n = n.strip().lower()
            short = n.removesuffix(".local").split(".")[0]
            names |= {n, short, short + ".local"}
    out = _run(["ifconfig"]) or _run(["ip", "-o", "addr"]) or ""
    for line in out.splitlines():
        parts = line.split()
        for i, w in enumerate(parts):
            if w in ("inet", "inet6") and i + 1 < len(parts):
                names.add(parts[i + 1].split("/")[0].split("%")[0].lower())
    return names


def _run(cmd):
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=3)
        return r.stdout if r.returncode == 0 else None
    except (OSError, subprocess.SubprocessError):
        return None


def is_local(name, hosts=None):
    """True when NAME is this machine: "local", or a host whose name, alias or address is ours."""
    if name.lower() in ("local", "localhost"):
        return True
    hosts = load_hosts() if hosts is None else hosts
    h = find(name, hosts)
    if not h:
        return False
    ours = local_names()
    return any(x.lower() in ours for x in [h["name"], *h["aliases"], *h["addrs"]])


def resolve(name, hosts=None):
    """(user@addr or None, entry or None, message). The message says what went wrong, if anything."""
    hosts = load_hosts() if hosts is None else hosts
    h = find(name, hosts)
    if not h:
        known = ", ".join(sorted(hosts)) or "none"
        return None, None, f"no host {name!r} in {config_path()} (known: {known})"
    if not h["addrs"]:
        return None, h, f"host {h['name']} has no addrs in {config_path()}"
    addr = reachable(h["addrs"], h["port"])
    if not addr:
        tried = ", ".join(f"{a}:{h['port']}" for a in h["addrs"])
        return None, h, f"{h['name']}: none reachable (tried {tried})"
    return target(h, addr), h, ""


def ssh_argv(entry, tgt, cmd=()):
    port = ["-p", str(entry["port"])] if entry and entry.get("port", 22) != 22 else []
    return ["ssh", *SSH_OPTS, *port, tgt, *cmd]


def listing(hosts):
    rows = []
    for h in hosts.values():
        first = target(h, h["addrs"][0]) if h["addrs"] else "-"
        aka = f" ({', '.join(h['aliases'])})" if h["aliases"] else ""
        rows.append((h["name"] + aka, first, h["note"]))
    if not rows:
        return f"no hosts yet: add [host.NAME] tables to {config_path()}"
    w0 = max(len(r[0]) for r in rows)
    w1 = max(len(r[1]) for r in rows)
    return "\n".join(f"{a:<{w0}}  {b:<{w1}}  {c}".rstrip() for a, b, c in rows)


def main(argv):
    cmd, rest = (argv[0], argv[1:]) if argv else ("hosts", [])
    if cmd == "hosts":
        if rest and rest[0] in ("-h", "--help"):
            print(__doc__)
            return 0
        hosts = load_hosts()
        if "--json" in rest:
            print(json.dumps(list(hosts.values()), indent=2))
        else:
            print(listing(hosts))
        return 0
    if not rest or rest[0] in ("-h", "--help"):
        print(f"usage: kit {cmd} NAME" + (" [CMD...]" if cmd == "ssh" else ""), file=sys.stderr)
        return 2
    tgt, entry, msg = resolve(rest[0])
    if not tgt:
        print(f"kit {cmd}: {msg}", file=sys.stderr)
        return 1
    if cmd == "host":
        print(tgt)
        return 0
    if cmd == "ssh":
        argv = ssh_argv(entry, tgt, rest[1:])
        os.execvp(argv[0], argv)
    print(f"kit hosts: unknown command {cmd}", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
