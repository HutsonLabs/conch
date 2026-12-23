// Finding conch servers to add (CD16, #85; docs/plans/conch-direct.html §3 D6).
//
// Three ways to find a server, each yielding `Candidate`s:
// - the LAN: an mDNS browse for `_conch._tcp` (conch-server's `discovery`
//   announces it while the direct listener is on). A LAN candidate carries the
//   server's identity fingerprint from the TXT record;
// - the tailnet: `probe_tailnet` connects to the conch port on each given
//   tailnet address with a short timeout. An open port is a candidate with no
//   fingerprint, since learning the identity needs the direct link's handshake,
//   which happens at connect time, not here;
// - a typed address: `normalize_address` (host, host:port, or [IPv6]:port, the
//   port defaulting to 7488), then `typed_candidate`.
//
// Discovery only returns candidates. It does not connect to a server for
// admission, pin a key, or save anything; the app's "Add server" list shows
// what these find, and the direct link does the rest. `dedupe` merges
// candidates that name the same identity (by fingerprint), or the same address
// and port when one side has no fingerprint.

use std::fmt;
use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::time::{Duration, Instant};

use mdns_sd::{ResolvedService, ServiceDaemon, ServiceEvent};
use tokio::net::TcpStream;
use tokio::task::JoinSet;

/// The DNS-SD service type the server announces (`conch_server::discovery`).
pub const SERVICE_TYPE: &str = "_conch._tcp.local.";

/// The TXT record format this client reads. Other versions are skipped.
pub const TXT_VERSION: &str = "1";

/// The port a server listens on unless the address names another (`remote.direct.port`).
pub const DEFAULT_PORT: u16 = crate::tailnet::DEFAULT_PORT;

/// Where a candidate came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    /// An mDNS announce on the LAN.
    Lan,
    /// An open conch port on a tailnet address.
    Tailnet,
    /// An address the person typed.
    Typed,
}

/// A server that discovery found, not yet connected to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Candidate {
    /// An IP literal, or a name for a typed or tailnet address.
    pub address: String,
    pub port: u16,
    /// The server's identity fingerprint (`ed25519:SHA256:…`), when the
    /// announce or the person's address gave one. `None` for a tailnet probe.
    pub fingerprint: Option<String>,
    pub source: Source,
}

/// A typed address split into its host and port.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TypedAddress {
    /// An IP literal (IPv6 without brackets, canonical form), or a host name.
    pub host: String,
    pub port: u16,
}

/// Why a typed address was refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AddressError {
    Empty,
    /// The host is missing, malformed, or an IPv6 address written without brackets around a port.
    BadHost(String),
    /// The port is missing, not a number, or outside 1 to 65535.
    BadPort(String),
}

impl fmt::Display for AddressError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            AddressError::Empty => write!(f, "enter a host name or address"),
            AddressError::BadHost(h) => write!(f, "not a valid host: {h:?}"),
            AddressError::BadPort(p) => write!(f, "not a valid port: {p:?}"),
        }
    }
}

impl std::error::Error for AddressError {}

/// Parse a typed address: `host`, `host:port`, `[v6]`, `[v6]:port`, or a bare
/// IPv6 address (which has no port, since its colons are ambiguous). The port
/// defaults to [`DEFAULT_PORT`]. Surrounding white space is ignored.
pub fn normalize_address(input: &str) -> Result<TypedAddress, AddressError> {
    let text = input.trim();
    if text.is_empty() {
        return Err(AddressError::Empty);
    }
    if let Some(rest) = text.strip_prefix('[') {
        let (inside, after) = rest
            .split_once(']')
            .ok_or_else(|| AddressError::BadHost(text.to_string()))?;
        let v6: Ipv6Addr = inside
            .parse()
            .map_err(|_| AddressError::BadHost(inside.to_string()))?;
        let port = match after {
            "" => DEFAULT_PORT,
            p => parse_port(
                p.strip_prefix(':')
                    .ok_or_else(|| AddressError::BadPort(after.to_string()))?,
            )?,
        };
        return Ok(TypedAddress {
            host: v6.to_string(),
            port,
        });
    }
    if text.matches(':').count() > 1 {
        // A bare IPv6 address: no port, since its colons are the address's own.
        let v6: Ipv6Addr = text
            .parse()
            .map_err(|_| AddressError::BadHost(text.to_string()))?;
        return Ok(TypedAddress {
            host: v6.to_string(),
            port: DEFAULT_PORT,
        });
    }
    match text.split_once(':') {
        Some((host, port)) => Ok(TypedAddress {
            host: host_name(host)?,
            port: parse_port(port)?,
        }),
        None => Ok(TypedAddress {
            host: host_name(text)?,
            port: DEFAULT_PORT,
        }),
    }
}

fn parse_port(text: &str) -> Result<u16, AddressError> {
    match text.parse::<u16>() {
        Ok(p) if p != 0 => Ok(p),
        _ => Err(AddressError::BadPort(text.to_string())),
    }
}

/// A host that is an IPv4 literal or a DNS-style name.
fn host_name(text: &str) -> Result<String, AddressError> {
    let bad = || AddressError::BadHost(text.to_string());
    if let Ok(v4) = text.parse::<Ipv4Addr>() {
        return Ok(v4.to_string());
    }
    let name = text.strip_suffix('.').unwrap_or(text);
    if name.is_empty() || name.len() > 253 {
        return Err(bad());
    }
    let labels: Vec<&str> = name.split('.').collect();
    let valid_label = |l: &&str| {
        !l.is_empty()
            && l.len() <= 63
            && !l.starts_with('-')
            && !l.ends_with('-')
            && l.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    };
    if !labels.iter().all(valid_label) {
        return Err(bad());
    }
    // A dotted quad that is not a valid IPv4 address (999.1.1.1) is not a name either.
    if labels.iter().all(|l| l.bytes().all(|b| b.is_ascii_digit())) {
        return Err(bad());
    }
    Ok(name.to_ascii_lowercase())
}

/// The candidate for a typed address (source `Typed`, no fingerprint). The
/// address is normalized as [`normalize_address`] does.
pub fn typed_candidate(input: &str) -> Result<Candidate, AddressError> {
    let a = normalize_address(input)?;
    Ok(Candidate {
        address: a.host,
        port: a.port,
        fingerprint: None,
        source: Source::Typed,
    })
}

/// The candidate an mDNS resolution describes, or `None` if it has no fingerprint,
/// no address, or a TXT version this client does not read. An IPv4 address is
/// preferred to an IPv6 one.
pub fn candidate_from_resolved(r: &ResolvedService) -> Option<Candidate> {
    if r.get_property_val_str("v")? != TXT_VERSION {
        return None;
    }
    let fingerprint = r
        .get_property_val_str("fp")
        .filter(|f| !f.is_empty())?
        .to_string();
    let address = r
        .get_addresses_v4()
        .into_iter()
        .map(IpAddr::V4)
        .chain(r.get_addresses().iter().map(|a| a.to_ip_addr()))
        .next()?;
    Some(Candidate {
        address: address.to_string(),
        port: r.get_port(),
        fingerprint: Some(fingerprint),
        source: Source::Lan,
    })
}

/// Browse the LAN for `_conch._tcp` for `window`, and return what resolved,
/// deduplicated. This blocks the calling thread for `window`; run it on a
/// blocking task (`spawn_blocking`).
pub fn browse_lan(window: Duration) -> io::Result<Vec<Candidate>> {
    let daemon = ServiceDaemon::new().map_err(io::Error::other)?;
    let events = daemon.browse(SERVICE_TYPE).map_err(io::Error::other)?;
    let deadline = Instant::now() + window;
    let mut found = Vec::new();
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            break;
        }
        match events.recv_timeout(left) {
            Ok(ServiceEvent::ServiceResolved(resolved)) => {
                if let Some(c) = candidate_from_resolved(&resolved) {
                    found.push(c);
                }
            }
            Ok(_) => {}
            Err(_) => break,
        }
    }
    let _ = daemon.shutdown();
    Ok(dedupe(found))
}

/// Probe the conch port on each tailnet address: a TCP connect that must
/// finish within `timeout`. The addresses that accept are candidates (source
/// `Tailnet`, no fingerprint), in the order given. Probes run concurrently, and
/// an address that refuses, times out, or doesn't resolve is skipped.
pub async fn probe_tailnet(addresses: &[String], port: u16, timeout: Duration) -> Vec<Candidate> {
    let mut seen: Vec<&str> = Vec::new();
    let mut set = JoinSet::new();
    for (i, address) in addresses
        .iter()
        .map(|a| a.trim())
        .filter(|a| !a.is_empty())
        .enumerate()
    {
        if seen.contains(&address) {
            continue;
        }
        seen.push(address);
        let host = address.to_string();
        set.spawn(async move {
            let open =
                tokio::time::timeout(timeout, TcpStream::connect((host.as_str(), port))).await;
            (i, host, matches!(open, Ok(Ok(_))))
        });
    }
    let mut hits = Vec::new();
    while let Some(joined) = set.join_next().await {
        if let Ok((i, host, true)) = joined {
            hits.push((i, host));
        }
    }
    hits.sort_by_key(|(i, _)| *i);
    hits.into_iter()
        .map(|(_, host)| Candidate {
            address: host,
            port,
            fingerprint: None,
            source: Source::Tailnet,
        })
        .collect()
}

/// Merge candidates that name the same server. Two candidates with the same
/// fingerprint are one; a candidate with no fingerprint is dropped when a
/// candidate at the same address and port is already there, and replaced by
/// one that has a fingerprint. The first occurrence keeps its place.
pub fn dedupe(candidates: Vec<Candidate>) -> Vec<Candidate> {
    let mut out: Vec<Candidate> = Vec::new();
    for c in candidates {
        let same_place = |o: &Candidate| o.address == c.address && o.port == c.port;
        if let Some(fp) = &c.fingerprint {
            if out.iter().any(|o| o.fingerprint.as_ref() == Some(fp)) {
                continue;
            }
            if let Some(i) = out
                .iter()
                .position(|o| o.fingerprint.is_none() && same_place(o))
            {
                out[i] = c;
                continue;
            }
        } else if out.iter().any(same_place) {
            continue;
        }
        out.push(c);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn host(input: &str) -> (String, u16) {
        let a = normalize_address(input).unwrap_or_else(|e| panic!("{input:?}: {e}"));
        (a.host, a.port)
    }

    #[test]
    fn typed_address_host_defaults_the_port() {
        assert_eq!(
            host("box.example.ts.net"),
            ("box.example.ts.net".into(), 7488)
        );
        assert_eq!(
            host("  Box.Example  "),
            ("box.example".into(), 7488),
            "trimmed and lowercased"
        );
        assert_eq!(host("192.0.2.10"), ("192.0.2.10".into(), 7488));
        assert_eq!(
            host("fd7a::1"),
            ("fd7a::1".into(), 7488),
            "bare IPv6 has no port"
        );
        assert_eq!(
            host("box."),
            ("box".into(), 7488),
            "a trailing dot is allowed"
        );
    }

    #[test]
    fn typed_address_host_and_port() {
        assert_eq!(host("box:9000"), ("box".into(), 9000));
        assert_eq!(host("192.0.2.10:7488"), ("192.0.2.10".into(), 7488));
        assert_eq!(host("box:65535"), ("box".into(), 65535));
    }

    #[test]
    fn typed_address_ipv6_needs_brackets_for_a_port() {
        assert_eq!(host("[fd7a::1]"), ("fd7a::1".into(), 7488));
        assert_eq!(host("[fd7a::1]:9000"), ("fd7a::1".into(), 9000));
        assert_eq!(
            host("[FD7A:0:0::0001]:9000"),
            ("fd7a::1".into(), 9000),
            "canonical form"
        );
        assert_eq!(host("[::1]:7488"), ("::1".into(), 7488));
    }

    #[test]
    fn typed_address_bad_input_is_refused() {
        let err = |s: &str| normalize_address(s).unwrap_err();
        assert_eq!(err(""), AddressError::Empty);
        assert_eq!(err("   "), AddressError::Empty);
        assert!(matches!(err("box:0"), AddressError::BadPort(_)));
        assert!(matches!(err("box:65536"), AddressError::BadPort(_)));
        assert!(matches!(err("box:abc"), AddressError::BadPort(_)));
        assert!(matches!(err("box:"), AddressError::BadPort(_)));
        assert!(matches!(err("[fd7a::1]:"), AddressError::BadPort(_)));
        assert!(matches!(err("[fd7a::1]x"), AddressError::BadPort(_)));
        assert!(matches!(err("[fd7a::1"), AddressError::BadHost(_)));
        assert!(
            matches!(err("[box]:7488"), AddressError::BadHost(_)),
            "a name in brackets"
        );
        assert!(matches!(err("fd7a::1:zz"), AddressError::BadHost(_)));
        assert_eq!(
            host("fd7a::1:9000"),
            ("fd7a::1:9000".into(), 7488),
            "a valid bare IPv6; a port needs brackets"
        );
        assert!(
            err("http://box").to_string().contains("port"),
            "a URL is refused, as a bad port"
        );
        assert!(matches!(err("box/path"), AddressError::BadHost(_)));
        assert!(matches!(err("bo x"), AddressError::BadHost(_)));
        assert!(matches!(err("-box"), AddressError::BadHost(_)));
        assert!(matches!(err("box..x"), AddressError::BadHost(_)));
        assert!(
            matches!(err("999.1.1.1"), AddressError::BadHost(_)),
            "not an IPv4 address, not a name"
        );
        assert!(matches!(err(":7488"), AddressError::BadHost(_)));
    }

    #[test]
    fn typed_candidate_is_a_typed_source_without_a_fingerprint() {
        let c = typed_candidate("box:9000").unwrap();
        assert_eq!(
            c,
            Candidate {
                address: "box".into(),
                port: 9000,
                fingerprint: None,
                source: Source::Typed
            }
        );
    }

    fn cand(address: &str, port: u16, fp: Option<&str>, source: Source) -> Candidate {
        Candidate {
            address: address.into(),
            port,
            fingerprint: fp.map(str::to_string),
            source,
        }
    }

    #[test]
    fn dedupe_by_fingerprint_keeps_the_first() {
        let out = dedupe(vec![
            cand("192.0.2.10", 7488, Some("ed25519:SHA256:AAA"), Source::Lan),
            cand("192.0.2.11", 7488, Some("ed25519:SHA256:BBB"), Source::Lan),
            cand("fd7a::1", 7488, Some("ed25519:SHA256:AAA"), Source::Lan),
        ]);
        assert_eq!(
            out,
            vec![
                cand("192.0.2.10", 7488, Some("ed25519:SHA256:AAA"), Source::Lan),
                cand("192.0.2.11", 7488, Some("ed25519:SHA256:BBB"), Source::Lan),
            ]
        );
    }

    #[test]
    fn dedupe_drops_an_unfingerprinted_duplicate_of_a_fingerprinted_place() {
        let out = dedupe(vec![
            cand("192.0.2.10", 7488, None, Source::Tailnet),
            cand("192.0.2.10", 7488, Some("ed25519:SHA256:AAA"), Source::Lan),
            cand("192.0.2.10", 7488, None, Source::Typed),
        ]);
        assert_eq!(
            out,
            vec![cand(
                "192.0.2.10",
                7488,
                Some("ed25519:SHA256:AAA"),
                Source::Lan
            )]
        );
    }

    #[test]
    fn dedupe_keeps_different_ports_and_unrelated_addresses() {
        let out = dedupe(vec![
            cand("box", 7488, None, Source::Typed),
            cand("box", 9000, None, Source::Typed),
            cand("box", 7488, None, Source::Typed),
        ]);
        assert_eq!(
            out,
            vec![
                cand("box", 7488, None, Source::Typed),
                cand("box", 9000, None, Source::Typed)
            ]
        );
    }

    fn free_port() -> u16 {
        std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port()
    }

    #[tokio::test]
    async fn tailnet_probe_finds_a_listener_and_skips_a_closed_port() {
        let open = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = open.local_addr().unwrap().port();
        let found = probe_tailnet(&["127.0.0.1".to_string()], port, Duration::from_secs(2)).await;
        assert_eq!(found, vec![cand("127.0.0.1", port, None, Source::Tailnet)]);

        let closed = free_port();
        let none = probe_tailnet(&["127.0.0.1".to_string()], closed, Duration::from_secs(2)).await;
        assert!(none.is_empty(), "{none:?}");
    }

    #[tokio::test]
    async fn tailnet_probe_keeps_order_and_skips_blank_and_repeated_addresses() {
        let open = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = open.local_addr().unwrap().port();
        // A blank entry and a repeated address are skipped; the open port is found once.
        let addrs = [
            "  ".to_string(),
            "127.0.0.1".to_string(),
            "127.0.0.1".to_string(),
        ];
        let found = probe_tailnet(&addrs, port, Duration::from_secs(2)).await;
        assert_eq!(found, vec![cand("127.0.0.1", port, None, Source::Tailnet)]);
    }

    #[test]
    fn probe_timeout_is_a_skip_not_an_error() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        // A non-routable test address: the connect hangs, and the short timeout skips it.
        let found = rt.block_on(probe_tailnet(
            &["10.255.255.1".to_string()],
            7488,
            Duration::from_millis(50),
        ));
        assert!(found.is_empty());
    }
}
