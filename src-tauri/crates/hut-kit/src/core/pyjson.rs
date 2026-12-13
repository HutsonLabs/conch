//! JSON exactly as Python's `json.dumps` writes it, keys in insertion order.
//!
//! kit's JSON output is parsed by tests and by term.hut, and compared by people: the same bytes
//! as the Python kit, so `", "` and `": "` separators, `ensure_ascii` escapes (`\\u00e9`, surrogate
//! pairs above the BMP), `indent=N` layout, and `sort_keys` when the Python passes it.
//!
//! Build values with [`Py`] and the [`obj!`](crate::pyobj) macro; parse with [`loads`] (Python's
//! grammar and error words, NaN/Infinity included) or serde_json and [`Py::from_json`]. kit trace's
//! files are JavaScript's: [`js_stringify`] writes `JSON.stringify` output from the same values.
//! TOML files read into a [`Py`] through `core::config::parse_toml`/`load_toml`.

use std::fmt::Write;

/// `None`, for [`Py::at`].
pub static NULL: Py = Py::Null;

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

    /// An empty object.
    pub fn obj() -> Py {
        Py::Obj(Vec::new())
    }

    /// `d.get(key)`, with JSON null and a missing key both `Null`.
    pub fn at(&self, key: &str) -> &Py {
        self.get(key).unwrap_or(&NULL)
    }

    /// Builder form of [`Py::set`].
    pub fn with(mut self, key: &str, value: impl Into<Py>) -> Py {
        self.set(key, value);
        self
    }

    /// The integer (a bool as 0/1, a whole float truncated), if this is a number.
    pub fn int(&self) -> Option<i64> {
        match self {
            Py::Int(i) => Some(*i),
            Py::Bool(b) => Some(*b as i64),
            Py::Float(f) if f.fract() == 0.0 => Some(*f as i64),
            _ => None,
        }
    }

    /// Only an `Int`.
    pub fn as_i64(&self) -> Option<i64> {
        match self {
            Py::Int(i) => Some(*i),
            _ => None,
        }
    }

    /// The number as a float (bools too, as Python's arithmetic has them).
    pub fn float(&self) -> Option<f64> {
        match self {
            Py::Int(i) => Some(*i as f64),
            Py::Float(f) => Some(*f),
            Py::Bool(b) => Some(*b as i64 as f64),
            _ => None,
        }
    }

    /// A list's items; empty for anything else.
    pub fn arr(&self) -> &[Py] {
        match self {
            Py::List(v) => v,
            _ => &[],
        }
    }

    pub fn as_arr(&self) -> Option<&Vec<Py>> {
        match self {
            Py::List(a) => Some(a),
            _ => None,
        }
    }

    pub fn as_obj(&self) -> Option<&Vec<(String, Py)>> {
        match self {
            Py::Obj(o) => Some(o),
            _ => None,
        }
    }

    pub fn is_null(&self) -> bool {
        matches!(self, Py::Null)
    }

    /// `str(x)` (what an f-string prints): containers as JSON.
    pub fn py_str(&self) -> String {
        match self {
            Py::Null => "None".into(),
            Py::Bool(true) => "True".into(),
            Py::Bool(false) => "False".into(),
            Py::Int(i) => i.to_string(),
            Py::Float(f) => float_repr(*f),
            Py::Str(s) => s.clone(),
            other => dumps_indent(other, None, false),
        }
    }

    /// `x or None` for strings: the string if non-empty.
    pub fn nonempty_str(&self) -> Option<&str> {
        self.as_str().filter(|s| !s.is_empty())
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
/// first one's place, as Python's dict does). Errors read as Python's
/// (`Expecting value: line 1 column 1 (char 0)`); NaN, Infinity and -Infinity are read, as
/// Python reads them.
pub fn loads(text: &str) -> Result<Py, String> {
    let mut p = Parser { s: text.as_bytes(), i: 0, text };
    p.ws();
    let v = p.value()?;
    p.ws();
    if p.i != p.s.len() {
        return Err(p.err("Extra data"));
    }
    Ok(v)
}

/// `json.loads(bytes)`: UTF-8 (lossily), a leading BOM skipped.
pub fn loads_bytes(b: &[u8]) -> Result<Py, String> {
    let text = String::from_utf8_lossy(b);
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    loads(text)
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

    /// Python's words: `<what>: line L column C (char N)`, counting characters.
    fn err(&self, what: &str) -> String {
        let before = &self.text[..self.i.min(self.text.len())];
        let line = before.matches('\n').count() + 1;
        let col = before.rsplit('\n').next().map_or(0, |l| l.chars().count()) + 1;
        format!("{what}: line {line} column {col} (char {})", before.chars().count())
    }

    fn lit(&mut self, word: &str) -> bool {
        if self.s[self.i..].starts_with(word.as_bytes()) {
            self.i += word.len();
            true
        } else {
            false
        }
    }

    fn value(&mut self) -> Result<Py, String> {
        let Some(&c) = self.s.get(self.i) else {
            return Err(self.err("Expecting value"));
        };
        match c {
            b'{' => self.object(),
            b'[' => self.array(),
            b'"' => Ok(Py::Str(self.string()?)),
            b'n' if self.lit("null") => Ok(Py::Null),
            b't' if self.lit("true") => Ok(Py::Bool(true)),
            b'f' if self.lit("false") => Ok(Py::Bool(false)),
            b'N' if self.lit("NaN") => Ok(Py::Float(f64::NAN)),
            b'I' if self.lit("Infinity") => Ok(Py::Float(f64::INFINITY)),
            b'-' if self.lit("-Infinity") => Ok(Py::Float(f64::NEG_INFINITY)),
            b'-' | b'0'..=b'9' => self.number(),
            _ => Err(self.err("Expecting value")),
        }
    }

    fn number(&mut self) -> Result<Py, String> {
        let start = self.i;
        if self.s[self.i] == b'-' {
            self.i += 1;
        }
        let digits = |p: &mut Self| {
            let s = p.i;
            while p.i < p.s.len() && p.s[p.i].is_ascii_digit() {
                p.i += 1;
            }
            p.i - s
        };
        if digits(self) == 0 {
            self.i = start;
            return Err(self.err("Expecting value"));
        }
        let mut float = false;
        if self.s.get(self.i) == Some(&b'.') {
            let save = self.i;
            self.i += 1;
            if digits(self) == 0 {
                self.i = save;
            } else {
                float = true;
            }
        }
        if matches!(self.s.get(self.i), Some(b'e' | b'E')) {
            let save = self.i;
            self.i += 1;
            if matches!(self.s.get(self.i), Some(b'+' | b'-')) {
                self.i += 1;
            }
            if digits(self) == 0 {
                self.i = save;
            } else {
                float = true;
            }
        }
        let t = &self.text[start..self.i];
        if !float {
            if let Ok(i) = t.parse::<i64>() {
                return Ok(Py::Int(i));
            }
        }
        Ok(Py::Float(t.parse::<f64>().unwrap_or(f64::NAN)))
    }

    fn string(&mut self) -> Result<String, String> {
        let open = self.i;
        self.i += 1;
        let mut out = String::new();
        loop {
            let Some(&c) = self.s.get(self.i) else {
                self.i = open;
                return Err(self.err("Unterminated string starting at"));
            };
            match c {
                b'"' => {
                    self.i += 1;
                    return Ok(out);
                }
                b'\\' => {
                    let Some(&e) = self.s.get(self.i + 1) else {
                        self.i = open;
                        return Err(self.err("Unterminated string starting at"));
                    };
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
                            let hi = self.hex4()?;
                            let cp = if (0xd800..0xdc00).contains(&hi) && self.s[self.i..].starts_with(b"\\u") {
                                let save = self.i;
                                self.i += 2;
                                let lo = self.hex4()?;
                                if (0xdc00..0xe000).contains(&lo) {
                                    0x10000 + ((hi - 0xd800) << 10) + (lo - 0xdc00)
                                } else {
                                    self.i = save;
                                    0xfffd
                                }
                            } else {
                                hi
                            };
                            out.push(char::from_u32(cp).unwrap_or('\u{fffd}'));
                        }
                        _ => {
                            self.i -= 2;
                            return Err(self.err("Invalid \\escape"));
                        }
                    }
                }
                c if c < 0x20 => return Err(self.err("Invalid control character at")),
                _ => {
                    // Copy one UTF-8 character.
                    let ch = self.text[self.i..].chars().next().unwrap_or('\u{fffd}');
                    out.push(ch);
                    self.i += ch.len_utf8();
                }
            }
        }
    }

    fn hex4(&mut self) -> Result<u32, String> {
        let h = self
            .text
            .get(self.i..self.i + 4)
            .and_then(|h| u32::from_str_radix(h, 16).ok())
            .ok_or_else(|| self.err("Invalid \\uXXXX escape"))?;
        self.i += 4;
        Ok(h)
    }

    fn array(&mut self) -> Result<Py, String> {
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
                _ => return Err(self.err("Expecting ',' delimiter")),
            }
        }
    }

    fn object(&mut self) -> Result<Py, String> {
        self.i += 1;
        let mut obj = Py::obj();
        self.ws();
        if self.s.get(self.i) == Some(&b'}') {
            self.i += 1;
            return Ok(obj);
        }
        loop {
            self.ws();
            if self.s.get(self.i) != Some(&b'"') {
                return Err(self.err("Expecting property name enclosed in double quotes"));
            }
            let k = self.string()?;
            self.ws();
            if self.s.get(self.i) != Some(&b':') {
                return Err(self.err("Expecting ':' delimiter"));
            }
            self.i += 1;
            self.ws();
            let v = self.value()?;
            obj.set(&k, v);
            self.ws();
            match self.s.get(self.i) {
                Some(b',') => self.i += 1,
                Some(b'}') => {
                    self.i += 1;
                    return Ok(obj);
                }
                _ => return Err(self.err("Expecting ',' delimiter")),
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
        Py::Float(f) => float_repr(*f),
        Py::Str(s) => crate::core::pyrepr(s),
        Py::List(items) => format!("[{}]", items.iter().map(repr).collect::<Vec<_>>().join(", ")),
        Py::Obj(items) => format!(
            "{{{}}}",
            items.iter().map(|(k, v)| format!("{}: {}", crate::core::pyrepr(k), repr(v))).collect::<Vec<_>>().join(", ")
        ),
    }
}

/// `json.dumps(v)`.
pub fn dumps(v: &Py) -> String {
    dumps_with(v, None, false)
}

/// `json.dumps(v, indent=indent, sort_keys=sort_keys)`.
pub fn dumps_with(v: &Py, indent: Option<usize>, sort_keys: bool) -> String {
    let mut s = String::new();
    write(&mut s, v, Style { indent, sort: sort_keys, ascii: true, js: false }, 0);
    s
}

/// `json.dumps(v, indent=indent, ensure_ascii=ensure_ascii)`.
pub fn dumps_indent(v: &Py, indent: Option<usize>, ensure_ascii: bool) -> String {
    let mut s = String::new();
    write(&mut s, v, Style { indent, sort: false, ascii: ensure_ascii, js: false }, 0);
    s
}

/// JavaScript's `JSON.stringify(v)` / `JSON.stringify(v, null, n)`: `,`/`:` separators without an
/// indent, no ASCII escaping, numbers as JavaScript prints them ([`js_number`]).
pub fn js_stringify(v: &Py, indent: Option<usize>) -> String {
    let mut s = String::new();
    write(&mut s, v, Style { indent, sort: false, ascii: false, js: true }, 0);
    s
}

/// `json.dumps(s)` for a string: quoted, ensure_ascii escapes.
pub fn string(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    quote_into(&mut out, s, true);
    out
}

/// `json.dumps(s, ensure_ascii=False)`: quoted, only `"`, `\` and control characters escaped.
pub fn string_unicode(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    quote_into(&mut out, s, false);
    out
}

fn quote_into(out: &mut String, s: &str, ascii: bool) {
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
            c if ascii && (c as u32) > 0x7e => {
                let mut buf = [0u16; 2];
                for unit in c.encode_utf16(&mut buf) {
                    let _ = write!(out, "\\u{:04x}", unit);
                }
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

/// Python's `repr(float)`: the shortest round-tripping digits, `X.0` for whole numbers, exponent
/// form below 1e-4 and from 1e16 (`1e+16`, `1.5e-05`); `nan`, `inf`, `-inf`.
pub fn float_repr(f: f64) -> String {
    if f.is_nan() {
        return "nan".into();
    }
    if f.is_infinite() {
        return if f > 0.0 { "inf" } else { "-inf" }.into();
    }
    if f == 0.0 {
        return if f.is_sign_negative() { "-0.0" } else { "0.0" }.into();
    }
    let sci = format!("{f:e}"); // like "-1.2345e3"
    let (mant, exp) = sci.split_once('e').unwrap_or((&sci, "0"));
    let exp: i32 = exp.parse().unwrap_or(0);
    let digits: String = mant.chars().filter(|c| c.is_ascii_digit()).collect();
    let decpt = exp + 1; // value = 0.DIGITS × 10^decpt
    let mut out = String::new();
    if mant.starts_with('-') {
        out.push('-');
    }
    if decpt <= -4 || decpt > 16 {
        out.push_str(&digits[..1]);
        if digits.len() > 1 {
            out.push('.');
            out.push_str(&digits[1..]);
        }
        let _ = write!(out, "e{}{:02}", if exp < 0 { '-' } else { '+' }, exp.abs());
    } else if decpt <= 0 {
        out.push_str("0.");
        out.push_str(&"0".repeat((-decpt) as usize));
        out.push_str(&digits);
    } else {
        let d = decpt as usize;
        if digits.len() <= d {
            out.push_str(&digits);
            out.push_str(&"0".repeat(d - digits.len()));
            out.push_str(".0");
        } else {
            out.push_str(&digits[..d]);
            out.push('.');
            out.push_str(&digits[d..]);
        }
    }
    out
}

/// A float as `json.dumps` writes it: [`float_repr`], but `NaN` and `Infinity`.
fn float(f: f64) -> String {
    if f.is_nan() {
        return "NaN".into();
    }
    if f.is_infinite() {
        return if f > 0.0 { "Infinity" } else { "-Infinity" }.into();
    }
    float_repr(f)
}

/// JavaScript's Number#toString for a double (`null` for NaN and the infinities, as
/// `JSON.stringify` writes them).
pub fn js_number(f: f64) -> String {
    if !f.is_finite() {
        return "null".into();
    }
    if f == 0.0 {
        return "0".into();
    }
    if (1e-7..1e21).contains(&f.abs()) {
        return format!("{f}");
    }
    let s = format!("{f:e}");
    let (m, e) = s.split_once('e').unwrap_or((&s, "0"));
    let e: i32 = e.parse().unwrap_or(0);
    format!("{m}e{}{}", if e < 0 { '-' } else { '+' }, e.abs())
}

#[derive(Clone, Copy)]
struct Style {
    indent: Option<usize>,
    sort: bool,
    ascii: bool,
    js: bool,
}

fn write(s: &mut String, v: &Py, st: Style, level: usize) {
    // Python: ", " and ": " (", " becomes "," with an indent); JavaScript: "," and ":" (": " with one).
    let item_sep = if st.js || st.indent.is_some() { "," } else { ", " };
    let key_sep = if st.js && st.indent.is_none() { ":" } else { ": " };
    match v {
        Py::Null => s.push_str("null"),
        Py::Bool(b) => s.push_str(if *b { "true" } else { "false" }),
        Py::Int(n) => {
            let _ = write!(s, "{n}");
        }
        Py::Float(f) => s.push_str(&if st.js { js_number(*f) } else { float(*f) }),
        Py::Str(t) => quote_into(s, t, st.ascii),
        Py::List(items) => {
            if items.is_empty() {
                s.push_str("[]");
                return;
            }
            s.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    s.push_str(item_sep);
                }
                newline(s, st.indent, level + 1);
                write(s, item, st, level + 1);
            }
            newline(s, st.indent, level);
            s.push(']');
        }
        Py::Obj(items) => {
            if items.is_empty() {
                s.push_str("{}");
                return;
            }
            let mut order: Vec<&(String, Py)> = items.iter().collect();
            if st.sort {
                order.sort_by(|a, b| a.0.cmp(&b.0));
            }
            s.push('{');
            for (i, (k, val)) in order.into_iter().enumerate() {
                if i > 0 {
                    s.push_str(item_sep);
                }
                newline(s, st.indent, level + 1);
                quote_into(s, k, st.ascii);
                s.push_str(key_sep);
                write(s, val, st, level + 1);
            }
            newline(s, st.indent, level);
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

    #[test]
    fn floats_print_as_python_repr() {
        for (f, want) in [
            (5100.0, "5100.0"),
            (0.14, "0.14"),
            (1e16, "1e+16"),
            (123456789012345.6, "123456789012345.6"),
            (0.0001, "0.0001"),
            (0.00001, "1e-05"),
            (-2.5, "-2.5"),
            (1.5e300, "1.5e+300"),
            (0.1 + 0.2, "0.30000000000000004"),
            (1.5e-5, "1.5e-05"),
        ] {
            assert_eq!(float_repr(f), want);
        }
        assert_eq!(float(f64::NAN), "NaN");
        assert_eq!(float_repr(f64::NAN), "nan");
    }

    #[test]
    fn dumps_indent_and_ascii_choice() {
        let v = loads(r#"{"b": [1, 2.0, {"x": null}], "a": "→ é\n", "e": [], "o": {}}"#).unwrap();
        assert_eq!(
            dumps_indent(&v, Some(1), true),
            "{\n \"b\": [\n  1,\n  2.0,\n  {\n   \"x\": null\n  }\n ],\n \"a\": \"\\u2192 \\u00e9\\n\",\n \"e\": [],\n \"o\": {}\n}"
        );
        assert_eq!(dumps_indent(&v, None, false), "{\"b\": [1, 2.0, {\"x\": null}], \"a\": \"→ é\\n\", \"e\": [], \"o\": {}}");
        assert_eq!(dumps_indent(&Py::Str("😀".into()), None, true), "\"\\ud83d\\ude00\"");
        let w = loads(r#"{"b": 1, "a": [1.5, "xé", null, true], "c": {}}"#).unwrap();
        assert_eq!(
            dumps_with(&w, Some(2), false),
            "{\n  \"b\": 1,\n  \"a\": [\n    1.5,\n    \"x\\u00e9\",\n    null,\n    true\n  ],\n  \"c\": {}\n}"
        );
    }

    #[test]
    fn js_output() {
        let v = loads(r#"{"b": 1, "a": [1.5, "xé", null, true], "c": {}}"#).unwrap();
        assert_eq!(js_stringify(&v, None), r#"{"b":1,"a":[1.5,"xé",null,true],"c":{}}"#);
        assert_eq!(js_stringify(&Py::List(vec![]), Some(2)), "[]");
        assert_eq!(js_stringify(&v, Some(2)).lines().nth(1), Some("  \"b\": 1,"));
        assert_eq!(js_number(1.0), "1");
        assert_eq!(js_number(0.25), "0.25");
        assert_eq!(js_number(1e21), "1e+21");
        assert_eq!(js_number(-3.0), "-3");
    }

    #[test]
    fn loads_pythons_grammar() {
        assert!(loads("{\"a\": 1} x").is_err());
        assert_eq!(loads("1.").unwrap_err(), "Extra data: line 1 column 2 (char 1)");
        assert!(loads("NaN").unwrap().float().unwrap().is_nan());
        assert_eq!(loads("-Infinity").unwrap(), Py::Float(f64::NEG_INFINITY));
        assert_eq!(loads_bytes(b"\xef\xbb\xbf[1]").unwrap(), Py::List(vec![Py::Int(1)]));
        assert_eq!(loads("\"\\ud83d\\ude00\"").unwrap(), Py::Str("😀".into()));
        let v = loads(r#"{"n": 2, "s": "", "l": [1]}"#).unwrap();
        assert_eq!((v.at("n").int(), v.at("x").is_null(), v.at("s").nonempty_str()), (Some(2), true, None));
        assert_eq!(v.at("l").py_str(), "[1]");
        assert_eq!(Py::obj().with("a", 1).at("a"), &Py::Int(1));
    }
}
