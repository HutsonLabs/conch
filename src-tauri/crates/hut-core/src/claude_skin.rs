// Claude Code in the app's colors ("the skin"): the theme picked in Settings
// (a Gogh source, ui/src/themes.js) as a Claude Code custom theme.
//
// Claude Code reads custom themes from `<config>/themes/<slug>.json`
// (`{ name, base, overrides }`, https://code.claude.com/docs/en/terminal-config#create-a-custom-theme)
// and watches that directory, so a running session repaints when the file
// changes. Selecting one stores `custom:<slug>` as `theme` in its
// settings.json, which a session reads when it starts. So the skin is two
// steps on the machine where Claude runs (this one, or an SSH host through
// its conch-server):
//
// - `apply` writes `<config>/themes/conch.json` from the source, atomically
//   and only when the bytes change. Running sessions on the skin follow.
// - `enable(true)` points settings.json's `theme` at `custom:conch`,
//   remembering what it said in the app's own dir (`~/.conch/claude-skin.json`,
//   never in Claude's files); `enable(false)` puts that back (or removes the
//   key when there was none) and forgets it. conch.json stays: it is
//   harmless, and still listed in Claude's /theme.
//
// The remembered value is also the marker that the app switched the theme:
// while it exists, `enable(true)` changes nothing, so a theme the user picks
// inside Claude afterwards is kept. Turning the setting off and on again
// re-applies it.
//
// `<config>` is `$CLAUDE_CONFIG_DIR` (this process's, else the login shell's,
// `toolpath`) or `~/.claude`, as Claude Code resolves it.
//
// `skin` is pure: a source and its accent in, Claude's theme JSON out.
// Every override is a documented token, as `#rrggbb`. A foreground token
// that can't hold 3:1 against the background (or a background token that
// can't hold the text at 3:1) is left out, so Claude's base preset supplies
// it instead of an unreadable color.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::Deserialize;
use serde_json::{json, Map, Value};

use crate::{atomic, json_edit, CoreError};

/// The theme's slug: the file is `themes/conch.json`, the setting `custom:conch`.
pub const SLUG: &str = "conch";
/// What `enable(true)` stores as Claude's `theme`.
pub const THEME_VALUE: &str = "custom:conch";
/// Where the app remembers the `theme` it replaced, under the app dir
/// (`crate::app_dir`).
pub const STATE_FILE: &str = "claude-skin.json";

/// An app theme source (ui/src/themes.js): Gogh's 19 colors, the variant and
/// optionally an accent. Hex colors, `#rrggbb`.
#[derive(Debug, Clone, Deserialize)]
pub struct Source {
    pub name: String,
    #[serde(default)]
    pub variant: Option<String>,
    pub background: String,
    pub foreground: String,
    #[serde(default)]
    pub cursor: Option<String>,
    pub ansi: Vec<String>,
    #[serde(default)]
    pub accent: Option<String>,
}

// --- color math (sRGB hex; OKLab mixing as themes.js mixOklab does) ---------

type Rgb = [f64; 3];

fn parse_hex(s: &str) -> Option<Rgb> {
    let h = s.trim().strip_prefix('#').unwrap_or(s.trim());
    if h.len() != 6 || !h.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    let v = |i: usize| u8::from_str_radix(&h[i..i + 2], 16).map(f64::from).ok();
    Some([v(0)?, v(2)?, v(4)?])
}

fn hex(c: Rgb) -> String {
    let b = |v: f64| v.round().clamp(0.0, 255.0) as u8;
    format!("#{:02x}{:02x}{:02x}", b(c[0]), b(c[1]), b(c[2]))
}

fn lin(v: f64) -> f64 {
    let v = v / 255.0;
    if v <= 0.04045 {
        v / 12.92
    } else {
        ((v + 0.055) / 1.055).powf(2.4)
    }
}

fn gam(v: f64) -> f64 {
    255.0 * if v <= 0.003_130_8 { 12.92 * v } else { 1.055 * v.powf(1.0 / 2.4) - 0.055 }
}

fn to_lab(c: Rgb) -> [f64; 3] {
    let [r, g, b] = c.map(lin);
    let l = (0.412_221_470_8 * r + 0.536_332_536_3 * g + 0.051_445_992_9 * b).cbrt();
    let m = (0.211_903_498_2 * r + 0.680_699_545_1 * g + 0.107_396_956_6 * b).cbrt();
    let s = (0.088_302_461_9 * r + 0.281_718_837_6 * g + 0.629_978_700_5 * b).cbrt();
    [
        0.210_454_255_3 * l + 0.793_617_785 * m - 0.004_072_046_8 * s,
        1.977_998_495_1 * l - 2.428_592_205 * m + 0.450_593_709_9 * s,
        0.025_904_037_1 * l + 0.782_771_766_2 * m - 0.808_675_766 * s,
    ]
}

fn from_lab([ll, a, b]: [f64; 3]) -> Rgb {
    let l = (ll + 0.396_337_777_4 * a + 0.215_803_757_3 * b).powi(3);
    let m = (ll - 0.105_561_345_8 * a - 0.063_854_172_8 * b).powi(3);
    let s = (ll - 0.089_484_177_5 * a - 1.291_485_548 * b).powi(3);
    [
        4.076_741_662_1 * l - 3.307_711_591_3 * m + 0.230_969_929_2 * s,
        -1.268_438_004_6 * l + 2.609_757_401_1 * m - 0.341_319_396_5 * s,
        -0.004_196_086_3 * l - 0.703_418_614_7 * m + 1.707_614_701 * s,
    ]
    .map(gam)
}

/// `a` mixed toward `b` in OKLab: t=0 is `a`, t=1 is `b`. Rounded onto
/// the 8-bit grid, so a contrast measured here is the one written.
fn mix(a: Rgb, b: Rgb, t: f64) -> Rgb {
    let (x, y) = (to_lab(a), to_lab(b));
    from_lab([0, 1, 2].map(|i| x[i] + (y[i] - x[i]) * t)).map(|v| v.round().clamp(0.0, 255.0))
}

fn luminance(c: Rgb) -> f64 {
    let [r, g, b] = c.map(lin);
    0.2126 * r + 0.7152 * g + 0.0722 * b
}

/// WCAG contrast ratio (1–21).
fn contrast(a: Rgb, b: Rgb) -> f64 {
    let (x, y) = (luminance(a), luminance(b));
    (x.max(y) + 0.05) / (x.min(y) + 0.05)
}

/// WCAG contrast ratio of two `#rrggbb` colors; 1 when either won't parse.
pub fn contrast_hex(a: &str, b: &str) -> f64 {
    parse_hex(a).zip(parse_hex(b)).map_or(1.0, |(a, b)| contrast(a, b))
}

/// The contrast a color must hold against the background (or the text on a
/// background token against it) to be written; below it the base's own
/// color is used.
pub const MIN_CONTRAST: f64 = 3.0;
/// Faint dividers and borders (`subtle`) are decoration, not text: half
/// the bar, so a theme's dim grey can still draw them.
const MIN_CONTRAST_DECOR: f64 = 1.5;

// --- the mapping ---------------------------------------------------------------

/// The source's colors, parsed.
struct Colors {
    bg: Rgb,
    fg: Rgb,
    a: Vec<Rgb>,
    accent: Rgb,
    light: bool,
}

impl Colors {
    fn of(src: &Source, accent: Option<&str>) -> Result<Colors, CoreError> {
        let bad = |what: &str, v: &str| CoreError::Refused(format!("theme source: {what} is not a #rrggbb color: {v:?}"));
        let bg = parse_hex(&src.background).ok_or_else(|| bad("background", &src.background))?;
        let fg = parse_hex(&src.foreground).ok_or_else(|| bad("foreground", &src.foreground))?;
        if src.ansi.len() != 16 {
            return Err(CoreError::Refused(format!("theme source: {} ANSI colors, not 16", src.ansi.len())));
        }
        let a = src.ansi.iter().map(|c| parse_hex(c).ok_or_else(|| bad("an ANSI color", c))).collect::<Result<Vec<_>, _>>()?;
        // The resolved accent the app paints (themes.js autoAccent): the
        // caller's, else the source's own, else blue (bright blue when blue
        // can't hold 3:1 on the background).
        let accent = accent
            .and_then(parse_hex)
            .or_else(|| src.accent.as_deref().and_then(parse_hex))
            .unwrap_or(if contrast(a[4], bg) >= 3.0 { a[4] } else { a[12] });
        Ok(Colors { bg, fg, a, accent, light: src.variant.as_deref() == Some("light") })
    }

    /// The first candidate that holds `min` against the background.
    fn readable(&self, cands: &[Rgb], min: f64) -> Option<Rgb> {
        cands.iter().copied().find(|c| contrast(*c, self.bg) >= min)
    }

    /// The first candidate that holds `min` against the background yet
    /// stays dimmer than the text: a secondary shade, never louder than
    /// what it sits beside (Solarized's "bright black" is its darkest tone).
    fn dimmer(&self, cands: &[Rgb], min: f64) -> Option<Rgb> {
        let text = contrast(self.fg, self.bg);
        cands.iter().copied().find(|c| (min..text).contains(&contrast(*c, self.bg)))
    }

    /// ANSI color `i`, else its bright twin `i + 8`, whichever reads first.
    fn ansi(&self, i: usize) -> Option<Rgb> {
        self.readable(&[self.a[i], self.a[i + 8]], MIN_CONTRAST)
    }

    /// The paler partner a shimmer animates toward: lighter on a dark
    /// background (toward the text), lighter on a light one (toward the
    /// background).
    fn shimmer(&self, c: Rgb) -> Rgb {
        mix(c, if self.light { self.bg } else { self.fg }, 0.35)
    }

    /// `t` of the way from the background to `c`, kept only when the text
    /// still reads on it.
    fn wash(&self, c: Rgb, t: f64) -> Option<Rgb> {
        let w = mix(self.bg, c, t);
        (contrast(self.fg, w) >= MIN_CONTRAST).then_some(w)
    }
}

/// The Claude Code theme for a source: `{ name, base, overrides }`. `accent`
/// is the app's resolved `--accent` (None derives it as themes.js does).
pub fn skin(src: &Source, accent: Option<&str>) -> Result<Value, CoreError> {
    let c = Colors::of(src, accent)?;
    let (bg, fg, a) = (c.bg, c.fg, &c.a);
    let mut o: BTreeMap<&'static str, Rgb> = BTreeMap::new();
    let mut put = |k: &'static str, v: Option<Rgb>| {
        if let Some(v) = v {
            o.insert(k, v);
        }
    };

    // Text and accents.
    let accent = c.readable(&[c.accent], MIN_CONTRAST);
    put("claude", accent);
    put("claudeShimmer", accent.map(|x| c.shimmer(x)));
    put("text", c.readable(&[fg], MIN_CONTRAST));
    put("inverseText", accent.and((contrast(bg, c.accent) >= MIN_CONTRAST).then_some(bg)));
    let inactive = c.dimmer(&[a[8], mix(bg, fg, 0.6), mix(bg, fg, 0.7)], MIN_CONTRAST);
    put("inactive", inactive);
    put("inactiveShimmer", inactive.map(|x| c.shimmer(x)));
    put("subtle", c.dimmer(&[a[8], mix(bg, fg, 0.35)], MIN_CONTRAST_DECOR));
    let blue = c.ansi(4);
    let magenta = c.ansi(5);
    let cyan = c.ansi(6);
    put("suggestion", blue);
    put("permission", blue);
    put("permissionShimmer", blue.map(|x| c.shimmer(x)));
    put("remember", blue);
    put("ide", blue);

    // Status.
    put("success", c.ansi(2));
    put("error", c.ansi(1));
    let warning = c.ansi(3);
    put("warning", warning);
    put("warningShimmer", warning.map(|x| c.shimmer(x)));
    put("merged", magenta);

    // The input box and the modes.
    let border = c.readable(&[mix(bg, fg, 0.45)], MIN_CONTRAST_DECOR);
    put("promptBorder", border);
    put("promptBorderShimmer", border.map(|x| c.shimmer(x)));
    put("planMode", cyan);
    put("autoAccept", magenta);
    put("bashBorder", magenta);
    let orange = c.readable(&[mix(a[1], a[3], 0.45), mix(a[9], a[11], 0.45)], MIN_CONTRAST);
    put("fastMode", orange);
    put("fastModeShimmer", orange.map(|x| c.shimmer(x)));
    put("effortUltra", magenta);

    // Diffs: line backgrounds are the hue washed into the background, the
    // word highlight the hue itself when the text still reads on it.
    let (green, red) = (a[2], a[1]);
    put("diffAdded", c.wash(green, 0.25));
    put("diffRemoved", c.wash(red, 0.25));
    put("diffAddedDimmed", c.wash(green, 0.12));
    put("diffRemovedDimmed", c.wash(red, 0.12));
    let word = |hue| [1.0, 0.6, 0.45].into_iter().find_map(|t| c.wash(hue, t));
    put("diffAddedWord", word(green));
    put("diffRemovedWord", word(red));

    // Message and panel backgrounds: the background nudged toward the text.
    put("userMessageBackground", c.wash(fg, 0.08));
    put("userMessageBackgroundHover", c.wash(fg, 0.13));
    put("bashMessageBackgroundColor", c.wash(a[5], 0.12));
    put("memoryBackgroundColor", c.wash(a[4], 0.12));
    put("selectionBg", c.wash(c.accent, 0.35));
    put("composerSidebarBackground", c.wash(fg, 0.04));

    // The usage meter and the speaker labels.
    put("rate_limit_fill", accent);
    put("rate_limit_empty", c.readable(&[mix(bg, fg, 0.3)], MIN_CONTRAST_DECOR));
    put("briefLabelYou", blue);
    put("briefLabelClaude", accent);

    // Subagents' eight named colors, from the palette's hues.
    put("red_FOR_SUBAGENTS_ONLY", c.ansi(1));
    put("green_FOR_SUBAGENTS_ONLY", c.ansi(2));
    put("yellow_FOR_SUBAGENTS_ONLY", c.ansi(3));
    put("blue_FOR_SUBAGENTS_ONLY", blue);
    put("purple_FOR_SUBAGENTS_ONLY", magenta);
    put("cyan_FOR_SUBAGENTS_ONLY", cyan);
    put("orange_FOR_SUBAGENTS_ONLY", orange);
    put("pink_FOR_SUBAGENTS_ONLY", c.readable(&[a[13], a[5]], MIN_CONTRAST));

    let overrides: Map<String, Value> = o.into_iter().map(|(k, v)| (k.to_string(), json!(hex(v)))).collect();
    Ok(json!({
        "name": format!("Conch — {}", src.name),
        "base": if c.light { "light" } else { "dark" },
        "overrides": overrides,
    }))
}

// --- where Claude's files are --------------------------------------------------

/// Claude Code's config dir from what's known: this process's
/// `$CLAUDE_CONFIG_DIR`, else the login shell's, else `~/.claude`. A
/// leading `~/` is the home dir.
pub fn config_dir_from(home: &Path, own: Option<&str>, login: Option<&str>) -> PathBuf {
    match [own, login].into_iter().flatten().map(str::trim).find(|d| !d.is_empty()) {
        Some(d) => match d.strip_prefix("~/") {
            Some(rest) => home.join(rest),
            None if d == "~" => home.to_path_buf(),
            None => PathBuf::from(d),
        },
        None => home.join(".claude"),
    }
}

/// Claude Code's config dir on this host (see [`config_dir_from`]).
pub fn config_dir(home: &Path) -> PathBuf {
    let own = std::env::var("CLAUDE_CONFIG_DIR").ok().filter(|d| !d.trim().is_empty());
    let login = if own.is_none() {
        crate::toolpath::env().vars.iter().find(|(k, _)| k == "CLAUDE_CONFIG_DIR").map(|(_, v)| v.clone())
    } else {
        None
    };
    config_dir_from(home, own.as_deref(), login.as_deref())
}

// --- applying -------------------------------------------------------------------

/// Write `<claude_dir>/themes/conch.json` for `src`, only when its bytes
/// change. The overrides written; `changed` says whether the file was.
pub fn apply(claude_dir: &Path, src: &Source, accent: Option<&str>) -> Result<(Value, bool), CoreError> {
    let theme = skin(src, accent)?;
    let text = serde_json::to_string_pretty(&theme).map_err(|e| CoreError::Io(e.to_string()))? + "\n";
    let file = claude_dir.join("themes").join(format!("{SLUG}.json"));
    if std::fs::read_to_string(&file).is_ok_and(|t| t == text) {
        return Ok((theme, false));
    }
    let dir = claude_dir.join("themes");
    std::fs::create_dir_all(&dir).map_err(|e| CoreError::Io(format!("{}: {e}", dir.display())))?;
    atomic::write(&file, text.as_bytes(), None).map_err(|e| CoreError::Io(format!("writing {}: {e}", file.display())))?;
    Ok((theme, true))
}

/// What the app remembers between `enable(true)` and `enable(false)`: the
/// `theme` settings.json held before (None: the key was absent).
#[derive(Debug, Clone, PartialEq)]
pub struct Remembered {
    pub previous: Option<Value>,
}

fn read_state(state: &Path) -> Option<Remembered> {
    let v: Value = serde_json::from_str(&std::fs::read_to_string(state).ok()?).ok()?;
    let obj = v.as_object()?;
    Some(Remembered { previous: obj.get("previous").filter(|p| !p.is_null()).cloned() })
}

fn write_state(state: &Path, r: &Remembered) -> Result<(), CoreError> {
    if let Some(dir) = state.parent() {
        std::fs::create_dir_all(dir).map_err(|e| CoreError::Io(format!("{}: {e}", dir.display())))?;
    }
    let text = serde_json::to_string_pretty(&json!({ "previous": r.previous })).map_err(|e| CoreError::Io(e.to_string()))?;
    atomic::write(state, text.as_bytes(), Some(0o600)).map_err(|e| CoreError::Io(format!("writing {}: {e}", state.display())))
}

fn parse_settings(text: &str) -> Result<Value, CoreError> {
    let refuse = |why: String| CoreError::Refused(format!("refusing to modify Claude Code's settings.json: {why}"));
    let root: Value = if text.trim().is_empty() {
        Value::Object(Map::new())
    } else {
        serde_json::from_str(text).map_err(|e| refuse(format!("existing content is not valid JSON ({e})")))?
    };
    if !root.is_object() {
        return Err(refuse("top level is not a JSON object".into()));
    }
    Ok(root)
}

fn render(root: &Value) -> Result<Option<String>, CoreError> {
    serde_json::to_string_pretty(root).map(|t| Some(t + "\n")).map_err(|e| CoreError::Io(e.to_string()))
}

/// settings.json's text with `theme` set to the skin, every other key kept.
/// The value it replaced (None: absent) and the new text (None: already
/// the skin). Content that doesn't parse, or isn't an object, is refused.
pub fn settings_with_skin(text: &str) -> Result<(Option<Value>, Option<String>), CoreError> {
    let mut root = parse_settings(text)?;
    let obj = root.as_object_mut().expect("parse_settings checked");
    let before = obj.get("theme").cloned();
    if before.as_ref().and_then(Value::as_str) == Some(THEME_VALUE) {
        return Ok((before, None));
    }
    obj.insert("theme".into(), json!(THEME_VALUE));
    Ok((before, render(&root)?))
}

/// settings.json's text with `theme` put back to `previous` (removed when
/// None) — only while it still says the skin, since anything else is a
/// choice made since. None when nothing changes.
pub fn settings_without_skin(text: &str, previous: Option<&Value>) -> Result<Option<String>, CoreError> {
    let mut root = parse_settings(text)?;
    let obj = root.as_object_mut().expect("parse_settings checked");
    if obj.get("theme").and_then(Value::as_str) != Some(THEME_VALUE) {
        return Ok(None);
    }
    match previous {
        Some(p) if p.as_str() != Some(THEME_VALUE) => obj.insert("theme".into(), p.clone()),
        Some(_) => return Ok(None),
        None => obj.remove("theme"),
    };
    render(&root)
}

/// Turn the skin on or off in `<claude_dir>/settings.json`, remembering the
/// replaced `theme` in `state` (see the module comment). On: a no-op while
/// `state` exists. Off: a no-op unless it does.
pub fn enable(claude_dir: &Path, state: &Path, on: bool) -> Result<(), CoreError> {
    let settings = claude_dir.join("settings.json");
    let remembered = read_state(state);
    if on {
        if remembered.is_some() {
            return Ok(());
        }
        // Remember first, then write (both under the settings lock): a crash
        // between leaves a memory of the old value and settings unchanged,
        // which `off` handles.
        json_edit::edit_json_file(&settings, true, |text| {
            let (previous, new) = settings_with_skin(text)?;
            write_state(state, &Remembered { previous })?;
            Ok(new)
        })
    } else {
        let Some(r) = remembered else { return Ok(()) };
        json_edit::edit_json_file(&settings, false, |t| settings_without_skin(t, r.previous.as_ref()))?;
        match std::fs::remove_file(state) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                Err(CoreError::Io(format!("removing {}: {e}", state.display())))
            }
            _ => Ok(()),
        }
    }
}

/// Whether `enable(true)` has switched Claude's theme on this host.
pub fn enabled(state: &Path) -> bool {
    read_state(state).is_some()
}

// --- on a host -------------------------------------------------------------------

/// Whether Claude Code is installed on this host as conch-server sees it: on
/// the login PATH, or where its installer puts it.
pub fn claude_installed(home: &Path) -> bool {
    crate::toolpath::probe("claude")
        || [".local/bin/claude", ".claude/local/claude"].iter().any(|p| home.join(p).is_file())
}

/// `claude_skin_apply` on a host: write the theme file where this host's
/// Claude Code reads it — nothing when Claude Code isn't installed.
/// `{ installed, changed, theme }`.
pub fn apply_on_host(home: &Path, installed: bool, src: &Source, accent: Option<&str>) -> Result<Value, CoreError> {
    if !installed {
        return Ok(json!({ "installed": false, "changed": false, "theme": skin(src, accent)? }));
    }
    let (theme, changed) = apply(&config_dir(home), src, accent)?;
    Ok(json!({ "installed": true, "changed": changed, "theme": theme }))
}

/// `claude_skin_enable` on a host: switch Claude Code's `theme` to the skin
/// (only when it is installed) or put it back (always). `{ installed, enabled }`.
pub fn enable_on_host(home: &Path, installed: bool, on: bool) -> Result<Value, CoreError> {
    let state = crate::app_dir::under(home).join(STATE_FILE);
    if on && !installed {
        return Ok(json!({ "installed": false, "enabled": enabled(&state) }));
    }
    enable(&config_dir(home), &state, on)?;
    Ok(json!({ "installed": installed, "enabled": enabled(&state) }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hex_round_trips_and_mix_ends_are_the_inputs() {
        let a = parse_hex("#1f1f1f").unwrap();
        let b = parse_hex("#e0e0e0").unwrap();
        assert_eq!(hex(a), "#1f1f1f");
        assert_eq!(hex(mix(a, b, 0.0)), "#1f1f1f");
        assert_eq!(hex(mix(a, b, 1.0)), "#e0e0e0");
        assert!(parse_hex("#12345").is_none() && parse_hex("red").is_none());
        assert!((contrast(parse_hex("#000000").unwrap(), parse_hex("#ffffff").unwrap()) - 21.0).abs() < 1e-9);
    }

    #[test]
    fn config_dir_prefers_the_process_then_the_login_shell() {
        let home = Path::new("/home/u");
        assert_eq!(config_dir_from(home, None, None), PathBuf::from("/home/u/.claude"));
        assert_eq!(config_dir_from(home, Some("/x/claude"), Some("/y")), PathBuf::from("/x/claude"));
        assert_eq!(config_dir_from(home, None, Some("~/alt")), PathBuf::from("/home/u/alt"));
        assert_eq!(config_dir_from(home, Some("  "), None), PathBuf::from("/home/u/.claude"));
    }
}
