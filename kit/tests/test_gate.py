"""The scripts/gate template (standard/templates/scripts/gate): affected-crate selection and output."""
import importlib.machinery
import importlib.util
import json
import subprocess
import unittest
from pathlib import Path
from unittest import mock

from kittest import REPO

PATH = REPO / "standard" / "templates" / "scripts" / "gate"


def load_gate():
    loader = importlib.machinery.SourceFileLoader("gate_template", str(PATH))
    spec = importlib.util.spec_from_loader("gate_template", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


class RustAffectedTest(unittest.TestCase):
    def setUp(self):
        self.g = load_gate()
        self.g.ROOT = Path("/ws")
        pkg = lambda name, path, deps=(): {"id": f"{name} 0.1", "name": name,
                                           "manifest_path": f"/ws/{path}/Cargo.toml",
                                           "dependencies": [{"name": d} for d in deps]}
        meta = {"workspace_members": ["core 0.1", "net 0.1", "app 0.1", "tool 0.1"],
                "packages": [pkg("core", "crates/core", ["serde"]), pkg("net", "crates/net", ["core"]),
                             pkg("app", "app", ["net"]), pkg("tool", "crates/tool")]}
        run = mock.patch.object(self.g.subprocess, "run",
                                return_value=subprocess.CompletedProcess([], 0, json.dumps(meta), ""))
        run.start()
        self.addCleanup(run.stop)
        have = mock.patch.object(self.g, "have", return_value=False)
        have.start()
        self.addCleanup(have.stop)

    def crates(self, changed, fix=False):
        steps = self.g.rust_steps(changed, fix)
        if not steps:
            return set()
        argv = steps[0][1]
        return {argv[i + 1] for i, a in enumerate(argv) if a == "-p"}

    def test_a_change_selects_the_crate_and_its_reverse_deps(self):
        self.assertEqual(self.crates(["crates/core/src/lib.rs"]), {"core", "net", "app"})
        self.assertEqual(self.crates(["crates/net/src/x.rs"]), {"net", "app"})
        self.assertEqual(self.crates(["crates/tool/Cargo.toml"]), {"tool"})

    def test_workspace_files_select_everything_and_docs_nothing(self):
        self.assertEqual(self.crates(["Cargo.lock"]), {"core", "net", "app", "tool"})
        self.assertEqual(self.crates(["README.md", "docs/x.md"]), set())
        self.assertEqual(self.crates(None), {"core", "net", "app", "tool"})

    def test_steps_and_fix(self):
        names = [n for n, _, _ in self.g.rust_steps(["app/src/main.rs"], False)]
        self.assertEqual(names, ["fmt", "clippy", "test"])
        check = self.g.rust_steps(["app/src/main.rs"], False)[0][1]
        fix = self.g.rust_steps(["app/src/main.rs"], True)[0][1]
        self.assertIn("--check", check)
        self.assertNotIn("--check", fix)
        clippy = self.g.rust_steps(["app/src/main.rs"], False)[1][1]
        self.assertEqual(clippy[-3:], ["--", "-D", "warnings"])


class FirstErrorTest(unittest.TestCase):
    def test_picks_the_first_error_line_without_colour(self):
        g = load_gate()
        out = "   Compiling x\n\x1b[31merror[E0425]\x1b[0m: cannot find value `y`\n  --> src/lib.rs:1\n"
        self.assertEqual(g.first_error(out), "error[E0425]: cannot find value `y`")
        self.assertEqual(g.first_error("Diff in /r/src/lib.rs:3:\n-a\n+b\n"), "Diff in /r/src/lib.rs:3:")
        self.assertEqual(g.first_error("all good\nbut exit 1\n"), "but exit 1")


if __name__ == "__main__":
    unittest.main()
