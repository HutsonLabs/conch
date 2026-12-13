"""bin/rust-tools.sh: the Rust dev-tool set is listed, checked against a fake toolchain, and wired
into kit install (ops) as a check only. Nothing here runs the real rustup or cargo."""
import os
import shutil
import subprocess
import unittest

from kittest import REPO, KitCase

SCRIPT = REPO / "bin" / "rust-tools.sh"
COMPONENTS = ["clippy", "rustfmt", "rust-src", "llvm-tools-preview"]
TARGETS = ["wasm32-unknown-unknown", "wasm32-wasip1"]
TOOLS = ["cargo-binstall", "cargo-nextest", "cargo-deny", "cargo-hakari", "cargo-llvm-cov",
         "wasm-bindgen-cli@0.2.129"]
BINS = ["cargo-binstall", "cargo-nextest", "cargo-deny", "cargo-hakari", "cargo-llvm-cov"]
HOST = "x86_64-unknown-linux-gnu"


class RustToolsCase(KitCase):
    def setUp(self):
        super().setUp()
        self.cargo = self.tmp / "cargo"
        self.bin = self.cargo / "bin"
        self.bin.mkdir(parents=True)
        # only system tools: never a real rustup or cargo from the operator's PATH
        self.sysbin = self.tmp / "sysbin"
        self.sysbin.mkdir()
        for tool in ("bash", "sh", "grep", "awk", "sed", "cat", "mkdir", "dirname", "basename", "printf"):
            p = shutil.which(tool)
            if p:
                (self.sysbin / tool).symlink_to(p)
        self.run_env = dict(self.env, PATH=str(self.sysbin), CARGO_HOME=str(self.cargo),
                            RUSTUP_HOME=str(self.tmp / "rustup"))

    def stub(self, name, body):
        p = self.bin / name
        p.write_text("#!/bin/sh\n" + body + "\n")
        p.chmod(0o755)

    def fake_toolchain(self, components=None, targets=None, wasm_bindgen="0.2.129"):
        comps = components if components is not None else \
            [f"clippy-{HOST}", f"rustfmt-{HOST}", "rust-src", f"llvm-tools-{HOST}", f"rust-std-{HOST}"]
        tgts = targets if targets is not None else [HOST, *TARGETS]
        self.stub("rustup", f"""case "$1 $2" in
  "default ") echo "stable-{HOST} (default)" ;;
  "component list") printf '%s\\n' {' '.join(comps)} ;;
  "target list") printf '%s\\n' {' '.join(tgts)} ;;
  *) echo "unexpected rustup $*" >&2; exit 9 ;;
esac""")
        self.stub("cargo", "exit 0")
        for b in BINS:
            self.stub(b, f"echo {b} 1.0.0")
        if wasm_bindgen:
            self.stub("wasm-bindgen", f"echo wasm-bindgen {wasm_bindgen}")
        (self.cargo / "config.toml").write_text("[net]\ngit-fetch-with-cli = true\n")

    def rt(self, *args):
        return subprocess.run(["bash", str(SCRIPT), *args], capture_output=True, text=True,
                              env=self.run_env, timeout=30)


class ListTest(RustToolsCase):
    def test_list_names_the_whole_set(self):
        r = self.rt("--list")
        self.assertEqual(r.returncode, 0, r.stderr)
        for item in COMPONENTS + TARGETS + TOOLS + ["git-fetch-with-cli"]:
            self.assertIn(item, r.stdout)
        self.assertIn(str(self.cargo / "config.toml"), r.stdout)  # honours CARGO_HOME

    def test_cargo_binstall_comes_first(self):
        tools = [l.strip() for l in self.rt("--list").stdout.splitlines() if l.startswith("  ")]
        self.assertEqual(tools[0], "cargo-binstall")

    def test_unknown_argument_fails(self):
        self.assertEqual(self.rt("--bogus").returncode, 2)


class CheckTest(RustToolsCase):
    def test_without_rustup_says_how_to_get_it(self):
        r = self.rt("--check")
        self.assertEqual(r.returncode, 1)
        self.assertIn("rustup.rs", r.stderr)
        self.assertIn("--with-rustup", r.stderr)

    def test_install_without_rustup_installs_nothing(self):
        r = self.rt()
        self.assertEqual(r.returncode, 1)
        self.assertIn("rustup.rs", r.stderr)

    def test_all_present_passes(self):
        self.fake_toolchain()
        r = self.rt("--check")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("all present", r.stdout)

    def test_missing_items_are_listed(self):
        self.fake_toolchain(components=[f"clippy-{HOST}", "rust-src"], targets=[HOST, "wasm32-wasip1"])
        (self.bin / "cargo-deny").unlink()
        r = self.rt("--check")
        self.assertEqual(r.returncode, 1)
        for item in ("component: rustfmt", "component: llvm-tools-preview", "target: wasm32-unknown-unknown",
                     "tool: cargo-deny"):
            self.assertIn(item, r.stdout)
        for item in ("component: clippy", "component: rust-src", "target: wasm32-wasip1", "tool: cargo-nextest"):
            self.assertNotIn(item, r.stdout)

    def test_wasm_bindgen_at_the_wrong_version_is_missing(self):
        self.fake_toolchain(wasm_bindgen="0.2.100")
        r = self.rt("--check")
        self.assertEqual(r.returncode, 1)
        self.assertIn("tool: wasm-bindgen-cli@0.2.129", r.stdout)

    def test_missing_cargo_config_is_reported_and_check_writes_nothing(self):
        self.fake_toolchain()
        (self.cargo / "config.toml").unlink()
        r = self.rt("--check")
        self.assertEqual(r.returncode, 1)
        self.assertIn("git-fetch-with-cli", r.stdout)
        self.assertFalse((self.cargo / "config.toml").exists())

    def test_install_with_everything_present_changes_nothing(self):
        self.fake_toolchain()
        before = (self.cargo / "config.toml").read_text()
        r = self.rt()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("ok: wasm-bindgen-cli@0.2.129", r.stdout)
        self.assertEqual((self.cargo / "config.toml").read_text(), before)


class CargoConfigTest(RustToolsCase):
    def test_writes_net_once(self):
        for _ in range(2):
            self.assertEqual(self.rt("--cargo-config").returncode, 0)
        cfg = (self.cargo / "config.toml").read_text()
        self.assertEqual(cfg.count("git-fetch-with-cli = true"), 1)
        self.assertEqual(cfg.count("[net]"), 1)

    def test_existing_net_table_is_left_alone(self):
        (self.cargo / "config.toml").write_text("[net]\nretry = 3\n")
        r = self.rt("--cargo-config")
        self.assertIn("note: add git-fetch-with-cli", r.stdout)
        self.assertEqual((self.cargo / "config.toml").read_text(), "[net]\nretry = 3\n")

    def test_install_has_no_copy_of_the_cargo_config(self):
        """kit install (ops; install.sh runs it) calls rust-tools.sh for both, never copies them."""
        rust = REPO.parent / "src-tauri" / "crates" / "hut-kit" / "src" / "install" / "install.rs"
        for f in (REPO / "install.sh", rust):
            self.assertNotIn("git-fetch-with-cli = true", f.read_text())
        src = rust.read_text()
        self.assertIn('.arg(kit.join("bin").join("rust-tools.sh"))\n        .arg("--cargo-config")', src)
        self.assertIn('let tool = kit.join("bin").join("rust-tools.sh");', src)
        self.assertIn('.arg(&tool).arg("--check")', src)


@unittest.skipUnless(shutil.which("shellcheck"), "shellcheck not installed")
class LintTest(unittest.TestCase):
    def test_shellcheck_and_syntax(self):
        for cmd in (["bash", "-n", str(SCRIPT)], ["shellcheck", str(SCRIPT)]):
            r = subprocess.run(cmd, capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)


if __name__ == "__main__":
    unittest.main()
