//! `kit trace`: pin comments on any page a repo serves.
//!
//! TypeScript: kit/trace/server.ts (Bun), whose leading comment is the help
//! text and whose behaviour this follows: a static server (roots, mounts) or
//! a proxy that injects client.js/client.css (kept as JS/CSS, embedded here),
//! the comment API, the store under <git-common-dir>/devkit/trace/
//! (comments.json, events.jsonl, watch.json), the agent commands and the
//! launchd/systemd service. The HTTP server is std's TcpListener with a
//! thread per connection (httparse for requests); live reload is notify.
//!
//! `[trace] routes = "x.ts"` loads a Bun module, which Rust can't host: for
//! such a repo, `serve` (and the service) still run server.ts under Bun.

use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use super::util2::{self, Json};
use crate::Outcome;

const SERVER_TS: &str = include_str!("../../../../../kit/trace/server.ts");
const CLIENT_JS: &str = include_str!("../../../../../kit/trace/client.js");
const CLIENT_CSS: &str = include_str!("../../../../../kit/trace/client.css");
const TAG: &str = "<link rel=\"stylesheet\" href=\"/__trace/client.css\"><script src=\"/__trace/client.js\" defer></script>";
const DEFAULT_PORT: f64 = 12049.0;
const CLAIM_TTL: f64 = 2.0 * 3600.0 * 1000.0;
const BEAT: i64 = 30 * 1000;
const BEAT_ALIVE: f64 = 90.0 * 1000.0;
const LOCAL_ONLY: &str = "bound to 127.0.0.1: other machines need host = \"0.0.0.0\" in [trace]";
const COMMANDS: [&str; 13] = [
    "serve", "service", "status", "url", "watch", "wait", "comments", "claim", "unclaim", "done", "note", "reopen", "rm",
];

/// An error main() reports as `kit trace: <message>`, exit 1.
type Res<T> = Result<T, String>;

// ---------------------------------------------------------------- JavaScript value semantics

fn js_truthy(v: Option<&Json>) -> bool {
    match v {
        None | Some(Json::Null) => false,
        Some(Json::Bool(b)) => *b,
        Some(Json::Int(i)) => *i != 0,
        Some(Json::Float(f)) => *f != 0.0 && !f.is_nan(),
        Some(Json::Str(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// `String(v)`.
fn js_string(v: &Json) -> String {
    match v {
        Json::Null => "null".into(),
        Json::Bool(b) => b.to_string(),
        Json::Int(i) => i.to_string(),
        Json::Float(f) if f.is_nan() => "NaN".into(),
        Json::Float(f) if f.is_infinite() => if *f > 0.0 { "Infinity" } else { "-Infinity" }.into(),
        Json::Float(f) => util2::js_number(*f),
        Json::Str(s) => s.clone(),
        Json::Arr(a) => a
            .iter()
            .map(|x| if matches!(x, Json::Null) { String::new() } else { js_string(x) })
            .collect::<Vec<_>>()
            .join(","),
        Json::Obj(_) => "[object Object]".into(),
    }
}

/// `String(v ?? dflt)`.
fn js_string_or(v: Option<&Json>, dflt: &str) -> String {
    match v {
        None | Some(Json::Null) => dflt.into(),
        Some(v) => js_string(v),
    }
}

/// `Number(v)` (undefined is NaN).
fn js_to_number(v: Option<&Json>) -> f64 {
    match v {
        None => f64::NAN,
        Some(Json::Null) => 0.0,
        Some(Json::Bool(b)) => f64::from(u8::from(*b)),
        Some(Json::Int(i)) => *i as f64,
        Some(Json::Float(f)) => *f,
        Some(Json::Str(s)) => str_to_number(s),
        Some(Json::Arr(a)) => match a.as_slice() {
            [] => 0.0,
            [x] => str_to_number(&if matches!(x, Json::Null) { String::new() } else { js_string(x) }),
            _ => f64::NAN,
        },
        Some(Json::Obj(_)) => f64::NAN,
    }
}

fn str_to_number(s: &str) -> f64 {
    let t = s.trim();
    if t.is_empty() {
        return 0.0;
    }
    for (p, radix) in [("0x", 16), ("0X", 16), ("0o", 8), ("0O", 8), ("0b", 2), ("0B", 2)] {
        if let Some(r) = t.strip_prefix(p) {
            return u64::from_str_radix(r, radix).map_or(f64::NAN, |n| n as f64);
        }
    }
    match t {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    let ok = t.bytes().all(|c| c.is_ascii_digit() || matches!(c, b'.' | b'e' | b'E' | b'+' | b'-'))
        && t.bytes().any(|c| c.is_ascii_digit());
    if ok {
        t.parse().unwrap_or(f64::NAN)
    } else {
        f64::NAN
    }
}

/// A number as JSON keeps it: integral values print without a fraction either way.
fn num(f: f64) -> Json {
    Json::Float(f)
}

/// `Math.round`.
fn js_round(f: f64) -> f64 {
    (f + 0.5).floor()
}

/// `s.slice(0, n)` (by characters).
fn slice(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

/// `Date.parse(s)` (NaN when it isn't a date).
fn date_parse(v: Option<&Json>) -> f64 {
    v.and_then(Json::as_str).and_then(util2::parse_iso_ms).map_or(f64::NAN, |ms| ms as f64)
}

fn now() -> f64 {
    util2::now_ms() as f64
}

fn iso_now() -> String {
    util2::iso_ms(util2::now_ms())
}

// ---------------------------------------------------------------- paths like node's

/// node's path.normalize for an absolute path, keeping a trailing slash.
fn normalize(p: &str) -> String {
    let abs = p.starts_with('/');
    let trailing = p.ends_with('/') && p.len() > 1;
    let mut parts: Vec<&str> = Vec::new();
    for seg in p.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                if parts.last().is_some_and(|l| *l != "..") {
                    parts.pop();
                } else if !abs {
                    parts.push("..");
                }
            }
            s => parts.push(s),
        }
    }
    let mut out = if abs { format!("/{}", parts.join("/")) } else { parts.join("/") };
    if out.is_empty() {
        out = ".".into();
    }
    if trailing && !out.ends_with('/') {
        out.push('/');
    }
    out
}

fn join(a: &str, b: &str) -> String {
    if b.is_empty() {
        return normalize(a);
    }
    normalize(&format!("{a}/{b}"))
}

/// node's path.resolve(base, p).
fn resolve_from(base: &str, p: &str) -> String {
    let r = if p.starts_with('/') { normalize(p) } else { normalize(&format!("{base}/{p}")) };
    if r.len() > 1 { r.trim_end_matches('/').to_string() } else { r }
}

fn cwd() -> String {
    std::env::var("PWD")
        .ok()
        .filter(|p| p.starts_with('/') && fs::canonicalize(p).ok() == std::env::current_dir().ok().and_then(|c| fs::canonicalize(c).ok()))
        .unwrap_or_else(|| std::env::current_dir().map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|_| "/".into()))
}

fn basename(p: &str) -> &str {
    p.trim_end_matches('/').rsplit('/').next().unwrap_or("")
}

fn dirname(p: &str) -> String {
    let t = p.trim_end_matches('/');
    match t.rfind('/') {
        Some(0) => "/".into(),
        Some(i) => t[..i].into(),
        None => ".".into(),
    }
}

// ---------------------------------------------------------------- repo, config, store

#[derive(Debug, Clone)]
pub struct Repo {
    pub top: String,
    pub main: String,
    pub state: String,
}

fn git(dir: &str, args: &[&str]) -> Res<String> {
    let mut argv = vec!["git", "-C", dir];
    argv.extend_from_slice(args);
    match util2::run(&argv, None, &[]) {
        Ok(r) if r.code == 0 => Ok(r.stdout.trim().to_string()),
        _ => Err(format!("not a git repo: {dir}")),
    }
}

pub fn repo_of(arg: Option<&str>) -> Res<Repo> {
    let top = git(&resolve_from(&cwd(), arg.unwrap_or(".")), &["rev-parse", "--show-toplevel"])?;
    let mut common = git(&top, &["rev-parse", "--git-common-dir"])?;
    if !common.starts_with('/') {
        common = resolve_from(&top, &common);
    }
    let main = if basename(&common) == ".git" { dirname(&common) } else { top.clone() };
    Ok(Repo { state: join(&common, "devkit/trace"), top, main })
}

/// The repo's [trace] table ({} without a .devkit.toml).
pub fn config(top: &str) -> Res<Json> {
    let f = Path::new(top).join(".devkit.toml");
    if !f.exists() {
        return Ok(Json::obj());
    }
    let text = fs::read_to_string(&f).map_err(|e| e.to_string())?;
    let t = util2::parse_toml(&text)?;
    Ok(t.get("trace").cloned().unwrap_or(Json::obj()))
}

fn cfg_port(cfg: &Json) -> f64 {
    match cfg.get("port") {
        None | Some(Json::Null) => DEFAULT_PORT,
        v => js_to_number(v),
    }
}

fn claimed(c: &Json) -> bool {
    c.get("state").and_then(Json::as_str) != Some("done")
        && js_truthy(c.get("claimed_at"))
        && now() - date_parse(c.get("claimed_at")) < CLAIM_TTL
}

/// What the client says the comment is on, typed and capped; None if not an object.
pub fn element(d: Option<&Json>) -> Option<Json> {
    let d = d.filter(|d| matches!(d, Json::Obj(_)))?;
    let s = |v: Option<&Json>, n: usize| slice(&js_string_or(v, ""), n);
    let n = |v: Option<&Json>| {
        let x = js_to_number(v);
        num(if x.is_finite() { js_round(x) } else { 0.0 })
    };
    let frac = |v: Option<&Json>| {
        let x = js_to_number(v);
        num(if x.is_finite() { x.clamp(0.0, 1.0) } else { 0.0 })
    };
    let list = |v: Option<&Json>, count: usize, len: usize| match v {
        Some(Json::Arr(a)) => Json::Arr(a.iter().take(count).map(|x| Json::Str(s(Some(x), len))).collect()),
        _ => Json::Arr(Vec::new()),
    };
    let r = d.get("rect").filter(|r| matches!(r, Json::Obj(_) | Json::Arr(_)));
    let rget = |k: &str| r.and_then(|r| r.get(k));
    let mut e = Json::Obj(vec![
        ("selector".into(), Json::Str(s(d.get("selector"), 1000))),
        ("tag".into(), Json::Str(s(d.get("tag"), 40).to_lowercase())),
        ("id".into(), if js_truthy(d.get("id")) { Json::Str(s(d.get("id"), 200)) } else { Json::Null }),
        ("classes".into(), list(d.get("classes"), 20, 100)),
        ("text".into(), Json::Str(s(d.get("text"), 80))),
        ("path".into(), list(d.get("path"), 8, 120)),
        (
            "rect".into(),
            Json::Obj(vec![("x".into(), n(rget("x"))), ("y".into(), n(rget("y"))), ("w".into(), n(rget("w"))), ("h".into(), n(rget("h")))]),
        ),
    ]);
    if let Some(o) = d.get("offset").filter(|o| matches!(o, Json::Obj(_) | Json::Arr(_))) {
        e.set("offset", Json::Obj(vec![("x".into(), frac(o.get("x"))), ("y".into(), frac(o.get("y")))]));
    }
    Some(e)
}

/// comments.json and events.jsonl.
pub struct Store {
    pub file: PathBuf,
    log: PathBuf,
}

fn id_of(c: &Json) -> Option<&Json> {
    c.get("id")
}

impl Store {
    pub fn new(dir: &str) -> Res<Store> {
        fs::create_dir_all(dir).map_err(|e| format!("{e}, mkdir '{dir}'"))?;
        Ok(Store { file: Path::new(dir).join("comments.json"), log: Path::new(dir).join("events.jsonl") })
    }

    pub fn read(&self) -> Vec<Json> {
        fs::read_to_string(&self.file)
            .ok()
            .and_then(|t| util2::parse_json(&t).ok())
            .and_then(|j| match j {
                Json::Arr(a) => Some(a),
                _ => None,
            })
            .unwrap_or_default()
    }

    fn write(&self, cs: &[Json]) -> Res<()> {
        let tmp = self.file.with_file_name("comments.json.tmp");
        fs::write(&tmp, util2::js_stringify(&Json::Arr(cs.to_vec()), Some(1)) + "\n").map_err(|e| e.to_string())?;
        fs::rename(&tmp, &self.file).map_err(|e| e.to_string())
    }

    fn event(&self, kind: &str, c: &Json) {
        let mut e = Json::Obj(vec![("t".into(), Json::str(iso_now())), ("kind".into(), Json::str(kind))]);
        if let Json::Obj(kv) = c {
            for (k, v) in kv {
                e.set(k, v.clone());
            }
        }
        if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(&self.log) {
            let _ = f.write_all((util2::js_stringify(&e, None) + "\n").as_bytes());
        }
    }

    pub fn add(&self, d: &Json) -> Res<Json> {
        let x = js_to_number(d.get("x"));
        let y = js_to_number(d.get("y"));
        let mut c = Json::Obj(vec![
            ("id".into(), Json::Str(random_id())),
            ("at".into(), Json::str(iso_now())),
            ("page".into(), Json::Str(js_string_or(d.get("page"), "/"))),
            ("view".into(), Json::Str(js_string_or(d.get("view"), ""))),
            ("x".into(), num(if x.is_nan() || x == 0.0 { 0.0 } else { x })),
            ("y".into(), num(if y.is_nan() || y == 0.0 { 0.0 } else { y })),
            ("target".into(), Json::Str(slice(&js_string_or(d.get("target"), ""), 160))),
            ("text".into(), Json::Str(js_string_or(d.get("text"), "").trim().to_string())),
            ("state".into(), Json::str("open")),
        ]);
        if let Some(el) = element(d.get("element")) {
            c.set("element", el);
        }
        let cs = self.read();
        // The same pin posted again within 5 s (a double submit) is the same comment.
        let same_num = |a: Option<&Json>, b: Option<&Json>| match (a, b) {
            (Some(Json::Int(_) | Json::Float(_)), Some(Json::Int(_) | Json::Float(_))) => js_to_number(a) == js_to_number(b),
            _ => false,
        };
        if let Some(dup) = cs.iter().find(|o| {
            o.get("page") == c.get("page")
                && o.get("view") == c.get("view")
                && o.get("text") == c.get("text")
                && same_num(o.get("x"), c.get("x"))
                && same_num(o.get("y"), c.get("y"))
                && now() - date_parse(o.get("at")) < 5000.0
        }) {
            return Ok(dup.clone());
        }
        let mut all = cs;
        all.push(c.clone());
        self.write(&all)?;
        self.event("add", &c);
        Ok(c)
    }

    fn find(cs: &mut [Json], id: &str) -> Option<usize> {
        cs.iter().position(|c| id_of(c) == Some(&Json::str(id)))
    }

    /// Applies text/note/state from patch (a JSON object; null fields set null).
    pub fn update(&self, id: &str, patch: &Json) -> Res<Option<Json>> {
        let mut cs = self.read();
        let Some(i) = Self::find(&mut cs, id) else { return Ok(None) };
        let c = &mut cs[i];
        for k in ["text", "note", "state"] {
            if let Some(v) = patch.get(k) {
                c.set(k, v.clone());
            }
        }
        match patch.get("state") {
            Some(Json::Str(s)) if s == "done" => c.set("done_at", Json::str(iso_now())),
            Some(Json::Str(s)) if s == "open" => {
                c.remove("done_at");
            }
            _ => {}
        }
        if js_truthy(patch.get("state")) {
            c.remove("claimed_by");
            c.remove("claimed_at");
        }
        let c = c.clone();
        self.write(&cs)?;
        let mut e = Json::Obj(vec![("id".into(), Json::str(id))]);
        if let Json::Obj(kv) = patch {
            for (k, v) in kv {
                e.set(k, v.clone());
            }
        }
        self.event("update", &e);
        Ok(Some(c))
    }

    /// Takes a comment for one agent: refused while it is done or someone else's claim is fresh.
    pub fn claim(&self, id: &str, by: &str) -> Res<Result<Json, String>> {
        let mut cs = self.read();
        let Some(i) = Self::find(&mut cs, id) else { return Ok(Err(format!("no comment {id}"))) };
        let c = &mut cs[i];
        if c.get("state").and_then(Json::as_str) == Some("done") {
            return Ok(Err(format!("{id} is done")));
        }
        if claimed(c) && c.get("claimed_by") != Some(&Json::str(by)) {
            return Ok(Err(format!(
                "{id} is claimed by {} since {}",
                js_string_or(c.get("claimed_by"), "undefined"),
                js_string_or(c.get("claimed_at"), "undefined")
            )));
        }
        c.set("claimed_by", Json::str(by));
        c.set("claimed_at", Json::str(iso_now()));
        let c = c.clone();
        self.write(&cs)?;
        self.event("claim", &Json::Obj(vec![("id".into(), Json::str(id)), ("claimed_by".into(), Json::str(by))]));
        Ok(Ok(c))
    }

    pub fn unclaim(&self, id: &str) -> Res<Option<Json>> {
        let mut cs = self.read();
        let Some(i) = Self::find(&mut cs, id) else { return Ok(None) };
        cs[i].remove("claimed_by");
        cs[i].remove("claimed_at");
        let c = cs[i].clone();
        self.write(&cs)?;
        self.event("unclaim", &Json::Obj(vec![("id".into(), Json::str(id))]));
        Ok(Some(c))
    }

    pub fn remove(&self, id: &str) -> Res<bool> {
        let cs = self.read();
        let n: Vec<Json> = cs.iter().filter(|c| id_of(c) != Some(&Json::str(id))).cloned().collect();
        if n.len() == cs.len() {
            return Ok(false);
        }
        self.write(&n)?;
        self.event("remove", &Json::Obj(vec![("id".into(), Json::str(id))]));
        Ok(true)
    }
}

/// `crypto.randomUUID().slice(0, 6)`: six hex digits.
fn random_id() -> String {
    let mut b = [0u8; 3];
    if let Ok(mut f) = fs::File::open("/dev/urandom") {
        let _ = f.read_exact(&mut b);
    } else {
        let n = util2::now_ms() as u64 ^ (std::process::id() as u64) << 20;
        b = [(n >> 16) as u8, (n >> 8) as u8, n as u8];
    }
    b.iter().map(|x| format!("{x:02x}")).collect()
}

// ---------------------------------------------------------------- serving

fn say(s: &str) {
    util2::println(&format!("{} {s}", util2::local_hms(util2::now_ms())));
}

pub fn inject(html: &str) -> String {
    if html.contains("/__trace/client.js") {
        return html.to_string();
    }
    let lower = html.to_ascii_lowercase();
    match lower.find("</head>") {
        Some(i) => format!("{}{TAG}{}", &html[..i], &html[i..]),
        None => format!("{html}{TAG}"),
    }
}

/// The file `rel` names under `base` (itself, its index.html, or rel.html); never outside base, never a dotfile.
pub fn inside(base: &str, rel: &str) -> Option<String> {
    let p = join(base, rel);
    let prefix = if base.ends_with('/') { base.to_string() } else { format!("{base}/") };
    if p != base && !p.starts_with(&prefix) {
        return None;
    }
    [p.clone(), join(&p, "index.html"), format!("{p}.html")]
        .into_iter()
        .find(|c| fs::metadata(c).is_ok_and(|m| m.is_file()) && !basename_raw(c).starts_with('.'))
}

/// path.basename without trimming trailing slashes ("/a/" → "a" in node; "/a/.html" → ".html").
fn basename_raw(p: &str) -> &str {
    basename(p)
}

/// Bun's content type for a file.
pub fn mime(path: &str) -> &'static str {
    let ext = path.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
    match ext.as_str() {
        "html" | "htm" => "text/html;charset=utf-8",
        "css" => "text/css;charset=utf-8",
        "js" | "mjs" | "cjs" => "text/javascript;charset=utf-8",
        "json" | "map" => "application/json;charset=utf-8",
        "txt" | "md" => "text/plain;charset=utf-8",
        "xml" => "text/xml;charset=utf-8",
        "csv" => "text/csv;charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "wasm" => "application/wasm",
        "pdf" => "application/pdf",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "zip" => "application/zip",
        "webmanifest" => "application/manifest+json",
        _ => "application/octet-stream",
    }
}

/// An HTTP response: status, headers (in order), body.
#[derive(Debug, Clone)]
pub struct Resp {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Resp {
    fn new(status: u16, ctype: &str, body: Vec<u8>) -> Resp {
        Resp { status, headers: vec![("content-type".into(), ctype.into())], body }
    }
    fn header(&self, k: &str) -> Option<&str> {
        self.headers.iter().find(|(h, _)| h.eq_ignore_ascii_case(k)).map(|(_, v)| v.as_str())
    }
    fn set(&mut self, k: &str, v: &str) {
        self.headers.retain(|(h, _)| !h.eq_ignore_ascii_case(k));
        self.headers.push((k.to_string(), v.to_string()));
    }
    fn delete(&mut self, k: &str) {
        self.headers.retain(|(h, _)| !h.eq_ignore_ascii_case(k));
    }
}

fn json_resp(o: &Json, status: u16) -> Resp {
    let mut r = Resp::new(status, "application/json", util2::js_stringify(o, None).into_bytes());
    r.set("cache-control", "no-store");
    r
}

fn file_resp(f: &str, cache: &str) -> Option<Resp> {
    let body = fs::read(f).ok()?;
    let mut r = Resp::new(200, mime(f), body);
    r.set("cache-control", cache);
    Some(r)
}

/// HTML gets the client; everything else passes through.
fn page(mut res: Resp) -> Resp {
    if !res.header("content-type").unwrap_or("").contains("text/html") {
        return res;
    }
    res.delete("content-length");
    res.delete("content-encoding");
    res.set("cache-control", "no-store");
    res.body = inject(&String::from_utf8_lossy(&res.body)).into_bytes();
    res
}

/// A request as the handler sees it.
#[derive(Debug, Clone)]
pub struct Req {
    pub method: String,
    pub target: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

/// What `serve` serves.
pub struct Site {
    pub repo: Repo,
    pub store: Store,
    pub roots: Vec<String>,
    pub mounts: Vec<(String, String)>,
    pub proxy: Option<String>,
    pub version: Arc<AtomicI64>,
    pub quiet: bool,
}

/// The URL's path with dot segments resolved, as WHATWG URL parsing does ("%2e%2e" counts).
fn url_path(raw: &str) -> String {
    let raw = raw.replace('\\', "/");
    let mut out: Vec<&str> = Vec::new();
    let segs: Vec<&str> = raw.split('/').skip(1).collect();
    let n = segs.len();
    for (i, s) in segs.iter().enumerate() {
        let l = s.to_ascii_lowercase();
        let last = i + 1 == n;
        match l.as_str() {
            "." | "%2e" => {
                if last {
                    out.push("");
                }
            }
            ".." | ".%2e" | "%2e." | "%2e%2e" => {
                out.pop();
                if last {
                    out.push("");
                }
            }
            _ => out.push(s),
        }
    }
    format!("/{}", out.join("/"))
}

/// decodeURIComponent: None on a malformed escape (a URIError).
fn decode_uri(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let h = s.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(h, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// URLSearchParams#get.
fn query_get(query: &str, key: &str) -> Option<String> {
    query.split('&').find_map(|kv| {
        let (k, v) = kv.split_once('=').unwrap_or((kv, ""));
        let dec = |s: &str| decode_uri(&s.replace('+', " ")).unwrap_or_else(|| s.to_string());
        (dec(k) == key).then(|| dec(v))
    })
}

fn not_found() -> Resp {
    Resp::new(404, "text/plain;charset=utf-8", b"Not found".to_vec())
}

fn server_error() -> Resp {
    Resp::new(500, "text/plain;charset=utf-8", b"Internal Server Error".to_vec())
}

pub fn handle(site: &Site, req: &Req) -> Resp {
    let (raw_path, query) = req.target.split_once('?').unwrap_or((&req.target, ""));
    let raw_path = if raw_path.starts_with('/') { raw_path.to_string() } else { format!("/{raw_path}") };
    let pathname = url_path(&raw_path);
    let Some(path) = decode_uri(&pathname) else { return server_error() };
    let body_json = || std::str::from_utf8(&req.body).ok().and_then(|t| util2::parse_json(t).ok());
    if path == "/__trace/client.js" || path == "/__trace/client.css" {
        let (ct, body) = if path.ends_with(".js") {
            ("text/javascript;charset=utf-8", CLIENT_JS)
        } else {
            ("text/css;charset=utf-8", CLIENT_CSS)
        };
        let mut r = Resp::new(200, ct, body.as_bytes().to_vec());
        r.set("cache-control", "no-store");
        return r;
    }
    if path == "/__trace/version" {
        let v = if site.proxy.is_some() { Json::Null } else { num(site.version.load(Ordering::SeqCst) as f64) };
        return json_resp(&Json::Obj(vec![("v".into(), v)]), 200);
    }
    if path == "/__trace/comments" {
        if req.method == "POST" {
            let Some(d) = body_json() else { return server_error() };
            let d = if matches!(d, Json::Null) { return server_error() } else { d };
            return match site.store.add(&d) {
                Ok(c) => {
                    if !site.quiet {
                        let view = js_string_or(c.get("view"), "");
                        say(&format!(
                            "comment {} on {}{} ({}): {}",
                            js_string_or(c.get("id"), ""),
                            js_string_or(c.get("page"), ""),
                            if view.is_empty() { String::new() } else { format!(" [{view}]") },
                            js_string_or(c.get("target"), ""),
                            js_string_or(c.get("text"), "")
                        ));
                    }
                    json_resp(&c, 200)
                }
                Err(_) => server_error(),
            };
        }
        let p = query_get(query, "page").filter(|p| !p.is_empty());
        let cs: Vec<Json> = site
            .store
            .read()
            .into_iter()
            .filter(|c| p.as_ref().is_none_or(|p| c.get("page") == Some(&Json::str(p))))
            .collect();
        return json_resp(&Json::Arr(cs), 200);
    }
    if let Some(id) = path.strip_prefix("/__trace/comments/") {
        if !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
            let missing = || json_resp(&Json::Obj(vec![("error".into(), Json::str("no such comment"))]), 404);
            if req.method == "DELETE" {
                return match site.store.remove(id) {
                    Ok(true) => json_resp(&Json::Obj(vec![("ok".into(), Json::Bool(true))]), 200),
                    Ok(false) => missing(),
                    Err(_) => server_error(),
                };
            }
            let Some(patch) = body_json() else { return server_error() };
            if matches!(patch, Json::Null) {
                return server_error();
            }
            return match site.store.update(id, &patch) {
                Ok(Some(c)) => json_resp(&c, 200),
                Ok(None) => missing(),
                Err(_) => server_error(),
            };
        }
    }
    if let Some(proxy) = &site.proxy {
        let search = if query.is_empty() && !req.target.contains('?') { String::new() } else { format!("?{query}") };
        return match proxy_to(proxy, &req.method, &format!("{pathname}{search}"), &req.headers, &req.body) {
            Ok(r) => page(r),
            Err(e) => Resp::new(502, "text/plain;charset=utf-8", format!("kit trace: proxy {proxy}: {e}").into_bytes()),
        };
    }
    for (prefix, dir) in &site.mounts {
        if path.starts_with(prefix.as_str()) || format!("{path}/") == *prefix {
            let rel = path.get(prefix.len()..).unwrap_or("");
            if let Some(f) = inside(dir, rel) {
                let cache = if dir.starts_with(&site.repo.top) { "no-store" } else { "max-age=86400" };
                if let Some(r) = file_resp(&f, cache) {
                    return page(r);
                }
            }
        }
    }
    for dir in &site.roots {
        if let Some(f) = inside(dir, &path) {
            if let Some(r) = file_resp(&f, "no-store") {
                return page(r);
            }
        }
    }
    not_found()
}

// ---------------------------------------------------------------- HTTP/1.1 on the wire

fn reason(code: u16) -> &'static str {
    match code {
        200 => "OK",
        201 => "Created",
        204 => "No Content",
        301 => "Moved Permanently",
        302 => "Found",
        304 => "Not Modified",
        400 => "Bad Request",
        404 => "Not Found",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        _ => "",
    }
}

/// Reads one request from r; None at EOF/timeout/garbage.
fn read_request(r: &mut BufReader<TcpStream>) -> Option<(Req, bool)> {
    let mut head = Vec::new();
    loop {
        let mut line = Vec::new();
        let n = r.by_ref().take(64 * 1024).read_until(b'\n', &mut line).ok()?;
        if n == 0 {
            return None;
        }
        head.extend_from_slice(&line);
        if line == b"\r\n" || line == b"\n" {
            if head.len() == line.len() {
                head.clear(); // a stray blank line between requests
                continue;
            }
            break;
        }
        if head.len() > 1 << 20 {
            return None;
        }
    }
    let mut hs = [httparse::EMPTY_HEADER; 100];
    let mut parsed = httparse::Request::new(&mut hs);
    parsed.parse(&head).ok()?;
    let method = parsed.method?.to_string();
    let target = parsed.path?.to_string();
    let v11 = parsed.version? == 1;
    let headers: Vec<(String, String)> = parsed
        .headers
        .iter()
        .map(|h| (h.name.to_string(), String::from_utf8_lossy(h.value).into_owned()))
        .collect();
    let get = |k: &str| headers.iter().find(|(h, _)| h.eq_ignore_ascii_case(k)).map(|(_, v)| v.to_ascii_lowercase());
    let keep = match get("connection") {
        Some(c) if c.contains("close") => false,
        Some(c) if c.contains("keep-alive") => true,
        _ => v11,
    };
    let mut body = Vec::new();
    if get("transfer-encoding").is_some_and(|t| t.contains("chunked")) {
        body = read_chunked(r)?;
    } else if let Some(n) = get("content-length").and_then(|n| n.trim().parse::<usize>().ok()) {
        body.resize(n, 0);
        r.read_exact(&mut body).ok()?;
    }
    Some((Req { method, target, headers, body }, keep))
}

fn read_chunked<R: BufRead>(r: &mut R) -> Option<Vec<u8>> {
    let mut body = Vec::new();
    loop {
        let mut line = String::new();
        r.read_line(&mut line).ok()?;
        let size = usize::from_str_radix(line.trim().split(';').next()?.trim(), 16).ok()?;
        if size == 0 {
            // Trailers, up to the blank line.
            loop {
                let mut t = String::new();
                if r.read_line(&mut t).ok()? == 0 || t.trim().is_empty() {
                    return Some(body);
                }
            }
        }
        let start = body.len();
        body.resize(start + size, 0);
        r.read_exact(&mut body[start..]).ok()?;
        let mut crlf = String::new();
        r.read_line(&mut crlf).ok()?;
    }
}

fn http_date() -> String {
    let ms = util2::now_ms();
    let secs = ms.div_euclid(1000);
    let days = secs.div_euclid(86400);
    let iso = util2::iso_ms(ms);
    const WD: [&str; 7] = ["Thu", "Fri", "Sat", "Sun", "Mon", "Tue", "Wed"];
    const MO: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    let m: usize = iso[5..7].parse().unwrap_or(1);
    format!("{}, {} {} {} {} GMT", WD[days.rem_euclid(7) as usize], &iso[8..10], MO[m - 1], &iso[..4], &iso[11..19])
}

fn write_response(w: &mut TcpStream, res: &Resp, head_only: bool, keep: bool) -> std::io::Result<()> {
    let mut out = format!("HTTP/1.1 {} {}\r\n", res.status, reason(res.status));
    for (k, v) in &res.headers {
        let lk = k.to_ascii_lowercase();
        if matches!(lk.as_str(), "content-length" | "transfer-encoding" | "connection" | "keep-alive" | "date") {
            continue;
        }
        out.push_str(&format!("{k}: {v}\r\n"));
    }
    out.push_str(&format!("date: {}\r\n", http_date()));
    out.push_str(&format!("content-length: {}\r\n", res.body.len()));
    if !keep {
        out.push_str("connection: close\r\n");
    }
    out.push_str("\r\n");
    w.write_all(out.as_bytes())?;
    if !head_only {
        w.write_all(&res.body)?;
    }
    w.flush()
}

fn serve_conn(site: &Site, stream: TcpStream) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(60)));
    let Ok(mut w) = stream.try_clone() else { return };
    let mut r = BufReader::new(stream);
    while let Some((req, keep)) = read_request(&mut r) {
        let res = handle(site, &req);
        if write_response(&mut w, &res, req.method == "HEAD", keep).is_err() || !keep {
            return;
        }
    }
}

/// (host, port, path) of an http:// URL.
fn split_url(url: &str) -> Res<(String, u16, String)> {
    let Some(rest) = url.strip_prefix("http://") else {
        return Err(format!("only http:// is supported, not {url}"));
    };
    let (hostport, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    let (host, port) = match hostport.rsplit_once(':') {
        Some((h, p)) if !h.ends_with(']') || h.starts_with('[') => (h.to_string(), p.parse().map_err(|_| format!("bad port in {url}"))?),
        _ => (hostport.to_string(), 80),
    };
    Ok((host.trim_start_matches('[').trim_end_matches(']').to_string(), port, path.to_string()))
}

/// A plain HTTP/1.1 exchange (no redirects followed); the whole response.
pub fn http_request(url: &str, method: &str, headers: &[(String, String)], body: &[u8], timeout: Duration) -> Res<Resp> {
    let (host, port, path) = split_url(url)?;
    let addr = (host.as_str(), port)
        .to_socket_addrs()
        .map_err(|e| e.to_string())?
        .next()
        .ok_or_else(|| format!("can't resolve {host}"))?;
    let mut s = TcpStream::connect_timeout(&addr, timeout).map_err(|e| e.to_string())?;
    let _ = s.set_read_timeout(Some(timeout));
    let mut out = format!("{method} {path} HTTP/1.1\r\n");
    let host_header = if port == 80 { host.clone() } else { format!("{host}:{port}") };
    out.push_str(&format!("host: {host_header}\r\n"));
    for (k, v) in headers {
        let lk = k.to_ascii_lowercase();
        if matches!(lk.as_str(), "host" | "accept-encoding" | "connection" | "content-length" | "transfer-encoding" | "keep-alive") {
            continue;
        }
        out.push_str(&format!("{k}: {v}\r\n"));
    }
    if !body.is_empty() || !matches!(method, "GET" | "HEAD") {
        out.push_str(&format!("content-length: {}\r\n", body.len()));
    }
    out.push_str("connection: close\r\n\r\n");
    s.write_all(out.as_bytes()).map_err(|e| e.to_string())?;
    s.write_all(body).map_err(|e| e.to_string())?;
    let mut r = BufReader::new(s);
    let mut head = Vec::new();
    loop {
        let mut line = Vec::new();
        if r.read_until(b'\n', &mut line).map_err(|e| e.to_string())? == 0 {
            return Err("connection closed".into());
        }
        head.extend_from_slice(&line);
        if line == b"\r\n" || line == b"\n" {
            break;
        }
    }
    let mut hs = [httparse::EMPTY_HEADER; 100];
    let mut parsed = httparse::Response::new(&mut hs);
    parsed.parse(&head).map_err(|e| e.to_string())?;
    let status = parsed.code.ok_or("no status")?;
    let headers: Vec<(String, String)> =
        parsed.headers.iter().map(|h| (h.name.to_string(), String::from_utf8_lossy(h.value).into_owned())).collect();
    let get = |k: &str| headers.iter().find(|(h, _)| h.eq_ignore_ascii_case(k)).map(|(_, v)| v.to_ascii_lowercase());
    let mut body = Vec::new();
    if method != "HEAD" && status != 204 && status != 304 {
        if get("transfer-encoding").is_some_and(|t| t.contains("chunked")) {
            body = read_chunked(&mut r).ok_or("bad chunked body")?;
        } else if let Some(n) = get("content-length").and_then(|n| n.trim().parse::<usize>().ok()) {
            body.resize(n, 0);
            r.read_exact(&mut body).map_err(|e| e.to_string())?;
        } else {
            r.read_to_end(&mut body).map_err(|e| e.to_string())?;
        }
    }
    let headers = headers
        .into_iter()
        .filter(|(k, _)| !matches!(k.to_ascii_lowercase().as_str(), "transfer-encoding" | "connection" | "keep-alive"))
        .collect();
    Ok(Resp { status, headers, body })
}

fn proxy_to(proxy: &str, method: &str, path_and_query: &str, headers: &[(String, String)], body: &[u8]) -> Res<Resp> {
    if proxy.starts_with("https://") {
        return Err("kit trace's Rust server proxies plain http:// only".into());
    }
    let (host, port, _) = split_url(proxy)?;
    let url = format!("http://{}:{port}{path_and_query}", if host.contains(':') { format!("[{host}]") } else { host });
    let body = if matches!(method, "GET" | "HEAD") { &[][..] } else { body };
    http_request(&url, method, headers, body, Duration::from_secs(60))
}

/// Mount prefixes ("/x/") and their dirs, longest prefix first.
fn mounts_of(cfg: &Json, abs: &dyn Fn(&str) -> String) -> Vec<(String, String)> {
    let mut m: Vec<(String, String)> = cfg
        .get("mounts")
        .and_then(Json::as_obj)
        .map(|o| {
            o.iter()
                .map(|(k, v)| (if k.ends_with('/') { k.clone() } else { format!("{k}/") }, abs(&js_string(v))))
                .collect()
        })
        .unwrap_or_default();
    m.sort_by_key(|p| std::cmp::Reverse(p.0.chars().count()));
    m
}

fn roots_of(cfg: &Json, abs: &dyn Fn(&str) -> String) -> Vec<String> {
    match cfg.get("root") {
        None | Some(Json::Null) => vec![abs(".")],
        Some(Json::Arr(a)) => a.iter().map(|r| abs(&js_string(r))).collect(),
        Some(v) => vec![abs(&js_string(v))],
    }
}

/// Watches the served dirs inside the repo; any change bumps version.
fn watch_dirs(dirs: &[String], version: Arc<AtomicI64>) -> Option<notify::RecommendedWatcher> {
    use notify::{RecursiveMode, Watcher};
    let mut w = notify::recommended_watcher(move |_res: notify::Result<notify::Event>| {
        version.store(util2::now_ms(), Ordering::SeqCst);
    })
    .ok()?;
    let mut seen = std::collections::BTreeSet::new();
    for d in dirs {
        if seen.insert(d.clone()) {
            let _ = w.watch(Path::new(d), RecursiveMode::Recursive);
        }
    }
    Some(w)
}

/// Opts: `--k v` (or a flag for open/dry-run).
#[derive(Debug, Clone, PartialEq)]
pub enum Opt {
    Flag,
    Val(Option<String>),
}

pub type Opts = Vec<(String, Opt)>;

fn opt<'a>(opts: &'a Opts, k: &str) -> Option<&'a str> {
    opts.iter().rev().find(|(kk, _)| kk == k).and_then(|(_, v)| match v {
        Opt::Val(Some(s)) => Some(s.as_str()),
        _ => None,
    })
}

fn flag(opts: &Opts, k: &str) -> bool {
    opts.iter().rev().find(|(kk, _)| kk == k).is_some_and(|(_, v)| matches!(v, Opt::Flag))
}

/// {...config(top), ...opts}: the options override the config's keys.
fn merged(cfg: &Json, opts: &Opts) -> Json {
    let mut c = cfg.clone();
    for (k, v) in opts {
        match v {
            Opt::Flag => c.set(k, Json::Bool(true)),
            Opt::Val(Some(s)) => c.set(k, Json::str(s)),
            Opt::Val(None) => {
                c.remove(k);
            }
        }
    }
    c
}

fn bun() -> Option<PathBuf> {
    util2::which("bun")
        .or_else(|| Some(util2::home().join(".bun/bin/bun")))
        .filter(|b| util2::access_x(b))
}

fn server_ts() -> PathBuf {
    util2::kit_dir().unwrap_or_else(|| PathBuf::from("kit")).join("trace/server.ts")
}

/// Hands the command to server.ts under Bun (a repo with [trace] routes).
fn exec_bun(argv: &[String]) -> i32 {
    let Some(bun) = bun() else {
        util2::eprintln("kit trace needs Bun: https://bun.sh (curl -fsSL https://bun.sh/install | bash)");
        return 1;
    };
    let mut full = vec![bun.to_string_lossy().into_owned(), server_ts().to_string_lossy().into_owned()];
    full.extend(argv.iter().cloned());
    let e = util2::exec(&full, None);
    util2::eprintln(&format!("kit trace: {}: {e}", full[0]));
    1
}

fn serve(repo: Repo, opts: &Opts) -> Res<i32> {
    let cfg = merged(&config(&repo.top)?, opts);
    let store = Store::new(&repo.state)?;
    let top = repo.top.clone();
    let abs = move |p: &str| if p.starts_with('/') { normalize(p) } else { resolve_from(&top, p) };
    let proxy = cfg.get("proxy").filter(|p| !matches!(p, Json::Null)).map(js_string);
    let roots = if proxy.is_some() { Vec::new() } else { roots_of(&cfg, &abs) };
    let mounts = mounts_of(&cfg, &abs);
    let version = Arc::new(AtomicI64::new(util2::now_ms()));
    let watched: Vec<String> = roots
        .iter()
        .chain(mounts.iter().map(|m| &m.1))
        .filter(|d| d.starts_with(&repo.top) && Path::new(d).exists())
        .cloned()
        .collect();
    let _watcher = watch_dirs(&watched, version.clone());
    let port = cfg_port(&cfg);
    let host = js_string_or(cfg.get("host"), "127.0.0.1");
    let fail = || format!("Failed to start server. Is port {} in use?", util2::js_number(port));
    if !(0.0..=65535.0).contains(&port) || port.fract() != 0.0 {
        return Err(fail());
    }
    let bind_host = if host == "localhost" { "127.0.0.1".to_string() } else { host.clone() };
    let addr = if bind_host.contains(':') { format!("[{bind_host}]:{port}") } else { format!("{bind_host}:{port}") };
    let listener = TcpListener::bind(&addr).map_err(|_| fail())?;
    let bound = listener.local_addr().map(|a| a.port()).unwrap_or(port as u16);
    let shown = if proxy.is_some() {
        format!("proxy → {}", proxy.as_deref().unwrap_or(""))
    } else {
        roots.iter().map(|r| r.replacen(&format!("{}/", repo.top), "", 1)).collect::<Vec<_>>().join(", ")
    };
    say(&format!("kit trace: http://{host}:{bound}/  ({shown}; comments: {})", store.file.display()));
    let site = Arc::new(Site { repo, store, roots, mounts, proxy, version, quiet: false });
    for conn in listener.incoming() {
        let Ok(stream) = conn else { continue };
        let site = site.clone();
        std::thread::spawn(move || serve_conn(&site, stream));
    }
    Ok(0)
}

// ---------------------------------------------------------------- agent side

fn show(c: &Json) -> String {
    util2::js_stringify(c, None)
}

fn beat_file(repo: &Repo) -> PathBuf {
    Path::new(&repo.state).join("watch.json")
}

fn beat(repo: &Repo, page: Option<&str>) -> std::io::Result<()> {
    let pid = std::process::id();
    let tmp = Path::new(&repo.state).join(format!("watch.json.{pid}.tmp"));
    let b = Json::Obj(vec![
        ("pid".into(), Json::Int(pid as i64)),
        ("t".into(), Json::str(iso_now())),
        ("page".into(), page.map_or(Json::Null, Json::str)),
    ]);
    fs::write(&tmp, util2::js_stringify(&b, None) + "\n")?;
    fs::rename(&tmp, beat_file(repo))
}

/// (alive, pid, age ms) from watch.json.
struct Watcher {
    alive: bool,
    pid: Option<Json>,
    age: f64,
}

fn watcher(repo: &Repo) -> Watcher {
    let none = Watcher { alive: false, pid: None, age: f64::NAN };
    let Some(b) = fs::read_to_string(beat_file(repo)).ok().and_then(|t| util2::parse_json(&t).ok()) else {
        return none;
    };
    let age = now() - date_parse(b.get("t"));
    let pid = b.get("pid").cloned();
    let running = match &pid {
        Some(Json::Int(p)) if *p > 0 && *p <= i32::MAX as i64 => {
            let r = unsafe { libc::kill(*p as libc::pid_t, 0) };
            r == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
        }
        _ => false,
    };
    Watcher { alive: running && age < BEAT_ALIVE, pid: pid.or(Some(Json::Null)), age }
}

fn watch_comments(repo: &Repo, page: Option<&str>, once: bool) -> Res<i32> {
    let store = Store::new(&repo.state)?;
    let mut seen: std::collections::HashSet<String> = store.read().iter().filter_map(|c| id_of(c).map(js_string)).collect();
    let mut beaten = 0i64;
    loop {
        if util2::now_ms() - beaten >= BEAT {
            let _ = beat(repo, page);
            beaten = util2::now_ms();
        }
        for c in store.read() {
            let id = id_of(&c).map(js_string).unwrap_or_default();
            if !seen.insert(id) {
                continue;
            }
            if page.is_some_and(|p| c.get("page") != Some(&Json::str(p))) {
                continue;
            }
            util2::println(&show(&c));
            if once {
                return Ok(0);
            }
        }
        std::thread::sleep(Duration::from_millis(500));
    }
}

// ---------------------------------------------------------------- where it can be reached

/// (code, stdout+stderr trimmed); 127 when it can't start.
fn run_cmd(argv: &[&str]) -> (i32, String) {
    match util2::run(argv, None, &[]) {
        Ok(r) => (r.code, format!("{}{}", r.stdout, r.stderr).trim().to_string()),
        Err(e) => (127, e.to_string()),
    }
}

fn tailscale_ip() -> Option<String> {
    if let Ok(v) = std::env::var("KIT_TAILSCALE_IP") {
        return (!v.is_empty()).then_some(v);
    }
    let candidates = [
        util2::which("tailscale").map(|p| p.to_string_lossy().into_owned()),
        Some("/Applications/Tailscale.app/Contents/MacOS/Tailscale".to_string()),
    ];
    let ok = regex::Regex::new(r"^\d+\.\d+\.\d+\.\d+$").unwrap();
    for cli in candidates.into_iter().flatten() {
        if !Path::new(&cli).exists() {
            continue;
        }
        let (code, out) = run_cmd(&[&cli, "ip", "-4"]);
        let ip = if code != 0 { None } else { out.split_whitespace().next().map(String::from) };
        return ip.filter(|ip| ok.is_match(ip));
    }
    None
}

/// The first IPv4 on a real interface (not loopback, not Tailscale's 100.64/10).
fn lan_ip() -> Option<String> {
    if let Ok(v) = std::env::var("KIT_LAN_IP") {
        return (!v.is_empty()).then_some(v);
    }
    let mut ifaces: Vec<(String, Vec<(std::net::Ipv4Addr, bool)>)> = Vec::new();
    unsafe {
        let mut head: *mut libc::ifaddrs = std::ptr::null_mut();
        if libc::getifaddrs(&mut head) != 0 {
            return None;
        }
        let mut cur = head;
        while !cur.is_null() {
            let ifa = &*cur;
            let name = std::ffi::CStr::from_ptr(ifa.ifa_name).to_string_lossy().into_owned();
            let i = match ifaces.iter().position(|(n, _)| *n == name) {
                Some(i) => i,
                None => {
                    ifaces.push((name, Vec::new()));
                    ifaces.len() - 1
                }
            };
            if !ifa.ifa_addr.is_null() && i32::from((*ifa.ifa_addr).sa_family) == libc::AF_INET {
                let sin = &*(ifa.ifa_addr as *const libc::sockaddr_in);
                let ip = std::net::Ipv4Addr::from(u32::from_be(sin.sin_addr.s_addr));
                let internal = ifa.ifa_flags & libc::IFF_LOOPBACK as u32 != 0;
                ifaces[i].1.push((ip, internal));
            }
            cur = ifa.ifa_next;
        }
        libc::freeifaddrs(head);
    }
    ifaces.sort_by_key(|(n, _)| !n.starts_with("en"));
    let skip = regex::Regex::new(r"^(lo|utun|tailscale|docker|br-|veth|bridge)").unwrap();
    for (name, addrs) in ifaces {
        if skip.is_match(&name) {
            continue;
        }
        for (ip, internal) in addrs {
            let o = ip.octets();
            if internal || (o[0] == 100 && (64..128).contains(&o[1])) {
                continue;
            }
            return Some(ip.to_string());
        }
    }
    None
}

/// Every URL the server answers on, best first.
pub fn urls_for(cfg: &Json, ts: &dyn Fn() -> Option<String>, lan: &dyn Fn() -> Option<String>) -> Vec<(String, &'static str)> {
    let port = util2::js_number(cfg_port(cfg));
    let host = js_string_or(cfg.get("host"), "127.0.0.1");
    let wide = host == "0.0.0.0" || host == "::";
    let (ts, lan) = if wide { (ts(), lan()) } else { (None, None) };
    let mut out = Vec::new();
    if let Some(t) = ts {
        out.push((format!("http://{t}:{port}/"), "tailscale"));
    }
    if let Some(l) = lan {
        out.push((format!("http://{l}:{port}/"), "lan"));
    }
    if !wide && host != "127.0.0.1" && host != "localhost" {
        out.push((format!("http://{host}:{port}/"), "host"));
    }
    out.push((format!("http://127.0.0.1:{port}/"), "local"));
    out
}

fn urls(top: &str) -> Res<Vec<(String, &'static str)>> {
    Ok(urls_for(&config(top)?, &tailscale_ip, &lan_ip))
}

// ---------------------------------------------------------------- service

struct Names {
    label: String,
    unit: String,
    log: String,
}

fn service_names(repo: &Repo) -> Names {
    let name: String = basename(&repo.main)
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-') {
                c.to_string()
            } else {
                "-".repeat(c.len_utf16())
            }
        })
        .collect();
    let home = util2::home().to_string_lossy().into_owned();
    Names {
        label: format!("com.hutsonlabs.devkit.trace.{name}"),
        unit: format!("devkit-trace-{name}.service"),
        log: join(&home, &format!(".local/state/devkit/trace-{name}.log")),
    }
}

fn uid() -> u32 {
    unsafe { libc::getuid() }
}

fn launchd_domains() -> [String; 2] {
    [format!("gui/{}", uid()), format!("user/{}", uid())]
}

fn launchd_loaded(label: &str) -> Option<String> {
    launchd_domains().into_iter().find(|d| run_cmd(&["launchctl", "print", &format!("{d}/{label}")]).0 == 0)
}

fn launchd_unload(label: &str) {
    for d in launchd_domains() {
        run_cmd(&["launchctl", "bootout", &format!("{d}/{label}")]);
    }
}

const BACKGROUND: &str = "<key>LimitLoadToSessionType</key><string>Background</string>";

fn background_session(plist: &str, on: bool) {
    let Ok(text) = fs::read_to_string(plist) else { return };
    let mut text = text.replacen(&format!("  {BACKGROUND}\n"), "", 1).replacen(BACKGROUND, "", 1);
    if on {
        text = text.replacen("<dict>\n", &format!("<dict>\n  {BACKGROUND}\n"), 1);
    }
    let _ = fs::write(plist, text);
}

fn launchd_load(label: &str, plist: &str) -> (String, Option<String>) {
    launchd_unload(label);
    let [gui, user] = launchd_domains();
    let mut domain = if run_cmd(&["launchctl", "print", &gui]).0 == 0 { gui.clone() } else { user.clone() };
    background_session(plist, domain == user);
    let mut r = run_cmd(&["launchctl", "bootstrap", &domain, plist]);
    if r.0 != 0 && domain == gui {
        domain = user.clone();
        background_session(plist, true);
        r = run_cmd(&["launchctl", "bootstrap", &domain, plist]);
    }
    let err = (r.0 != 0).then(|| if r.1.is_empty() { format!("bootstrap {domain} exited {}", r.0) } else { r.1.clone() });
    (domain, err)
}

fn service_state(repo: &Repo) -> String {
    let n = service_names(repo);
    if cfg!(target_os = "macos") {
        let Some(domain) = launchd_loaded(&n.label) else { return "not installed".into() };
        let (_, out) = run_cmd(&["launchctl", "print", &format!("{domain}/{}", n.label)]);
        let state = regex::Regex::new(r"state = (\w+)").unwrap().captures(&out).map(|m| m[1].to_string());
        return format!("{} ({domain})", state.as_deref().unwrap_or("loaded"));
    }
    let (_, out) = run_cmd(&["systemctl", "--user", "is-active", &n.unit]);
    if out == "active" {
        "running".into()
    } else if out.is_empty() {
        "not installed".into()
    } else {
        out
    }
}

/// What the service runs: this binary, or Bun and server.ts for a repo with [trace] routes.
fn service_args(repo: &Repo) -> Res<Vec<String>> {
    if js_truthy(config(&repo.main)?.get("routes")) {
        let bun = bun().ok_or("kit trace needs Bun for [trace] routes: https://bun.sh")?;
        return Ok(vec![
            bun.to_string_lossy().into_owned(),
            server_ts().to_string_lossy().into_owned(),
            "serve".into(),
            repo.main.clone(),
        ]);
    }
    let exe = std::env::current_exe().and_then(fs::canonicalize).map_err(|e| e.to_string())?;
    Ok(vec![exe.to_string_lossy().into_owned(), "trace".into(), "serve".into(), repo.main.clone()])
}

fn service(action: &str, repo: &Repo, opts: &Opts) -> Res<i32> {
    let n = service_names(repo);
    let args = service_args(repo)?;
    let port = util2::js_number(cfg_port(&config(&repo.main)?));
    let reach = || -> Res<String> {
        let u = urls(&repo.main)?;
        Ok(if u.len() > 1 { format!(" · open {}", u[0].0) } else { format!(" ({LOCAL_ONLY})") })
    };
    let all_urls = || -> Res<String> { Ok(urls(&repo.main)?.iter().map(|u| u.0.clone()).collect::<Vec<_>>().join(" · ")) };
    fs::create_dir_all(dirname(&n.log)).map_err(|e| e.to_string())?;
    let home = util2::home().to_string_lossy().into_owned();
    if cfg!(target_os = "macos") {
        let plist = join(&home, &format!("Library/LaunchAgents/{}.plist", n.label));
        if action == "install" {
            let x = |s: &str| s.replace('&', "&amp;").replace('<', "&lt;");
            let prog: String = args.iter().map(|a| format!("<string>{}</string>", x(a))).collect();
            let body = format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?>
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">
<plist version=\"1.0\"><dict>
  <key>Label</key><string>{label}</string>
  <key>ProgramArguments</key><array>{prog}</array>
  <key>WorkingDirectory</key><string>{wd}</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>{path}:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>{log}</string>
  <key>StandardErrorPath</key><string>{log}</string>
</dict></plist>
",
                label = n.label,
                wd = x(&repo.main),
                path = x(&dirname(&args[0])),
                log = x(&n.log),
            );
            if flag(opts, "dry-run") {
                util2::println(&body);
                return Ok(0);
            }
            fs::create_dir_all(dirname(&plist)).map_err(|e| e.to_string())?;
            fs::write(&plist, &body).map_err(|e| e.to_string())?;
            let (domain, err) = launchd_load(&n.label, &plist);
            if let Some(e) = err {
                util2::eprintln(&format!("launchd: {e}"));
                return Ok(1);
            }
            util2::println(&format!(
                "kit trace: {domain}/{} serves {} on http://127.0.0.1:{port}/ (at login, kept alive; log: {}){}",
                n.label,
                repo.main,
                n.log,
                reach()?
            ));
            return Ok(0);
        }
        if action == "uninstall" {
            launchd_unload(&n.label);
            let _ = fs::remove_file(&plist);
            util2::println(&format!("kit trace: {} removed", n.label));
            return Ok(0);
        }
        util2::println(&format!("{}: {} · {} · log: {}", n.label, service_state(repo), all_urls()?, n.log));
        return Ok(0);
    }
    let unit = join(&home, &format!(".config/systemd/user/{}", n.unit));
    if action == "install" {
        let q = |s: &str| format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""));
        let exec: Vec<String> = args.iter().map(|a| q(a)).collect();
        let body = format!(
            "[Unit]\nDescription=kit trace: {main}\n\n[Service]\nExecStart={exec}\nWorkingDirectory={main}\nRestart=always\nRestartSec=5\nStandardOutput=append:{log}\nStandardError=append:{log}\n\n[Install]\nWantedBy=default.target\n",
            main = repo.main,
            exec = exec.join(" "),
            log = n.log
        );
        if flag(opts, "dry-run") {
            util2::println(&body);
            return Ok(0);
        }
        fs::create_dir_all(dirname(&unit)).map_err(|e| e.to_string())?;
        fs::write(&unit, &body).map_err(|e| e.to_string())?;
        run_cmd(&["systemctl", "--user", "daemon-reload"]);
        let r = run_cmd(&["systemctl", "--user", "enable", "--now", &n.unit]);
        if r.0 != 0 {
            util2::eprintln(&format!("systemd: {}", r.1));
            return Ok(1);
        }
        util2::println(&format!(
            "kit trace: {} serves {} on http://127.0.0.1:{port}/ (log: {}){}. To start at boot without a login: loginctl enable-linger $USER",
            n.unit,
            repo.main,
            n.log,
            reach()?
        ));
        return Ok(0);
    }
    if action == "uninstall" {
        run_cmd(&["systemctl", "--user", "disable", "--now", &n.unit]);
        let _ = fs::remove_file(&unit);
        util2::println(&format!("kit trace: {} removed", n.unit));
        return Ok(0);
    }
    util2::println(&format!("{}: {} · {} · log: {}", n.unit, service_state(repo), all_urls()?, n.log));
    Ok(0)
}

// ---------------------------------------------------------------- status

/// "12s", "5m", "3h" (NaN in, NaN out, as in JS).
pub fn ago(ms: f64) -> String {
    let s = js_round(0f64.max(ms / 1000.0));
    let s = if ms.is_nan() { f64::NAN } else { s };
    let f = |x: f64| if x.is_nan() { "NaN".to_string() } else { util2::js_number(x) };
    if s < 90.0 {
        format!("{}s", f(s))
    } else if s < 5400.0 {
        format!("{}m", f(js_round(s / 60.0)))
    } else {
        format!("{}h", f(js_round(s / 3600.0)))
    }
}

fn status(repo: &Repo) -> Res<i32> {
    let port = cfg_port(&config(&repo.main)?);
    let p = util2::js_number(port);
    let answering = http_request(&format!("http://127.0.0.1:{p}/__trace/version"), "GET", &[], &[], Duration::from_millis(800))
        .is_ok_and(|r| (200..300).contains(&r.status));
    let u = urls(&repo.main)?;
    let cs = Store::new(&repo.state)?.read();
    let held: Vec<&Json> = cs.iter().filter(|c| claimed(c)).collect();
    let open = cs.iter().filter(|c| c.get("state").and_then(Json::as_str) != Some("done") && !claimed(c)).count();
    let done = cs.iter().filter(|c| c.get("state").and_then(Json::as_str) == Some("done")).count();
    let w = watcher(repo);
    let held_list = if held.is_empty() {
        String::new()
    } else {
        format!(
            " ({})",
            held.iter()
                .map(|c| format!(
                    "{} by {}, {}",
                    js_string_or(c.get("id"), "undefined"),
                    js_string_or(c.get("claimed_by"), "undefined"),
                    ago(now() - date_parse(c.get("claimed_at")))
                ))
                .collect::<Vec<_>>()
                .join("; ")
        )
    };
    let pid = w.pid.as_ref().map(js_string).unwrap_or_default();
    let watcher_line = if w.alive {
        format!("alive (pid {pid}, beat {} ago)", ago(w.age))
    } else if js_truthy(w.pid.as_ref()) {
        format!("none (last beat {} ago, pid {pid})", ago(w.age))
    } else {
        "none".into()
    };
    util2::println(
        &[
            format!(
                "kit trace {}: service {} · {}",
                basename(&repo.main),
                service_state(repo),
                if answering { format!("answering on :{p}") } else { format!("nothing answering on :{p}") }
            ),
            format!(
                "  {}{}",
                u.iter().map(|(url, kind)| format!("{url} ({kind})")).collect::<Vec<_>>().join("  "),
                if u.len() == 1 { format!("  ({LOCAL_ONLY})") } else { String::new() }
            ),
            format!("  comments: {open} open · {} claimed{held_list} · {done} done", held.len()),
            format!("  watcher: {watcher_line}"),
        ]
        .join("\n"),
    );
    Ok(0)
}

// ---------------------------------------------------------------- CLI

/// server.ts's parse(): `--open`/`--dry-run` are flags, every other `--k` takes the next word.
pub fn parse(argv: &[String]) -> (Opts, Vec<String>) {
    let mut opts = Vec::new();
    let mut pos = Vec::new();
    let mut i = 0;
    while i < argv.len() {
        let a = &argv[i];
        if let Some(k) = a.strip_prefix("--") {
            if k == "open" || k == "dry-run" {
                opts.push((k.to_string(), Opt::Flag));
            } else {
                i += 1;
                opts.push((k.to_string(), Opt::Val(argv.get(i).cloned())));
            }
        } else {
            pos.push(a.clone());
        }
        i += 1;
    }
    (opts, pos)
}

/// The help: server.ts's leading comment.
pub fn help() -> String {
    let head = SERVER_TS.split("*/").next().unwrap_or("");
    head.replacen("#!/usr/bin/env bun\n/*", "", 1).trim_end().to_string()
}

fn main(argv: &[String]) -> Res<i32> {
    if argv.first().is_some_and(|a| a == "-h" || a == "--help") {
        util2::println(&help());
        return Ok(0);
    }
    let first = argv.first().map(String::as_str).unwrap_or("");
    let cmd = if COMMANDS.contains(&first) { first } else { "serve" };
    let (opts, pos) = parse(if cmd == first { &argv[1..] } else { argv });
    if ["claim", "unclaim", "done", "note", "reopen", "rm"].contains(&cmd) {
        let Some(id) = pos.first() else { return Err(format!("kit trace {cmd} ID")) };
        let words = &pos[1..];
        let store = Store::new(&repo_of(opt(&opts, "repo"))?.state)?;
        let missing = || {
            util2::eprintln(&format!("kit trace: no comment {id}"));
            Ok(1)
        };
        if cmd == "claim" {
            let by = opt(&opts, "by")
                .map(String::from)
                .or_else(|| std::env::var("KIT_TRACE_BY").ok())
                .unwrap_or_else(|| format!("agent-{}", unsafe { libc::getppid() }));
            return match store.claim(id, &by)? {
                Err(e) => {
                    util2::eprintln(&format!("kit trace: {e}"));
                    Ok(1)
                }
                Ok(c) => {
                    util2::println(&show(&c));
                    Ok(0)
                }
            };
        }
        if cmd == "unclaim" {
            return match store.unclaim(id)? {
                None => missing(),
                Some(c) => {
                    util2::println(&show(&c));
                    Ok(0)
                }
            };
        }
        if cmd == "rm" {
            return if store.remove(id)? {
                util2::println(&format!("removed {id}"));
                Ok(0)
            } else {
                missing()
            };
        }
        let joined = words.join(" ");
        let note = if !joined.is_empty() { Some(joined) } else { opt(&opts, "note").filter(|n| !n.is_empty()).map(String::from) };
        let mut patch = Json::obj();
        match cmd {
            "done" => patch.set("state", Json::str("done")),
            "reopen" => patch.set("state", Json::str("open")),
            _ => {}
        }
        if cmd != "reopen" {
            if let Some(n) = note {
                patch.set("note", Json::Str(n));
            }
        }
        return match store.update(id, &patch)? {
            None => missing(),
            Some(c) => {
                util2::println(&show(&c));
                Ok(0)
            }
        };
    }
    if cmd == "service" {
        let repo = repo_of(pos.get(1).map(String::as_str))?;
        return service(pos.first().map_or("status", String::as_str), &repo, &opts);
    }
    let repo = repo_of(pos.first().map(String::as_str))?;
    let mut opts = opts;
    if let Some(r) = opt(&opts, "root").map(String::from) {
        opts.push(("root".into(), Opt::Val(Some(resolve_from(&cwd(), &r)))));
    }
    match cmd {
        "serve" => serve(repo, &opts),
        "status" => status(&repo),
        "url" => {
            let u = urls(&repo.main)?;
            if u.len() == 1 {
                util2::eprintln(&format!("kit trace: {LOCAL_ONLY}"));
            }
            util2::println(&u[0].0);
            Ok(0)
        }
        "watch" | "wait" => watch_comments(&repo, opt(&opts, "page"), cmd == "wait"),
        _ => {
            let page = opt(&opts, "page").filter(|p| !p.is_empty());
            let open = flag(&opts, "open");
            let cs: Vec<Json> = Store::new(&repo.state)?
                .read()
                .into_iter()
                .filter(|c| page.is_none_or(|p| c.get("page") == Some(&Json::str(p))))
                .filter(|c| !open || c.get("state").and_then(Json::as_str) != Some("done"))
                .collect();
            util2::println(&util2::js_stringify(&Json::Arr(cs), Some(2)));
            Ok(0)
        }
    }
}

/// True when `serve` would load a Bun routes module.
fn wants_bun(argv: &[String]) -> bool {
    let first = argv.first().map(String::as_str).unwrap_or("");
    if first == "-h" || first == "--help" {
        return false;
    }
    let cmd = if COMMANDS.contains(&first) { first } else { "serve" };
    if cmd != "serve" {
        return false;
    }
    let (opts, pos) = parse(if cmd == first { &argv[1..] } else { argv });
    let Ok(repo) = repo_of(pos.first().map(String::as_str)) else { return false };
    let Ok(cfg) = config(&repo.top) else { return false };
    let cfg = merged(&cfg, &opts);
    if js_truthy(cfg.get("routes")) {
        util2::eprintln(&format!(
            "kit trace: [trace] routes = \"{}\" is a Bun module; serving with Bun (kit/trace/server.ts)",
            js_string_or(cfg.get("routes"), "")
        ));
        return true;
    }
    false
}

pub fn run(_cmd: &str, args: &[String]) -> Outcome {
    if wants_bun(args) {
        return Outcome::Exit(exec_bun(args));
    }
    Outcome::Exit(match main(args) {
        Ok(c) => c,
        Err(e) => {
            util2::eprintln(&format!("kit trace: {e}"));
            1
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::secret::tests::tempdir;

    fn store() -> (PathBuf, Store) {
        let d = tempdir("trace-store");
        let s = Store::new(&d.to_string_lossy()).unwrap();
        (d, s)
    }

    fn j(s: &str) -> Json {
        util2::parse_json(s).unwrap()
    }

    #[test]
    fn add_dedupes_a_double_submit_and_keeps_js_shapes() {
        let (_d, s) = store();
        let c = s.add(&j(r#"{"page":"/#/item/1","view":"tv","x":0.5,"y":0.25,"target":"play","text":" bigger "}"#)).unwrap();
        assert_eq!(c.get("text"), Some(&Json::str("bigger")));
        let again = s.add(&j(r#"{"page":"/#/item/1","view":"tv","x":0.5,"y":0.25,"target":"play","text":"bigger"}"#)).unwrap();
        assert_eq!(again.get("id"), c.get("id"));
        let file = fs::read_to_string(&s.file).unwrap();
        assert!(file.starts_with("[\n {\n  \"id\": \""), "{file}");
        assert!(file.contains("\n  \"x\": 0.5,\n  \"y\": 0.25,\n") && file.ends_with("}\n]\n"), "{file}");
        let keys: Vec<&str> = c.as_obj().unwrap().iter().map(|(k, _)| k.as_str()).collect();
        assert_eq!(keys, ["id", "at", "page", "view", "x", "y", "target", "text", "state"]);
        assert_eq!(c.get("id").and_then(Json::as_str).unwrap().len(), 6);
        let plain = s.add(&j(r#"{"text":"no element","element":"nope","x":"abc"}"#)).unwrap();
        assert!(plain.get("element").is_none());
        assert_eq!(util2::js_stringify(plain.get("x").unwrap(), None), "0");
        assert_eq!(plain.get("page"), Some(&Json::str("/")));
        let events = fs::read_to_string(s.log.clone()).unwrap();
        assert_eq!(events.lines().count(), 2);
        assert!(events.starts_with("{\"t\":\"") && events.contains("\",\"kind\":\"add\",\"id\":\""));
    }

    #[test]
    fn element_is_sanitised() {
        let el = j(r##"{"selector":"#app > button:nth-of-type(2)","tag":"BUTTON","id":null,"classes":["primary","big"],
            "text":"Save Save Save Save Save Save Save Save Save Save Save Save Save Save Save Save Save ","path":["main",".card"],
            "rect":{"x":10.4,"y":"20","w":80,"h":32},"offset":{"x":0.5,"y":7},"extra":"dropped"}"##);
        let e = element(Some(&el)).unwrap();
        assert_eq!(
            util2::js_stringify(&e, None),
            r##"{"selector":"#app > button:nth-of-type(2)","tag":"button","id":null,"classes":["primary","big"],"text":"Save Save Save Save Save Save Save Save Save Save Save Save Save Save Save Save ","path":["main",".card"],"rect":{"x":10,"y":20,"w":80,"h":32},"offset":{"x":0.5,"y":1}}"##
        );
        assert_eq!(e.get("text").and_then(Json::as_str).unwrap().chars().count(), 80);
        assert!(element(Some(&Json::str("nope"))).is_none());
        assert!(element(Some(&j("[1]"))).is_none());
        let e = element(Some(&j(r#"{"rect":[1],"id":"x","tag":5}"#))).unwrap();
        assert_eq!(util2::js_stringify(e.get("rect").unwrap(), None), r#"{"x":0,"y":0,"w":0,"h":0}"#);
        assert_eq!(e.get("tag"), Some(&Json::str("5")));
        assert_eq!(js_round(-2.5), -2.0);
    }

    #[test]
    fn update_claim_unclaim_remove() {
        let (_d, s) = store();
        let c = s.add(&j(r#"{"text":"x"}"#)).unwrap();
        let id = c.get("id").and_then(Json::as_str).unwrap().to_string();
        let claim = s.claim(&id, "sub-1").unwrap().unwrap();
        assert_eq!(claim.get("claimed_by"), Some(&Json::str("sub-1")));
        let e = s.claim(&id, "sub-2").unwrap().unwrap_err();
        assert!(e.starts_with(&format!("{id} is claimed by sub-1 since ")), "{e}");
        s.claim(&id, "sub-1").unwrap().unwrap();
        // A stale claim is free.
        let mut cs = s.read();
        cs[0].set("claimed_at", Json::str("2020-01-01T00:00:00.000Z"));
        s.write(&cs).unwrap();
        s.claim(&id, "sub-2").unwrap().unwrap();
        let u = s.unclaim(&id).unwrap().unwrap();
        assert!(u.get("claimed_by").is_none());
        s.claim(&id, "sub-3").unwrap().unwrap();
        let done = s.update(&id, &j(r#"{"state":"done","note":"fixed it"}"#)).unwrap().unwrap();
        assert_eq!(done.get("note"), Some(&Json::str("fixed it")));
        assert!(done.get("claimed_by").is_none() && done.get("done_at").is_some());
        assert_eq!(s.claim(&id, "x").unwrap().unwrap_err(), format!("{id} is done"));
        let open = s.update(&id, &j(r#"{"state":"open"}"#)).unwrap().unwrap();
        assert!(open.get("done_at").is_none());
        assert_eq!(s.claim("nope", "x").unwrap().unwrap_err(), "no comment nope");
        assert!(s.update("nope", &Json::obj()).unwrap().is_none());
        assert!(s.remove(&id).unwrap());
        assert!(!s.remove(&id).unwrap());
        assert!(s.read().is_empty());
    }

    #[test]
    fn inject_and_inside() {
        assert_eq!(inject("<html><HEAD></HEAD></html>"), format!("<html><HEAD>{TAG}</HEAD></html>"));
        assert_eq!(inject("<p>x</p>"), format!("<p>x</p>{TAG}"));
        let has = format!("x{TAG}");
        assert_eq!(inject(&has), has);
        let d = tempdir("trace-inside");
        let base = d.join("site");
        fs::create_dir_all(base.join("sub")).unwrap();
        fs::write(base.join("index.html"), "i").unwrap();
        fs::write(base.join("about.html"), "a").unwrap();
        fs::write(base.join("sub/index.html"), "s").unwrap();
        fs::write(base.join(".secret"), "s").unwrap();
        fs::write(d.join("outside"), "o").unwrap();
        let b = base.to_string_lossy().into_owned();
        assert_eq!(inside(&b, "/"), Some(format!("{b}/index.html")));
        assert_eq!(inside(&b, "/about"), Some(format!("{b}/about.html")));
        assert_eq!(inside(&b, "/sub/"), Some(format!("{b}/sub/index.html")));
        assert_eq!(inside(&b, "/../outside"), None);
        assert_eq!(inside(&b, "/.secret"), None);
        assert_eq!(url_path("/%2e%2e/.devkit.toml"), "/.devkit.toml");
        assert_eq!(url_path("/a/../b/./c"), "/b/c");
        assert_eq!(decode_uri("/a%20b"), Some("/a b".into()));
        assert_eq!(decode_uri("/%zz"), None);
    }

    #[test]
    fn urls_ago_parse_and_help() {
        let cfg = j(r#"{"host":"0.0.0.0","port":4000}"#);
        let u = urls_for(&cfg, &|| Some("100.9.9.9".into()), &|| Some("10.0.0.7".into()));
        assert_eq!(
            u,
            vec![
                ("http://100.9.9.9:4000/".to_string(), "tailscale"),
                ("http://10.0.0.7:4000/".to_string(), "lan"),
                ("http://127.0.0.1:4000/".to_string(), "local")
            ]
        );
        let u = urls_for(&Json::obj(), &|| Some("100.9.9.9".into()), &|| None);
        assert_eq!(u, vec![("http://127.0.0.1:12049/".to_string(), "local")]);
        let u = urls_for(&j(r#"{"host":"box.lan","port":"5"}"#), &|| None, &|| None);
        assert_eq!(u[0], ("http://box.lan:5/".to_string(), "host"));
        assert_eq!((ago(12_400.0), ago(100_000.0), ago(7_200_000.0), ago(-5.0)), ("12s".into(), "2m".into(), "2h".into(), "0s".into()));
        let (o, p) = parse(&["--open".into(), "x".into(), "--page".into(), "/a".into(), "--by".into()]);
        assert_eq!(p, ["x"]);
        assert_eq!(o, vec![("open".into(), Opt::Flag), ("page".into(), Opt::Val(Some("/a".into()))), ("by".into(), Opt::Val(None))]);
        let h = help();
        assert!(h.starts_with(" kit trace: pin comments") && h.ends_with("Proxy mode forwards plain HTTP (no websockets)."), "{h:.80}");
        assert_eq!(normalize("/a/b/../c/"), "/a/c/");
        assert_eq!(resolve_from("/r", "site"), "/r/site");
    }

    fn site(dir: &Path, proxy: Option<String>) -> Arc<Site> {
        let top = dir.to_string_lossy().into_owned();
        fs::create_dir_all(dir.join("site")).unwrap();
        fs::create_dir_all(dir.join("static")).unwrap();
        fs::create_dir_all(dir.join("shared")).unwrap();
        fs::write(dir.join("site/index.html"), "<html><head><title>x</title></head><body>hi</body></html>").unwrap();
        fs::write(dir.join("site/about.html"), "<p>about</p>").unwrap();
        fs::write(dir.join("static/style.css"), "body{}").unwrap();
        fs::write(dir.join("shared/logo.svg"), "<svg/>").unwrap();
        fs::write(dir.join(".devkit.toml"), "[trace]\n").unwrap();
        let cfg = j(r#"{"root":["site","static"],"mounts":{"/assets":"shared"}}"#);
        let t2 = top.clone();
        let abs = move |p: &str| resolve_from(&t2, p);
        let state = dir.join("state").to_string_lossy().into_owned();
        Arc::new(Site {
            repo: Repo { top: top.clone(), main: top.clone(), state: state.clone() },
            store: Store::new(&state).unwrap(),
            roots: if proxy.is_some() { vec![] } else { roots_of(&cfg, &abs) },
            mounts: mounts_of(&cfg, &abs),
            proxy,
            version: Arc::new(AtomicI64::new(1)),
            quiet: true,
        })
    }

    fn listen(site: Arc<Site>) -> u16 {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for c in l.incoming().flatten() {
                let s = site.clone();
                std::thread::spawn(move || serve_conn(&s, c));
            }
        });
        port
    }

    fn get(port: u16, path: &str) -> Resp {
        http_request(&format!("http://127.0.0.1:{port}{path}"), "GET", &[], &[], Duration::from_secs(5)).unwrap()
    }

    fn call(port: u16, method: &str, path: &str, body: &str) -> Resp {
        let h = vec![("content-type".to_string(), "application/json".to_string())];
        http_request(&format!("http://127.0.0.1:{port}{path}"), method, &h, body.as_bytes(), Duration::from_secs(5)).unwrap()
    }

    #[test]
    fn serves_roots_mounts_and_the_api_over_http() {
        let d = tempdir("trace-http");
        let port = listen(site(&d, None));
        let r = get(port, "/");
        let html = String::from_utf8_lossy(&r.body).into_owned();
        assert!(r.header("content-type").unwrap().contains("text/html"));
        assert!(html.find("/__trace/client.js").unwrap() < html.find("</head>").unwrap());
        assert!(String::from_utf8_lossy(&get(port, "/about").body).contains("/__trace/client.js"));
        assert_eq!(get(port, "/style.css").body, b"body{}");
        assert_eq!(get(port, "/assets/logo.svg").body, b"<svg/>");
        for bad in ["/../.devkit.toml", "/%2e%2e/.devkit.toml", "/.devkit.toml"] {
            assert_eq!(get(port, bad).status, 404, "{bad}");
        }
        assert!(String::from_utf8_lossy(&get(port, "/__trace/client.js").body).contains("devkitTrace"));
        assert_eq!(get(port, "/__trace/version").body, b"{\"v\":1}");
        let c = j(&String::from_utf8_lossy(&call(port, "POST", "/__trace/comments", r#"{"page":"/","text":"hello"}"#).body));
        let id = c.get("id").and_then(Json::as_str).unwrap().to_string();
        let listed = j(&String::from_utf8_lossy(&get(port, "/__trace/comments?page=%2F").body));
        assert_eq!(listed.as_arr().unwrap().len(), 1);
        assert_eq!(j(&String::from_utf8_lossy(&get(port, "/__trace/comments?page=/x").body)), Json::Arr(vec![]));
        let p = j(&String::from_utf8_lossy(&call(port, "PATCH", &format!("/__trace/comments/{id}"), r#"{"state":"done"}"#).body));
        assert_eq!(p.get("state"), Some(&Json::str("done")));
        assert_eq!(call(port, "PATCH", "/__trace/comments/nope", "{}").status, 404);
        assert_eq!(call(port, "DELETE", &format!("/__trace/comments/{id}"), "").body, b"{\"ok\":true}");
        assert_eq!(call(port, "DELETE", &format!("/__trace/comments/{id}"), "").status, 404);
        // Keep-alive: two requests on one connection.
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.write_all(b"GET /style.css HTTP/1.1\r\nhost: x\r\n\r\nGET /style.css HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n").unwrap();
        let mut all = String::new();
        s.read_to_string(&mut all).unwrap();
        assert_eq!(all.matches("body{}").count(), 2);
    }

    #[test]
    fn proxies_and_injects_html() {
        let up = TcpListener::bind("127.0.0.1:0").unwrap();
        let up_port = up.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for c in up.incoming().flatten() {
                let mut r = BufReader::new(c.try_clone().unwrap());
                let mut line = String::new();
                r.read_line(&mut line).unwrap();
                let mut h = String::new();
                while r.read_line(&mut h).is_ok_and(|n| n > 2) {
                    h.clear();
                }
                let path = line.split_whitespace().nth(1).unwrap_or("").to_string();
                let (ct, body) = if path.starts_with("/page") {
                    ("text/html", format!("<html><head></head>{path}</html>"))
                } else {
                    ("text/plain", "plain".to_string())
                };
                let mut w = c;
                let _ = write!(w, "HTTP/1.1 200 OK\r\ncontent-type: {ct}\r\ntransfer-encoding: chunked\r\n\r\n{:x}\r\n{body}\r\n0\r\n\r\n", body.len());
            }
        });
        let d = tempdir("trace-proxy");
        let port = listen(site(&d, Some(format!("http://127.0.0.1:{up_port}"))));
        let r = get(port, "/page?q=1");
        let body = String::from_utf8_lossy(&r.body).into_owned();
        assert!(body.contains("/page?q=1") && body.contains("/__trace/client.js"), "{body}");
        assert_eq!(r.header("cache-control"), Some("no-store"));
        assert_eq!(get(port, "/x.txt").body, b"plain");
        assert_eq!(get(port, "/__trace/version").body, b"{\"v\":null}");
        let d2 = tempdir("trace-proxy2");
        let port = listen(site(&d2, Some("https://example.invalid".into())));
        assert_eq!(get(port, "/").status, 502);
    }

    #[test]
    fn live_reload_bumps_the_version() {
        let d = tempdir("trace-reload");
        fs::write(d.join("a.html"), "a").unwrap();
        let v = Arc::new(AtomicI64::new(1));
        let _w = watch_dirs(&[d.to_string_lossy().into_owned()], v.clone()).unwrap();
        std::thread::sleep(Duration::from_millis(300));
        fs::write(d.join("a.html"), "changed").unwrap();
        for _ in 0..50 {
            if v.load(Ordering::SeqCst) != 1 {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        assert_ne!(v.load(Ordering::SeqCst), 1);
    }
}
