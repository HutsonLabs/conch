//! Both link schemes and both workspace names are registered with every OS
//! (design/plans/conch-rename.md §6, "read old, write new"): `conch://` is
//! what the app makes; `termhut://` is what an older Spaces, a saved link or
//! another device's older build still sends, and it must open the app forever.
//! The parsing half is tested where it lives (src/spaces_link.rs,
//! ui/test/lineLinks.test.js); this is the registration half.
//!
//! ```sh
//! cargo test --test link_schemes
//! ```

use std::fs;
use std::path::PathBuf;

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").canonicalize().unwrap()
}

fn read(rel: &str) -> String {
    fs::read_to_string(repo_root().join(rel)).unwrap_or_else(|e| panic!("{rel}: {e}"))
}

const BOTH: [&str; 2] = ["conch", "termhut"];

/// The deep-link plugin's config: the macOS bundle's CFBundleURLTypes, the
/// deb/rpm/AppImage desktop entry, and the schemes the plugin accepts from
/// argv on Linux and Windows (handle_cli_arguments) all come from here.
#[test]
fn tauri_registers_both_schemes_on_desktop_and_mobile() {
    let conf: serde_json::Value = serde_json::from_str(&read("src-tauri/tauri.conf.json")).unwrap();
    let dl = &conf["plugins"]["deep-link"];
    assert_eq!(dl["desktop"]["schemes"], serde_json::json!(BOTH));
    assert_eq!(dl["mobile"][0]["scheme"], serde_json::json!(BOTH));
}

/// The iOS app's committed Info.plist (scripts/testflight.sh archives it
/// as-is, so the plugin config above never reaches it on its own).
#[test]
fn the_ios_app_claims_both_schemes() {
    let plist = read("src-tauri/gen/apple/term-hut_iOS/Info.plist");
    let urls = &plist[plist.find("CFBundleURLSchemes").expect("CFBundleURLSchemes")..];
    let urls = &urls[..urls.find("</array>").unwrap()];
    for s in BOTH {
        assert!(urls.contains(&format!("<string>{s}</string>")), "{s} missing from CFBundleURLSchemes");
    }
}

/// The Flatpak installs its own desktop entry in place of the deb's, so it
/// has to claim the schemes itself, and launch with %U so a link reaches
/// argv at all (%F passes only local files).
#[test]
fn the_flatpak_entry_handles_both_schemes() {
    let entry = read("flatpak/com.hutsonlabs.termhut.desktop");
    let line = |key: &str| {
        entry.lines().find(|l| l.starts_with(&format!("{key}="))).unwrap_or_else(|| panic!("no {key}=")).to_string()
    };
    let mime = line("MimeType");
    for s in BOTH {
        assert!(mime.split(';').any(|m| m == format!("x-scheme-handler/{s}")), "x-scheme-handler/{s}");
    }
    assert_eq!(line("Exec"), "Exec=term-hut %U");
}

/// `*.conch.workspace` and `*.term.hut.workspace` share the extension
/// LaunchServices sees (the part after the last dot), so one entry claims both.
#[test]
fn finder_offers_conch_for_both_workspace_names() {
    let plist = read("src-tauri/Info.plist");
    assert!(plist.contains("<string>workspace</string>"), "the workspace extension isn't claimed");
}
