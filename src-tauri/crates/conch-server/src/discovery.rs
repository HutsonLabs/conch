// LAN announce for the direct listener (CD16, #85; docs/plans/conch-direct.html
// §3 D6 and §5 issue 16).
//
// While `remote.direct` is on, the daemon announces `_conch._tcp` over mDNS on
// the LAN, so a client's "Add server" can find it. The record is deliberately
// small: the instance and host labels are derived from the identity fingerprint
// (never an account name or this machine's hostname), and the TXT record carries
// only the fingerprint (`fp`) and the record format version (`v`). A client
// compares `fp` with the key it pins; the announce itself proves nothing.
//
// The record builder (`service_info`) is pure and unit-tested. `Announcer`
// registers it with an mDNS responder (mdns-sd, a pure-Rust library with no
// async runtime, which the repo's no_peer guard already allows by name) and
// unregisters it on drop. The daemon drops it when the listener goes off.

use std::collections::HashMap;
use std::io;
use std::net::IpAddr;

use mdns_sd::{ServiceDaemon, ServiceInfo};

/// The DNS-SD service type the direct listener announces and clients browse.
pub const SERVICE_TYPE: &str = "_conch._tcp.local.";

/// The TXT record format version (`v`). Bump it if the record's meaning changes.
pub const TXT_VERSION: &str = "1";

/// The number of fingerprint characters that name the instance and host labels.
const TAG_LEN: usize = 10;

/// The short tag that names this server's instance and host labels: the first
/// alphanumeric characters of the fingerprint's digest, lowercased. It is
/// derived from the public key only, so it reveals nothing about the account.
fn tag(fingerprint: &str) -> String {
    let digest = fingerprint.rsplit(':').next().unwrap_or("");
    digest
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .take(TAG_LEN)
        .map(|c| c.to_ascii_lowercase())
        .collect()
}

/// The mDNS record for a listener on `port` at `addrs`, identified by
/// `fingerprint` (the `Display` form of the identity's fingerprint).
///
/// The instance is `conch-<tag>` and the host is `conch-<tag>.local.`; the TXT
/// record is `fp=<fingerprint>` and `v=1`. Nothing else is published.
pub fn service_info(fingerprint: &str, addrs: &[IpAddr], port: u16) -> io::Result<ServiceInfo> {
    if addrs.is_empty() {
        return Err(io::Error::other("no LAN address to announce"));
    }
    let tag = tag(fingerprint);
    if tag.is_empty() {
        return Err(io::Error::other("identity fingerprint has no digest"));
    }
    let instance = format!("conch-{tag}");
    let host = format!("{instance}.local.");
    let mut props = HashMap::new();
    props.insert("fp".to_string(), fingerprint.to_string());
    props.insert("v".to_string(), TXT_VERSION.to_string());
    ServiceInfo::new(SERVICE_TYPE, &instance, &host, addrs, port, props).map_err(io::Error::other)
}

/// This host's non-loopback addresses as IP addresses, for the announce.
pub fn lan_addresses() -> io::Result<Vec<IpAddr>> {
    Ok(crate::identity::interface_addresses()?
        .iter()
        .filter_map(|a| a.parse().ok())
        .collect())
}

/// A live `_conch._tcp` announce. Dropping it withdraws the record.
pub struct Announcer {
    daemon: ServiceDaemon,
    fullname: String,
}

impl Announcer {
    /// Start announcing a listener on `port` at `addrs`, identified by
    /// `fingerprint`.
    pub fn start(port: u16, addrs: &[IpAddr], fingerprint: &str) -> io::Result<Announcer> {
        let info = service_info(fingerprint, addrs, port)?;
        let fullname = info.get_fullname().to_string();
        let daemon = ServiceDaemon::new().map_err(io::Error::other)?;
        daemon.register(info).map_err(io::Error::other)?;
        Ok(Announcer { daemon, fullname })
    }
}

impl Drop for Announcer {
    fn drop(&mut self) {
        // Goodbye packets go out in order before the daemon shuts down.
        let _ = self.daemon.unregister(&self.fullname);
        let _ = self.daemon.shutdown();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv4Addr;

    const FP: &str = "ed25519:SHA256:Zm9vYmFyYmF6cXV4AbCdEfGhIjKlMnOpQrStUvWxYz0";

    fn addrs() -> Vec<IpAddr> {
        vec![IpAddr::V4(Ipv4Addr::new(192, 0, 2, 10))]
    }

    #[test]
    fn record_is_the_conch_service_on_the_port() {
        let info = service_info(FP, &addrs(), 7488).unwrap();
        assert_eq!(info.get_type(), SERVICE_TYPE);
        assert_eq!(info.get_port(), 7488);
        assert!(
            info.get_fullname().ends_with("._conch._tcp.local."),
            "{}",
            info.get_fullname()
        );
    }

    #[test]
    fn txt_carries_the_fingerprint_and_version_only() {
        let info = service_info(FP, &addrs(), 7488).unwrap();
        assert_eq!(info.get_property_val_str("fp"), Some(FP));
        assert_eq!(info.get_property_val_str("v"), Some(TXT_VERSION));
        let keys: Vec<String> = info
            .get_properties()
            .iter()
            .map(|p| p.key().to_string())
            .collect();
        assert_eq!(keys.len(), 2, "{keys:?}");
    }

    #[test]
    fn names_come_from_the_fingerprint_not_the_account() {
        let info = service_info(FP, &addrs(), 7488).unwrap();
        let label = info.get_fullname().split('.').next().unwrap().to_string();
        assert_eq!(label.len(), "conch-".len() + TAG_LEN, "{label}");
        assert!(
            label[6..]
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit()),
            "{label}"
        );
        assert_eq!(info.get_hostname(), format!("{label}.local."));
        assert!(!info.get_hostname().contains("hutson"));
    }

    #[test]
    fn no_address_is_an_error_not_an_empty_announce() {
        assert!(service_info(FP, &[], 7488).is_err());
    }

    #[test]
    fn a_fingerprint_without_a_digest_is_refused() {
        assert!(service_info("ed25519:SHA256:", &addrs(), 7488).is_err());
    }
}
