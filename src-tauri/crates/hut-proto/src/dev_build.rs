// The `HUT_BUILD_REMOTE_SERVER` dev path: build hut-server from source for the
// probed host and upload it, instead of installing a release asset (red
// skeleton; see tests/dev_build.rs).

use std::path::{Path, PathBuf};

use crate::install::Target;

/// The environment variable that turns the dev path on.
pub const ENV_VAR: &str = "HUT_BUILD_REMOTE_SERVER";

/// Which cargo subcommand builds the binary.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Cargo {
    Build,
    Zigbuild,
}

/// A dev build to run before installing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DevBuild {
    pub target: Target,
    pub cargo: Cargo,
    pub compress: bool,
}

impl DevBuild {
    pub fn cargo_args(&self, _target_dir: &Path) -> Vec<String> {
        todo!()
    }

    pub fn binary_path(&self, _target_dir: &Path) -> PathBuf {
        todo!()
    }
}

pub fn plan(_value: Option<&str>, _target: Target, _host: Option<Target>, _binary_exists: bool) -> Option<DevBuild> {
    todo!()
}
