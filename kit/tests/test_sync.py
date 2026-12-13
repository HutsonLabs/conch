"""kit sync: values, copies, splices, derives (pins the behaviour the rest of the milestone builds on)."""
import unittest

from kittest import KitCase


class SyncTest(KitCase):
    def make(self):
        return self.repo(files={
            "VERSION": "1.2.3\n",
            "app.json": '{"version": "0.0.0"}\n',
            "src/tokens.css": ":root { --a: 1; }\n",
            "src/icons.js": "x\nconst ICONS = {\n  a: 1,\n};\ny\n",
            "web/icons.js": "// ---- begin copy ----\nold\n// ---- end copy ----\n",
            ".gitignore": "out.txt\n",
            ".devkit.toml": """
[[value]]
name = "version"
source = { file = "VERSION", pattern = '([0-9.]+)' }
pins = [{ file = "app.json", pattern = '"version": "([^"]+)"' }]

[[copy]]
from = "src/tokens.css"
to = "web/tokens.css"

[[splice]]
from = "src/icons.js"
from_start = "const ICONS = {"
from_end = "\\n};\\n"
to = "web/icons.js"
to_start = "// ---- begin copy ----\\n"
to_end = "// ---- end copy ----"

[[derive]]
name = "out"
inputs = ["src/*"]
outputs = ["out.txt"]
run = "cat src/tokens.css > out.txt"
""",
        })

    def test_check_reports_drift_then_sync_fixes_it(self):
        root = self.make()
        r = self.kit("sync", "--check", root)
        self.assertEqual(r.returncode, 1, r.stderr)
        self.assertIn("app.json", r.stdout)
        self.kit("sync", root, check=True)
        self.assertEqual((root / "app.json").read_text(), '{"version": "1.2.3"}\n')
        self.assertEqual((root / "web/tokens.css").read_text(), ":root { --a: 1; }\n")
        self.assertIn("const ICONS = {\n  a: 1,\n};\n// ---- end copy ----", (root / "web/icons.js").read_text())
        self.assertEqual((root / "out.txt").read_text(), ":root { --a: 1; }\n")
        r = self.kit("sync", "--check", root)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("in line", r.stdout)

    def test_no_manifest(self):
        root = self.repo()
        r = self.kit("sync", root)
        self.assertEqual(r.returncode, 2)


if __name__ == "__main__":
    unittest.main()
