"""kit secret: the file backend end to end, the index format, legacy fallback, and the keychain's argv."""
import importlib.util
import json
import os
import stat
import subprocess
import sys
import tomllib
import unittest
from unittest import mock

from kittest import KitCase, REPO

spec = importlib.util.spec_from_file_location("secret", REPO / "bin" / "secret.py")
secret = importlib.util.module_from_spec(spec)
spec.loader.exec_module(secret)


class SecretCase(KitCase):
    def setUp(self):
        super().setUp()
        os.environ["KIT_SECRET_BACKEND"] = "file"  # never the real keychain
        self.addCleanup(os.environ.pop, "KIT_SECRET_BACKEND", None)
        self.cfg = self.home / ".config" / "devkit"

    def secret(self, *args, input=None, check=False):
        return self.kit("secret", *args, input=input, check=check)


class FileBackendTest(SecretCase):
    def test_set_get_roundtrip_without_trailing_newline(self):
        r = self.secret("set", "tok", "--note", "a token", input="s3cret-value\n\n", check=True)
        self.assertNotIn("s3cret-value", r.stdout + r.stderr)
        r = self.secret("get", "tok", check=True)
        self.assertEqual(r.stdout, "s3cret-value")
        f = self.cfg / "secrets" / "tok"
        self.assertEqual(stat.S_IMODE(f.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(f.parent.stat().st_mode), 0o700)

    def test_set_from_file_keeps_inner_lines(self):
        src = self.write(self.tmp / "admin", "admin\npass word\n")
        self.secret("set", "admin", "--from", src, check=True)
        self.assertEqual(self.secret("get", "admin").stdout, "admin\npass word")

    def test_value_is_never_an_argument(self):
        r = self.secret("set", "tok", "the-value", input="")
        self.assertNotEqual(r.returncode, 0)
        self.assertFalse((self.cfg / "secrets" / "tok").exists())

    def test_missing_exits_1_with_message(self):
        r = self.secret("get", "nope")
        self.assertEqual(r.returncode, 1)
        self.assertEqual(r.stdout, "")
        self.assertIn("no secret 'nope'", r.stderr)

    def test_list_shows_names_and_notes_never_values(self):
        self.secret("set", "alpha", "--note", "first one", input="AAA-value", check=True)
        self.secret("set", "beta", input="BBB-value", check=True)
        out = self.secret("list", check=True).stdout
        self.assertIn("alpha", out)
        self.assertIn("first one", out)
        self.assertNotIn("AAA-value", out)
        rows = json.loads(self.secret("list", "--json", check=True).stdout)
        self.assertEqual([r["name"] for r in rows], ["alpha", "beta"])
        self.assertEqual(rows[0]["stored"], "file")
        self.assertNotIn("AAA-value", json.dumps(rows))

    def test_rm(self):
        self.secret("set", "tok", "--note", "n", input="v", check=True)
        self.secret("rm", "tok", check=True)
        self.assertEqual(self.secret("get", "tok").returncode, 1)
        self.assertNotIn("tok", secret.read_index())
        self.assertEqual(self.secret("rm", "tok").returncode, 1)

    def test_index_format(self):
        self.secret("set", "spaces", "--note", 'quote " and \\ here', input="v", check=True)
        data = tomllib.loads((self.cfg / "secrets.toml").read_text())
        self.assertEqual(data["secret"]["spaces"]["note"], 'quote " and \\ here')
        self.assertEqual(set(data["secret"]["spaces"]), {"note"})  # names and notes, no value

    def test_bad_name(self):
        r = self.secret("set", "../evil", input="v")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("bad name", r.stderr)

    def test_run_sets_env(self):
        self.secret("set", "my-tok", input="xyz", check=True)
        self.secret("set", "other", input="abc", check=True)
        r = self.secret("run", "my-tok=TOKEN", "other", "--", sys.executable, "-c",
                        "import os; print(os.environ['TOKEN'], os.environ['OTHER'])", check=True)
        self.assertEqual(r.stdout.strip(), "xyz abc")
        r = self.secret("run", "missing=X", "--", "true")
        self.assertEqual(r.returncode, 1)


class LegacyTest(SecretCase):
    def test_get_falls_back_to_known_legacy_file(self):
        self.write(self.home / "code" / ".spaces-tok", "legacy-token\n")
        self.assertEqual(self.secret("get", "spaces", check=True).stdout, "legacy-token")
        self.assertIn("legacy file", self.secret("list", check=True).stdout)

    def test_import_known_files_keeps_them(self):
        tok = self.write(self.home / "code" / ".spaces-tok", "tok1\n")
        self.write(self.home / "code" / "hearth" / "admin-key", "admin\nhunter2\n")
        r = self.secret("import", check=True)
        self.assertIn("spaces: imported", r.stdout)
        self.assertIn("hearth-admin: imported", r.stdout)
        self.assertIn("site: absent", r.stdout)
        self.assertNotIn("tok1", r.stdout)
        self.assertTrue(tok.exists())
        self.assertEqual((self.cfg / "secrets" / "hearth-admin").read_text(), "admin\nhunter2")
        idx = tomllib.loads((self.cfg / "secrets.toml").read_text())["secret"]
        self.assertEqual(idx["spaces"]["legacy"], str(tok))
        self.assertTrue(idx["spaces"]["note"])
        self.assertIn("spaces: unchanged", self.secret("import", check=True).stdout)
        tok.write_text("tok2\n")
        self.assertIn("spaces: updated", self.secret("import", check=True).stdout)
        self.assertEqual(self.secret("get", "spaces").stdout, "tok2")

    def test_import_name_file_and_index_legacy_fallback(self):
        f = self.write(self.tmp / "custom.key", "k-value\n")
        self.secret("import", "custom", f, check=True)
        (self.cfg / "secrets" / "custom").unlink()  # gone from the store: the legacy path still answers
        self.assertEqual(self.secret("get", "custom", check=True).stdout, "k-value")
        self.assertEqual(self.secret("import", "nothing", self.tmp / "absent").returncode, 1)


class KeychainTest(unittest.TestCase):
    """The macOS backend with subprocess mocked: the value must never reach security's argv."""

    def test_set_feeds_value_on_stdin(self):
        calls = []

        def fake(cmd, input=None, **kw):
            calls.append((cmd, input))
            return subprocess.CompletedProcess(cmd, 0, "", "")

        with mock.patch.object(secret.subprocess, "run", fake):
            secret.Keychain().set("tok", "top secret\nline2")
        cmd, stdin = calls[0]
        self.assertEqual(cmd, [secret.SECURITY, "-i"])
        self.assertNotIn("top secret", " ".join(cmd))
        self.assertIn("top secret\nline2".encode().hex(), stdin)
        self.assertIn("-s devkit -a tok", stdin)

    def test_parse_find_output(self):
        p = secret.Keychain.parse
        self.assertEqual(p('keychain: "x"\npassword: "simple-tok"\n'), "simple-tok")
        self.assertEqual(p('password: 0x6C696E650A74776F  "line\\012two"\n'), "line\ntwo")
        self.assertEqual(p("password: \n"), "")
        self.assertIsNone(p("nothing here"))

    def test_locked_keychain_is_unavailable(self):
        r = subprocess.CompletedProcess([], 36, "", "security: ...: User interaction is not allowed.")
        with self.assertRaises(secret.Unavailable):
            secret.Keychain().fail(r, "x")


if __name__ == "__main__":
    unittest.main()
