//! The bits of Python's standard library the guard leans on, ported so the Rust guard reads a
//! command and a path exactly as hygiene.py does: `shlex` (the lexer, `split`, `quote`),
//! `posixpath` (`normpath`, `join`, `expanduser`, `realpath`, `abspath`, `dirname`, `basename`),
//! `str.splitlines` and `fnmatch.fnmatchcase`.

use std::path::Path;

// ---------- shlex ----------

#[derive(Clone, Copy, PartialEq, Eq)]
enum State {
    Space,
    Word,
    Punct,
    Quote(char),
    Escape,
    Eof,
}

/// `shlex.shlex(text, posix=posix, punctuation_chars=punct)` with `whitespace_split = True`
/// (`comments`: `#` starts a comment, shlex's default; `shlex.split` turns that off), as a list.
/// Err is shlex's ValueError (an unclosed quote, a trailing escape).
#[allow(clippy::result_unit_err)]
pub fn shlex(text: &str, posix: bool, punct: &str, comments: bool) -> Result<Vec<String>, ()> {
    let mut lx = Lexer {
        chars: text.chars().collect(),
        pos: 0,
        pushback: Vec::new(),
        posix,
        punct,
        comments,
        state: State::Space,
    };
    let mut out = Vec::new();
    while let Some(t) = lx.read_token()? {
        out.push(t);
    }
    Ok(out)
}

/// `shlex.split(s)`: POSIX rules, no comments.
#[allow(clippy::result_unit_err)]
pub fn split(s: &str) -> Result<Vec<String>, ()> {
    shlex(s, true, "", false)
}

struct Lexer<'a> {
    chars: Vec<char>,
    pos: usize,
    pushback: Vec<char>,
    posix: bool,
    punct: &'a str,
    comments: bool,
    state: State,
}

fn is_ws(c: char) -> bool {
    matches!(c, ' ' | '\t' | '\r' | '\n')
}

fn is_quote(c: char) -> bool {
    c == '\'' || c == '"'
}

impl Lexer<'_> {
    fn next_char(&mut self) -> Option<char> {
        if let Some(c) = self.pushback.pop() {
            return Some(c);
        }
        let c = self.chars.get(self.pos).copied();
        if c.is_some() {
            self.pos += 1;
        }
        c
    }

    /// `instream.readline()`: the rest of the line, its newline included.
    fn skip_line(&mut self) {
        while let Some(&c) = self.chars.get(self.pos) {
            self.pos += 1;
            if c == '\n' {
                break;
            }
        }
    }

    fn is_punct(&self, c: char) -> bool {
        self.punct.contains(c)
    }

    fn is_comment(&self, c: char) -> bool {
        self.comments && c == '#'
    }

    /// One token; None at the end (posix: an empty unquoted token; else an empty one).
    fn read_token(&mut self) -> Result<Option<String>, ()> {
        let mut quoted = false;
        let mut escapedstate = State::Space;
        let mut token = String::new();
        loop {
            let next = self.next_char();
            match self.state {
                State::Eof => {
                    token.clear();
                    break;
                }
                State::Space => {
                    let Some(c) = next else {
                        self.state = State::Eof;
                        break;
                    };
                    if is_ws(c) {
                        if !token.is_empty() || (self.posix && quoted) {
                            break;
                        }
                    } else if self.is_comment(c) {
                        self.skip_line();
                    } else if self.posix && c == '\\' {
                        escapedstate = State::Word;
                        self.state = State::Escape;
                    } else if self.is_punct(c) {
                        token = c.to_string();
                        self.state = State::Punct;
                    } else if is_quote(c) {
                        if !self.posix {
                            token = c.to_string();
                        }
                        self.state = State::Quote(c);
                    } else {
                        // a wordchar, or anything else under whitespace_split
                        token = c.to_string();
                        self.state = State::Word;
                    }
                }
                State::Quote(q) => {
                    quoted = true;
                    let Some(c) = next else { return Err(()) };
                    if c == q {
                        if !self.posix {
                            token.push(c);
                            self.state = State::Space;
                            break;
                        }
                        self.state = State::Word;
                    } else if self.posix && c == '\\' && q == '"' {
                        escapedstate = self.state;
                        self.state = State::Escape;
                    } else {
                        token.push(c);
                    }
                }
                State::Escape => {
                    let Some(c) = next else { return Err(()) };
                    if let State::Quote(q) = escapedstate {
                        if c != '\\' && c != q {
                            token.push('\\');
                        }
                    }
                    token.push(c);
                    self.state = escapedstate;
                }
                State::Word | State::Punct => {
                    let Some(c) = next else {
                        self.state = State::Eof;
                        break;
                    };
                    if is_ws(c) {
                        self.state = State::Space;
                        if !token.is_empty() || (self.posix && quoted) {
                            break;
                        }
                    } else if self.is_comment(c) {
                        self.skip_line();
                        if self.posix {
                            self.state = State::Space;
                            if !token.is_empty() || quoted {
                                break;
                            }
                        }
                    } else if self.state == State::Punct {
                        if self.is_punct(c) {
                            token.push(c);
                        } else {
                            if !is_ws(c) {
                                self.pushback.push(c);
                            }
                            self.state = State::Space;
                            break;
                        }
                    } else if self.posix && is_quote(c) {
                        self.state = State::Quote(c);
                    } else if self.posix && c == '\\' {
                        escapedstate = State::Word;
                        self.state = State::Escape;
                    } else if !self.is_punct(c) {
                        token.push(c);
                    } else {
                        self.pushback.push(c);
                        self.state = State::Space;
                        if !token.is_empty() || (self.posix && quoted) {
                            break;
                        }
                    }
                }
            }
        }
        if token.is_empty() && (!self.posix || !quoted) {
            return Ok(None);
        }
        Ok(Some(token))
    }
}

/// `shlex.quote(s)`.
pub fn quote(s: &str) -> String {
    if s.is_empty() {
        return "''".into();
    }
    let safe = |c: char| c.is_ascii_alphanumeric() || "_@%+=:,./-".contains(c);
    if s.chars().all(safe) {
        return s.into();
    }
    format!("'{}'", s.replace('\'', "'\"'\"'"))
}

// ---------- str ----------

/// `str.splitlines()`: lines without their ends; \r\n is one end.
pub fn splitlines(text: &str) -> Vec<&str> {
    let is_end = |c: char| {
        matches!(
            c,
            '\n' | '\r' | '\x0b' | '\x0c' | '\x1c' | '\x1d' | '\x1e' | '\u{85}' | '\u{2028}' | '\u{2029}'
        )
    };
    let mut out = Vec::new();
    let mut start = 0;
    let mut it = text.char_indices().peekable();
    while let Some((i, c)) = it.next() {
        if is_end(c) {
            out.push(&text[start..i]);
            let mut end = i + c.len_utf8();
            if c == '\r' {
                if let Some(&(j, '\n')) = it.peek() {
                    it.next();
                    end = j + 1;
                }
            }
            start = end;
        }
    }
    if start < text.len() {
        out.push(&text[start..]);
    }
    out
}

/// `s.isdigit()` for the ASCII digits a shell's fd numbers are made of.
pub fn isdigit(s: &str) -> bool {
    !s.is_empty() && s.chars().all(|c| c.is_ascii_digit())
}

/// `s.strip()`, `lstrip()`: Python's whitespace.
pub fn is_space(c: char) -> bool {
    c.is_whitespace() || matches!(c, '\x1c'..='\x1f')
}

// ---------- posixpath ----------

/// `os.path.join(a, b)`.
pub fn join(a: &str, b: &str) -> String {
    if b.starts_with('/') {
        b.to_string()
    } else if a.is_empty() || a.ends_with('/') {
        format!("{a}{b}")
    } else {
        format!("{a}/{b}")
    }
}

/// `os.path.normpath(p)`.
pub fn normpath(p: &str) -> String {
    if p.is_empty() {
        return ".".into();
    }
    let initial = if p.starts_with("//") && !p.starts_with("///") {
        2
    } else if p.starts_with('/') {
        1
    } else {
        0
    };
    let mut parts: Vec<&str> = Vec::new();
    for c in p.split('/') {
        if c.is_empty() || c == "." {
            continue;
        }
        if c != ".." || (initial == 0 && parts.is_empty()) || parts.last() == Some(&"..") {
            parts.push(c);
        } else if !parts.is_empty() {
            parts.pop();
        }
    }
    let s = "/".repeat(initial) + &parts.join("/");
    if s.is_empty() {
        ".".into()
    } else {
        s
    }
}

/// `os.path.basename(p)`.
pub fn basename(p: &str) -> &str {
    p.rsplit('/').next().unwrap_or(p)
}

/// `os.path.dirname(p)`.
pub fn dirname(p: &str) -> String {
    let i = p.rfind('/').map_or(0, |i| i + 1);
    let head = &p[..i];
    if !head.is_empty() && head.chars().any(|c| c != '/') {
        head.trim_end_matches('/').to_string()
    } else {
        head.to_string()
    }
}

/// `str(Path(p).parent)` for an absolute, normalized path.
pub fn parent(p: &str) -> String {
    match p.rfind('/') {
        Some(0) | None => "/".into(),
        Some(i) => p[..i].to_string(),
    }
}

pub fn cwd() -> String {
    std::env::current_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| "/".into())
}

/// `os.path.abspath(p)`.
pub fn abspath(p: &str) -> String {
    if p.starts_with('/') {
        normpath(p)
    } else {
        normpath(&join(&cwd(), p))
    }
}

/// The user's home as `os.path.expanduser("~")` finds it: $HOME, else the passwd entry.
pub fn home() -> Option<String> {
    if let Some(h) = std::env::var_os("HOME") {
        return Some(h.to_string_lossy().into_owned());
    }
    // SAFETY: getpwuid returns a pointer into static storage (or null); read at once.
    unsafe {
        let pw = libc::getpwuid(libc::getuid());
        passwd_dir(pw)
    }
}

unsafe fn passwd_dir(pw: *mut libc::passwd) -> Option<String> {
    if pw.is_null() || (*pw).pw_dir.is_null() {
        return None;
    }
    Some(std::ffi::CStr::from_ptr((*pw).pw_dir).to_string_lossy().into_owned())
}

/// `os.path.expanduser(p)`.
pub fn expanduser(p: &str) -> String {
    if !p.starts_with('~') {
        return p.to_string();
    }
    let i = p[1..].find('/').map_or(p.len(), |i| i + 1);
    let home = if i == 1 {
        home()
    } else {
        let Ok(name) = std::ffi::CString::new(&p[1..i]) else {
            return p.to_string();
        };
        // SAFETY: as in home().
        unsafe { passwd_dir(libc::getpwnam(name.as_ptr())) }
    };
    let Some(home) = home else {
        return p.to_string();
    };
    let s = format!("{}{}", home.trim_end_matches('/'), &p[i..]);
    if s.is_empty() {
        "/".into()
    } else {
        s
    }
}

/// `os.path.realpath(p)` (strict=False): symlinks resolved as far as the path exists, the rest
/// kept as written; `..` after a symlink applies to its target.
pub fn realpath(filename: &str) -> String {
    use std::collections::HashMap;
    use std::os::unix::ffi::OsStrExt;
    enum Part {
        Name(String),
        Resolved(String),
    }
    let mut rest: Vec<Part> = filename
        .trim_end_matches('/')
        .split('/')
        .rev()
        .map(|s| Part::Name(s.to_string()))
        .collect();
    let mut part_count = rest.len();
    let mut path = if filename.starts_with('/') { "/".to_string() } else { cwd() };
    let mut seen: HashMap<String, Option<String>> = HashMap::new();
    while part_count > 0 {
        let name = match rest.pop() {
            Some(Part::Name(n)) => n,
            Some(Part::Resolved(link)) => {
                seen.insert(link, Some(path.clone()));
                continue;
            }
            None => break,
        };
        part_count -= 1;
        if name.is_empty() || name == "." {
            continue;
        }
        if name == ".." {
            path = match path.rfind('/') {
                Some(0) | None => "/".into(),
                Some(i) => path[..i].to_string(),
            };
            continue;
        }
        let newpath = if path == "/" { format!("/{name}") } else { format!("{path}/{name}") };
        let is_link = std::fs::symlink_metadata(&newpath)
            .map(|m| m.file_type().is_symlink())
            .unwrap_or(false);
        if !is_link {
            path = newpath;
            continue;
        }
        if let Some(done) = seen.get(&newpath) {
            match done {
                Some(p) => path = p.clone(),
                None => path = newpath, // a loop
            }
            continue;
        }
        let Ok(target) = std::fs::read_link(&newpath) else {
            path = newpath;
            continue;
        };
        let target = String::from_utf8_lossy(target.as_os_str().as_bytes()).into_owned();
        if target.starts_with('/') {
            path = "/".into();
        }
        seen.insert(newpath.clone(), None);
        rest.push(Part::Resolved(newpath));
        let parts: Vec<&str> = target.split('/').collect();
        part_count += parts.len();
        rest.extend(parts.into_iter().rev().map(|s| Part::Name(s.to_string())));
    }
    path
}

pub fn isdir(p: &str) -> bool {
    !p.is_empty() && Path::new(p).is_dir()
}

pub fn isfile(p: &str) -> bool {
    !p.is_empty() && Path::new(p).is_file()
}

pub fn exists(p: &str) -> bool {
    !p.is_empty() && Path::new(p).exists()
}

/// `os.path.samefile(a, b)`.
pub fn samefile(a: &str, b: &str) -> bool {
    use std::os::unix::fs::MetadataExt;
    match (std::fs::metadata(a), std::fs::metadata(b)) {
        (Ok(x), Ok(y)) => x.dev() == y.dev() && x.ino() == y.ino(),
        _ => false,
    }
}

// ---------- fnmatch ----------

/// `fnmatch.fnmatchcase(name, pat)`: `*`, `?`, `[seq]`, `[!seq]`.
pub fn fnmatchcase(name: &str, pat: &str) -> bool {
    let n: Vec<char> = name.chars().collect();
    let p: Vec<char> = pat.chars().collect();
    glob_at(&n, &p)
}

fn glob_at(n: &[char], p: &[char]) -> bool {
    let Some(&c) = p.first() else { return n.is_empty() };
    match c {
        '*' => (0..=n.len()).any(|i| glob_at(&n[i..], &p[1..])),
        '?' => !n.is_empty() && glob_at(&n[1..], &p[1..]),
        '[' => match class(&p[1..]) {
            Some((set, neg, used)) => {
                let Some(&x) = n.first() else { return false };
                let hit = set.iter().any(|&(lo, hi)| lo <= x && x <= hi);
                hit != neg && glob_at(&n[1..], &p[1 + used..])
            }
            None => n.first() == Some(&'[') && glob_at(&n[1..], &p[1..]),
        },
        _ => n.first() == Some(&c) && glob_at(&n[1..], &p[1..]),
    }
}

/// A `[...]` class after its `[`: (ranges, negated, chars consumed incl. `]`), None when unclosed.
#[allow(clippy::type_complexity)]
fn class(p: &[char]) -> Option<(Vec<(char, char)>, bool, usize)> {
    let mut i = 0;
    let neg = p.first() == Some(&'!');
    if neg {
        i += 1;
    }
    if p.get(i) == Some(&']') {
        i += 1;
    }
    while i < p.len() && p[i] != ']' {
        i += 1;
    }
    if i >= p.len() {
        return None;
    }
    let body = &p[usize::from(neg)..i];
    let mut set = Vec::new();
    let mut j = 0;
    while j < body.len() {
        if j + 2 < body.len() && body[j + 1] == '-' {
            if body[j] <= body[j + 2] {
                set.push((body[j], body[j + 2]));
            }
            j += 3;
        } else {
            set.push((body[j], body[j]));
            j += 1;
        }
    }
    Some((set, neg, i + 1))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lex(s: &str, posix: bool, punct: &str) -> Vec<String> {
        shlex(s, posix, punct, true).unwrap()
    }

    #[test]
    fn shlex_matches_python() {
        // Expected values from Python 3: shlex.shlex(s, posix=..., punctuation_chars=...), whitespace_split.
        let p = ";&|()";
        assert_eq!(lex("cd sub && FOO=1 cargo test", true, p), ["cd", "sub", "&&", "FOO=1", "cargo", "test"]);
        assert_eq!(lex("a;b||c", true, p), ["a", ";", "b", "||", "c"]);
        assert_eq!(lex("echo 'a b' \"c d\"", true, p), ["echo", "a b", "c d"]);
        assert_eq!(lex("echo x#y # z", true, p), ["echo", "x"]);
        assert_eq!(lex("echo a\\ b \"q\\\"x\\n\"", true, p), ["echo", "a b", "q\"x\\n"]);
        assert_eq!(lex("echo ''", true, p), ["echo", ""]);
        let q = ";&|()<>";
        assert_eq!(lex("ls 2>&1 | head", false, q), ["ls", "2", ">&", "1", "|", "head"]);
        assert_eq!(lex("echo '>' x>'y z'", false, q), ["echo", "'>'", "x", ">", "'y z'"]);
        assert_eq!(lex("a'b c'", false, q), ["a'b", "c'"]);
        assert_eq!(lex("'a'b", false, q), ["'a'", "b"]);
        assert!(shlex("echo 'open", true, p, true).is_err());
        assert!(shlex("echo \\", true, p, true).is_err());
        assert_eq!(split("'a'\"b\"c").unwrap(), ["abc"]);
        assert_eq!(split("a#b").unwrap(), ["a#b"]);
    }

    #[test]
    fn quote_matches_python() {
        assert_eq!(quote(""), "''");
        assert_eq!(quote("make-1.2/x"), "make-1.2/x");
        assert_eq!(quote("a b"), "'a b'");
        assert_eq!(quote("it's"), "'it'\"'\"'s'");
    }

    #[test]
    fn paths_match_python() {
        assert_eq!(normpath("/a//b/./c/../d/"), "/a/b/d");
        assert_eq!(normpath("//a"), "//a");
        assert_eq!(normpath("///a/.."), "/");
        assert_eq!(normpath("../x/../.."), "../..");
        assert_eq!(normpath(""), ".");
        assert_eq!(join("/a", "b"), "/a/b");
        assert_eq!(join("/a/", "/b"), "/b");
        assert_eq!(dirname("/a/b/"), "/a/b");
        assert_eq!(dirname("/a"), "/");
        assert_eq!(dirname("a"), "");
        assert_eq!(basename("/a/b"), "b");
        assert_eq!(realpath("/nonexistent-kit-x/y/../z"), "/nonexistent-kit-x/z");
    }

    #[test]
    fn splitlines_matches_python() {
        assert_eq!(splitlines("a\nb\r\nc\rd\n"), ["a", "b", "c", "d"]);
        assert_eq!(splitlines("a\n\nb"), ["a", "", "b"]);
        assert!(splitlines("").is_empty());
    }

    #[test]
    fn fnmatch_matches_python() {
        assert!(fnmatchcase("main", "ma*"));
        assert!(fnmatchcase("main", "m?in"));
        assert!(fnmatchcase("main", "[lm]ain"));
        assert!(!fnmatchcase("main", "[!m]ain"));
        assert!(fnmatchcase("[x", "[x"));
        assert!(!fnmatchcase("Main", "main"));
    }
}
