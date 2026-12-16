//! Omarchy's theme, followed live.
//!
//! Omarchy (Arch + Hyprland) themes the whole desktop from one palette:
//! `omarchy-theme-set` renders the chosen theme into
//! `~/.local/state/omarchy/current/theme/` — `colors.toml`, the 22 named
//! colours every other app's config is generated from, beside the generated
//! terminal configs. Releases before the state dir kept a symlink at
//! `~/.config/omarchy/current/theme` to the theme's own directory, whose
//! `alacritty.toml` carried the palette instead; both are read, newest first.
//!
//! The palette becomes a themes.js source (the 16 ANSI colours, background,
//! foreground, cursor and the theme's accent) with the fixed id "omarchy", so
//! the theme picker and boot treat it like any stored Gogh theme.
//! ui/src/omarchyTheme.js asks for it (`omarchy_theme`) and hears every
//! switch (`omarchy://theme`).
//!
//! The ANSI mapping is Omarchy's own (default/themed/alacritty.toml.tpl):
//! black is the background, white the foreground, bright black `muted` and
//! bright white `bright_foreground`, which is also the cursor.

use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// The theme id ui/src/omarchyTheme.js stores; must match OMARCHY_ID there.
pub const ID: &str = "omarchy";

/// A themes.js source (isSource): every colour `#rrggbb`.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Source {
    pub id: String,
    pub name: String,
    pub variant: String,
    pub author: String,
    pub background: String,
    pub foreground: String,
    pub cursor: String,
    pub ansi: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub accent: Option<String>,
}

/// `#RRGGBB`, `RRGGBB` or alacritty's `0xRRGGBB` → `#rrggbb`; anything else
/// (a 3-digit or alpha colour, a template left unrendered) → None.
fn hex(v: &str) -> Option<String> {
    let v = v.trim().trim_matches(|c| c == '"' || c == '\'');
    let h = v
        .strip_prefix('#')
        .or_else(|| v.strip_prefix("0x"))
        .or_else(|| v.strip_prefix("0X"))
        .unwrap_or(v);
    (h.len() == 6 && h.chars().all(|c| c.is_ascii_hexdigit()))
        .then(|| format!("#{}", h.to_ascii_lowercase()))
}

/// The flat `key = value` pairs of a TOML file, each under its table:
/// `[colors.primary] background = …` is `colors.primary.background`. Enough
/// for both palette files, which hold nothing but strings in plain tables.
fn pairs(text: &str) -> HashMap<String, String> {
    let mut table = String::new();
    let mut out = HashMap::new();
    for line in text.lines() {
        let line = line.split(" #").next().unwrap_or("").trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some(t) = line.strip_prefix('[').and_then(|l| l.strip_suffix(']')) {
            table = t.trim().to_string();
            continue;
        }
        let Some((k, v)) = line.split_once('=') else {
            continue;
        };
        let k = k.trim();
        let key = if table.is_empty() {
            k.to_string()
        } else {
            format!("{table}.{k}")
        };
        out.insert(
            key,
            v.trim().trim_matches(|c| c == '"' || c == '\'').to_string(),
        );
    }
    out
}

/// `colors.toml` → a source. Needs the background, the foreground and the
/// six hues; a bright, `muted` or the accent the theme leaves out falls back
/// to its nearest relative rather than failing the whole palette.
pub fn from_colors_toml(text: &str, name: &str) -> Option<Source> {
    let p = pairs(text);
    let get = |k: &str| p.get(k).and_then(|v| hex(v));
    let bg = get("background")?;
    let fg = get("foreground")?;
    let bright_fg = get("bright_foreground").unwrap_or_else(|| fg.clone());
    let muted = get("muted")
        .or_else(|| get("dark_foreground"))
        .unwrap_or_else(|| fg.clone());
    let hues = ["red", "green", "yellow", "blue", "magenta", "cyan"];
    let normal = hues.iter().map(|h| get(h)).collect::<Option<Vec<_>>>()?;
    let bright: Vec<String> = hues
        .iter()
        .zip(&normal)
        .map(|(h, n)| get(&format!("bright_{h}")).unwrap_or_else(|| n.clone()))
        .collect();
    let mut ansi = vec![bg.clone()];
    ansi.extend(normal);
    ansi.push(fg.clone());
    ansi.push(muted);
    ansi.extend(bright);
    ansi.push(bright_fg.clone());
    let light = p
        .get("mode")
        .is_some_and(|m| m.eq_ignore_ascii_case("light"));
    Some(source(name, light, bg, fg, bright_fg, ansi, get("accent")))
}

/// An older theme's `alacritty.toml` → a source. No mode is recorded there,
/// so a light background (by luminance) makes it a light theme; no accent
/// either, so themes.js picks one from the blues.
pub fn from_alacritty_toml(text: &str, name: &str) -> Option<Source> {
    let p = pairs(text);
    let get = |k: &str| p.get(k).and_then(|v| hex(v));
    let bg = get("colors.primary.background")?;
    let fg = get("colors.primary.foreground")?;
    let names = [
        "black", "red", "green", "yellow", "blue", "magenta", "cyan", "white",
    ];
    let mut ansi = Vec::with_capacity(16);
    for table in ["colors.normal", "colors.bright"] {
        for n in names {
            ansi.push(get(&format!("{table}.{n}"))?);
        }
    }
    let cursor = get("colors.cursor.cursor").unwrap_or_else(|| fg.clone());
    let light = luminance(&bg) > 0.5;
    Some(source(name, light, bg, fg, cursor, ansi, None))
}

fn source(
    name: &str,
    light: bool,
    bg: String,
    fg: String,
    cursor: String,
    ansi: Vec<String>,
    accent: Option<String>,
) -> Source {
    Source {
        id: ID.into(),
        name: if name.is_empty() {
            "Omarchy".into()
        } else {
            format!("Omarchy · {name}")
        },
        variant: if light { "light" } else { "dark" }.into(),
        author: "Omarchy".into(),
        background: bg,
        foreground: fg,
        cursor,
        ansi,
        accent,
    }
}

/// Relative luminance, 0–1, of a `#rrggbb` (sRGB, unlinearised: only a
/// light/dark split hangs on it).
fn luminance(c: &str) -> f64 {
    let n = |i: usize| f64::from(u8::from_str_radix(&c[i..i + 2], 16).unwrap_or(0)) / 255.0;
    0.2126 * n(1) + 0.7152 * n(3) + 0.0722 * n(5)
}

/// "tokyo-night" → "Tokyo Night", for a theme known only by its directory.
fn title(slug: &str) -> String {
    slug.split(['-', '_', ' '])
        .filter(|w| !w.is_empty())
        .map(|w| {
            let mut c = w.chars();
            c.next()
                .map(|f| f.to_uppercase().chain(c).collect::<String>())
                .unwrap_or_default()
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// The two places a current theme lives: the state dir (and the file naming
/// the theme beside it), then the older config symlink.
fn roots(home: &Path) -> [PathBuf; 2] {
    [
        home.join(".local/state/omarchy/current"),
        home.join(".config/omarchy/current"),
    ]
}

/// The current theme's palette, or None off Omarchy (or mid-switch, when the
/// directory is briefly gone).
pub fn read_in(home: &Path) -> Option<Source> {
    for root in roots(home) {
        let dir = root.join("theme");
        if !dir.is_dir() {
            continue;
        }
        let name = std::fs::read_to_string(root.join("theme.name"))
            .ok()
            .map(|n| n.trim().to_string())
            .filter(|n| !n.is_empty())
            .or_else(|| {
                std::fs::read_link(&dir)
                    .ok()
                    .and_then(|t| t.file_name().map(|f| title(&f.to_string_lossy())))
            })
            .unwrap_or_default();
        if let Some(s) = std::fs::read_to_string(dir.join("colors.toml"))
            .ok()
            .and_then(|t| from_colors_toml(&t, &name))
        {
            return Some(s);
        }
        if let Some(s) = std::fs::read_to_string(dir.join("alacritty.toml"))
            .ok()
            .and_then(|t| from_alacritty_toml(&t, &name))
        {
            return Some(s);
        }
    }
    None
}

#[cfg(target_os = "linux")]
fn home() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from)
}

/// The current Omarchy palette for ui/src/omarchyTheme.js; null off Omarchy.
#[cfg(target_os = "linux")]
#[tauri::command(async)]
pub fn omarchy_theme() -> Option<Source> {
    read_in(&home()?)
}

/// Push `omarchy://theme` to every window when the theme changes. The
/// directories above `theme` are watched, not the theme itself:
/// omarchy-theme-set replaces it wholesale (rm, then mv the staged one in),
/// and the old layout swaps a symlink. Started once, from setup.
#[cfg(target_os = "linux")]
pub fn watch(app: &tauri::AppHandle) {
    use hut_core::sync::LockExt;
    use notify::Watcher;
    use std::sync::{Mutex, OnceLock};
    use tauri::Emitter;
    static WATCHER: OnceLock<Mutex<notify::RecommendedWatcher>> = OnceLock::new();
    let Some(home) = home() else { return };
    let dirs: Vec<PathBuf> = roots(&home).into_iter().filter(|d| d.is_dir()).collect();
    if dirs.is_empty() || WATCHER.get().is_some() {
        return;
    }
    let last = Mutex::new(read_in(&home));
    let app = app.clone();
    let watched = home.clone();
    let watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        // Our own read below opens the theme's files, and notify reports an
        // open as an Access event: answering those re-read the files, which
        // reported another open — a loop that held a core at 100% for as
        // long as the app ran. A theme switch writes, renames or deletes.
        match res {
            Ok(ev) if !matches!(ev.kind, notify::EventKind::Access(_)) => {}
            _ => return,
        }
        // Mid-switch the theme is briefly missing: keep the last palette
        // rather than announcing none.
        let Some(now) = read_in(&watched) else { return };
        let mut last = last.lock_unpoisoned();
        if last.as_ref() == Some(&now) {
            return;
        }
        *last = Some(now.clone());
        let _ = app.emit("omarchy://theme", now);
    });
    match watcher {
        Ok(mut w) => {
            for d in &dirs {
                if let Err(e) = w.watch(d, notify::RecursiveMode::Recursive) {
                    eprintln!("omarchy: can't watch {}: {e}", d.display());
                }
            }
            let _ = WATCHER.set(Mutex::new(w));
        }
        Err(e) => eprintln!("omarchy: watcher failed: {e}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Omarchy's Tokyo Night (themes/tokyo-night/colors.toml), whole.
    const TOKYO: &str = r##"mode = "dark"

accent = "#7aa2f7"
selection = "#292e42"
muted = "#414868"

background = "#1a1b26"
dark_background = "#13141c"
foreground = "#a9b1d6"
bright_foreground = "#c0caf5"

red = "#f7768e"
yellow = "#e0af68"
green = "#9ece6a"
cyan = "#449dab"
blue = "#7aa2f7"
magenta = "#ad8ee6"

bright_red = "#ff7a93"
bright_yellow = "#ff9e64"
bright_green = "#b9f27c"
bright_cyan = "#0db9d7"
bright_blue = "#7da6ff"
bright_magenta = "#bb9af7"
"##;

    #[test]
    fn colors_toml_maps_as_omarchys_alacritty_template_does() {
        let s = from_colors_toml(TOKYO, "Tokyo Night").unwrap();
        assert_eq!(s.id, "omarchy");
        assert_eq!(s.name, "Omarchy · Tokyo Night");
        assert_eq!(s.variant, "dark");
        assert_eq!(s.background, "#1a1b26");
        assert_eq!(s.cursor, "#c0caf5");
        assert_eq!(s.accent.as_deref(), Some("#7aa2f7"));
        assert_eq!(
            s.ansi,
            [
                "#1a1b26", "#f7768e", "#9ece6a", "#e0af68", "#7aa2f7", "#ad8ee6", "#449dab",
                "#a9b1d6", "#414868", "#ff7a93", "#b9f27c", "#ff9e64", "#7da6ff", "#bb9af7",
                "#0db9d7", "#c0caf5",
            ]
        );
    }

    #[test]
    fn light_mode_missing_brights_and_bad_colours() {
        let t = TOKYO
            .replace("mode = \"dark\"", "mode = \"light\"")
            .replace("bright_red = \"#ff7a93\"\n", "");
        let s = from_colors_toml(&t, "").unwrap();
        assert_eq!(s.variant, "light");
        assert_eq!(s.name, "Omarchy");
        assert_eq!(
            s.ansi[9], "#f7768e",
            "a missing bright falls back to its normal"
        );
        // A required hue that isn't a #rrggbb fails the palette, not the app.
        assert!(from_colors_toml(&TOKYO.replace("#f7768e", "{{ red }}"), "x").is_none());
    }

    #[test]
    fn older_alacritty_toml() {
        let mut t =
            String::from("[colors.primary]\nbackground = '0xfdf6e3'\nforeground = \"#657b83\"\n");
        for table in ["normal", "bright"] {
            t += &format!("[colors.{table}]\n");
            for (i, n) in [
                "black", "red", "green", "yellow", "blue", "magenta", "cyan", "white",
            ]
            .iter()
            .enumerate()
            {
                t += &format!("{n} = \"#00000{i}\" # comment\n");
            }
        }
        let s = from_alacritty_toml(&t, "Solarized").unwrap();
        assert_eq!(s.background, "#fdf6e3");
        assert_eq!(s.variant, "light");
        assert_eq!(s.cursor, "#657b83");
        assert_eq!(s.ansi.len(), 16);
        assert_eq!(s.ansi[15], "#000007");
        assert!(s.accent.is_none());
    }

    #[test]
    fn reads_the_state_dir_then_the_old_symlink() {
        let home = std::env::temp_dir().join(format!("omarchy-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        assert!(read_in(&home).is_none());
        // The old layout: ~/.config/omarchy/current/theme → themes/<slug>.
        let themes = home.join(".config/omarchy/themes/rose-pine");
        std::fs::create_dir_all(&themes).unwrap();
        std::fs::write(themes.join("colors.toml"), TOKYO).unwrap();
        std::fs::create_dir_all(home.join(".config/omarchy/current")).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&themes, home.join(".config/omarchy/current/theme")).unwrap();
        #[cfg(unix)]
        assert_eq!(read_in(&home).unwrap().name, "Omarchy · Rose Pine");
        // The state dir wins, named by theme.name.
        let state = home.join(".local/state/omarchy/current");
        std::fs::create_dir_all(state.join("theme")).unwrap();
        std::fs::write(state.join("theme/colors.toml"), TOKYO).unwrap();
        std::fs::write(state.join("theme.name"), "Tokyo Night\n").unwrap();
        assert_eq!(read_in(&home).unwrap().name, "Omarchy · Tokyo Night");
        let _ = std::fs::remove_dir_all(&home);
    }
}
