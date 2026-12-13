"""kit sign with security faked by a script: unlock's password stays off argv, the search list, identity
choice. The search-list repairs, team choice by certificate OU and status are hut-kit's own tests
(ops/sign.rs, FakeSecurity)."""
import json
import os
import sys
import unittest

from kittest import KitCase

DEV_ID = "DABE738AA854E6CE4FA33E69C1F0AFC5830C8646"
DIST = "732EB0D94375A915CFEDA49F2650594538D75E04"
DEVEL = "EB5C48511D32091C8E119662941F51F3BF7ACDC8"
FIND_IDENTITY = f'''  1) {DEV_ID} "Developer ID Application: Andrew Hutson (M9Z3N2R97A)"
  2) {DEVEL} "Apple Development: Andrew Hutson (4VN6F7S6F7)"
  3) {DIST} "Apple Distribution: Andrew Hutson (M9Z3N2R97A)"
     3 valid identities found
'''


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

    def test_secret_name_override(self):
        self.kit("secret", "set", "ci-signing", input="ci-pw", check=True)
        r = self.kit("sign", "unlock", "--quiet", env={"KIT_SIGN_SECRET": "ci-signing"}, check=True)
        self.assertEqual(r.stdout + r.stderr, "")
        self.assertTrue(any(a == ["-i"] and '-p "ci-pw"' in s for a, s in self.calls()))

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
