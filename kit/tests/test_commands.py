"""Commands kit doesn't have built in: `kit foo` runs .kit/commands/foo.ts, else ~/.config/devkit/commands/foo.ts."""
import shutil
import unittest

from kittest import KitCase


class CommandsTest(KitCase):
    def setUp(self):
        super().setUp()
        self.root = self.repo()

    def test_a_file_is_a_command(self):
        f = self.write(self.home / ".config/devkit/commands/greet", '#!/bin/sh\necho "$KIT_ROOT: $*"\nexit 7\n')
        f.chmod(0o755)
        r = self.kit("greet", "a", "b c", cwd=self.root)
        self.assertEqual((r.returncode, r.stdout.strip()), (7, f"{self.root}: a b c"), r.stderr)
        self.assertIn("commands): greet", self.kit("--help", cwd=self.root).stdout)

    def test_the_repos_comes_first_but_never_replaces_kits_own(self):
        for d, says in ((self.home / ".config/devkit/commands", "user"), (self.root / ".kit/commands", "repo")):
            for name in ("greet", "main"):
                self.write(d / name, f"#!/bin/sh\necho {says}\n").chmod(0o755)
        self.assertEqual(self.kit("greet", cwd=self.root).stdout.strip(), "repo")
        self.assertIn("main  (", self.kit("main", cwd=self.root).stdout)

    def test_an_unknown_name_is_still_unknown(self):
        r = self.kit("greet", cwd=self.root)
        self.assertEqual(r.returncode, 2)
        self.assertIn('unknown command "greet"', r.stderr)

    @unittest.skipUnless(shutil.which("bun"), "bun isn't installed")
    def test_typescript_runs_with_bun(self):
        self.write(self.root / ".kit/commands/hi.ts", "const who: string = process.argv[2];\nconsole.log(`hi ${who}`);\n")
        self.assertEqual(self.kit("hi", "you", cwd=self.root, check=True).stdout.strip(), "hi you")
