// The host account's `~/.ssh/authorized_keys`, read for admission by account
// key (CD11, #80; docs/plans/conch-direct.html §3 D1, §4). A device proves it
// can log in to the account the server runs as by signing a challenge with a
// key listed there. This module decides which listed keys may be used for
// that, and nothing else: it never logs in and never writes the file.
//
// Lines are OpenSSH's: `[options] <type> <base64> [comment]`, blank lines and
// `#` comments skipped. Only `ssh-ed25519` keys can be used, because that is
// the only key type the admission proof carries (hut-proto `keys`). ECDSA and
// RSA lines are skipped, not refused, and count as "not listed" for a key.
//
// Option rules. An entry is usable for a connection only if all of these hold;
// any other entry is skipped, and a skipped entry is simply not a listed key:
//   - `command=` is refused. A key forced to run a command is not a login.
//   - `restrict` is refused. It turns on every restriction at once, and the
//     per-option overrides (`port-forwarding` and the like) are not something
//     this server can honour, so the entry is not trusted to mean what it says.
//   - `expiry-time=` is refused. Its date is not checked here.
//   - `from=` must match the connection's remote address. Patterns are
//     comma-separated, `*` and `?` globs over the textual address, CIDR ranges,
//     and `!` negation (a matching negated pattern bars the connection). A
//     host name pattern cannot be resolved here, so it does not match; a `from=`
//     that bars the connection skips the entry.
//   - Only these options are allowed, and any other option skips the entry:
//     `no-agent-forwarding`, `no-port-forwarding`, `no-pty`, `no-user-rc`,
//     `no-X11-forwarding`, `agent-forwarding`, `port-forwarding`, `pty`,
//     `user-rc`, `X11-forwarding`, `permitopen=`, `permitlisten=`,
//     `environment=`, `tunnel=`. None of them changes what an admission proof
//     is, so they are allowed. The rule is fail-closed: an option not on the
//     list is an unknown restriction.
//   - `cert-authority` lines are CA keys, not account keys: skipped.

use std::io;
use std::net::IpAddr;
use std::path::{Path, PathBuf};

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use hut_proto::keys::{Algorithm, PublicKey};

/// The file, under the account's home.
pub fn path(home: &Path) -> PathBuf {
    home.join(".ssh").join("authorized_keys")
}

/// The ed25519 keys usable for admission from `remote`, and why each other
/// entry was skipped (line number and reason; never the key text).
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Usable {
    pub keys: Vec<PublicKey>,
    pub skipped: Vec<(usize, &'static str)>,
}

impl Usable {
    /// Whether `key` is one of the usable keys.
    pub fn lists(&self, key: &PublicKey) -> bool {
        self.keys.contains(key)
    }
}

/// The usable keys in `path`, for a connection from `remote`. A missing file
/// lists nothing; any other read error is returned.
pub fn read_usable(path: &Path, remote: IpAddr) -> io::Result<Usable> {
    match std::fs::read_to_string(path) {
        Ok(text) => Ok(usable(&text, remote)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Usable::default()),
        Err(e) => Err(e),
    }
}

/// The usable keys in `text` (an authorized_keys file), for `remote`.
pub fn usable(text: &str, remote: IpAddr) -> Usable {
    let mut out = Usable::default();
    for (index, line) in text.lines().enumerate() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        match entry(line, remote) {
            Ok(key) => out.keys.push(key),
            Err(why) => out.skipped.push((index + 1, why)),
        }
    }
    out
}

/// One entry: its key if it is usable from `remote`, else why not.
fn entry(line: &str, remote: IpAddr) -> Result<PublicKey, &'static str> {
    let (options, rest) = if is_key_type(line.split_whitespace().next().unwrap_or("")) {
        ("", line)
    } else {
        split_first_unquoted_space(line)
    };
    check_options(options, remote)?;
    let mut fields = rest.split_whitespace();
    let kind = fields.next().ok_or("no key")?;
    if kind == "cert-authority" {
        return Err("a CA key, not an account key");
    }
    if kind != "ssh-ed25519" {
        return Err("not an ed25519 key");
    }
    let blob = fields.next().ok_or("no key")?;
    ed25519_from_blob(blob).ok_or("the key does not decode")
}

fn is_key_type(word: &str) -> bool {
    word.starts_with("ssh-") || word.starts_with("ecdsa-") || word.starts_with("sk-")
}

/// Split at the first space outside double quotes: the options, and the rest.
fn split_first_unquoted_space(line: &str) -> (&str, &str) {
    let mut quoted = false;
    let mut escaped = false;
    for (i, c) in line.char_indices() {
        match c {
            _ if escaped => escaped = false,
            '\\' if quoted => escaped = true,
            '"' => quoted = !quoted,
            c if c.is_whitespace() && !quoted => return (&line[..i], line[i..].trim_start()),
            _ => {}
        }
    }
    ("", line)
}

/// Split an options field at its commas outside double quotes, unquoting each option's value.
fn options_list(options: &str) -> Vec<(String, Option<String>)> {
    let mut out = Vec::new();
    let mut current = String::new();
    let mut quoted = false;
    let mut escaped = false;
    for c in options.chars().chain(std::iter::once(',')) {
        if escaped {
            current.push(c);
            escaped = false;
        } else if quoted && c == '\\' {
            escaped = true;
        } else if c == '"' {
            quoted = !quoted;
        } else if c == ',' && !quoted {
            if !current.is_empty() {
                out.push(match current.split_once('=') {
                    Some((name, value)) => (name.to_string(), Some(value.to_string())),
                    None => (current.clone(), None),
                });
            }
            current.clear();
        } else {
            current.push(c);
        }
    }
    out
}

const ALLOWED: [&str; 14] = [
    "no-agent-forwarding",
    "no-port-forwarding",
    "no-pty",
    "no-user-rc",
    "no-X11-forwarding",
    "agent-forwarding",
    "port-forwarding",
    "pty",
    "user-rc",
    "X11-forwarding",
    "permitopen",
    "permitlisten",
    "environment",
    "tunnel",
];

/// The option rules (see the module comment). `Err` names the reason.
fn check_options(options: &str, remote: IpAddr) -> Result<(), &'static str> {
    for (name, value) in options_list(options) {
        match name.as_str() {
            "command" => return Err("command= forces a command, so it is not a login"),
            "restrict" => return Err("restrict is not honoured here"),
            "expiry-time" => return Err("expiry-time is not checked here"),
            "from" => {
                if !from_allows(value.as_deref().unwrap_or(""), remote) {
                    return Err("from= does not allow this address");
                }
            }
            n if ALLOWED.contains(&n) => {}
            _ => return Err("an option that is not supported"),
        }
    }
    Ok(())
}

/// OpenSSH's `from=` list: a matching `!` pattern bars the address; otherwise
/// a matching pattern admits it; with no matching pattern, it is barred.
pub fn from_allows(list: &str, remote: IpAddr) -> bool {
    let remote = remote.to_canonical();
    let text = remote.to_string();
    let mut allowed = false;
    for pattern in list.split(',').map(str::trim).filter(|p| !p.is_empty()) {
        let (negated, pattern) = match pattern.strip_prefix('!') {
            Some(p) => (true, p),
            None => (false, pattern),
        };
        if !pattern_matches(pattern, remote, &text) {
            continue;
        }
        if negated {
            return false;
        }
        allowed = true;
    }
    allowed
}

fn pattern_matches(pattern: &str, remote: IpAddr, text: &str) -> bool {
    if let Some((net, bits)) = pattern.split_once('/') {
        if let (Ok(net), Ok(bits)) = (net.parse::<IpAddr>(), bits.parse::<u32>()) {
            return in_cidr(remote, net, bits);
        }
    }
    glob(pattern, text)
}

fn in_cidr(addr: IpAddr, net: IpAddr, bits: u32) -> bool {
    match (addr.to_canonical(), net.to_canonical()) {
        (IpAddr::V4(a), IpAddr::V4(n)) if bits <= 32 => {
            let mask = if bits == 0 { 0 } else { u32::MAX << (32 - bits) };
            u32::from(a) & mask == u32::from(n) & mask
        }
        (IpAddr::V6(a), IpAddr::V6(n)) if bits <= 128 => {
            let mask = if bits == 0 { 0 } else { u128::MAX << (128 - bits) };
            u128::from(a) & mask == u128::from(n) & mask
        }
        _ => false,
    }
}

/// `*` and `?` glob match over bytes.
fn glob(pattern: &str, text: &str) -> bool {
    let (p, t) = (pattern.as_bytes(), text.as_bytes());
    let (mut pi, mut ti) = (0, 0);
    let (mut star, mut mark) = (None, 0);
    while ti < t.len() {
        if pi < p.len() && (p[pi] == b'?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == b'*' {
            star = Some(pi);
            mark = ti;
            pi += 1;
        } else if let Some(s) = star {
            pi = s + 1;
            mark += 1;
            ti = mark;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == b'*' {
        pi += 1;
    }
    pi == p.len()
}

/// The raw key from an OpenSSH base64 blob: `string "ssh-ed25519"`, then `string` (32 bytes).
fn ed25519_from_blob(blob: &str) -> Option<PublicKey> {
    let bytes = STANDARD.decode(blob).ok()?;
    let mut rest = bytes.as_slice();
    let kind = take_string(&mut rest)?;
    if kind != b"ssh-ed25519" {
        return None;
    }
    let raw = take_string(&mut rest)?;
    if !rest.is_empty() {
        return None;
    }
    PublicKey::new(Algorithm::Ed25519, raw.to_vec()).ok()
}

fn take_string<'a>(rest: &mut &'a [u8]) -> Option<&'a [u8]> {
    let len = u32::from_be_bytes(rest.get(..4)?.try_into().ok()?) as usize;
    let body = rest.get(4..4 + len)?;
    *rest = &rest[4 + len..];
    Some(body)
}

#[cfg(test)]
mod tests {
    use super::*;

    const LOCAL: IpAddr = IpAddr::V4(std::net::Ipv4Addr::new(192, 0, 2, 10));
    /// The base64 of an OpenSSH ed25519 public-key blob for `raw`.
    fn blob(raw: &[u8; 32]) -> String {
        let mut wire = Vec::new();
        for field in [&b"ssh-ed25519"[..], &raw[..]] {
            wire.extend_from_slice(&(field.len() as u32).to_be_bytes());
            wire.extend_from_slice(field);
        }
        STANDARD.encode(wire)
    }

    fn line(options: &str) -> String {
        let key = blob(&[7; 32]);
        if options.is_empty() {
            format!("ssh-ed25519 {key} host")
        } else {
            format!("{options} ssh-ed25519 {key} host")
        }
    }

    fn usable_from(text: &str) -> Usable {
        usable(text, LOCAL)
    }

    #[test]
    fn a_plain_ed25519_line_is_usable() {
        let u = usable_from(&line(""));
        assert_eq!(u.keys.len(), 1, "skipped: {:?}", u.skipped);
        assert!(u.lists(&u.keys[0]));
    }

    #[test]
    fn command_restrict_and_expiry_entries_are_skipped() {
        for opts in [r#"command="/bin/true""#, "restrict", "expiry-time=20991231"] {
            let u = usable_from(&line(opts));
            assert!(u.keys.is_empty(), "{opts} must not be usable");
            assert_eq!(u.skipped.len(), 1);
        }
    }

    #[test]
    fn a_quoted_command_with_a_comma_does_not_split_the_options() {
        let u = usable_from(&line(r#"command="a,pty" ,no-pty"#));
        assert!(u.keys.is_empty());
        assert_eq!(u.skipped.len(), 1);
    }

    #[test]
    fn from_admits_a_matching_address_and_bars_others() {
        assert_eq!(usable_from(&line("from=\"192.0.2.*\"")).keys.len(), 1);
        assert_eq!(usable_from(&line("from=\"198.51.100.0/24\"")).keys.len(), 0);
        assert_eq!(usable_from(&line("from=\"192.0.2.0/24,!192.0.2.10\"")).keys.len(), 0, "a negated match bars");
        assert_eq!(usable_from(&line("from=\"laptop.example\"")).keys.len(), 0, "a host name cannot be matched here");
    }

    #[test]
    fn unknown_options_and_other_key_types_are_skipped() {
        assert_eq!(usable_from(&line("principals=\"x\"")).keys.len(), 0);
        let text = "ecdsa-sha2-nistp256 AAAA host\nssh-rsa AAAA host\n";
        let u = usable_from(text);
        assert!(u.keys.is_empty());
        assert_eq!(u.skipped.len(), 2);
    }

    #[test]
    fn comments_blank_lines_and_a_missing_file_list_nothing_or_the_right_keys() {
        let text = format!("# a comment\n\n{}\n", line("no-pty"));
        assert_eq!(usable_from(&text).keys.len(), 1);
        let missing = read_usable(Path::new("/nonexistent/authorized_keys"), LOCAL).unwrap();
        assert_eq!(missing, Usable::default());
    }
}
