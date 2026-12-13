"""kit sign with security faked: unlock's password stays off argv, the search list, identity choice, status."""
import importlib.util
import io
import json
import os
import re
import subprocess
import sys
import unittest
from unittest import mock

from kittest import KitCase, REPO

spec = importlib.util.spec_from_file_location("sign", REPO / "bin" / "sign.py")
sign = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sign)

DEV_ID = "DABE738AA854E6CE4FA33E69C1F0AFC5830C8646"
DIST = "732EB0D94375A915CFEDA49F2650594538D75E04"
DEVEL = "EB5C48511D32091C8E119662941F51F3BF7ACDC8"
FIND_IDENTITY = f'''  1) {DEV_ID} "Developer ID Application: Andrew Hutson (M9Z3N2R97A)"
  2) {DEVEL} "Apple Development: Andrew Hutson (4VN6F7S6F7)"
  3) {DIST} "Apple Distribution: Andrew Hutson (M9Z3N2R97A)"
     3 valid identities found
'''
# The Apple Development certificate's subject: CN names the person's ID, OU the team.
SUBJ = ("30818E311A3018060A0992268993F22C6401010C0A4D3958424C48374D44383136303406035504030C2D4170706C"
        "6520446576656C6F706D656E743A20416E6472657720487574736F6E202834564E364637533646372931133011"
        "060355040B0C0A4D395A334E325239374131163014060355040A0C0D416E6472657720487574736F6E310B3009"
        "060355040613025553")
FIND_CERT = f'SHA-1 hash: {DEVEL}\nkeychain: "x"\n    "subj"<blob>=0x{SUBJ}  "..."\n'


class FakeSecurity:
    """Answers the security subcommands kit sign uses; records (argv, stdin) of every call."""

    def __init__(self, password="pw", searchlist=(), identities=FIND_IDENTITY, certs=FIND_CERT):
        self.password, self.list, self.locked = password, list(searchlist), True
        self.identities, self.certs, self.calls = identities, certs, []

    def __call__(self, cmd, input=None, **kw):
        self.calls.append((cmd, input))
        args = cmd[1:]
        ok = lambda out="", err="": subprocess.CompletedProcess(cmd, 0, out, err)  # noqa: E731
        if args == ["-i"]:
            m = re.match(r'unlock-keychain -p ("(?:[^"\\]|\\.)*") ', input)
            if m:
                given = json.loads(m.group(1))  # the test passwords' quoting is JSON-compatible
                if given == self.password:
                    self.locked = False
                    return ok()
                return ok(err="security: SecKeychainUnlock x: The user name or passphrase you entered is "
                              "not correct.\nunlock-keychain: returned -25293\n")
        if args[:3] == ["list-keychains", "-d", "user"]:
            if args[3:4] == ["-s"]:
                self.list = args[4:]
                return ok()
            return ok("".join(f'    "{e}"\n' for e in self.list))
        if args[:1] == ["show-keychain-info"]:
            if self.locked:
                return subprocess.CompletedProcess(cmd, 36, "", "User interaction is not allowed.")
            return ok()
        if args[:1] == ["find-identity"]:
            return ok(self.identities)
        if args[:1] == ["find-certificate"]:
            return ok(self.certs)
        raise AssertionError(f"unexpected security call {args}")


class SignCase(KitCase):
    def setUp(self):
        super().setUp()
        os.environ["KIT_SECRET_BACKEND"] = "file"  # never the real keychain
        self.addCleanup(os.environ.pop, "KIT_SECRET_BACKEND", None)
        self.kc = self.write(self.tmp / "apple-signing.keychain-db", "kc")
        self.login = self.write(self.tmp / "login.keychain-db", "kc")
        os.environ["KIT_SIGN_KEYCHAIN"] = str(self.kc)
        self.addCleanup(os.environ.pop, "KIT_SIGN_KEYCHAIN", None)
        self.fake = FakeSecurity(searchlist=[str(self.login)])
        p = mock.patch.object(sign.subprocess, "run", self.fake)
        p.start()
        self.addCleanup(p.stop)

    def store(self, value, name="apple-signing"):
        sign.secret.FileStore().set(name, value)

    def unlock(self):
        return sign.cmd_unlock(mock.Mock(quiet=True))


class UnlockTest(SignCase):
    def test_password_goes_on_stdin_never_argv(self):
        self.fake.password = 'a b"c\\d $x'
        self.store(self.fake.password)
        self.assertEqual(self.unlock(), 0)
        self.assertFalse(self.fake.locked)
        unlocks = [(c, i) for c, i in self.fake.calls if c[1:] == ["-i"]]
        self.assertEqual(len(unlocks), 1)
        cmd, stdin = unlocks[0]
        self.assertEqual(cmd, [sign.security_bin(), "-i"])
        self.assertIn('-p "a b\\"c\\\\d $x" ', stdin)
        for c, _ in self.fake.calls:
            self.assertNotIn("$x", " ".join(c))

    def test_prepends_to_search_list_once(self):
        self.store("pw")
        self.unlock()
        self.assertEqual(self.fake.list, [str(self.kc), str(self.login)])
        n = len(self.fake.calls)
        self.assertEqual(self.unlock(), 0)  # idempotent: no second list-keychains -s
        self.assertFalse(any(c[4:5] == ["-s"] for c, _ in self.fake.calls[n:]))
        self.assertEqual(self.fake.list, [str(self.kc), str(self.login)])

    def test_search_list_repairs_joined_and_drops_gone_temp_keychains(self):
        other = self.write(self.tmp / "iceberg.keychain-db", "kc")
        gone = "/var/folders/xx/T/build-1234.keychain-db"
        self.fake.list = [str(self.kc), f"{other} {self.login}", gone]
        self.store("pw")
        self.unlock()
        self.assertEqual(self.fake.list, [str(self.kc), str(other), str(self.login)])

    def test_missing_keychain(self):
        self.kc.unlink()
        self.store("pw")
        with self.assertRaisesRegex(sign.Fail, "no keychain at"):
            self.unlock()
        self.assertEqual(self.fake.calls, [])

    def test_missing_secret(self):
        with self.assertRaisesRegex(sign.Fail, "no secret 'apple-signing'.*kit secret set apple-signing"):
            self.unlock()

    def test_secret_name_override(self):
        os.environ["KIT_SIGN_SECRET"] = "ci-signing"
        self.addCleanup(os.environ.pop, "KIT_SIGN_SECRET", None)
        self.store("pw", name="ci-signing")
        self.assertEqual(self.unlock(), 0)

    def test_wrong_password_is_clear_and_not_echoed(self):
        self.store("not-the-password")
        with self.assertRaises(sign.Fail) as cm:
            self.unlock()
        self.assertIn("wrong password", str(cm.exception))
        self.assertNotIn("not-the-password", str(cm.exception))

    def test_newline_in_password_refused(self):
        with self.assertRaisesRegex(sign.Fail, "newline"):
            sign.unlock(self.kc, "a\nb")


class IdentityTest(SignCase):
    def test_each_kind(self):
        self.assertEqual(sign.pick(self.kc, "developer-id"), DEV_ID)
        self.assertEqual(sign.pick(self.kc, "distribution"), DIST)
        self.assertEqual(sign.pick(self.kc, "development"), DEVEL)

    def test_none(self):
        self.fake.identities = "     0 valid identities found\n"
        with self.assertRaisesRegex(sign.Fail, "no valid Developer ID Application identity"):
            sign.pick(self.kc, "developer-id")

    def test_several_needs_team(self):
        other = "1111111111111111111111111111111111111111"
        self.fake.identities = FIND_IDENTITY + f'  4) {other} "Developer ID Application: Someone (ABCDE12345)"\n'
        with self.assertRaisesRegex(sign.Fail, "2 Developer ID Application identities.*--team"):
            sign.pick(self.kc, "developer-id")
        self.assertEqual(sign.pick(self.kc, "developer-id", "ABCDE12345"), other)
        self.assertEqual(sign.pick(self.kc, "developer-id", "M9Z3N2R97A"), DEV_ID)

    def test_team_from_certificate_ou(self):
        # The Apple Development name shows the person's ID; the team is the certificate's OU.
        self.assertEqual(sign.pick(self.kc, "development", "M9Z3N2R97A"), DEVEL)
        with self.assertRaisesRegex(sign.Fail, "for team ZZZZZZZZZZ"):
            sign.pick(self.kc, "development", "ZZZZZZZZZZ")

    def test_ou_of(self):
        self.assertEqual(sign.ou_of(bytes.fromhex(SUBJ)), "M9Z3N2R97A")
        self.assertIsNone(sign.ou_of(b"\x30\x00"))


class StatusTest(SignCase):
    def test_reports_without_secrets(self):
        self.store("super-secret-pw")
        with mock.patch("sys.stdout", new_callable=io.StringIO) as out:
            rc = sign.cmd_status(mock.Mock())
        text = out.getvalue()
        self.assertEqual(rc, 0)
        self.assertNotIn("super-secret-pw", text)
        for want in (str(self.kc), "exists:      yes", "locked", "search list: no",
                     "apple-signing (file)", DEV_ID, DIST, "[team M9Z3N2R97A]"):
            self.assertIn(want, text)


class CliTest(KitCase):
    """kit sign as a process, with a fake security script that logs its argv and stdin."""

    def setUp(self):
        super().setUp()
        self.kc = self.write(self.tmp / "signing.keychain-db", "kc")
        self.log = self.tmp / "security.log"
        fake = self.tmp / "security"
        fake.write_text(f"""#!{sys.executable}
import json, sys
args = sys.argv[1:]
stdin = sys.stdin.read() if args == ["-i"] else ""
with open({str(self.log)!r}, "a") as f:
    f.write(json.dumps([args, stdin]) + "\\n")
if args[:3] == ["list-keychains", "-d", "user"] and len(args) == 3:
    print('    "/nonexistent/login.keychain-db"')
elif args[:1] == ["find-identity"]:
    sys.stdout.write({FIND_IDENTITY!r})
""")
        fake.chmod(0o755)
        self.env.update(KIT_SECRET_BACKEND="file", KIT_SIGN_KEYCHAIN=str(self.kc), KIT_SIGN_SECURITY=str(fake))
        os.environ.update(self.env)
        for k in ("KIT_SECRET_BACKEND", "KIT_SIGN_KEYCHAIN", "KIT_SIGN_SECURITY"):
            self.addCleanup(os.environ.pop, k, None)

    def calls(self):
        return [json.loads(line) for line in self.log.read_text().splitlines()] if self.log.exists() else []

    def test_path_and_override(self):
        self.assertEqual(self.kit("sign", "path", check=True).stdout.strip(), str(self.kc))

    def test_unlock_end_to_end(self):
        self.kit("secret", "set", "apple-signing", input="hunter2-pw", check=True)
        r = self.kit("sign", "unlock", "--quiet", check=True)
        self.assertEqual(r.stdout + r.stderr, "")
        calls = self.calls()
        self.assertTrue(any(a == ["-i"] and '-p "hunter2-pw"' in s for a, s in calls))
        self.assertFalse(any("hunter2-pw" in " ".join(a) for a, _ in calls))
        self.assertIn(["list-keychains", "-d", "user", "-s", str(self.kc), "/nonexistent/login.keychain-db"],
                      [a for a, _ in calls])

    def test_unlock_missing_secret_exits_1(self):
        r = self.kit("sign", "unlock")
        self.assertEqual(r.returncode, 1)
        self.assertIn("no secret 'apple-signing'", r.stderr)

    def test_unlock_missing_keychain_exits_1(self):
        self.kc.unlink()
        r = self.kit("sign", "unlock")
        self.assertEqual(r.returncode, 1)
        self.assertIn("no keychain at", r.stderr)

    def test_identity(self):
        self.assertEqual(self.kit("sign", "identity", "distribution", check=True).stdout, DIST + "\n")
        self.assertEqual(self.kit("sign", "identity", "bogus").returncode, 2)


if __name__ == "__main__":
    unittest.main()
