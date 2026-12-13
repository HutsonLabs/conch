//! JSON exactly as Python's `json.dumps` writes it, keys in insertion order.
//!
//! kit's JSON output is parsed by tests and by term.hut, and compared by people: the same bytes
//! as the Python kit, so `", "` and `": "` separators, `ensure_ascii` escapes (`\\u00e9`, surrogate
//! pairs above the BMP), `indent=N` layout, and `sort_keys` when the Python passes it.
//!
//! Build values with [`Py`] and the [`obj!`](crate::pyobj) macro; parse with serde_json and
//! convert with [`Py::from_json`].

use std::fmt::Write;

/// A JSON value with ordered object keys.
#[derive(Debug, Clone, PartialEq)]
pub enum Py {
    Null,
    Bool(bool),
    Int(i64),
    Float(f64),
    Str(String),
    List(Vec<Py>),
    Obj(Vec<(String, Py)>),
}

/// `{"k": v, ...}` as a [`Py::Obj`], keys in the order written: `pyobj! { "a" => 1, "b" => "x" }`.
#[macro_export]
macro_rules! pyobj {
    ($($k:expr => $v:expr),* $(,)?) => {
        $crate::core::pyjson::Py::Obj(vec![$(($k.to_string(), $crate::core::pyjson::Py::from($v))),*])
    };
}

impl From<bool> for Py {
    fn from(b: bool) -> Py {
        Py::Bool(b)
    }
}
impl From<i64> for Py {
    fn from(n: i64) -> Py {
        Py::Int(n)
    }
}
impl From<i32> for Py {
    fn from(n: i32) -> Py {
        Py::Int(n as i64)
    }
}
impl From<usize> for Py {
    fn from(n: usize) -> Py {
        Py::Int(n as i64)
    }
}
impl From<u64> for Py {
    fn from(n: u64) -> Py {
        Py::Int(n as i64)
    }
}
impl From<f64> for Py {
    fn from(n: f64) -> Py {
        Py::Float(n)
    }
}
impl From<&str> for Py {
    fn from(s: &str) -> Py {
        Py::Str(s.to_string())
    }
}
impl From<String> for Py {
    fn from(s: String) -> Py {
        Py::Str(s)
    }
}
impl From<&String> for Py {
    fn from(s: &String) -> Py {
        Py::Str(s.clone())
    }
}
impl<T: Into<Py>> From<Option<T>> for Py {
    fn from(o: Option<T>) -> Py {
        o.map_or(Py::Null, Into::into)
    }
}
impl<T: Into<Py>> From<Vec<T>> for Py {
    fn from(v: Vec<T>) -> Py {
        Py::List(v.into_iter().map(Into::into).collect())
    }
}

impl Py {
    /// A serde_json value, keys in the order serde_json gives them.
    pub fn from_json(v: &serde_json::Value) -> Py {
        use serde_json::Value as V;
        match v {
            V::Null => Py::Null,
            V::Bool(b) => Py::Bool(*b),
            V::Number(n) => n.as_i64().map(Py::Int).unwrap_or_else(|| Py::Float(n.as_f64().unwrap_or(0.0))),
            V::String(s) => Py::Str(s.clone()),
            V::Array(a) => Py::List(a.iter().map(Py::from_json).collect()),
            V::Object(o) => Py::Obj(o.iter().map(|(k, v)| (k.clone(), Py::from_json(v))).collect()),
        }
    }

    /// The value at `key` of an object.
    pub fn get(&self, key: &str) -> Option<&Py> {
        match self {
            Py::Obj(items) => items.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }

    /// Set `key` (replacing it in place, else appending), as `d[key] = v` does.
    pub fn set(&mut self, key: &str, v: impl Into<Py>) {
        if let Py::Obj(items) = self {
            let v = v.into();
            match items.iter_mut().find(|(k, _)| k == key) {
                Some(slot) => slot.1 = v,
                None => items.push((key.to_string(), v)),
            }
        }
    }

    /// The value at `key` of an object, mutably.
    pub fn get_mut(&mut self, key: &str) -> Option<&mut Py> {
        match self {
            Py::Obj(items) => items.iter_mut().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }

    /// `d.pop(key, None)`: removes `key` from an object, returning its value.
    pub fn remove(&mut self, key: &str) -> Option<Py> {
        match self {
            Py::Obj(items) => {
                let i = items.iter().position(|(k, _)| k == key)?;
                Some(items.remove(i).1)
            }
            _ => None,
        }
    }

    /// The string, if this is one.
    pub fn as_str(&self) -> Option<&str> {
        match self {
            Py::Str(s) => Some(s),
            _ => None,
        }
    }

    /// Python truthiness.
    pub fn truthy(&self) -> bool {
        match self {
            Py::Null => false,
            Py::Bool(b) => *b,
            Py::Int(n) => *n != 0,
            Py::Float(f) => *f != 0.0,
            Py::Str(s) => !s.is_empty(),
            Py::List(l) => !l.is_empty(),
            Py::Obj(o) => !o.is_empty(),
        }
    }
}

/// `json.loads(text)`, object keys in document order (a repeated key: the last value, in the
/// first one's place, as Python's dict does). Errors read as Python's for the common cases
/// (`Expecting value: line 1 column 1 (char 0)`).
pub fn loads(text: &str) -> Result<Py, String> {
    let mut p = Parser { s: text.as_bytes(), i: 0, text };
    p.ws();
    let v = p.value()?;
    p.ws();
    if p.i != p.s.len() {
        return p.err("Extra data");
    }
    Ok(v)
}

struct Parser<'a> {
    s: &'a [u8],
    i: usize,
    text: &'a str,
}

impl Parser<'_> {
    fn ws(&mut self) {
        while self.i < self.s.len() && matches!(self.s[self.i], b' ' | b'\t' | b'\n' | b'\r') {
            self.i += 1;
        }
    }
    /// Python's words: `<what>: line L column C (char N)`, N counting characters.
    fn err<T>(&self, what: &str) -> Result<T, String> {
        let before = &self.text[..self.i.min(self.text.len())];
        let line = before.matches('\n').count() + 1;
        let col = before.rsplit('\n').next().map_or(0, |l| l.chars().count()) + 1;
        Err(format!("{what}: line {line} column {col} (char {})", before.chars().count()))
    }
    fn value(&mut self) -> Result<Py, String> {
        match self.s.get(self.i) {
            None => self.err("Expecting value"),
            Some(b'{') => {
                self.i += 1;
                let mut items: Vec<(String, Py)> = Vec::new();
                self.ws();
                if self.s.get(self.i) == Some(&b'}') {
                    self.i += 1;
                    return Ok(Py::Obj(items));
                }
                loop {
                    self.ws();
                    if self.s.get(self.i) != Some(&b'"') {
                        return self.err("Expecting property name enclosed in double quotes");
                    }
                    let k = self.string()?;
                    self.ws();
                    if self.s.get(self.i) != Some(&b':') {
                        return self.err("Expecting ':' delimiter");
                    }
                    self.i += 1;
                    self.ws();
                    let v = self.value()?;
                    match items.iter_mut().find(|(x, _)| *x == k) {
                        Some(slot) => slot.1 = v,
                        None => items.push((k, v)),
                    }
                    self.ws();
                    match self.s.get(self.i) {
                        Some(b',') => self.i += 1,
                        Some(b'}') => {
                            self.i += 1;
                            return Ok(Py::Obj(items));
                        }
                        _ => return self.err("Expecting ',' delimiter"),
                    }
                }
            }
            Some(b'[') => {
                self.i += 1;
                let mut items = Vec::new();
                self.ws();
                if self.s.get(self.i) == Some(&b']') {
                    self.i += 1;
                    return Ok(Py::List(items));
                }
                loop {
                    self.ws();
                    items.push(self.value()?);
                    self.ws();
                    match self.s.get(self.i) {
                        Some(b',') => self.i += 1,
                        Some(b']') => {
                            self.i += 1;
                            return Ok(Py::List(items));
                        }
                        _ => return self.err("Expecting ',' delimiter"),
                    }
                }
            }
            Some(b'"') => Ok(Py::Str(self.string()?)),
            Some(_) => {
                for (word, v) in [("true", Py::Bool(true)), ("false", Py::Bool(false)), ("null", Py::Null)] {
                    if self.s[self.i..].starts_with(word.as_bytes()) {
                        self.i += word.len();
                        return Ok(v);
                    }
                }
                let start = self.i;
                while self.i < self.s.len() && matches!(self.s[self.i], b'-' | b'+' | b'.' | b'e' | b'E' | b'0'..=b'9') {
                    self.i += 1;
                }
                let num = &self.text[start..self.i];
                if num.is_empty() {
                    return self.err("Expecting value");
                }
                if let Ok(n) = num.parse::<i64>() {
                    return Ok(Py::Int(n));
                }
                num.parse::<f64>().map(Py::Float).or_else(|_| self.err("Expecting value"))
            }
        }
    }
    fn string(&mut self) -> Result<String, String> {
        self.i += 1; // the opening quote
        let mut out = String::new();
        loop {
            let Some(&c) = self.s.get(self.i) else { return self.err("Unterminated string") };
            match c {
                b'"' => {
                    self.i += 1;
                    return Ok(out);
                }
                b'\\' => {
                    let Some(&e) = self.s.get(self.i + 1) else { return self.err("Unterminated string") };
                    self.i += 2;
                    match e {
                        b'"' => out.push('"'),
                        b'\\' => out.push('\\'),
                        b'/' => out.push('/'),
                        b'b' => out.push('\u{8}'),
                        b'f' => out.push('\u{c}'),
                        b'n' => out.push('\n'),
                        b'r' => out.push('\r'),
                        b't' => out.push('\t'),
                        b'u' => {
                            let hex = |p: &Parser, at: usize| -> Option<u32> {
                                p.text.get(at..at + 4).and_then(|h| u32::from_str_radix(h, 16).ok())
                            };
                            let Some(hi) = hex(self, self.i) else { return self.err("Invalid \\uXXXX escape") };
                            self.i += 4;
                            let mut cp = hi;
                            if (0xD800..0xDC00).contains(&hi) && self.s.get(self.i) == Some(&b'\\') && self.s.get(self.i + 1) == Some(&b'u') {
                                if let Some(lo) = hex(self, self.i + 2).filter(|lo| (0xDC00..0xE000).contains(lo)) {
                                    cp = 0x10000 + ((hi - 0xD800) << 10) + (lo - 0xDC00);
                                    self.i += 6;
                                }
                            }
                            out.push(char::from_u32(cp).unwrap_or('\u{fffd}'));
                        }
                        _ => return self.err("Invalid \\escape"),
                    }
                }
                _ => {
                    // Copy one UTF-8 character.
                    let rest = &self.text[self.i..];
                    let ch = rest.chars().next().unwrap_or('\u{fffd}');
                    if (ch as u32) < 0x20 {
                        return self.err("Invalid control character");
                    }
                    out.push(ch);
                    self.i += ch.len_utf8();
                }
            }
        }
    }
}

/// Python's `repr()` of the value (`{'kind': 'x', 'n': 1, 'ok': True, 'v': None}`).
pub fn repr(v: &Py) -> String {
    match v {
        Py::Null => "None".into(),
        Py::Bool(b) => if *b { "True" } else { "False" }.into(),
        Py::Int(n) => n.to_string(),
        Py::Float(f) => float(*f),
        Py::Str(s) => crate::core::pyrepr(s),
        Py::List(items) => format!("[{}]", items.iter().map(repr).collect::<Vec<_>>().join(", ")),
        Py::Obj(items) => format!(
            "{{{}}}",
            items.iter().map(|(k, v)| format!("{}: {}", crate::core::pyrepr(k), repr(v))).collect::<Vec<_>>().join(", ")
        ),
    }
}

/// `json.dumps(s, ensure_ascii=False)`: quoted, only `"`, `\` and control characters escaped.
pub fn string_unicode(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// `json.dumps(v)`.
pub fn dumps(v: &Py) -> String {
    dumps_with(v, None, false)
}

/// `json.dumps(v, indent=indent, sort_keys=sort_keys)`.
pub fn dumps_with(v: &Py, indent: Option<usize>, sort_keys: bool) -> String {
    let mut s = String::new();
    write(&mut s, v, indent, sort_keys, 0);
    s
}

/// `json.dumps(s)` for a string: quoted, ensure_ascii escapes.
pub fn string(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            ' '..='~' => out.push(c),
            _ => {
                let mut buf = [0u16; 2];
                for unit in c.encode_utf16(&mut buf) {
                    let _ = write!(out, "\\u{:04x}", unit);
                }
            }
        }
    }
    out.push('"');
    out
}

/// Python's `repr(float)` for the values JSON can hold (`1.0`, `1.5e-07`, `1e+16`).
fn float(f: f64) -> String {
    if f.is_nan() {
        return "NaN".into();
    }
    if f.is_infinite() {
        return if f > 0.0 { "Infinity" } else { "-Infinity" }.into();
    }
    if f == f.trunc() && f.abs() < 1e16 {
        return format!("{f:.1}");
    }
    let s = format!("{f:?}"); // shortest round-trip, like Python's repr
    let abs = f.abs();
    if !(1e-4..1e16).contains(&abs) {
        // Python: 1e-05, 1.5e+16
        let e = format!("{f:e}");
        let (m, x) = e.split_once('e').unwrap_or((&e, "0"));
        let x: i32 = x.parse().unwrap_or(0);
        return format!("{m}e{}{:02}", if x < 0 { '-' } else { '+' }, x.abs());
    }
    s
}

fn write(s: &mut String, v: &Py, indent: Option<usize>, sort: bool, level: usize) {
    match v {
        Py::Null => s.push_str("null"),
        Py::Bool(b) => s.push_str(if *b { "true" } else { "false" }),
        Py::Int(n) => {
            let _ = write!(s, "{n}");
        }
        Py::Float(f) => s.push_str(&float(*f)),
        Py::Str(t) => s.push_str(&string(t)),
        Py::List(items) => {
            if items.is_empty() {
                s.push_str("[]");
                return;
            }
            s.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    s.push(',');
                    if indent.is_none() {
                        s.push(' ');
                    }
                }
                newline(s, indent, level + 1);
                write(s, item, indent, sort, level + 1);
            }
            newline(s, indent, level);
            s.push(']');
        }
        Py::Obj(items) => {
            if items.is_empty() {
                s.push_str("{}");
                return;
            }
            let mut order: Vec<&(String, Py)> = items.iter().collect();
            if sort {
                order.sort_by(|a, b| a.0.cmp(&b.0));
            }
            s.push('{');
            for (i, (k, val)) in order.into_iter().enumerate() {
                if i > 0 {
                    s.push(',');
                    if indent.is_none() {
                        s.push(' ');
                    }
                }
                newline(s, indent, level + 1);
                s.push_str(&string(k));
                s.push_str(": ");
                write(s, val, indent, sort, level + 1);
            }
            newline(s, indent, level);
            s.push('}');
        }
    }
}

fn newline(s: &mut String, indent: Option<usize>, level: usize) {
    if let Some(n) = indent {
        s.push('\n');
        s.push_str(&" ".repeat(n * level));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_python_compact() {
        let v = crate::pyobj! { "b" => 1, "a" => vec!["x", "\u{e9}"], "n" => Py::Null, "t" => true, "e" => Py::Obj(vec![]) };
        // python3 -c 'import json; print(json.dumps({"b": 1, "a": ["x", "\u{e9}"], "n": None, "t": True, "e": {}}))'
        let e = format!("{}u00e9", '\\');
        assert_eq!(dumps(&v), format!(r#"{{"b": 1, "a": ["x", "{e}"], "n": null, "t": true, "e": {{}}}}"#));
        assert_eq!(dumps_with(&v, None, true), format!(r#"{{"a": ["x", "{e}"], "b": 1, "e": {{}}, "n": null, "t": true}}"#));
    }

    #[test]
    fn matches_python_indented() {
        let v = crate::pyobj! { "a" => vec![1, 2], "b" => crate::pyobj! { "c" => "d" }, "l" => Vec::<i32>::new() };
        assert_eq!(dumps_with(&v, Some(1), false), "{\n \"a\": [\n  1,\n  2\n ],\n \"b\": {\n  \"c\": \"d\"\n },\n \"l\": []\n}");
    }

    #[test]
    fn escapes_like_ensure_ascii() {
        assert_eq!(string("a\"b\\c\n\t\u{7f}\u{1}/"), r#""a\"b\\c\n\t\u007f\u0001/""#);
        assert_eq!(string("\u{1f600}"), format!("\"{b}ud83d{b}ude00\"", b = '\\'));
        assert_eq!(string("\u{2191}"), format!("\"{b}u2191\"", b = '\\'));
    }

    #[test]
    fn floats_like_repr() {
        assert_eq!(float(1.0), "1.0");
        assert_eq!(float(1.5), "1.5");
        assert_eq!(float(1734567890.123456), "1734567890.123456");
        assert_eq!(float(1e-5), "1e-05");
        assert_eq!(float(1.5e16), "1.5e+16");
    }

    #[test]
    fn loads_keeps_key_order_and_repr_is_pythons() {
        let v = loads(r#"[{"kind": "later", "what": "x", "n": 1, "ok": true, "z": null, "f": 1.5, "s": "a\"b"}]"#).unwrap();
        assert_eq!(repr(&v), r#"[{'kind': 'later', 'what': 'x', 'n': 1, 'ok': True, 'z': None, 'f': 1.5, 's': 'a"b'}]"#);
        assert_eq!(dumps(&v), r#"[{"kind": "later", "what": "x", "n": 1, "ok": true, "z": null, "f": 1.5, "s": "a\"b"}]"#);
        assert_eq!(loads("").unwrap_err(), "Expecting value: line 1 column 1 (char 0)");
        assert_eq!(loads("[1,\n x]").unwrap_err(), "Expecting value: line 2 column 2 (char 5)");
        assert_eq!(loads("{} x").unwrap_err(), "Extra data: line 1 column 4 (char 3)");
        assert_eq!(loads(r#"{"a": 1, "a": 2}"#).unwrap(), Py::Obj(vec![("a".into(), Py::Int(2))]));
        let e = loads("\"\\u00e9\\ud83d\\ude00\"").unwrap();
        assert_eq!(e, Py::Str("\u{e9}\u{1f600}".into()));
        assert_eq!(string_unicode("\u{e9}\"\n"), "\"\u{e9}\\\"\\n\"");
    }
}
