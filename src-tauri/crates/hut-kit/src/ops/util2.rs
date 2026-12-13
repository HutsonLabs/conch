//! Helpers the ported ops modules (secret, sign, brew, hosts, trace,
//! repo-standard, spaces-migrate) share: an ordered JSON value with Python's
//! `json.dumps` and JavaScript's `JSON.stringify` output, a TOML reader that
//! keeps file order (Python's tomllib does), docstrings read from the Python
//! sources, subprocess and path helpers, and UTC/local time.
//!
//! Candidates for `core/` once it lands: Json/Toml (core's .devkit.toml
//! parser should replace `toml`), `run`, `which`, `config_dir`, time.

use std::collections::BTreeSet;
use std::env;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

// ---------------------------------------------------------------- JSON

/// A JSON (or TOML) value whose objects keep insertion order.
#[derive(Debug, Clone, PartialEq)]
pub enum Json {
    Null,
    Bool(bool),
    Int(i64),
    Float(f64),
    Str(String),
    Arr(Vec<Json>),
    Obj(Vec<(String, Json)>),
}

impl Json {
    pub fn obj() -> Json {
        Json::Obj(Vec::new())
    }
    pub fn str(s: impl Into<String>) -> Json {
        Json::Str(s.into())
    }
    pub fn get(&self, key: &str) -> Option<&Json> {
        match self {
            Json::Obj(kv) => kv.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }
    pub fn get_mut(&mut self, key: &str) -> Option<&mut Json> {
        match self {
            Json::Obj(kv) => kv.iter_mut().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }
    /// Sets key (in place if present, else appended).
    pub fn set(&mut self, key: &str, val: Json) {
        if let Json::Obj(kv) = self {
            if let Some(slot) = kv.iter_mut().find(|(k, _)| k == key) {
                slot.1 = val;
            } else {
                kv.push((key.to_string(), val));
            }
        }
    }
    pub fn remove(&mut self, key: &str) -> Option<Json> {
        if let Json::Obj(kv) = self {
            if let Some(i) = kv.iter().position(|(k, _)| k == key) {
                return Some(kv.remove(i).1);
            }
        }
        None
    }
    pub fn as_str(&self) -> Option<&str> {
        match self {
            Json::Str(s) => Some(s),
            _ => None,
        }
    }
    pub fn as_arr(&self) -> Option<&Vec<Json>> {
        match self {
            Json::Arr(a) => Some(a),
            _ => None,
        }
    }
    pub fn as_obj(&self) -> Option<&Vec<(String, Json)>> {
        match self {
            Json::Obj(o) => Some(o),
            _ => None,
        }
    }
    pub fn as_i64(&self) -> Option<i64> {
        match self {
            Json::Int(i) => Some(*i),
            _ => None,
        }
    }
    /// Python truthiness.
    pub fn truthy(&self) -> bool {
        match self {
            Json::Null => false,
            Json::Bool(b) => *b,
            Json::Int(i) => *i != 0,
            Json::Float(f) => *f != 0.0,
            Json::Str(s) => !s.is_empty(),
            Json::Arr(a) => !a.is_empty(),
            Json::Obj(o) => !o.is_empty(),
        }
    }
}

/// Parses JSON text (RFC 8259; integers without a fraction or exponent are Int).
pub fn parse_json(text: &str) -> Result<Json, String> {
    let mut p = JsonParser {
        s: text.as_bytes(),
        i: 0,
    };
    p.ws();
    let v = p.value(0)?;
    p.ws();
    if p.i != p.s.len() {
        return Err(format!("trailing data at {}", p.i));
    }
    Ok(v)
}

struct JsonParser<'a> {
    s: &'a [u8],
    i: usize,
}

impl JsonParser<'_> {
    fn ws(&mut self) {
        while self.i < self.s.len() && matches!(self.s[self.i], b' ' | b'\t' | b'\n' | b'\r') {
            self.i += 1;
        }
    }
    fn err<T>(&self, what: &str) -> Result<T, String> {
        Err(format!("{what} at {}", self.i))
    }
    fn lit(&mut self, word: &str, v: Json) -> Result<Json, String> {
        if self.s[self.i..].starts_with(word.as_bytes()) {
            self.i += word.len();
            Ok(v)
        } else {
            self.err("bad literal")
        }
    }
    fn value(&mut self, depth: usize) -> Result<Json, String> {
        if depth > 512 {
            return self.err("too deep");
        }
        match self.s.get(self.i) {
            None => self.err("unexpected end"),
            Some(b'n') => self.lit("null", Json::Null),
            Some(b't') => self.lit("true", Json::Bool(true)),
            Some(b'f') => self.lit("false", Json::Bool(false)),
            Some(b'"') => Ok(Json::Str(self.string()?)),
            Some(b'[') => {
                self.i += 1;
                let mut out = Vec::new();
                self.ws();
                if self.s.get(self.i) == Some(&b']') {
                    self.i += 1;
                    return Ok(Json::Arr(out));
                }
                loop {
                    self.ws();
                    out.push(self.value(depth + 1)?);
                    self.ws();
                    match self.s.get(self.i) {
                        Some(b',') => self.i += 1,
                        Some(b']') => {
                            self.i += 1;
                            return Ok(Json::Arr(out));
                        }
                        _ => return self.err("expected , or ]"),
                    }
                }
            }
            Some(b'{') => {
                self.i += 1;
                let mut out: Vec<(String, Json)> = Vec::new();
                self.ws();
                if self.s.get(self.i) == Some(&b'}') {
                    self.i += 1;
                    return Ok(Json::Obj(out));
                }
                loop {
                    self.ws();
                    if self.s.get(self.i) != Some(&b'"') {
                        return self.err("expected key");
                    }
                    let k = self.string()?;
                    self.ws();
                    if self.s.get(self.i) != Some(&b':') {
                        return self.err("expected :");
                    }
                    self.i += 1;
                    self.ws();
                    let v = self.value(depth + 1)?;
                    // A repeated key: the last one wins (as in Python and JS), in the first's place.
                    if let Some(slot) = out.iter_mut().find(|(kk, _)| *kk == k) {
                        slot.1 = v;
                    } else {
                        out.push((k, v));
                    }
                    self.ws();
                    match self.s.get(self.i) {
                        Some(b',') => self.i += 1,
                        Some(b'}') => {
                            self.i += 1;
                            return Ok(Json::Obj(out));
                        }
                        _ => return self.err("expected , or }"),
                    }
                }
            }
            Some(c) if *c == b'-' || c.is_ascii_digit() => {
                let start = self.i;
                if self.s[self.i] == b'-' {
                    self.i += 1;
                }
                let mut float = false;
                while self.i < self.s.len() {
                    match self.s[self.i] {
                        b'0'..=b'9' => {}
                        b'.' | b'e' | b'E' | b'+' | b'-' => float = true,
                        _ => break,
                    }
                    self.i += 1;
                }
                let t = std::str::from_utf8(&self.s[start..self.i]).unwrap_or("");
                if !float {
                    if let Ok(n) = t.parse::<i64>() {
                        return Ok(Json::Int(n));
                    }
                }
                t.parse::<f64>()
                    .map(Json::Float)
                    .or_else(|_| self.err("bad number"))
            }
            _ => self.err("unexpected character"),
        }
    }
    fn hex4(&mut self) -> Result<u32, String> {
        let h = self.s.get(self.i..self.i + 4).ok_or("short \\u escape")?;
        let h = std::str::from_utf8(h).map_err(|e| e.to_string())?;
        self.i += 4;
        u32::from_str_radix(h, 16).map_err(|_| "bad \\u escape".to_string())
    }
    fn string(&mut self) -> Result<String, String> {
        self.i += 1; // the opening quote
        let mut out: Vec<u8> = Vec::new();
        loop {
            let Some(&c) = self.s.get(self.i) else {
                return self.err("unterminated string");
            };
            self.i += 1;
            match c {
                b'"' => break,
                b'\\' => {
                    let Some(&e) = self.s.get(self.i) else {
                        return self.err("bad escape");
                    };
                    self.i += 1;
                    let ch = match e {
                        b'"' => '"',
                        b'\\' => '\\',
                        b'/' => '/',
                        b'b' => '\u{8}',
                        b'f' => '\u{c}',
                        b'n' => '\n',
                        b'r' => '\r',
                        b't' => '\t',
                        b'u' => {
                            let mut u = self.hex4()?;
                            if (0xD800..0xDC00).contains(&u)
                                && self.s.get(self.i..self.i + 2) == Some(b"\\u")
                            {
                                let save = self.i;
                                self.i += 2;
                                let lo = self.hex4()?;
                                if (0xDC00..0xE000).contains(&lo) {
                                    u = 0x10000 + ((u - 0xD800) << 10) + (lo - 0xDC00);
                                } else {
                                    self.i = save;
                                }
                            }
                            char::from_u32(u).unwrap_or('\u{FFFD}')
                        }
                        _ => return self.err("bad escape"),
                    };
                    let mut buf = [0u8; 4];
                    out.extend_from_slice(ch.encode_utf8(&mut buf).as_bytes());
                }
                _ => out.push(c),
            }
        }
        String::from_utf8(out).map_err(|e| e.to_string())
    }
}

/// Python's `repr(float)` (what json.dumps writes): shortest round-trip digits,
/// `1.0` for integral values, exponent form outside 1e-4..1e16.
fn py_float(f: f64) -> String {
    if f.is_nan() {
        return "NaN".into();
    }
    if f.is_infinite() {
        return if f > 0.0 { "Infinity" } else { "-Infinity" }.into();
    }
    let a = f.abs();
    if a != 0.0 && !(1e-4..1e16).contains(&a) {
        let s = format!("{f:e}"); // 1e16, 1.5e-5
        let (m, e) = s.split_once('e').unwrap();
        let e: i32 = e.parse().unwrap();
        return format!("{m}e{}{:02}", if e < 0 { '-' } else { '+' }, e.abs());
    }
    let s = format!("{f}");
    if s.contains('.') {
        s
    } else {
        format!("{s}.0")
    }
}

/// JavaScript's Number#toString for a finite double.
pub fn js_number(f: f64) -> String {
    if !f.is_finite() {
        return "null".into(); // what JSON.stringify writes
    }
    if f == 0.0 {
        return "0".into();
    }
    let a = f.abs();
    if (1e-7..1e21).contains(&a) {
        return format!("{f}");
    }
    let s = format!("{f:e}");
    let (m, e) = s.split_once('e').unwrap();
    let e: i32 = e.parse().unwrap();
    format!("{m}e{}{}", if e < 0 { '-' } else { '+' }, e.abs())
}

fn quote_into(out: &mut String, s: &str, ascii: bool) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c if ascii && (c as u32) > 0x7e => {
                let mut buf = [0u16; 2];
                for u in c.encode_utf16(&mut buf) {
                    out.push_str(&format!("\\u{u:04x}"));
                }
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

#[derive(Clone, Copy)]
enum Style {
    Python,
    Js,
}

fn write_json(out: &mut String, v: &Json, indent: Option<usize>, level: usize, style: Style) {
    let py = matches!(style, Style::Python);
    let nl = |out: &mut String, level: usize| {
        if let Some(n) = indent {
            out.push('\n');
            out.push_str(&" ".repeat(n * level));
        }
    };
    let (item_sep, key_sep) = match (style, indent) {
        (Style::Python, None) => (", ", ": "),
        (Style::Python, Some(_)) => (",", ": "),
        (Style::Js, None) => (",", ":"),
        (Style::Js, Some(_)) => (",", ": "),
    };
    match v {
        Json::Null => out.push_str("null"),
        Json::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Json::Int(i) => out.push_str(&i.to_string()),
        Json::Float(f) => out.push_str(&if py { py_float(*f) } else { js_number(*f) }),
        Json::Str(s) => quote_into(out, s, py),
        Json::Arr(a) => {
            if a.is_empty() {
                out.push_str("[]");
                return;
            }
            out.push('[');
            for (i, x) in a.iter().enumerate() {
                if i > 0 {
                    out.push_str(item_sep);
                }
                nl(out, level + 1);
                write_json(out, x, indent, level + 1, style);
            }
            nl(out, level);
            out.push(']');
        }
        Json::Obj(o) => {
            if o.is_empty() {
                out.push_str("{}");
                return;
            }
            out.push('{');
            for (i, (k, x)) in o.iter().enumerate() {
                if i > 0 {
                    out.push_str(item_sep);
                }
                nl(out, level + 1);
                quote_into(out, k, py);
                out.push_str(key_sep);
                write_json(out, x, indent, level + 1, style);
            }
            nl(out, level);
            out.push('}');
        }
    }
}

/// Python's `json.dumps(v)` / `json.dumps(v, indent=n)` (ensure_ascii, default separators).
pub fn py_dumps(v: &Json, indent: Option<usize>) -> String {
    let mut s = String::new();
    write_json(&mut s, v, indent, 0, Style::Python);
    s
}

/// JavaScript's `JSON.stringify(v)` / `JSON.stringify(v, null, n)`.
pub fn js_stringify(v: &Json, indent: Option<usize>) -> String {
    let mut s = String::new();
    write_json(&mut s, v, indent, 0, Style::Js);
    s
}

// ---------------------------------------------------------------- TOML

/// Parses TOML into a Json object, keeping key order (tomllib's dicts do).
/// Datetimes come back as strings. Covers what kit's config files use:
/// tables, arrays of tables, dotted and quoted keys, every string form,
/// integers (with _ and 0x/0o/0b), floats, booleans, arrays, inline tables.
pub fn parse_toml(text: &str) -> Result<Json, String> {
    let mut p = TomlParser {
        s: text.as_bytes(),
        i: 0,
        line: 1,
    };
    let mut root = Json::obj();
    let mut path: Vec<String> = Vec::new();
    let mut defined: BTreeSet<Vec<String>> = BTreeSet::new();
    loop {
        p.ws_comments_newlines();
        if p.i >= p.s.len() {
            break;
        }
        if p.peek() == Some(b'[') {
            let array = p.s.get(p.i + 1) == Some(&b'[');
            p.i += if array { 2 } else { 1 };
            p.ws();
            let key = p.key()?;
            p.ws();
            if array {
                p.expect(b']')?;
                p.expect(b']')?;
            } else {
                p.expect(b']')?;
            }
            p.end_of_line()?;
            if array {
                let parent = table_at(&mut root, &key[..key.len() - 1], p.line)?;
                let last = key.last().unwrap();
                match parent.get_mut(last) {
                    Some(Json::Arr(a)) => a.push(Json::obj()),
                    Some(_) => return Err(format!("{last} is not an array of tables (line {})", p.line)),
                    None => parent.set(last, Json::Arr(vec![Json::obj()])),
                }
            } else {
                if !defined.insert(key.clone()) {
                    return Err(format!("table [{}] defined twice (line {})", key.join("."), p.line));
                }
                table_at(&mut root, &key, p.line)?;
            }
            path = key;
            continue;
        }
        let key = p.key()?;
        p.ws();
        p.expect(b'=')?;
        p.ws();
        let v = p.value()?;
        p.end_of_line()?;
        let table = table_at(&mut root, &path, p.line)?;
        let (last, parents) = key.split_last().unwrap();
        let t = table_at(table, parents, p.line)?;
        if t.get(last).is_some() {
            return Err(format!("duplicate key {last} (line {})", p.line));
        }
        t.set(last, v);
    }
    Ok(root)
}

/// The table at path under t, creating tables on the way; for an array of
/// tables, its last element.
fn table_at<'a>(t: &'a mut Json, path: &[String], line: usize) -> Result<&'a mut Json, String> {
    let mut cur = t;
    for k in path {
        if cur.get(k).is_none() {
            cur.set(k, Json::obj());
        }
        let next = cur.get_mut(k).unwrap();
        let is_aot = matches!(next, Json::Arr(a) if matches!(a.last(), Some(Json::Obj(_))));
        if !is_aot && !matches!(next, Json::Obj(_)) {
            return Err(format!("{k} is not a table (line {line})"));
        }
        cur = match next {
            Json::Arr(a) => a.last_mut().unwrap(),
            other => other,
        };
    }
    Ok(cur)
}

struct TomlParser<'a> {
    s: &'a [u8],
    i: usize,
    line: usize,
}

impl TomlParser<'_> {
    fn peek(&self) -> Option<u8> {
        self.s.get(self.i).copied()
    }
    fn err<T>(&self, what: &str) -> Result<T, String> {
        Err(format!("{what} (line {})", self.line))
    }
    fn expect(&mut self, c: u8) -> Result<(), String> {
        if self.peek() == Some(c) {
            self.i += 1;
            Ok(())
        } else {
            self.err(&format!("expected {:?}", c as char))
        }
    }
    fn ws(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t')) {
            self.i += 1;
        }
    }
    fn comment(&mut self) {
        if self.peek() == Some(b'#') {
            while !matches!(self.peek(), None | Some(b'\n')) {
                self.i += 1;
            }
        }
    }
    fn ws_comments_newlines(&mut self) {
        loop {
            self.ws();
            self.comment();
            match self.peek() {
                Some(b'\n') => {
                    self.i += 1;
                    self.line += 1;
                }
                Some(b'\r') if self.s.get(self.i + 1) == Some(&b'\n') => self.i += 1,
                _ => return,
            }
        }
    }
    fn end_of_line(&mut self) -> Result<(), String> {
        self.ws();
        self.comment();
        match self.peek() {
            None => Ok(()),
            Some(b'\n') => Ok(()),
            Some(b'\r') if self.s.get(self.i + 1) == Some(&b'\n') => Ok(()),
            _ => self.err("expected the end of the line"),
        }
    }
    fn key(&mut self) -> Result<Vec<String>, String> {
        let mut out = Vec::new();
        loop {
            self.ws();
            let part = match self.peek() {
                Some(b'"') => self.basic_string()?,
                Some(b'\'') => self.literal_string()?,
                _ => {
                    let start = self.i;
                    while matches!(self.peek(), Some(c) if c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
                    {
                        self.i += 1;
                    }
                    if start == self.i {
                        return self.err("expected a key");
                    }
                    String::from_utf8_lossy(&self.s[start..self.i]).into_owned()
                }
            };
            out.push(part);
            self.ws();
            if self.peek() == Some(b'.') {
                self.i += 1;
                continue;
            }
            return Ok(out);
        }
    }
    fn basic_string(&mut self) -> Result<String, String> {
        let multi = self.s[self.i..].starts_with(b"\"\"\"");
        self.i += if multi { 3 } else { 1 };
        if multi && self.peek() == Some(b'\n') {
            self.i += 1;
            self.line += 1;
        } else if multi && self.s[self.i..].starts_with(b"\r\n") {
            self.i += 2;
            self.line += 1;
        }
        let mut out: Vec<u8> = Vec::new();
        loop {
            let Some(c) = self.peek() else {
                return self.err("unterminated string");
            };
            if multi && self.s[self.i..].starts_with(b"\"\"\"") {
                // Up to two quotes may sit right before the closing three.
                let mut n = 3;
                while self.s.get(self.i + n) == Some(&b'"') && n < 5 {
                    n += 1;
                }
                out.extend(std::iter::repeat_n(b'"', n - 3));
                self.i += n;
                break;
            }
            if !multi && c == b'"' {
                self.i += 1;
                break;
            }
            if !multi && c == b'\n' {
                return self.err("newline in a string");
            }
            self.i += 1;
            if c == b'\n' {
                self.line += 1;
            }
            if c != b'\\' {
                out.push(c);
                continue;
            }
            let Some(e) = self.peek() else {
                return self.err("bad escape");
            };
            self.i += 1;
            let ch = match e {
                b'"' => '"',
                b'\\' => '\\',
                b'b' => '\u{8}',
                b'f' => '\u{c}',
                b'n' => '\n',
                b'r' => '\r',
                b't' => '\t',
                b'e' => '\u{1b}',
                b'u' | b'U' | b'x' => {
                    let n = match e {
                        b'u' => 4,
                        b'U' => 8,
                        _ => 2,
                    };
                    let h = self.s.get(self.i..self.i + n).ok_or("short escape")?;
                    let h = std::str::from_utf8(h).map_err(|e| e.to_string())?;
                    self.i += n;
                    u32::from_str_radix(h, 16)
                        .ok()
                        .and_then(char::from_u32)
                        .ok_or_else(|| format!("bad escape (line {})", self.line))?
                }
                b' ' | b'\t' | b'\n' | b'\r' if multi => {
                    // A line-ending backslash trims the whitespace that follows.
                    self.i -= 1;
                    while matches!(self.peek(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
                        if self.peek() == Some(b'\n') {
                            self.line += 1;
                        }
                        self.i += 1;
                    }
                    continue;
                }
                _ => return self.err("bad escape"),
            };
            let mut buf = [0u8; 4];
            out.extend_from_slice(ch.encode_utf8(&mut buf).as_bytes());
        }
        String::from_utf8(out).map_err(|e| e.to_string())
    }
    fn literal_string(&mut self) -> Result<String, String> {
        let multi = self.s[self.i..].starts_with(b"'''");
        self.i += if multi { 3 } else { 1 };
        if multi && self.peek() == Some(b'\n') {
            self.i += 1;
            self.line += 1;
        }
        let start = self.i;
        loop {
            let Some(c) = self.peek() else {
                return self.err("unterminated string");
            };
            if multi && self.s[self.i..].starts_with(b"'''") {
                let mut n = 3;
                while self.s.get(self.i + n) == Some(&b'\'') && n < 5 {
                    n += 1;
                }
                let end = self.i + n - 3;
                self.i += n;
                return Ok(String::from_utf8_lossy(&self.s[start..end]).into_owned());
            }
            if !multi && c == b'\'' {
                let s = String::from_utf8_lossy(&self.s[start..self.i]).into_owned();
                self.i += 1;
                return Ok(s);
            }
            if !multi && c == b'\n' {
                return self.err("newline in a string");
            }
            if c == b'\n' {
                self.line += 1;
            }
            self.i += 1;
        }
    }
    /// Whitespace, newlines and comments inside an array.
    fn array_ws(&mut self) {
        self.ws_comments_newlines();
    }
    fn value(&mut self) -> Result<Json, String> {
        match self.peek() {
            Some(b'"') => Ok(Json::Str(self.basic_string()?)),
            Some(b'\'') => Ok(Json::Str(self.literal_string()?)),
            Some(b'[') => {
                self.i += 1;
                let mut out = Vec::new();
                loop {
                    self.array_ws();
                    if self.peek() == Some(b']') {
                        self.i += 1;
                        return Ok(Json::Arr(out));
                    }
                    out.push(self.value()?);
                    self.array_ws();
                    match self.peek() {
                        Some(b',') => self.i += 1,
                        Some(b']') => {
                            self.i += 1;
                            return Ok(Json::Arr(out));
                        }
                        _ => return self.err("expected , or ] in an array"),
                    }
                }
            }
            Some(b'{') => {
                self.i += 1;
                let mut t = Json::obj();
                self.ws();
                if self.peek() == Some(b'}') {
                    self.i += 1;
                    return Ok(t);
                }
                loop {
                    self.ws();
                    let key = self.key()?;
                    self.ws();
                    self.expect(b'=')?;
                    self.ws();
                    let v = self.value()?;
                    let (last, parents) = key.split_last().unwrap();
                    let inner = table_at(&mut t, parents, self.line)?;
                    if inner.get(last).is_some() {
                        return self.err("duplicate key in an inline table");
                    }
                    inner.set(last, v);
                    self.ws();
                    match self.peek() {
                        Some(b',') => self.i += 1,
                        Some(b'}') => {
                            self.i += 1;
                            return Ok(t);
                        }
                        _ => return self.err("expected , or } in an inline table"),
                    }
                }
            }
            Some(_) => {
                let start = self.i;
                while matches!(self.peek(), Some(c) if !matches!(c, b',' | b']' | b'}' | b'\n' | b'\r' | b'#'))
                {
                    // A datetime may have one space between date and time.
                    self.i += 1;
                }
                let raw = String::from_utf8_lossy(&self.s[start..self.i]).into_owned();
                let t = raw.trim_end();
                self.i = start + t.len();
                scalar(t).ok_or_else(|| format!("invalid value {t:?} (line {})", self.line))
            }
            None => self.err("expected a value"),
        }
    }
}

fn scalar(t: &str) -> Option<Json> {
    match t {
        "true" => return Some(Json::Bool(true)),
        "false" => return Some(Json::Bool(false)),
        "inf" | "+inf" => return Some(Json::Float(f64::INFINITY)),
        "-inf" => return Some(Json::Float(f64::NEG_INFINITY)),
        "nan" | "+nan" | "-nan" => return Some(Json::Float(f64::NAN)),
        _ => {}
    }
    let b = t.as_bytes();
    // Dates and times: kept as text.
    if b.len() >= 8
        && (b.get(4) == Some(&b'-') && b[..4].iter().all(u8::is_ascii_digit)
            || b.get(2) == Some(&b':') && b[..2].iter().all(u8::is_ascii_digit))
    {
        return Some(Json::Str(t.to_string()));
    }
    let clean: String = t.replace('_', "");
    if t.contains("__") || t.starts_with('_') || t.ends_with('_') {
        return None;
    }
    for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if let Some(rest) = clean.strip_prefix(prefix) {
            return i64::from_str_radix(rest, radix).ok().map(Json::Int);
        }
    }
    let digits = clean.trim_start_matches(['+', '-']);
    if !digits.is_empty() && digits.bytes().all(|c| c.is_ascii_digit()) {
        if digits.len() > 1 && digits.starts_with('0') {
            return None;
        }
        return clean.parse::<i64>().ok().map(Json::Int);
    }
    if digits.bytes().next().is_some_and(|c| c.is_ascii_digit())
        && digits.bytes().all(|c| c.is_ascii_digit() || matches!(c, b'.' | b'e' | b'E' | b'+' | b'-'))
    {
        return clean.parse::<f64>().ok().map(Json::Float);
    }
    None
}

// ---------------------------------------------------------------- docstrings

/// A Python module's docstring as `print(__doc__)` shows it: the text between
/// the first pair of `"""`, with the string escapes a non-raw literal applies.
pub fn docstring(src: &str) -> String {
    let start = src.find("\"\"\"").map_or(0, |i| i + 3);
    let len = src[start..].find("\"\"\"").unwrap_or(0);
    let raw = &src[start..start + len];
    let mut out = String::with_capacity(raw.len());
    let mut it = raw.chars().peekable();
    while let Some(c) = it.next() {
        if c != '\\' {
            out.push(c);
            continue;
        }
        match it.next() {
            Some('\\') => out.push('\\'),
            Some('"') => out.push('"'),
            Some('\'') => out.push('\''),
            Some('n') => out.push('\n'),
            Some('t') => out.push('\t'),
            Some('\n') => {}
            Some(o) => {
                out.push('\\');
                out.push(o);
            }
            None => out.push('\\'),
        }
    }
    out
}

/// The first line of a docstring (argparse's description).
pub fn first_line(doc: &str) -> &str {
    doc.split('\n').next().unwrap_or("")
}

// ---------------------------------------------------------------- output

/// Writes text to stdout as is; a closed pipe is ignored.
pub fn out(text: &str) {
    let mut o = std::io::stdout().lock();
    let _ = o.write_all(text.as_bytes());
    let _ = o.flush();
}

/// Python's `print(text)`.
pub fn println(text: &str) {
    out(&format!("{text}\n"));
}

/// Python's `print(text, file=sys.stderr)`.
pub fn eprintln(text: &str) {
    let mut e = std::io::stderr().lock();
    let _ = e.write_all(format!("{text}\n").as_bytes());
    let _ = e.flush();
}

// ---------------------------------------------------------------- processes and paths

/// What a finished subprocess said.
#[derive(Debug, Clone, Default)]
pub struct Ran {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

impl Ran {
    pub fn ok(&self) -> bool {
        self.code == 0
    }
}

/// Runs argv with stdout and stderr captured (and `input` on stdin, else
/// stdin closed); `subprocess.run(..., capture_output=True, text=True)`.
/// A program that can't start is Err (Python's OSError).
pub fn run(argv: &[&str], input: Option<&str>, envs: &[(&str, &str)]) -> std::io::Result<Ran> {
    let mut cmd = Command::new(argv[0]);
    cmd.args(&argv[1..])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        });
    for (k, v) in envs {
        cmd.env(k, v);
    }
    let mut child = cmd.spawn()?;
    if let Some(text) = input {
        let mut stdin = child.stdin.take().unwrap();
        let text = text.to_string();
        // A writer thread, so a child that fills its output pipes before
        // reading all of stdin can't deadlock us.
        std::thread::spawn(move || {
            let _ = stdin.write_all(text.as_bytes());
        });
    }
    let out = child.wait_with_output()?;
    Ok(Ran {
        code: out.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
    })
}

/// Like `run`, but stdin inherited (Python's subprocess.run without input=).
pub fn run_inherit_stdin(argv: &[&str], envs: &[(&str, &str)]) -> std::io::Result<Ran> {
    let mut cmd = Command::new(argv[0]);
    cmd.args(&argv[1..]).stdout(Stdio::piped()).stderr(Stdio::piped());
    for (k, v) in envs {
        cmd.env(k, v);
    }
    let out = cmd.output()?;
    Ok(Ran {
        code: out.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
    })
}

/// `shutil.which(name)`: an executable file on PATH (or name itself if it has a slash).
pub fn which(name: &str) -> Option<PathBuf> {
    if name.contains('/') {
        let p = PathBuf::from(name);
        return is_executable(&p).then_some(p);
    }
    let path = env::var_os("PATH")?;
    env::split_paths(&path)
        .map(|d| d.join(name))
        .find(|p| is_executable(p))
}

/// `os.access(p, os.X_OK)` for a file (directories don't count, as for which).
pub fn is_executable(p: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

/// `os.access(p, os.X_OK)`.
pub fn access_x(p: &Path) -> bool {
    let Ok(c) = std::ffi::CString::new(p.as_os_str().as_encoded_bytes()) else {
        return false;
    };
    unsafe { libc::access(c.as_ptr(), libc::X_OK) == 0 }
}

/// `Path.home()`: $HOME.
pub fn home() -> PathBuf {
    env::var_os("HOME")
        .filter(|h| !h.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/"))
}

/// `$XDG_CONFIG_HOME` (if set and non-empty), else ~/.config.
pub fn xdg_config() -> PathBuf {
    env::var_os("XDG_CONFIG_HOME")
        .filter(|h| !h.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home().join(".config"))
}

/// `os.path.expanduser`.
pub fn expanduser(p: &str) -> PathBuf {
    if p == "~" {
        return home();
    }
    if let Some(rest) = p.strip_prefix("~/") {
        return home().join(rest);
    }
    PathBuf::from(p)
}

/// `os.path.abspath`: absolute, `.`/`..` folded lexically (no symlinks resolved).
pub fn abspath(p: &Path) -> PathBuf {
    let base = if p.is_absolute() {
        PathBuf::new()
    } else {
        env::current_dir().unwrap_or_else(|_| PathBuf::from("/"))
    };
    normalize(&base.join(p))
}

/// `os.path.normpath` for an absolute path.
pub fn normalize(p: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::from("/");
    for c in p.components() {
        match c {
            Component::RootDir | Component::Prefix(_) | Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(n) => out.push(n),
        }
    }
    out
}

/// `os.path.realpath`: symlinks resolved as far as the path exists.
pub fn realpath(p: &Path) -> PathBuf {
    let p = abspath(p);
    if let Ok(r) = std::fs::canonicalize(&p) {
        return r;
    }
    // Resolve the longest existing prefix, then append the rest.
    let mut tail = Vec::new();
    let mut cur = p.as_path();
    while let Some(parent) = cur.parent() {
        tail.push(cur.file_name().map(|s| s.to_os_string()).unwrap_or_default());
        if let Ok(r) = std::fs::canonicalize(parent) {
            let mut out = r;
            for t in tail.iter().rev() {
                out.push(t);
            }
            return out;
        }
        cur = parent;
    }
    p
}

/// Reads all of stdin as text.
pub fn read_stdin() -> String {
    let mut s = Vec::new();
    let _ = std::io::stdin().read_to_end(&mut s);
    String::from_utf8_lossy(&s).into_owned()
}

/// True when fd 0 is a terminal.
pub fn stdin_isatty() -> bool {
    unsafe { libc::isatty(0) == 1 }
}

/// The kit checkout's `kit/` directory (the Python kit's parent's parent):
/// where the standard templates and trace's files live.
pub fn kit_dir() -> Option<PathBuf> {
    let py = crate::shim::kit_py().ok()?;
    let py = std::fs::canonicalize(&py).unwrap_or(py);
    Some(py.parent()?.parent()?.to_path_buf())
}

/// Replaces this process with argv (`os.execvp`); returns the error if it can't.
pub fn exec(argv: &[String], envs: Option<&[(String, String)]>) -> std::io::Error {
    use std::os::unix::process::CommandExt;
    let mut cmd = Command::new(&argv[0]);
    cmd.args(&argv[1..]);
    if let Some(envs) = envs {
        for (k, v) in envs {
            cmd.env(k, v);
        }
    }
    cmd.exec()
}

/// The strerror text Python shows for an OSError (`e.strerror`).
pub fn strerror(e: &std::io::Error) -> String {
    match e.raw_os_error() {
        Some(n) => unsafe {
            std::ffi::CStr::from_ptr(libc::strerror(n))
                .to_string_lossy()
                .into_owned()
        },
        None => e.to_string(),
    }
}

// ---------------------------------------------------------------- time

/// Milliseconds since the Unix epoch.
pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Days since 1970-01-01 to (y, m, d), proleptic Gregorian.
fn civil(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let mp = (m as i64 + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// JavaScript's `new Date(ms).toISOString()`: `2026-12-13T07:25:38.123Z`.
pub fn iso_ms(ms: i64) -> String {
    let (days, rem) = (ms.div_euclid(86_400_000), ms.rem_euclid(86_400_000));
    let (y, m, d) = civil(days);
    let (h, mi, s, milli) = (rem / 3_600_000, rem / 60_000 % 60, rem / 1000 % 60, rem % 1000);
    format!("{y:04}-{m:02}-{d:02}T{h:02}:{mi:02}:{s:02}.{milli:03}Z")
}

/// JavaScript's `Date.parse` for the ISO forms kit writes and reads
/// (`YYYY-MM-DD`, `YYYY-MM-DDTHH:MM[:SS[.sss]]` with `Z` or `±HH:MM`, or no
/// zone: local time for date-times, UTC for a bare date). None is NaN.
pub fn parse_iso_ms(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    let num = |r: std::ops::Range<usize>| -> Option<i64> {
        let t = s.get(r)?;
        t.bytes().all(|c| c.is_ascii_digit()).then(|| t.parse().ok())?
    };
    let y = num(0..4)?;
    if b.get(4) != Some(&b'-') || b.get(7) != Some(&b'-') {
        return None;
    }
    let (mo, d) = (num(5..7)? as u32, num(8..10)? as u32);
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) {
        return None;
    }
    let day_ms = days_from_civil(y, mo, d) * 86_400_000;
    if b.len() == 10 {
        return Some(day_ms);
    }
    if b.get(10) != Some(&b'T') {
        return None;
    }
    let (h, mi) = (num(11..13)?, num(14..16)?);
    if b.get(13) != Some(&b':') {
        return None;
    }
    let mut i = 16;
    let mut sec = 0;
    let mut milli = 0;
    if b.get(i) == Some(&b':') {
        sec = num(i + 1..i + 3)?;
        i += 3;
        if b.get(i) == Some(&b'.') {
            let start = i + 1;
            let mut j = start;
            while b.get(j).is_some_and(u8::is_ascii_digit) {
                j += 1;
            }
            if j == start {
                return None;
            }
            let frac = &s[start..j.min(start + 3)];
            milli = format!("{frac:0<3}").parse().ok()?;
            i = j;
        }
    }
    if h > 24 || mi > 59 || sec > 59 {
        return None;
    }
    let t = day_ms + ((h * 60 + mi) * 60 + sec) * 1000 + milli;
    match &s[i..] {
        "Z" => Some(t),
        "" => Some(t - local_offset_ms(t)),
        z if (z.starts_with('+') || z.starts_with('-')) && z.len() == 6 && &z[3..4] == ":" => {
            let sign = if z.starts_with('-') { -1 } else { 1 };
            let off = (z[1..3].parse::<i64>().ok()? * 60 + z[4..6].parse::<i64>().ok()?) * 60_000;
            Some(t - sign * off)
        }
        _ => None,
    }
}

/// The local zone's UTC offset at ms, in ms.
pub fn local_offset_ms(ms: i64) -> i64 {
    let t = (ms / 1000) as libc::time_t;
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    unsafe {
        libc::localtime_r(&t, &mut tm);
    }
    tm.tm_gmtoff as i64 * 1000
}

/// Local wall-clock `HH:MM:SS` (JavaScript's `toTimeString().slice(0, 8)`).
pub fn local_hms(ms: i64) -> String {
    let local = ms + local_offset_ms(ms);
    let rem = local.rem_euclid(86_400_000) / 1000;
    format!("{:02}:{:02}:{:02}", rem / 3600, rem / 60 % 60, rem % 60)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_round_trip_keeps_order_and_python_format() {
        let v = parse_json(r#"{"b": 1, "a": [1.5, "xé", null, true], "c": {}}"#).unwrap();
        assert_eq!(
            py_dumps(&v, None),
            r#"{"b": 1, "a": [1.5, "x\u00e9", null, true], "c": {}}"#
        );
        assert_eq!(
            py_dumps(&v, Some(2)),
            "{\n  \"b\": 1,\n  \"a\": [\n    1.5,\n    \"x\\u00e9\",\n    null,\n    true\n  ],\n  \"c\": {}\n}"
        );
        assert_eq!(js_stringify(&v, None), r#"{"b":1,"a":[1.5,"xé",null,true],"c":{}}"#);
        assert_eq!(js_stringify(&Json::Arr(vec![]), Some(2)), "[]");
    }

    #[test]
    fn numbers() {
        assert_eq!(py_float(1.0), "1.0");
        assert_eq!(py_float(0.1), "0.1");
        assert_eq!(py_float(1e16), "1e+16");
        assert_eq!(py_float(1.5e-5), "1.5e-05");
        assert_eq!(js_number(1.0), "1");
        assert_eq!(js_number(0.25), "0.25");
        assert_eq!(js_number(1e21), "1e+21");
        assert_eq!(js_number(-3.0), "-3");
    }

    #[test]
    fn toml_subset() {
        let t = parse_toml(
            "# c\n[host.b]\nuser = \"u\" # x\naddrs = [\n 'a',\n \"b\", # c\n]\nport = 2_2\n\n[host.a]\nnote = \"\"\"\nline\\n\"\"\"\nx = { \"/a\" = \"b\", c.d = 1 }\n[[derive]]\nname = \"s\"\n[[derive]]\nname = \"t\"\nok = true\nf = 1.5\n",
        )
        .unwrap();
        let hosts = t.get("host").unwrap().as_obj().unwrap();
        assert_eq!(hosts[0].0, "b");
        assert_eq!(hosts[1].0, "a");
        let b = &hosts[0].1;
        assert_eq!(b.get("port"), Some(&Json::Int(22)));
        assert_eq!(
            b.get("addrs"),
            Some(&Json::Arr(vec![Json::str("a"), Json::str("b")]))
        );
        assert_eq!(hosts[1].1.get("note"), Some(&Json::str("line\n")));
        let x = hosts[1].1.get("x").unwrap();
        assert_eq!(x.get("/a"), Some(&Json::str("b")));
        assert_eq!(x.get("c").unwrap().get("d"), Some(&Json::Int(1)));
        let d = t.get("derive").unwrap().as_arr().unwrap();
        assert_eq!(d.len(), 2);
        assert_eq!(d[1].get("f"), Some(&Json::Float(1.5)));
        assert!(parse_toml("a = \n").is_err());
        assert!(parse_toml("[a]\n[a]\n").is_err());
        assert!(parse_toml("a = 1\na = 2\n").is_err());
    }

    #[test]
    fn docstring_unescapes() {
        let src = "#!x\n\"\"\"a \\\\ b\n  c\"\"\"\nrest";
        assert_eq!(docstring(src), "a \\ b\n  c");
        assert_eq!(first_line("one\ntwo"), "one");
    }

    #[test]
    fn iso_times() {
        assert_eq!(iso_ms(0), "1970-01-01T00:00:00.000Z");
        let t = parse_iso_ms("2026-11-24T10:00:00.000Z").unwrap();
        assert_eq!(iso_ms(t), "2026-11-24T10:00:00.000Z");
        assert_eq!(parse_iso_ms("2020-01-01T00:00:00Z"), Some(1_577_836_800_000));
        assert_eq!(parse_iso_ms("2020-01-01T01:00:00+01:00"), Some(1_577_836_800_000));
        assert_eq!(parse_iso_ms("nope"), None);
        assert_eq!(iso_ms(1_765_610_738_123), "2025-12-13T07:25:38.123Z");
    }
}
