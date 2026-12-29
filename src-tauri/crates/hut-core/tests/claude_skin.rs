// Claude Code in the app's theme (hut_core::claude_skin): the mapping from
// a Gogh source to Claude's custom-theme JSON, the theme file, and the
// `theme` setting it switches and puts back.

use std::path::PathBuf;

use hut_core::claude_skin::{self, contrast_hex, Source};
use serde_json::{json, Value};

struct Home(PathBuf);

impl Home {
    fn new(tag: &str) -> Home {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().subsec_nanos();
        let dir = PathBuf::from(format!("/tmp/hs-{tag}-{}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        Home(std::fs::canonicalize(&dir).unwrap())
    }
    fn claude(&self) -> PathBuf {
        self.0.join(".claude")
    }
    fn state(&self) -> PathBuf {
        hut_core::app_dir::under(&self.0).join(claude_skin::STATE_FILE)
    }
}

impl Drop for Home {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// A compact ui/themes/gogh.json row → a source (themes.js fromGogh).
fn gogh(row: &[&str]) -> Source {
    let h = |s: &str| format!("#{s}");
    serde_json::from_value(json!({
        "id": format!("gogh:{}", row[0].to_lowercase()),
        "name": row[0],
        "variant": if row[1] == "l" { "light" } else { "dark" },
        "author": row[2],
        "background": h(row[3]),
        "foreground": h(row[4]),
        "cursor": h(row[5]),
        "ansi": row[6..22].iter().map(|c| h(c)).collect::<Vec<_>>(),
    }))
    .unwrap()
}

fn dracula() -> Source {
    gogh(&[
        "Dracula", "d", "Dracula", "282a36", "f8f8f2", "f8f8f2", "21222c", "ff5555", "50fa7b", "f1fa8c", "bd93f9", "ff79c6",
        "8be9fd", "f8f8f2", "6272a4", "ff6e6e", "69ff94", "ffffa5", "d6acff", "ff92df", "a4ffff", "ffffff",
    ])
}

fn solarized_light() -> Source {
    gogh(&[
        "Solarized Light", "l", "Ethan Schoonover", "fcf4dc", "536870", "536870", "002831", "d11c24", "738a05", "a57706",
        "2176c7", "c61c6f", "259286", "eae3cb", "001e27", "bd3613", "475b62", "536870", "708284", "5956ba", "819090", "fcf4dc",
    ])
}

/// themes.js DEFAULT_SOURCE, as hex.
fn default_source() -> Source {
    serde_json::from_value(json!({
        "id": "default", "name": "Default", "variant": "dark", "author": "term.hut",
        "background": "#1f1f1f", "foreground": "#e0e0e0", "cursor": "#e8d1c9",
        "ansi": ["#3d3d3d", "#de7c7c", "#87c587", "#e2c878", "#81aae4", "#dca3ce", "#70c2bb", "#bdbdbd",
                 "#666666", "#ec9393", "#97d897", "#f0d994", "#9dc0f1", "#eab8de", "#8cd9d2", "#ebebeb"],
        "accent": "#b297d8",
    }))
    .unwrap()
}

/// Every token the docs list (terminal-config#create-a-custom-theme) that
/// the mapping may set.
const DOCUMENTED: &[&str] = &[
    "claude", "claudeShimmer", "text", "inverseText", "inactive", "inactiveShimmer", "subtle", "suggestion", "permission",
    "permissionShimmer", "remember", "success", "error", "warning", "warningShimmer", "merged", "promptBorder",
    "promptBorderShimmer", "planMode", "autoAccept", "bashBorder", "ide", "fastMode", "fastModeShimmer", "effortUltra",
    "diffAdded", "diffRemoved", "diffAddedDimmed", "diffRemovedDimmed", "diffAddedWord", "diffRemovedWord",
    "userMessageBackground", "userMessageBackgroundHover", "bashMessageBackgroundColor", "memoryBackgroundColor",
    "selectionBg", "composerSidebarBackground", "rate_limit_fill", "rate_limit_empty", "briefLabelYou",
    "briefLabelClaude", "red_FOR_SUBAGENTS_ONLY", "blue_FOR_SUBAGENTS_ONLY", "green_FOR_SUBAGENTS_ONLY",
    "yellow_FOR_SUBAGENTS_ONLY", "purple_FOR_SUBAGENTS_ONLY", "orange_FOR_SUBAGENTS_ONLY", "pink_FOR_SUBAGENTS_ONLY",
    "cyan_FOR_SUBAGENTS_ONLY",
];

/// The tokens drawn as text (or marks) on the terminal's background.
const FOREGROUND: &[&str] = &[
    "claude", "text", "inactive", "suggestion", "permission", "remember", "success", "error", "warning", "merged",
    "planMode", "autoAccept", "bashBorder", "ide", "fastMode", "effortUltra", "briefLabelYou", "briefLabelClaude",
];

/// The tokens the text is drawn on.
const BACKGROUNDS: &[&str] = &[
    "diffAdded", "diffRemoved", "diffAddedDimmed", "diffRemovedDimmed", "diffAddedWord", "diffRemovedWord",
    "userMessageBackground", "userMessageBackgroundHover", "bashMessageBackgroundColor", "memoryBackgroundColor",
    "selectionBg", "composerSidebarBackground",
];

fn check_readable(src: &Source, theme: &Value) {
    let o = theme["overrides"].as_object().unwrap();
    for (k, v) in o {
        assert!(DOCUMENTED.contains(&k.as_str()), "{}: undocumented token {k}", src.name);
        let v = v.as_str().unwrap();
        assert!(v.len() == 7 && v.starts_with('#'), "{}: {k} = {v}", src.name);
    }
    for k in FOREGROUND {
        if let Some(v) = o.get(*k).and_then(Value::as_str) {
            let c = contrast_hex(v, &src.background);
            assert!(c >= 3.0, "{}: {k} {v} on {} is {c:.2}:1", src.name, src.background);
        }
    }
    for k in BACKGROUNDS {
        if let Some(v) = o.get(*k).and_then(Value::as_str) {
            let c = contrast_hex(&src.foreground, v);
            assert!(c >= 3.0, "{}: text {} on {k} {v} is {c:.2}:1", src.name, src.foreground);
        }
    }
}

#[test]
fn dracula_maps_onto_the_dark_base_with_its_own_hues() {
    let src = dracula();
    let t = claude_skin::skin(&src, None).unwrap();
    assert_eq!(t["name"], "Conch — Dracula");
    assert_eq!(t["base"], "dark");
    let o = &t["overrides"];
    // No accent of its own: blue, as themes.js autoAccent picks it.
    assert_eq!(o["claude"], "#bd93f9");
    assert_eq!(o["text"], "#f8f8f2");
    assert_eq!(o["success"], "#50fa7b");
    assert_eq!(o["error"], "#ff5555");
    assert_eq!(o["warning"], "#f1fa8c");
    assert_eq!(o["permission"], "#bd93f9");
    assert_eq!(o["planMode"], "#8be9fd");
    assert_eq!(o["autoAccept"], "#ff79c6");
    assert_eq!(o["inactive"], "#6272a4");
    // Diff backgrounds are washes: between the background and the hue.
    let added = o["diffAdded"].as_str().unwrap();
    assert!(contrast_hex(added, "#282a36") > 1.2 && contrast_hex(added, "#50fa7b") > 2.0, "{added}");
    // Dracula's full green under its light text can't hold 3:1: the word
    // highlight is a lighter wash, but still stronger than the line's.
    let word = o["diffAddedWord"].as_str().unwrap();
    assert_ne!(word, "#50fa7b");
    assert!(contrast_hex(word, "#282a36") > contrast_hex(added, "#282a36"), "{word}");
    check_readable(&src, &t);
}

#[test]
fn a_light_theme_maps_onto_the_light_base() {
    let src = solarized_light();
    let t = claude_skin::skin(&src, None).unwrap();
    assert_eq!(t["name"], "Conch — Solarized Light");
    assert_eq!(t["base"], "light");
    let o = &t["overrides"];
    assert_eq!(o["text"], "#536870");
    assert_eq!(o["error"], "#d11c24");
    assert_eq!(o["claude"], "#2176c7");
    assert_eq!(o["warning"], "#a57706");
    // Its bright black is its darkest tone (#001e27), louder than the text:
    // inactive and subtle are mixed from the text toward the cream instead.
    for k in ["inactive", "subtle"] {
        let v = o[k].as_str().unwrap();
        assert_ne!(v, "#001e27");
        assert!(contrast_hex(v, "#fcf4dc") < contrast_hex("#536870", "#fcf4dc"), "{k} {v}");
    }
    // Backgrounds are nudged toward the (dark) text: darker than the bg.
    let um = o["userMessageBackground"].as_str().unwrap();
    assert!(contrast_hex(um, "#ffffff") > contrast_hex("#fcf4dc", "#ffffff"), "{um}");
    check_readable(&src, &t);
}

#[test]
fn the_default_theme_keeps_its_violet_accent() {
    let src = default_source();
    let t = claude_skin::skin(&src, None).unwrap();
    assert_eq!(t["name"], "Conch — Default");
    assert_eq!(t["base"], "dark");
    assert_eq!(t["overrides"]["claude"], "#b297d8");
    assert_eq!(t["overrides"]["briefLabelClaude"], "#b297d8");
    assert_eq!(t["overrides"]["text"], "#e0e0e0");
    assert_eq!(t["overrides"]["success"], "#87c587");
    check_readable(&src, &t);
    // The caller's resolved accent wins over the source's.
    let t = claude_skin::skin(&src, Some("#81aae4")).unwrap();
    assert_eq!(t["overrides"]["claude"], "#81aae4");
}

#[test]
fn every_catalog_theme_maps_readably() {
    let rows: Vec<Vec<String>> =
        serde_json::from_str(&std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../ui/themes/gogh.json")).unwrap())
            .unwrap();
    assert_eq!(rows.len(), 57);
    let mut omitted = 0;
    for row in &rows {
        let row: Vec<&str> = row.iter().map(String::as_str).collect();
        let src = gogh(&row);
        let t = claude_skin::skin(&src, None).unwrap();
        check_readable(&src, &t);
        if contrast_hex(&src.foreground, &src.background) < 3.0 {
            omitted += 1;
            assert!(t["overrides"].get("text").is_none(), "{}: unreadable text is left to the base", src.name);
        }
    }
    assert!(omitted > 0, "the catalog has low-contrast themes to fall back on");
}

/// Gogh themes Conch no longer ships, whose text can't hold 3:1. Whoever
/// chose one keeps it, so they must still map.
#[test]
fn unreadable_text_is_left_to_the_base() {
    let rows: [&[&str]; 3] = [
        &["Aperture Science", "d", "", "6f3d00", "a66900", "a66900", "a66900", "a66900", "a66900", "a66900", "a66900", "a66900",
          "a66900", "a66900", "a66900", "a66900", "a66900", "a66900", "a66900", "a66900", "a66900", "a66900"],
        &["base16-icy", "d", "", "021012", "095b67", "16c2d9", "021012", "16c2d9", "4dd0e1", "80deea", "00bcd4", "00adc1",
          "26c6d6", "095b67", "052e34", "b3ebf2", "4dd0e1", "80deea", "00bcd4", "00adc1", "26c6d6", "0c7c7c"],
        &["Bluish", "d", "", "2c3640", "297dd3", "297dd3", "0b0b0c", "377fc4", "2691e7", "2090c1", "2c5e87", "436280",
          "547aa2", "536679", "23272c", "66a5cc", "59b0f2", "4bb0d3", "487092", "50829e", "658795", "4d676b"],
    ];
    for row in rows {
        let src = gogh(row);
        assert!(contrast_hex(&src.foreground, &src.background) < 3.0, "{}", src.name);
        let t = claude_skin::skin(&src, None).unwrap();
        check_readable(&src, &t);
        assert!(t["overrides"].get("text").is_none(), "{}: unreadable text is left to the base", src.name);
    }
}

#[test]
fn a_bad_source_is_refused() {
    let mut src = dracula();
    src.ansi.pop();
    assert!(claude_skin::skin(&src, None).is_err());
    let mut src = dracula();
    src.background = "black".into();
    assert!(claude_skin::skin(&src, None).is_err());
}

#[test]
fn apply_writes_the_theme_file_once_per_change() {
    let home = Home::new("apply");
    let (t, changed) = claude_skin::apply(&home.claude(), &dracula(), None).unwrap();
    assert!(changed);
    let file = home.claude().join("themes/conch.json");
    let on_disk: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
    assert_eq!(on_disk, t);
    let (_, changed) = claude_skin::apply(&home.claude(), &dracula(), None).unwrap();
    assert!(!changed, "the same theme leaves the file alone");
    let (_, changed) = claude_skin::apply(&home.claude(), &solarized_light(), None).unwrap();
    assert!(changed);
    let on_disk: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
    assert_eq!(on_disk["base"], "light");
}

fn settings(home: &Home) -> Value {
    serde_json::from_str(&std::fs::read_to_string(home.claude().join("settings.json")).unwrap()).unwrap()
}

fn write_settings(home: &Home, text: &str) {
    std::fs::create_dir_all(home.claude()).unwrap();
    std::fs::write(home.claude().join("settings.json"), text).unwrap();
}

#[test]
fn enable_switches_the_theme_and_disable_puts_it_back() {
    let home = Home::new("enable");
    write_settings(&home, r#"{ "theme": "light-daltonized", "model": "opus", "hooks": { "Stop": [] } }"#);
    claude_skin::enable(&home.claude(), &home.state(), true).unwrap();
    let s = settings(&home);
    assert_eq!(s["theme"], "custom:conch");
    assert_eq!(s["model"], "opus");
    assert_eq!(s["hooks"], json!({ "Stop": [] }));
    assert!(claude_skin::enabled(&home.state()));
    // The remembered value is the app's, not in Claude's file.
    assert!(home.state().starts_with(home.0.join(".conch")));
    // Again: nothing changes, and the memory still says light-daltonized.
    claude_skin::enable(&home.claude(), &home.state(), true).unwrap();
    claude_skin::enable(&home.claude(), &home.state(), false).unwrap();
    let s = settings(&home);
    assert_eq!(s["theme"], "light-daltonized");
    assert_eq!(s["model"], "opus");
    assert!(!claude_skin::enabled(&home.state()));
    // Off again is a no-op.
    claude_skin::enable(&home.claude(), &home.state(), false).unwrap();
    assert_eq!(settings(&home)["theme"], "light-daltonized");
}

#[test]
fn no_theme_before_means_no_theme_after() {
    let home = Home::new("absent");
    write_settings(&home, r#"{ "model": "opus" }"#);
    claude_skin::enable(&home.claude(), &home.state(), true).unwrap();
    assert_eq!(settings(&home)["theme"], "custom:conch");
    claude_skin::enable(&home.claude(), &home.state(), false).unwrap();
    assert_eq!(settings(&home), json!({ "model": "opus" }));
}

#[test]
fn a_missing_settings_file_is_created() {
    let home = Home::new("missing");
    claude_skin::enable(&home.claude(), &home.state(), true).unwrap();
    assert_eq!(settings(&home), json!({ "theme": "custom:conch" }));
    claude_skin::enable(&home.claude(), &home.state(), false).unwrap();
    assert_eq!(settings(&home), json!({}));
}

#[test]
fn a_theme_picked_in_claude_since_is_kept() {
    let home = Home::new("picked");
    write_settings(&home, r#"{ "theme": "dark" }"#);
    claude_skin::enable(&home.claude(), &home.state(), true).unwrap();
    // The user picks another theme in Claude's /theme.
    write_settings(&home, r#"{ "theme": "dark-ansi" }"#);
    // The app's next boot doesn't take it back...
    claude_skin::enable(&home.claude(), &home.state(), true).unwrap();
    assert_eq!(settings(&home)["theme"], "dark-ansi");
    // ...and turning the skin off doesn't undo it either.
    claude_skin::enable(&home.claude(), &home.state(), false).unwrap();
    assert_eq!(settings(&home)["theme"], "dark-ansi");
    // Off and on again re-applies it.
    claude_skin::enable(&home.claude(), &home.state(), true).unwrap();
    assert_eq!(settings(&home)["theme"], "custom:conch");
}

#[test]
fn invalid_settings_are_never_rewritten() {
    let home = Home::new("invalid");
    for bad in ["{ nope", "[]", "\"dark\""] {
        write_settings(&home, bad);
        assert!(claude_skin::enable(&home.claude(), &home.state(), true).is_err(), "{bad}");
        assert_eq!(std::fs::read_to_string(home.claude().join("settings.json")).unwrap(), bad);
        assert!(!claude_skin::enabled(&home.state()), "nothing remembered for {bad}");
    }
    // Switched on over good JSON, then corrupted: off refuses and keeps both.
    write_settings(&home, r#"{ "theme": "dark" }"#);
    claude_skin::enable(&home.claude(), &home.state(), true).unwrap();
    write_settings(&home, "{ nope");
    assert!(claude_skin::enable(&home.claude(), &home.state(), false).is_err());
    assert_eq!(std::fs::read_to_string(home.claude().join("settings.json")).unwrap(), "{ nope");
    assert!(claude_skin::enabled(&home.state()), "the memory stays for a later retry");
}

#[test]
fn a_retired_legacy_hook_and_the_skin_share_settings_json() {
    let home = Home::new("shared");
    let legacy = r#""hooks": {"PermissionRequest": [{"matcher": "*", "hooks": [{"type": "command", "command": "\"$HOME/.term-hut/bin/hut-hook\" hook"}]}]}"#;
    write_settings(&home, &format!(r#"{{ "theme": "dark", {legacy} }}"#));
    claude_skin::enable(&home.claude(), &home.state(), true).unwrap();
    hut_core::legacy_hook::retire(&home.0).unwrap();
    claude_skin::enable(&home.claude(), &home.state(), false).unwrap();
    assert!(settings(&home).get("hooks").is_none());
    assert_eq!(settings(&home)["theme"], "dark");
}

#[test]
fn claude_config_dir_is_honored() {
    let home = Home::new("config-dir");
    let alt = home.0.join("alt-claude");
    // This test binary's only test that touches the environment.
    std::env::set_var("CLAUDE_CONFIG_DIR", &alt);
    let dir = claude_skin::config_dir(&home.0);
    std::env::remove_var("CLAUDE_CONFIG_DIR");
    assert_eq!(dir, alt);
    claude_skin::apply(&dir, &dracula(), None).unwrap();
    claude_skin::enable(&dir, &home.state(), true).unwrap();
    assert!(alt.join("themes/conch.json").is_file());
    assert!(alt.join("settings.json").is_file());
    assert!(!home.claude().exists(), "~/.claude untouched");
}
