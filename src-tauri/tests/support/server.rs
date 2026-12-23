//! The `conch-server` binary for this machine, for the conformance suite's
//! `server_mem` mode: the app runs every SSH workspace's session over
//! `MemTransport` (src/remote/session.rs, `HUT_REMOTE_MEM_SERVER`), which
//! starts this binary's `proxy` in a temp `$HOME` here instead of on a host.
//!
//! Cargo only exposes `CARGO_BIN_EXE_*` to the package that owns a binary,
//! so it is built with the same cargo, profile and target dir as the test.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

/// The binary, built once per test process.
pub fn server_bin() -> PathBuf {
    static BIN: OnceLock<PathBuf> = OnceLock::new();
    BIN.get_or_init(|| {
        // <target>/<profile>/deps/<test-binary>
        let exe = std::env::current_exe().expect("current_exe");
        let profile_dir = exe.parent().and_then(Path::parent).expect("target/<profile>").to_path_buf();
        let cargo = std::env::var_os("CARGO").unwrap_or_else(|| "cargo".into());
        let mut cmd = Command::new(cargo);
        cmd.args(["build", "--quiet", "-p", "conch-server", "--bin", "conch-server"])
            .current_dir(env!("CARGO_MANIFEST_DIR"))
            .env("CARGO_TARGET_DIR", profile_dir.parent().expect("target dir"));
        if profile_dir.file_name().is_some_and(|n| n == "release") {
            cmd.arg("--release");
        }
        let status = cmd.status().expect("run cargo build -p conch-server");
        assert!(status.success(), "building conch-server failed");
        let bin = profile_dir.join("conch-server");
        assert!(bin.exists(), "no conch-server at {}", bin.display());
        bin
    })
    .clone()
}
