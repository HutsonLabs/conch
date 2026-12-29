// Conch's Claude Code mods on this server's host (hut_core::claude_mods): the
// marketplace this binary carries (build.rs embeds claude-mods/), registered
// with the host's Claude Code when the daemon starts (where kit is installed:
// without it they are turned off until it is), and Settings › Claude
// mods' `claude_mods_list` / `claude_mods_set` for this host (handlers.rs,
// the `agents` capability). A Claude Code session in a pane on this host is
// one this host's Claude Code runs, so this is where its mods must be.
//
// The daemon is the sync's owner on a remote host, as the app is on its own
// Mac; where both run on one machine, hut_core's lock file makes them take
// turns and the newer build's copy stands. `CONCH_SERVER_CLAUDE_MODS=off`
// turns the start-up sync off (the tests' homes do, but for the test that
// checks it).

use hut_core::claude_mods::{self, Bundle, Ctx};

use crate::log::{log, Level};

mod embedded {
    include!(concat!(env!("OUT_DIR"), "/claude_mods_files.rs"));
}

/// The variable that turns the start-up sync off (`off`, `0`).
pub const ENV: &str = "CONCH_SERVER_CLAUDE_MODS";

/// The marketplace this build carries.
pub fn bundle() -> Bundle {
    Bundle::Embedded(embedded::FILES)
}

/// This host, now (None without a HOME).
pub fn ctx() -> Option<Ctx> {
    Ctx::on_host(Some(bundle()), env!("CARGO_PKG_VERSION"))
}

/// Whether the start-up sync is on.
pub fn sync_on() -> bool {
    !matches!(hut_proto::server_env::var(ENV).as_deref().map(str::trim), Some("off" | "0" | "false"))
}

/// The start-up sync (and, before it, kit's refresh: kit.rs), on a thread of its own: the host's login shell and
/// `claude` may take seconds, and nothing waits on them. Silent without
/// `claude` (nothing to register with); what it did or why it failed goes to
/// the server log.
pub fn spawn_sync() {
    let _ = std::thread::Builder::new().name("claude-mods".into()).spawn(|| {
        // First: both write Claude Code's settings.
        crate::kit::refresh();
        if !sync_on() {
            return;
        }
        let Some(ctx) = ctx() else { return };
        match claude_mods::sync(&ctx) {
            Ok(s) if s.skipped.is_some() || !s.changed() => {}
            Ok(s) => log(Level::Info, format_args!("claude mods: {s:?}")),
            Err(e) => log(Level::Warn, format_args!("claude mods: {e}")),
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_binary_carries_the_whole_marketplace() {
        let b = bundle();
        assert!(b.is_marketplace());
        let catalog = b.catalog();
        assert!(catalog.len() >= 9, "{catalog:?}");
        let Bundle::Embedded(files) = b else { unreachable!() };
        for m in &catalog {
            let manifest = format!("plugins/{}/.claude-plugin/plugin.json", m.name);
            assert!(files.iter().any(|(p, _)| *p == manifest), "{manifest} embedded");
        }
        // What's embedded is the checkout's claude-mods/, byte for byte.
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../claude-mods");
        for (rel, bytes) in files {
            assert_eq!(std::fs::read(root.join(rel)).unwrap(), *bytes, "{rel}");
            assert!(!rel.contains("node_modules"), "{rel}");
            assert!(!rel.contains(".claude-plugin/types/"), "Claude Code's generated types stay out: {rel}");
        }
        let size: usize = files.iter().map(|(_, b)| b.len()).sum();
        assert!(size < 2 * 1024 * 1024, "the mods are small text: {size} bytes");
    }
}
