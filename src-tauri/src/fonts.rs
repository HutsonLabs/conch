// Resolving installed font families to the files behind them, so the webview
// can load them as *web* fonts.
//
// Why this exists: WebKit's WebContent process deliberately can't see
// user-installed fonts. A family sitting in ~/Library/Fonts — which is where
// Homebrew casks and Font Book both put things — is simply absent from CSS, so
// `font-family: "Maple Mono NF"` silently renders the next entry in the stack.
// /System/Library/Fonts and /Library/Fonts are exempt, which is why Avenir
// Next works fine while a Homebrew-installed mono face does not.
//
// The same file loads without complaint when it arrives as an @font-face src,
// so that's the route: index the user's font directories here, hand the UI the
// faces for a family it wants (ui/src/fontloader.js), and serve the bytes over
// the `userfont:` scheme registered in main.rs. The two default faces ship in
// ui/typefaces/ and never come through here; any other font the user hasn't
// installed simply isn't offered.
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use serde::Serialize;

/// One installed face: the file to load it from, plus the CSS descriptors that
/// tell WebKit which slot in the family it fills.
#[derive(Clone, Debug, Serialize)]
pub struct FontFace {
    /// The family as the font itself spells it — the name the user types into
    /// the settings field, cased properly for the family list.
    pub family: String,
    /// Absolute path on disk. Also the key the `userfont:` handler validates
    /// against, so only indexed font files are ever readable.
    pub path: String,
    /// usWeightClass, already a CSS weight (100–900).
    pub weight: u16,
    pub italic: bool,
    /// The face's own subfamily name ("Bold Italic", "Thin"), for debugging and
    /// for the settings modal's font list.
    pub style: String,
}

/// The font directories WebKit can't reach but the app can.
///
/// macOS: /System/Library and /Library are deliberately absent — those resolve
/// through plain CSS already, and re-loading them as web fonts would be pure
/// waste. Only ~/Library/Fonts needs the help.
///
/// Linux: the whole set, system dirs included. This is `th web`'s territory —
/// the page is rendered by a browser on *another* machine, so "the system
/// fonts resolve anyway" is not true of a single one of them. The container's
/// fonts are the only ones the served UI can name (docker/Dockerfile installs
/// the UI face, the emoji face and Maple Mono NF into /usr/local/share/fonts
/// precisely so this finds them).
fn user_font_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let home = std::env::var_os("HOME").map(PathBuf::from);
    if cfg!(target_os = "macos") {
        if let Some(h) = &home {
            dirs.push(h.join("Library/Fonts"));
        }
    } else {
        if let Some(h) = &home {
            // XDG_DATA_HOME wins when set; ~/.fonts is the legacy spelling
            // fontconfig still honours.
            match std::env::var_os("XDG_DATA_HOME") {
                Some(x) => dirs.push(PathBuf::from(x).join("fonts")),
                None => dirs.push(h.join(".local/share/fonts")),
            }
            dirs.push(h.join(".fonts"));
        }
        dirs.push(PathBuf::from("/usr/local/share/fonts"));
        dirs.push(PathBuf::from("/usr/share/fonts"));
    }
    dirs
}

/// Every font file under `dir`, following subdirectories.
///
/// macOS keeps ~/Library/Fonts flat, but a Linux font tree never is —
/// /usr/share/fonts/truetype/dejavu/… is the norm, and a flat read_dir there
/// finds exactly nothing. Depth-capped rather than unbounded: font trees are
/// three or four levels, and a symlink loop is not worth a stack overflow.
fn font_files_under(dir: &Path, depth: u32, out: &mut Vec<PathBuf>) {
    if depth == 0 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        // file_type() doesn't follow symlinks; the metadata() fallback does,
        // which is what makes a symlinked font directory (how Debian's
        // fontconfig lays some of these out) visible.
        let is_dir = entry
            .file_type()
            .map(|t| t.is_dir())
            .ok()
            .filter(|d| *d)
            .unwrap_or_else(|| std::fs::metadata(&path).map(|m| m.is_dir()).unwrap_or(false));
        if is_dir {
            font_files_under(&path, depth - 1, out);
        } else if is_font_file(&path) {
            out.push(path);
        }
    }
}

// family name (lowercased) -> its faces. Built once; a font installed while the
// app is running needs a reload, same as any other font consumer on macOS.
static INDEX: OnceLock<HashMap<String, Vec<FontFace>>> = OnceLock::new();

fn index() -> &'static HashMap<String, Vec<FontFace>> {
    INDEX.get_or_init(|| {
        let mut map: HashMap<String, Vec<FontFace>> = HashMap::new();
        let mut files = Vec::new();
        for dir in user_font_dirs() {
            font_files_under(&dir, 6, &mut files);
        }
        for path in files {
            let Ok(bytes) = std::fs::read(&path) else {
                continue;
            };
            for face in read_faces(&bytes) {
                let key = face.family.to_lowercase();
                map.entry(key).or_default().push(FontFace {
                    family: face.family,
                    path: path.to_string_lossy().into_owned(),
                    weight: face.weight,
                    italic: face.italic,
                    style: face.style,
                });
            }
        }
        map
    })
}

fn is_font_file(path: &Path) -> bool {
    matches!(
        path.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase).as_deref(),
        Some("ttf" | "otf" | "ttc" | "otc" | "woff2")
    )
}

/// The faces of a family the webview can't otherwise see, or an empty list when
/// the family isn't installed (or is a system font that needs no help).
#[tauri::command(async)]
pub fn font_faces(family: String) -> Vec<FontFace> {
    index().get(&family.trim().to_lowercase()).cloned().unwrap_or_default()
}

/// Every installed family, sorted — the pool the settings modal's font menus
/// offer. On macOS that's the indexed ~/Library/Fonts families plus everything
/// CoreText can render (the /System/Library and /Library families the index
/// skips, which resolve through plain CSS); elsewhere the index already covers
/// the system directories.
#[tauri::command(async)]
pub fn font_families() -> Vec<String> {
    let mut names: Vec<String> =
        index().values().filter_map(|faces| faces.first().map(|f| f.family.clone())).collect();
    names.extend(system_families());
    names.sort_by_key(|n| n.to_lowercase());
    names.dedup_by(|a, b| a.eq_ignore_ascii_case(b));
    names
}

#[cfg(target_os = "macos")]
fn system_families() -> Vec<String> {
    use objc2_core_foundation::{CFArray, CFString};
    // An array of CFStrings, per CTFontManager.h.
    let names = unsafe { objc2_core_text::CTFontManagerCopyAvailableFontFamilyNames() };
    let names = unsafe { objc2_core_foundation::CFRetained::cast_unchecked::<CFArray<CFString>>(names) };
    names
        .iter()
        .map(|n| n.to_string())
        // Dot-prefixed families (".SF NS", ".Keyboard") are private system
        // faces CSS can't name.
        .filter(|n| !n.is_empty() && !n.starts_with('.'))
        .collect()
}

#[cfg(not(target_os = "macos"))]
fn system_families() -> Vec<String> {
    Vec::new()
}

/// True when a `userfont:` request is for a file we actually indexed. The only
/// paths this scheme will ever serve, so there is no traversal to defend
/// against — an unindexed path is simply not found.
pub fn is_indexed(path: &str) -> bool {
    index().values().flatten().any(|f| f.path == path)
}

// --- sfnt parsing ---------------------------------------------------------
//
// Just enough of the format to answer "what family is this, and which slot does
// it fill": the `name` table for the family/subfamily strings, `OS/2` for the
// weight, and `head`'s macStyle as the fallback for bold/italic. Done by hand
// rather than through CoreText because it's a dozen field reads and keeps the
// dependency list where it is.

struct ParsedFace {
    family: String,
    style: String,
    weight: u16,
    italic: bool,
}

fn be16(b: &[u8], at: usize) -> Option<u16> {
    Some(u16::from_be_bytes([*b.get(at)?, *b.get(at + 1)?]))
}

fn be32(b: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_be_bytes([
        *b.get(at)?,
        *b.get(at + 1)?,
        *b.get(at + 2)?,
        *b.get(at + 3)?,
    ]))
}

/// Every face in a font file — one for a plain .ttf/.otf, several for a .ttc
/// collection.
fn read_faces(bytes: &[u8]) -> Vec<ParsedFace> {
    // A collection is a header of offsets, each pointing at an ordinary sfnt.
    if bytes.get(..4) == Some(b"ttcf") {
        let count = be32(bytes, 8).unwrap_or(0).min(64);
        return (0..count)
            .filter_map(|i| be32(bytes, 12 + i as usize * 4))
            .filter_map(|off| read_sfnt(bytes, off as usize))
            .collect();
    }
    read_sfnt(bytes, 0).into_iter().collect()
}

fn read_sfnt(bytes: &[u8], base: usize) -> Option<ParsedFace> {
    let num_tables = be16(bytes, base + 4)?;
    let mut tables: HashMap<[u8; 4], (usize, usize)> = HashMap::new();
    for i in 0..num_tables as usize {
        let rec = base + 12 + i * 16;
        let tag: [u8; 4] = bytes.get(rec..rec + 4)?.try_into().ok()?;
        let off = be32(bytes, rec + 8)? as usize;
        let len = be32(bytes, rec + 12)? as usize;
        tables.insert(tag, (off, len));
    }

    let (name_off, _) = *tables.get(b"name")?;
    let names = read_name_table(bytes, name_off)?;
    // Typographic (nameID 16/17) beats the legacy pair when present: it's what
    // groups all 16 Maple weights under one family instead of splitting them
    // into "Maple Mono NF Thin", "Maple Mono NF Light" and so on.
    let family = names.typographic_family.or(names.family)?;
    let style = names.typographic_style.or(names.style).unwrap_or_else(|| "Regular".into());

    // macStyle: bit 0 bold, bit 1 italic. Present in every sfnt.
    let mac_style = tables.get(b"head").and_then(|(off, _)| be16(bytes, off + 44)).unwrap_or(0);
    let mut italic = mac_style & 0b10 != 0;
    let bold = mac_style & 0b1 != 0;

    // OS/2 carries the real weight class; without it, bold/regular is all we
    // can honestly claim.
    let os2 = tables.get(b"OS/2").map(|(off, _)| *off);
    let weight = os2
        .and_then(|off| be16(bytes, off + 4))
        .filter(|w| (1..=1000).contains(w))
        // usWeightClass is 1–1000 but CSS wants 100–900; the 1–9 shorthand
        // still shows up in older fonts.
        .map(|w| if w <= 9 { w * 100 } else { w.min(900) })
        .unwrap_or(if bold { 700 } else { 400 });
    // fsSelection bit 0 is the more reliable italic flag when both disagree.
    if let Some(fs) = os2.and_then(|off| be16(bytes, off + 62)) {
        italic |= fs & 0b1 != 0;
    }
    // Oblique/italic named styles that set neither bit.
    let lower = style.to_lowercase();
    italic |= lower.contains("italic") || lower.contains("oblique");

    Some(ParsedFace { family, style, weight, italic })
}

#[derive(Default)]
struct Names {
    family: Option<String>,
    style: Option<String>,
    typographic_family: Option<String>,
    typographic_style: Option<String>,
}

fn read_name_table(bytes: &[u8], base: usize) -> Option<Names> {
    let count = be16(bytes, base + 2)?;
    let strings = base + be16(bytes, base + 4)? as usize;
    let mut out = Names::default();
    for i in 0..count as usize {
        let rec = base + 6 + i * 12;
        let platform = be16(bytes, rec)?;
        let encoding = be16(bytes, rec + 2)?;
        let name_id = be16(bytes, rec + 6)?;
        let len = be16(bytes, rec + 8)? as usize;
        let off = be16(bytes, rec + 10)? as usize;
        let slot = match name_id {
            1 => &mut out.family,
            2 => &mut out.style,
            16 => &mut out.typographic_family,
            17 => &mut out.typographic_style,
            _ => continue,
        };
        // Windows/Unicode records are UTF-16BE; Macintosh ones are MacRoman,
        // which is ASCII for every name we care about. Prefer whichever we
        // decode first and don't overwrite it — font vendors ship both.
        if slot.is_some() {
            continue;
        }
        let raw = bytes.get(strings + off..strings + off + len)?;
        let decoded = if platform == 1 && encoding == 0 {
            Some(raw.iter().map(|&b| b as char).collect::<String>())
        } else {
            decode_utf16be(raw)
        };
        if let Some(s) = decoded {
            let s = s.trim().to_string();
            if !s.is_empty() {
                *slot = Some(s);
            }
        }
    }
    if out.family.is_none() && out.typographic_family.is_none() {
        return None;
    }
    Some(out)
}

fn decode_utf16be(raw: &[u8]) -> Option<String> {
    if !raw.len().is_multiple_of(2) {
        return None;
    }
    let units: Vec<u16> = raw.as_chunks::<2>().0.iter().map(|&c| u16::from_be_bytes(c)).collect();
    String::from_utf16(&units).ok()
}
