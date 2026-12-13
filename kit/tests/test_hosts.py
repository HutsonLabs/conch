"""kit hosts / host / ssh: named machines from hosts.toml, first reachable address wins."""
import importlib.util
import json
import os
import socket
import stat
import threading

from kittest import KitCase, REPO

spec = importlib.util.spec_from_file_location("devkit_hosts", REPO / "bin" / "hosts.py")
hosts = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hosts)


def listener():
    """A TCP server on 127.0.0.1 that accepts and closes; its port."""
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    s.listen(8)

    def serve():
        while True:
            try:
                c, _ = s.accept()
                c.close()
            except OSError:
                return
    threading.Thread(target=serve, daemon=True).start()
    return s


class HostsCase(KitCase):
    def setUp(self):
        super().setUp()
        self.srv = listener()
        self.addCleanup(self.srv.close)
        self.port = self.srv.getsockname()[1]
        self.cfg = self.write(self.home / ".config" / "devkit" / "hosts.toml", f"""
[host.m1pro64]
user = "hutson"
addrs = ["nohost.invalid", "127.0.0.1"]
note = "Bear Beta test Mac"
aliases = ["laptop"]
port = {self.port}

[host.gone]
user = "homelab"
addrs = ["nohost.invalid", "alsonot.invalid"]
""")

    def shim(self, name, body):
        d = self.tmp / "shims"
        d.mkdir(exist_ok=True)
        p = self.write(d / name, "#!/bin/sh\n" + body)
        p.chmod(p.stat().st_mode | stat.S_IEXEC)
        return {"PATH": f"{d}{os.pathsep}{os.environ['PATH']}"}


class LoadTest(HostsCase):
    def test_load_and_alias(self):
        hs = hosts.load_hosts()
        self.assertEqual(hs["m1pro64"]["addrs"], ["nohost.invalid", "127.0.0.1"])
        self.assertEqual(hosts.find("LAPTOP", hs)["name"], "m1pro64")
        self.assertIsNone(hosts.find("nope", hs))
        self.assertEqual(hs["gone"]["port"], 22)

    def test_missing_file_is_empty(self):
        self.cfg.unlink()
        self.assertEqual(hosts.load_hosts(), {})

    def test_reachable_keeps_order(self):
        other = listener()
        self.addCleanup(other.close)
        # both answer on their ports; with one port, only the listed order decides
        self.assertEqual(hosts.reachable(["nohost.invalid", "127.0.0.1", "localhost"], self.port), "127.0.0.1")
        self.assertIsNone(hosts.reachable(["nohost.invalid"], self.port))

    def test_local(self):
        self.assertTrue(hosts.is_local("local"))
        hs = {"me": {"name": "me", "user": "u", "addrs": ["127.0.0.1"], "aliases": [], "note": "", "port": 22}}
        self.assertTrue(hosts.is_local("me", hs))
        self.assertFalse(hosts.is_local("gone"))
        self.assertTrue(hosts.is_local("m1pro64"))  # 127.0.0.1 is this machine


class CliTest(HostsCase):
    def test_hosts_lists(self):
        r = self.kit("hosts", check=True)
        self.assertIn("m1pro64 (laptop)", r.stdout)
        self.assertIn("hutson@nohost.invalid", r.stdout)
        self.assertIn("Bear Beta test Mac", r.stdout)
        data = json.loads(self.kit("hosts", "--json", check=True).stdout)
        self.assertEqual([h["name"] for h in data], ["m1pro64", "gone"])

    def test_host_first_reachable(self):
        r = self.kit("host", "laptop", check=True)
        self.assertEqual(r.stdout.strip(), "hutson@127.0.0.1")

    def test_host_none_reachable_says_what_was_tried(self):
        r = self.kit("host", "gone")
        self.assertEqual(r.returncode, 1)
        self.assertIn("nohost.invalid:22", r.stderr)
        self.assertIn("alsonot.invalid:22", r.stderr)

    def test_unknown_host(self):
        r = self.kit("host", "mystery")
        self.assertEqual(r.returncode, 1)
        self.assertIn("known: gone, m1pro64", r.stderr)

    def test_ssh_execs_with_batch_mode(self):
        log = self.tmp / "ssh.log"
        env = self.shim("ssh", f'printf "%s\\n" "$@" > "{log}"\n')
        r = self.kit("ssh", "m1pro64", "uname", "-a", env=env)
        self.assertEqual(r.returncode, 0, r.stderr)
        args = log.read_text().split("\n")
        self.assertEqual(args[:4], ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5"])
        self.assertEqual(args[4:9], ["-p", str(self.port), "hutson@127.0.0.1", "uname", "-a"])


class TemplateTest(KitCase):
    def test_template_parses(self):
        hs = hosts.load_hosts(REPO / "standard" / "templates" / "hosts.toml")
        self.assertIn("m1pro64", hs)
        self.assertTrue(all(h["user"] and h["addrs"] for h in hs.values()))
