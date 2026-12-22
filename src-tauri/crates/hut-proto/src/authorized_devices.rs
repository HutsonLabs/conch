// `authorized_devices`: the devices admitted to a conch-server account
// (docs/plans/conch-direct.html, §4). A device enrolled with its key or its
// password gets a line here, so later connects need no credentials. This module
// is the file's text format only. Atomic writes and the private-file check are
// conch-server's (#6).
//
// One device per line, four space-separated fields:
//
//   <key>  <added_at>  <how>  <label>
//
//   key       `ed25519:<base64>` (see `keys`)
//   added_at  unix seconds
//   how       `key` or `password` (see `admission::AdmitMethod`)
//   label     the rest of the line, verbatim: a name for the device, may hold spaces
//
// Blank lines and lines starting with `#` are comments. The label may not hold a
// line break, and must not be empty, so every line round-trips.

use std::fmt;

use crate::admission::AdmitMethod;
use crate::keys::{KeyError, PublicKey};

/// One admitted device.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Device {
    pub key: PublicKey,
    /// Unix seconds when the device was admitted.
    pub added_at: u64,
    pub how: AdmitMethod,
    pub label: String,
}

/// The whole file, in order.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AuthorizedDevices {
    pub devices: Vec<Device>,
}

/// A line that does not parse, or a device that cannot be written.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DevicesError {
    /// 1-based line number; 0 when writing.
    pub line: usize,
    pub reason: String,
}

impl fmt::Display for DevicesError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.line == 0 {
            write!(f, "authorized_devices: {}", self.reason)
        } else {
            write!(f, "authorized_devices line {}: {}", self.line, self.reason)
        }
    }
}

impl std::error::Error for DevicesError {}

const HEADER: &str = "# conch-server authorized devices: <key> <added_at> <how> <label>";

impl AuthorizedDevices {
    /// Parse the file's text.
    pub fn parse(text: &str) -> Result<Self, DevicesError> {
        let mut devices = Vec::new();
        for (i, raw) in text.lines().enumerate() {
            let line_no = i + 1;
            if raw.trim().is_empty() || raw.starts_with('#') {
                continue;
            }
            let err = |reason: String| DevicesError { line: line_no, reason };
            let mut fields = raw.splitn(4, ' ');
            let (Some(key), Some(when), Some(how), Some(label)) =
                (fields.next(), fields.next(), fields.next(), fields.next())
            else {
                return Err(err("expected 4 fields: <key> <added_at> <how> <label>".into()));
            };
            let key: PublicKey = key.parse().map_err(|e: KeyError| err(e.to_string()))?;
            let added_at: u64 = when.parse().map_err(|_| err(format!("added_at {when:?} is not unix seconds")))?;
            let how = AdmitMethod::from_name(how).ok_or_else(|| err(format!("unknown method {how:?}")))?;
            if label.is_empty() {
                return Err(err("label is empty".into()));
            }
            devices.push(Device { key, added_at, how, label: label.to_string() });
        }
        Ok(Self { devices })
    }

    /// Serialize to the file's text, header first, one device per line, with a trailing newline.
    /// Fails if a label is empty or holds a line break.
    pub fn to_text(&self) -> Result<String, DevicesError> {
        let mut out = String::from(HEADER);
        out.push('\n');
        for (i, d) in self.devices.iter().enumerate() {
            if d.label.is_empty() {
                return Err(DevicesError { line: 0, reason: format!("device {} has an empty label", i + 1) });
            }
            if d.label.contains(['\n', '\r']) {
                return Err(DevicesError { line: 0, reason: format!("device {} label holds a line break", i + 1) });
            }
            out.push_str(&format!("{} {} {} {}\n", d.key, d.added_at, d.how.name(), d.label));
        }
        Ok(out)
    }
}
