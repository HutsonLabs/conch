// LAN peer pairing: device identity, pinned mutual TLS, the trusted-peer list,
// and the short authenticator string that turns trust-on-first-use into
// verified trust.
//
// The submodules are layered: `identity` mints and holds this machine's
// keypair, `store` records which other machines we trust, and `tls` combines
// the two into rustls configs that accept exactly those machines and nothing
// else. Nothing here opens a socket — the pairing handshake lives in
// `peer::invite`, the RPC transport in `peer::route` and `web::mod`, and a
// paired device's workspace server link in `peer::transport` (the client)
// and `peer::serve` (the device), with `peer::install` putting the client's
// hut-server on the device and `peer::relay` deciding what the device's
// events may say here.
//
// # The short authenticator string
//
// Pairing rides a connection with nothing pinned in either direction, because
// there is nothing to pin until it finishes. The SAS is what makes that safe:
// both machines hash *both* fingerprints plus a session nonce down to six words
// and show them, and each user confirms the other's screen matches. An attacker
// who substituted their own fingerprint on one side changes that side's input,
// so the two screens disagree, and the only way to make them agree is to find a
// second preimage over ~48 bits within the seconds the dialog is open.
//
// Both inputs are taken from the TLS session — the key each end proved it holds
// — never from a JSON field either side typed. That is the difference between
// words that authenticate the connection and words that merely decorate it.
//
// The derivation is symmetric by construction — the two fingerprints are
// sorted before hashing — because the alternative, ordering them by who
// initiated, is a bug that only shows up in the direction nobody tested. There
// is no "our" and "their" input here; there is a set of two.

pub mod gate;
pub mod caps;
pub mod commands;
pub mod identity;
pub mod install;
pub mod invite;
pub mod relay;
pub mod route;
pub mod serve;
pub mod store;
pub mod tls;
pub mod transport;

// Flattened surface for the rest of the crate. `mod peer` is private to the
// binary, so re-exports look unused until each consumer lands; the allow keeps
// that from being noise during the build-out.
#[allow(unused_imports)]
pub use identity::{load_or_create, normalize_fingerprint, spki_fingerprint, DeviceIdentity};
#[allow(unused_imports)]
pub use store::{pairings_path, Pairing, PairingStore};
#[allow(unused_imports)]
pub use tls::{client_config, server_config, PinnedVerifier, PEER_SERVER_NAME};

/// Words shown to the user. Six 8-bit indices is ~48 bits — far past what an
/// online attacker can grind inside a confirmation dialog, and still short
/// enough to read aloud over a phone call.
pub const SAS_WORD_COUNT: usize = 6;

/// Domain separator. Hashes derived for one purpose must never be usable as
/// another; without this, a SAS input could in principle be replayed as some
/// future key-derivation input over the same fingerprints.
const SAS_DOMAIN: &[u8] = b"term.hut/peer/sas/v1";

/// Derive the six SAS words for a pairing attempt.
///
/// Order-independent: `sas_words(a, b, n) == sas_words(b, a, n)`. Both peers
/// therefore compute the same words without agreeing on who is the initiator,
/// which is exactly what makes a mismatch mean "someone is in the middle"
/// rather than "we disagree about roles".
pub fn sas_words(fp_one: &str, fp_two: &str, nonce: &str) -> Vec<String> {
    use sha2::Digest;

    let mut ends = [normalize_fingerprint(fp_one), normalize_fingerprint(fp_two)];
    ends.sort();

    let mut h = sha2::Sha256::new();
    h.update(SAS_DOMAIN);
    // Length-prefix every field. Plain concatenation would let a fingerprint
    // ending in the nonce's first bytes collide with a different split of the
    // same byte string.
    for field in [ends[0].as_bytes(), ends[1].as_bytes(), nonce.trim().as_bytes()] {
        h.update((field.len() as u32).to_be_bytes());
        h.update(field);
    }
    let digest = h.finalize();

    digest[..SAS_WORD_COUNT].iter().map(|b| WORDLIST[*b as usize].to_string()).collect()
}

/// The same value formatted for display and for equality checks in tests and
/// the UI.
pub fn sas_string(fp_one: &str, fp_two: &str, nonce: &str) -> String {
    sas_words(fp_one, fp_two, nonce).join(" ")
}

/// A fresh 128-bit nonce for one pairing attempt. Reusing a nonce would make
/// the SAS a pure function of the two identities, so a recorded pair of words
/// from an earlier session would authenticate a later one.
pub fn new_session_nonce() -> Result<String, String> {
    crate::cli::random_hex()
}

/// 256 short, phonetically distinct words — one per possible byte, so index
/// derivation is a byte lookup with no modulo bias. Fixed forever: changing an
/// entry changes every SAS, so two machines on different builds would disagree
/// and pairing would break in a way that looks exactly like an attack.
static WORDLIST: [&str; 256] = [
    "acorn", "anchor", "apple", "april", "armor", "aspen", "autumn", "bacon",
    "bagel", "balloon", "banjo", "basil", "basin", "beacon", "beaver", "berry",
    "blossom", "bobcat", "boulder", "brave", "bronze", "brook", "bubble", "bugle",
    "bunker", "cabin", "cable", "camel", "canoe", "canyon", "carrot", "castle",
    "celery", "census", "chalk", "cherry", "chili", "cider", "circus", "clamp",
    "clever", "clover", "cocoa", "compass", "coral", "cosmic", "cougar", "coyote",
    "crater", "crayon", "cricket", "crystal", "cymbal", "dahlia", "daisy", "dapper",
    "delta", "desert", "diamond", "dingo", "domino", "dragon", "dune", "eagle",
    "eclipse", "emerald", "equal", "fabric", "falcon", "fennel", "fiber", "finch",
    "fjord", "flint", "flute", "fossil", "fresh", "frost", "gadget", "gallery",
    "garlic", "gentle", "geyser", "glacier", "global", "granite", "grape", "green",
    "guitar", "gusto", "hamlet", "hammer", "harvest", "helium", "hermit", "hollow",
    "honey", "hostel", "hunter", "iceberg", "igloo", "indigo", "iris", "ivory",
    "jaguar", "jasmine", "jersey", "jigsaw", "jolly", "jungle", "kayak", "kingdom",
    "koala", "lantern", "lapis", "laser", "lemon", "level", "lily", "linen",
    "lobby", "lodge", "lumber", "lunar", "magnet", "maple", "marine", "meadow",
    "melon", "mercury", "mimosa", "mirror", "molten", "monkey", "moss", "mountain",
    "mulberry", "mural", "nectar", "neon", "nimbus", "nomad", "noodle", "nova",
    "oasis", "obsidian", "octave", "olive", "opal", "orchid", "otter", "oxide",
    "pacific", "palace", "pantry", "parrot", "pastel", "pearl", "pelican", "pepper",
    "petal", "phoenix", "picnic", "pilot", "pistol", "pivot", "plaza", "pocket",
    "pollen", "poplar", "poppy", "potato", "prism", "pumpkin", "puzzle", "quiver",
    "radar", "raft", "ranch", "rapid", "ribbon", "river", "rocket", "rosemary",
    "royal", "rudder", "saffron", "salmon", "sandal", "satin", "scout", "shadow",
    "sherbet", "shrimp", "signal", "siren", "slalom", "sleigh", "slogan", "snapper",
    "solar", "sparrow", "spice", "spruce", "stable", "stencil", "stork", "studio",
    "summit", "surf", "sweater", "sycamore", "tackle", "talon", "tapioca", "tempo",
    "tender", "thistle", "tiger", "tinsel", "tomato", "topaz", "tortoise", "toucan",
    "trellis", "triangle", "tropic", "tulip", "tunnel", "turquoise", "turtle", "ukulele",
    "unicorn", "uranium", "vanilla", "velvet", "verbena", "vessel", "viking", "villa",
    "violet", "vodka", "voyage", "walnut", "walrus", "water", "whistle", "window",
    "wisdom", "wombat", "yarrow", "yodel", "zebra", "zenith", "zigzag", "zodiac",
];

#[cfg(test)]
mod tests {
    use super::*;

    const A: &str = "1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f809";
    const B: &str = "99887766554433221100ffeeddccbbaa99887766554433221100ffeeddccbbaa";

    #[test]
    fn sas_is_order_independent() {
        // The property the whole scheme rests on: the initiator and the
        // responder must land on the same words.
        assert_eq!(sas_string(A, B, "nonce-1"), sas_string(B, A, "nonce-1"));
    }

    #[test]
    fn sas_is_order_independent_for_many_pairs() {
        for i in 0..64u8 {
            let x = format!("{:064x}", i as u128 * 0x9e3779b97f4a7c15);
            let y = format!("{:064x}", (255 - i) as u128 * 0xc2b2ae3d27d4eb4f);
            assert_eq!(sas_string(&x, &y, "n"), sas_string(&y, &x, "n"), "pair {i}");
        }
    }

    #[test]
    fn sas_shape_is_six_known_words() {
        let words = sas_words(A, B, "nonce-1");
        assert_eq!(words.len(), SAS_WORD_COUNT);
        for w in &words {
            assert!(WORDLIST.contains(&w.as_str()), "{w} is not in the wordlist");
        }
    }

    #[test]
    fn sas_is_deterministic() {
        assert_eq!(sas_string(A, B, "nonce-1"), sas_string(A, B, "nonce-1"));
    }

    #[test]
    fn sas_changes_with_the_nonce() {
        assert_ne!(sas_string(A, B, "nonce-1"), sas_string(A, B, "nonce-2"));
    }

    #[test]
    fn sas_changes_when_a_fingerprint_is_substituted() {
        // The MITM case: an attacker swapping in their own key must move the
        // words on the side they touched.
        let attacker = "0".repeat(64);
        assert_ne!(sas_string(A, B, "n"), sas_string(A, &attacker, "n"));
        assert_ne!(sas_string(A, B, "n"), sas_string(&attacker, B, "n"));
    }

    #[test]
    fn sas_ignores_fingerprint_formatting() {
        let pretty_a = A.as_bytes().chunks(2).map(|c| String::from_utf8_lossy(c).to_uppercase()).collect::<Vec<_>>().join(":");
        assert_eq!(sas_string(A, B, "n"), sas_string(&pretty_a, B, "n"));
    }

    #[test]
    fn sas_fields_are_unambiguously_separated() {
        // Without length prefixing, shifting a byte from one field to the next
        // would hash identically. These must differ.
        assert_ne!(sas_string("aa", "bb", "cc"), sas_string("aab", "b", "cc"));
        assert_ne!(sas_string("aa", "bb", "cc"), sas_string("aa", "bbc", "c"));
    }

    #[test]
    fn wordlist_is_256_distinct_words() {
        let unique: std::collections::HashSet<&&str> = WORDLIST.iter().collect();
        assert_eq!(unique.len(), 256, "wordlist entries must be distinct");
        for w in WORDLIST.iter() {
            assert!(w.len() >= 3 && w.len() <= 9, "{w} is an awkward length to read aloud");
            assert!(w.chars().all(|c| c.is_ascii_lowercase()), "{w} must be plain lowercase ascii");
        }
    }

    #[test]
    fn session_nonces_do_not_repeat() {
        let one = new_session_nonce().expect("nonce");
        let two = new_session_nonce().expect("nonce");
        assert_eq!(one.len(), 32);
        assert_ne!(one, two);
    }
}
