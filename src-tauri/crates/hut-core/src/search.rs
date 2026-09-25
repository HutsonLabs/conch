// search: project-wide content search (⌘⇧F), moved out of src-tauri.
//
// One compiled regex covers all four mode combinations (literal/regex ×
// case × whole-word); a literal query is just an escaped pattern. Ranges are
// UTF-16 code units, what the frontend's slice() and highlight spans index
// by. The walk honors .gitignore (the same matchers the listings use), skips
// hidden names and the walk-excluded trees, and skips binary and non-UTF-8
// files rather than decoding them lossily.
//
// Symlinks: the app's local arm has always followed them, so a symlinked
// directory's hits come back twice. hut-server must not (the conformance
// suite's server modes pin that), so it's an option: the local app passes
// `follow_symlinks: true` to keep its behavior, the server takes the
// default, which skips symlinked files and directories as `grep -r` does.

use std::path::Path;

use serde::Serialize;

use crate::CoreError;

/// Hard cap on returned matches; hitting it sets `capped`.
pub const CAP: usize = 2000;
/// Longest line (bytes) a match carries; longer lines are cut at a char
/// boundary and their ranges clipped.
pub const MAX_LINE: usize = 500;
/// Files bigger than this are skipped, not sampled.
pub const MAX_FILE: u64 = 2 * 1024 * 1024;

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
pub fn compile(_query: &Query) -> Result<regex::Regex, CoreError> {
    todo!("B4.1")
}

/// Match ranges in `line` as UTF-16 offsets (at most 50 per line).
pub fn ranges(_re: &regex::Regex, _line: &str) -> Vec<(usize, usize)> {
    todo!("B4.1")
}

/// The [`Match`] for one line: cut to [`MAX_LINE`], ranges clipped to the cut.
pub fn entry(_rel: &str, _line_number: usize, _line: &str, _re: &regex::Regex) -> Match {
    todo!("B4.1")
}

/// Search the contents of the files under `root`. An empty query returns no
/// matches without touching the disk; a root that can't be read returns no
/// matches.
pub fn content_search(_root: &Path, _query: &Query, _opts: Options) -> Result<Results, CoreError> {
    todo!("B4.1")
}
