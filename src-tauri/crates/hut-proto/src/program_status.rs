// OSC 7501, the Program Status Protocol (docs/rex/build/program-status.md):
// any program, not only an agent with hooks, tells the terminal it is idle,
// working, blocked on the user, done or failed, and why. The holder keeps
// each pane's records (conch-server `hold`, in its `HolderRecord`), and the
// daemon and the app pass them on to the UI (#61).
//
// Three pure pieces, shared by the holder, the daemon and the app:
//
// - `parse_report`: one report's body (what follows `7501;`) by the
//   protocol's rules: `key=value` pairs split on `:`, malformed pairs
//   skipped, unknown keys ignored, the last of a repeated key winning,
//   `msg`/`title` standard base64 of single-line UTF-8 (padding optional),
//   and a report that breaks a limit, doesn't decode or carries a control
//   character discarded whole.
// - `Records`: a terminal's set of records, one per id. A report replaces
//   its record whole; `clear` removes a record and those beneath it; a new
//   shell prompt (OSC 133 `A`) drops `working` and `blocked`, while `done`,
//   `error` and `idle` stay; a full reset (RIS) drops everything. Past
//   `MAX_RECORDS` the least recently updated goes.
// - `Scan`: finds, in a pane's output as it is read, the OSC 7501 reports,
//   the OSC 133 `A` prompts and RIS, in order, across reads. It only looks:
//   the bytes go on to the terminal untouched.

use base64::engine::general_purpose::{GeneralPurpose, GeneralPurposeConfig};
use base64::engine::DecodePaddingMode;
use base64::Engine as _;
use serde::{Deserialize, Serialize};

/// The OSC number.
pub const OSC: &str = "7501";

/// The whole sequence, `OSC` through `ST`, at most.
pub const MAX_SEQUENCE: usize = 4096;
/// Records a terminal keeps (the protocol's floor; it allows up to 256).
pub const MAX_RECORDS: usize = 64;
const MAX_KEY: usize = 16;
const MAX_MSG_ENCODED: usize = 2732;
const MAX_MSG: usize = 2048;
const MAX_TITLE_ENCODED: usize = 256;
const MAX_TITLE: usize = 192;
const MAX_APP: usize = 32;
const MAX_ID: usize = 128;
const MAX_SEGMENT: usize = 32;
const MAX_DEPTH: usize = 8;

/// What the holder answers `OSC 7501 ; ? ST` with.
pub const QUERY_REPLY: &[u8] = b"\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\";

/// A record's state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Idle,
    Working,
    Done,
    Blocked,
    Error,
}

/// What a `blocked` record waits for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Permission,
    Question,
    Auth,
}

/// One record: the keys of the last report for its id.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StatusRecord {
    /// None for the root record.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub state: State,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<Kind>,
    /// 0 to 100; None is indeterminate.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app: Option<String>,
    /// Decoded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// Decoded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub msg: Option<String>,
}

/// One parsed report.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Report {
    /// Replace the record it names.
    Set(StatusRecord),
    /// Remove the record and every one beneath it; with no id, all of them.
    Clear { id: Option<String> },
    /// Feature detection: `OSC 7501 ; ? ST`.
    Query,
}

fn value_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b"_.,+/=-".contains(&b)
}

fn name_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b"_.+-".contains(&b)
}

fn valid_id(id: &str) -> bool {
    let segs: Vec<&str> = id.split('/').collect();
    id.len() <= MAX_ID
        && segs.len() <= MAX_DEPTH
        && segs.iter().all(|s| !s.is_empty() && s.len() <= MAX_SEGMENT && s.bytes().all(name_byte))
}

/// Standard base64, padding optional.
const B64: GeneralPurpose = GeneralPurpose::new(
    &base64::alphabet::STANDARD,
    GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent),
);

/// A free-text value: None (the report is discarded) when it is too long
/// either side of decoding, doesn't decode, isn't UTF-8 or holds a control
/// character.
fn text(value: &str, max_encoded: usize, max: usize) -> Option<String> {
    if value.len() > max_encoded {
        return None;
    }
    let bytes = B64.decode(value).ok()?;
    if bytes.len() > max {
        return None;
    }
    let s = String::from_utf8(bytes).ok()?;
    (!s.chars().any(char::is_control)).then_some(s)
}

/// Parse one report's body, what follows `7501;`. None when the report is
/// to be ignored: discarded by a limit or a bad value, no or an unknown
/// `state`, or a malformed `id`.
pub fn parse_report(body: &str) -> Option<Report> {
    if body.len() > MAX_SEQUENCE {
        return None;
    }
    if body.trim() == "?" {
        return Some(Report::Query);
    }
    let mut pairs: Vec<(&str, &str)> = Vec::new();
    for pair in body.split(':') {
        let Some((key, value)) = pair.split_once('=') else { continue };
        let (key, value) = (key.trim(), value.trim());
        if key.len() > MAX_KEY {
            return None;
        }
        if key.is_empty() || !key.bytes().all(|b| b.is_ascii_lowercase()) || !value.bytes().all(value_byte) {
            continue;
        }
        pairs.retain(|(k, _)| *k != key);
        pairs.push((key, value));
    }
    let get = |k: &str| pairs.iter().find(|(key, _)| *key == k).map(|(_, v)| *v);

    let id = match get("id") {
        Some(id) if valid_id(id) => Some(id.to_string()),
        Some(_) => return None,
        None => None,
    };
    let state = match get("state")? {
        "clear" => return Some(Report::Clear { id }),
        "idle" => State::Idle,
        "working" => State::Working,
        "done" => State::Done,
        "blocked" => State::Blocked,
        "error" => State::Error,
        _ => return None,
    };
    let msg = match get("msg") {
        Some(v) => Some(text(v, MAX_MSG_ENCODED, MAX_MSG)?),
        None => None,
    };
    let title = match get("title") {
        Some(v) => Some(text(v, MAX_TITLE_ENCODED, MAX_TITLE)?),
        None => None,
    };
    let kind = match (state, get("kind")) {
        (State::Blocked, Some("permission")) => Some(Kind::Permission),
        (State::Blocked, Some("question")) => Some(Kind::Question),
        (State::Blocked, Some("auth")) => Some(Kind::Auth),
        _ => None,
    };
    let progress = match (state, get("progress")) {
        (State::Working | State::Blocked, Some(p)) if !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()) => {
            p.parse::<u8>().ok().filter(|p| *p <= 100)
        }
        _ => None,
    };
    let app = get("app").filter(|a| !a.is_empty() && a.len() <= MAX_APP && a.bytes().all(name_byte)).map(String::from);
    Some(Report::Set(StatusRecord { id, state, kind, progress, app, title, msg }))
}

/// The body (what follows `7501;`) of a report that sets `rec`: what a
/// program writes to say it, and what `conch status` writes for the pane
/// it names. `parse_report` reads it back as `rec`, or None when `rec` breaks
/// a limit (a title or message too long, an id or app malformed).
pub fn report_body(rec: &StatusRecord) -> String {
    let state = match rec.state {
        State::Idle => "idle",
        State::Working => "working",
        State::Done => "done",
        State::Blocked => "blocked",
        State::Error => "error",
    };
    let mut body = format!("state={state}");
    if let Some(id) = &rec.id {
        body.push_str(&format!(":id={id}"));
    }
    if let Some(kind) = rec.kind {
        let kind = match kind {
            Kind::Permission => "permission",
            Kind::Question => "question",
            Kind::Auth => "auth",
        };
        body.push_str(&format!(":kind={kind}"));
    }
    if let Some(p) = rec.progress {
        body.push_str(&format!(":progress={p}"));
    }
    if let Some(app) = &rec.app {
        body.push_str(&format!(":app={app}"));
    }
    if let Some(title) = &rec.title {
        body.push_str(&format!(":title={}", B64.encode(title)));
    }
    if let Some(msg) = &rec.msg {
        body.push_str(&format!(":msg={}", B64.encode(msg)));
    }
    body
}

/// The whole sequence for `body`: `ESC ] 7501 ; body ST`.
pub fn sequence(body: &str) -> Vec<u8> {
    format!("\x1b]{OSC};{body}\x1b\\").into_bytes()
}

/// A terminal's records, least recently updated first.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Records {
    list: Vec<StatusRecord>,
}

impl Records {
    pub fn list(&self) -> &[StatusRecord] {
        &self.list
    }

    /// Apply a report; true if the records changed. A query changes none.
    pub fn apply(&mut self, report: Report) -> bool {
        match report {
            Report::Query => false,
            Report::Clear { id: None } => self.reset(),
            Report::Clear { id: Some(id) } => {
                let below = format!("{id}/");
                let before = self.list.len();
                self.list.retain(|r| r.id.as_deref().is_none_or(|i| i != id && !i.starts_with(&below)));
                self.list.len() != before
            }
            Report::Set(rec) => {
                let at = self.list.iter().position(|r| r.id == rec.id);
                if at == Some(self.list.len().wrapping_sub(1)) && self.list.last() == Some(&rec) {
                    return false;
                }
                if let Some(at) = at {
                    self.list.remove(at);
                }
                self.list.push(rec);
                if self.list.len() > MAX_RECORDS {
                    self.list.remove(0);
                }
                true
            }
        }
    }

    /// A new shell prompt began: `working` and `blocked` records go.
    pub fn prompt(&mut self) -> bool {
        let before = self.list.len();
        self.list.retain(|r| !matches!(r.state, State::Working | State::Blocked));
        self.list.len() != before
    }

    /// A full reset (RIS): every record goes.
    pub fn reset(&mut self) -> bool {
        let had = !self.list.is_empty();
        self.list.clear();
        had
    }

    /// Take what `Scan` saw; true if the records changed. A query is the
    /// caller's to answer.
    pub fn on(&mut self, seen: &Seen) -> bool {
        match seen {
            Seen::Report(body) => parse_report(body).is_some_and(|r| self.apply(r)),
            Seen::Prompt => self.prompt(),
            Seen::Reset => self.reset(),
        }
    }
}

/// What `Scan` found in the output.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Seen {
    /// An OSC 7501 report's body, what follows `7501;`.
    Report(String),
    /// OSC 133 `A`: a new shell prompt.
    Prompt,
    /// RIS, `ESC c`.
    Reset,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum Mode {
    #[default]
    Ground,
    Esc,
    Osc,
    /// An ESC inside an OSC: `\` ends it.
    OscEsc,
}

/// The OSC 7501 / OSC 133 `A` / RIS finder over a byte stream.
#[derive(Debug, Clone, Default)]
pub struct Scan {
    mode: Mode,
    buf: Vec<u8>,
    /// The OSC outgrew `MAX_SEQUENCE`: it is skipped to its end.
    over: bool,
}

impl Scan {
    /// Look through `bytes`, the next of the stream, calling `seen` for
    /// each thing found, in order.
    pub fn feed(&mut self, bytes: &[u8], mut seen: impl FnMut(Seen)) {
        for &b in bytes {
            match self.mode {
                Mode::Ground => {
                    if b == 0x1b {
                        self.mode = Mode::Esc;
                    }
                }
                Mode::Esc => self.escape(b, &mut seen),
                Mode::Osc => match b {
                    0x07 => self.end(&mut seen),
                    0x1b => self.mode = Mode::OscEsc,
                    // CAN and SUB cancel the sequence.
                    0x18 | 0x1a => self.mode = Mode::Ground,
                    _ => {
                        // `ESC ]`, the body, and the two-byte ST.
                        if self.buf.len() + 4 >= MAX_SEQUENCE {
                            self.over = true;
                        } else {
                            self.buf.push(b);
                        }
                    }
                },
                Mode::OscEsc => {
                    if b == b'\\' {
                        self.end(&mut seen);
                    } else {
                        // The OSC is cut short; this ESC starts something new.
                        self.escape(b, &mut seen);
                    }
                }
            }
        }
    }

    /// The byte after an ESC.
    fn escape(&mut self, b: u8, seen: &mut impl FnMut(Seen)) {
        self.mode = match b {
            b']' => {
                self.buf.clear();
                self.over = false;
                Mode::Osc
            }
            b'c' => {
                seen(Seen::Reset);
                Mode::Ground
            }
            0x1b => Mode::Esc,
            _ => Mode::Ground,
        };
    }

    fn end(&mut self, seen: &mut impl FnMut(Seen)) {
        self.mode = Mode::Ground;
        if self.over {
            return;
        }
        let body = &self.buf[..];
        if let Some(rest) = body.strip_prefix(b"7501;") {
            if let Ok(s) = std::str::from_utf8(rest) {
                seen(Seen::Report(s.to_string()));
            }
        } else if body == b"133;A" || body.starts_with(b"133;A;") {
            seen(Seen::Prompt);
        }
    }
}
