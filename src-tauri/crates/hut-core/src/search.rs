// search: project-wide content search (⌘⇧F), moved out of src-tauri.
//
// One compiled regex covers all four mode combinations (literal/regex ×
// case × whole-word); a literal query is just an escaped pattern. Ranges are
// UTF-16 code units, what the frontend's slice() and highlight spans index
// by. The walk honors .gitignore (the same matchers the listings use), skips
// hidden names and the walk-excluded trees, and skips special files (named
// pipes, sockets, devices), binaries and non-UTF-8 files.
//
// Symlinks: the app's local arm has always followed them, so a symlinked
// directory's hits come back twice. conch-server must not (the conformance
// suite's server modes pin that), so it's an option: the local app passes
// `follow_symlinks: true` to keep its behavior, the server takes the
// default, which skips symlinked files and directories as `grep -r` does.

use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::fs::{git_ignored, walk_excluded};
use crate::CoreError;

/// Hard cap on returned matches; hitting it sets `capped`.
pub const CAP: usize = 2000;
/// Longest line (bytes) a match carries; longer lines are cut at a char
/// boundary and their ranges clipped.
pub const MAX_LINE: usize = 500;
/// Files bigger than this are skipped, not sampled.
pub const MAX_FILE: u64 = 2 * 1024 * 1024;
/// Walk budget: past this many entries visited the reply is cut and
/// `capped`, so a pathological tree (or a symlink loop, when following) ends.
const MAX_VISITED: usize = 50_000;
/// How much of a file's head is sniffed for a NUL (binary) byte.
const SNIFF: usize = 8192;

/// What to look for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Query {
    pub text: String,
    pub is_regex: bool,
    pub case_sensitive: bool,
    pub whole_word: bool,
}

/// How to walk.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Options {
    /// Descend into symlinked directories and read symlinked files.
    pub follow_symlinks: bool,
}

/// One matching line.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Match {
    /// Root-relative path.
    pub path: String,
    /// 1-based.
    pub line_number: usize,
    pub line_text: String,
    /// `[start, end)` in UTF-16 code units, within `line_text`.
    pub ranges: Vec<[usize; 2]>,
}

/// A search's reply.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Results {
    pub matches: Vec<Match>,
    pub capped: bool,
}

/// Compile `query` into the matcher: literal text is escaped, whole-word
/// wraps in `\b`, case folds via the builder. A rejected pattern is
/// `BadPattern`.
pub fn compile(query: &Query) -> Result<regex::Regex, CoreError> {
    let mut pat = if query.is_regex {
        query.text.clone()
    } else {
        regex::escape(&query.text)
    };
    if query.whole_word {
        pat = format!(r"\b(?:{pat})\b");
    }
    regex::RegexBuilder::new(&pat)
        .case_insensitive(!query.case_sensitive)
        .size_limit(1 << 20)
        .build()
        .map_err(|e| CoreError::BadPattern(e.to_string()))
}

/// Match ranges in `line` as UTF-16 offsets (at most 50 per line).
pub fn ranges(re: &regex::Regex, line: &str) -> Vec<(usize, usize)> {
    re.find_iter(line)
        .take(50)
        .map(|m| {
            (
                line[..m.start()].encode_utf16().count(),
                line[..m.end()].encode_utf16().count(),
            )
        })
        .collect()
}

/// The [`Match`] for one line: cut to [`MAX_LINE`], ranges clipped to the cut.
pub fn entry(rel: &str, line_number: usize, line: &str, re: &regex::Regex) -> Match {
    let mut text = line;
    if text.len() > MAX_LINE {
        let mut cut = MAX_LINE;
        while !text.is_char_boundary(cut) {
            cut -= 1;
        }
        text = &text[..cut];
    }
    let limit = text.encode_utf16().count();
    let ranges = ranges(re, line)
        .into_iter()
        .filter(|(s, _)| *s < limit)
        .map(|(s, e)| [s, e.min(limit)])
        .collect();
    Match {
        path: rel.to_string(),
        line_number,
        line_text: text.to_string(),
        ranges,
    }
}

/// Search the contents of the files under `root`. An empty query returns no
/// matches without touching the disk; a root that can't be read returns no
/// matches.
pub fn content_search(root: &Path, query: &Query, opts: Options) -> Result<Results, CoreError> {
    let mut results = Results {
        matches: Vec::new(),
        capped: false,
    };
    if query.text.is_empty() {
        return Ok(results);
    }
    let re = compile(query)?;
    let mut stack: Vec<PathBuf> = vec![root.to_path_buf()];
    let mut visited = 0usize;
    'walk: while let Some(dir) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        // Collect the directory first so its gitignore checks batch into one
        // matcher pass, as a listing's do.
        let entries: Vec<(bool, String)> = rd
            .flatten()
            .filter_map(|e| {
                let name = e.file_name().to_string_lossy().into_owned();
                if name.starts_with('.') || walk_excluded(&name) {
                    return None;
                }
                let is_dir = if opts.follow_symlinks {
                    e.path().is_dir()
                } else {
                    // DirEntry::file_type doesn't follow: a link is skipped
                    // whatever it points at.
                    let ft = e.file_type().ok()?;
                    if ft.is_symlink() {
                        return None;
                    }
                    ft.is_dir()
                };
                Some((is_dir, name))
            })
            .collect();
        let ignored = git_ignored(&dir, entries.iter().map(|(d, n)| (*d, n.as_str())));
        for (is_dir, name) in entries {
            if ignored.contains(&name) {
                continue;
            }
            visited += 1;
            if visited > MAX_VISITED || results.matches.len() >= CAP {
                results.capped = true;
                break 'walk;
            }
            let path = dir.join(&name);
            if is_dir {
                stack.push(path);
                continue;
            }
            let Some(text) = read_searchable(&path) else {
                continue;
            };
            let Ok(rel) = path.strip_prefix(root) else {
                continue;
            };
            let rel = rel.to_string_lossy();
            for (i, line) in text.lines().enumerate() {
                if !re.is_match(line) {
                    continue;
                }
                if results.matches.len() >= CAP {
                    results.capped = true;
                    break 'walk;
                }
                results.matches.push(entry(&rel, i + 1, line, &re));
            }
        }
    }
    Ok(results)
}

/// A file's text when it's worth searching: a regular file (a named pipe's
/// open would block the walk), at most [`MAX_FILE`], no NUL in its head, and
/// valid UTF-8. Binaries and other encodings are skipped rather than decoded
/// lossily, since a range into replacement characters would misalign the
/// highlights.
fn read_searchable(path: &Path) -> Option<String> {
    let meta = path.metadata().ok()?;
    if !meta.is_file() || meta.len() > MAX_FILE {
        return None;
    }
    let bytes = std::fs::read(path).ok()?;
    if bytes[..bytes.len().min(SNIFF)].contains(&0) {
        return None;
    }
    String::from_utf8(bytes).ok()
}

// ---------------------------------------------------------------------------
// File-name search (the @-mention typeahead's fs_search)
// ---------------------------------------------------------------------------

/// Most file names [`file_search`] returns.
pub const NAME_CAP: usize = 30;
/// Name-search walk budget: entries visited, and candidate hits gathered,
/// before the walk stops and ranks what it has, so it stays snappy on a
/// large tree.
const NAME_MAX_VISITED: usize = 20_000;
const NAME_MAX_HITS: usize = 400;

/// Root-relative paths of the files under `root` whose lowercased basename
/// contains `query`'s letters in order, best first: a contiguous hit beats a
/// scattered one and an earlier hit a later one, then shorter paths win. The
/// walk skips hidden names and the walk-excluded trees; with
/// `follow_symlinks` false a symlinked directory is listed by nothing and
/// never descended, as in [`content_search`].
pub fn file_search(root: &Path, query: &str, opts: Options) -> Vec<String> {
    let q = query.to_lowercase();
    let mut hits: Vec<(i64, String)> = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    let mut visited = 0usize;
    while let Some(dir) = stack.pop() {
        if visited > NAME_MAX_VISITED || hits.len() > NAME_MAX_HITS {
            break;
        }
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        for e in rd.flatten() {
            visited += 1;
            let name = e.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') || walk_excluded(&name) {
                continue;
            }
            let path = e.path();
            let is_dir = if opts.follow_symlinks {
                path.is_dir()
            } else {
                e.file_type().is_ok_and(|t| t.is_dir())
            };
            if is_dir {
                stack.push(path);
            } else if let Some(score) = subsequence_score(&name.to_lowercase(), &q) {
                if let Ok(rel) = path.strip_prefix(root) {
                    hits.push((score, rel.to_string_lossy().into_owned()));
                }
            }
        }
    }
    hits.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.len().cmp(&b.1.len())));
    hits.truncate(NAME_CAP);
    hits.into_iter().map(|(_, p)| p).collect()
}

/// How well `needle` matches `hay` as a subsequence, None if it doesn't: a
/// contiguous hit scores 1000 minus its offset, a scattered one the number
/// of letters matched. An empty needle matches everything with 0.
fn subsequence_score(hay: &str, needle: &str) -> Option<i64> {
    if needle.is_empty() {
        return Some(0);
    }
    if let Some(pos) = hay.find(needle) {
        return Some(1000 - pos as i64);
    }
    let mut want = needle.chars().peekable();
    let mut hits = 0i64;
    for c in hay.chars() {
        if want.peek() == Some(&c) {
            want.next();
            hits += 1;
            if want.peek().is_none() {
                return Some(hits);
            }
        }
    }
    None
}
