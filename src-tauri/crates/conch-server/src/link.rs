// `conch-server link <device-key>`: the Conch app on this same machine, as its
// "This Mac". The app is sandboxed (a TestFlight build), so it can't run a
// shell itself; this server, started by the person outside the sandbox, does,
// and the app reaches it over the direct listener (direct/mod.rs) on loopback.
// No SSH is involved.
//
// The command is the approval: the app shows it with its own public key in it,
// and the person runs it. It
// 1. admits that key (`authorized_devices`, devices.rs), once however often it
//    is run;
// 2. turns the direct listener on for loopback only. One already on for every
//    interface stays as it is, since that covers loopback;
// 3. prints the identity (`hut_proto::identity::IdentityInfo`, one line of
//    JSON, public parts only) with the loopback addresses, for the person to
//    paste into the app, which pins its certificate. The pin crosses by hand
//    because another account could be listening on the port. With `--to` it
//    goes into a file in the app's own folder instead, which no other
//    account can write either;
// 4. serves in the foreground, never idling out, as the daemon `IDENTIFIER`.

use std::path::Path;
use std::process::ExitCode;

use hut_proto::admission::AdmitMethod;
use hut_proto::identity::IdentityInfo;
use hut_proto::keys::PublicKey;

use crate::daemon::{self, RunArgs};
use crate::devices;
use crate::direct::Settings;
use crate::identity;
use crate::paths::{self, PathEnv, ServerPaths};

/// The daemon `link` serves as.
pub const IDENTIFIER: &str = "this-mac";

/// The app's name in `devices list`.
pub const DEFAULT_LABEL: &str = "Conch on this Mac";

/// Admit `key` and turn the loopback listener on in `data`; the identity the
/// app pins.
pub fn link(data: &Path, key: &str, label: &str, port: Option<u16>) -> Result<IdentityInfo, String> {
    let key: PublicKey = key.trim().parse().map_err(|e| format!("the app's public key: {e}"))?;
    match devices::add(data, key, AdmitMethod::Key, label, devices::now_secs()) {
        Ok(_) | Err(devices::Error::AlreadyAdmitted(_)) => {}
        Err(e) => return Err(format!("admitting the app: {e}")),
    }
    let before = Settings::load(data);
    let setting = Settings {
        on: true,
        loopback: !before.on || before.loopback,
        port: port.unwrap_or(before.port),
    };
    if setting != before {
        setting.save(data).map_err(|e| format!("turning the listener on: {e}"))?;
    }
    identity::info_with(data, identity::loopback_addresses()).map_err(|e| format!("reading the identity: {e}"))
}

/// Leave the identity where the app looks for it: whole or not at all, and
/// only in a folder that is there (the app made it).
pub fn hand_over(info: &IdentityInfo, to: &Path) -> std::io::Result<()> {
    let tmp = to.with_extension("tmp");
    std::fs::write(&tmp, info.to_json())?;
    std::fs::rename(&tmp, to)
}

/// Run `conch-server link`.
pub fn cli(key: &str, label: &str, port: Option<u16>, run: bool, to: Option<&Path>) -> ExitCode {
    let env = PathEnv::from_process();
    let fail = |e: String| {
        eprintln!("conch-server: link: {e}");
        ExitCode::FAILURE
    };
    let info = match link(&paths::data_dir(&env), key, label, port) {
        Ok(info) => info,
        Err(e) => return fail(e),
    };
    println!("{}", info.to_json());
    let handed = match to.map(|to| hand_over(&info, to)) {
        Some(Ok(())) => true,
        Some(Err(e)) => {
            eprintln!("conch-server: link: couldn't hand this to the app: {e}");
            false
        }
        None => false,
    };
    if !run {
        return ExitCode::SUCCESS;
    }
    let paths = ServerPaths::resolve_on_host(&env, IDENTIFIER);
    if let Err(e) = paths.prepare() {
        return fail(format!("preparing {}: {e}", paths.state_dir.display()));
    }
    let next = if handed { "Conch connects by itself now." } else { "Paste the line above into Conch." };
    eprintln!("{next} This Mac is available while this runs; press Control-C to stop.");
    daemon::run(RunArgs {
        log_file: paths.log_file,
        pid_file: paths.pid_file,
        stdin_socket: paths.stdin_socket,
        stdout_socket: paths.stdout_socket,
        stderr_socket: paths.stderr_socket,
        service: true,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use hut_proto::keys::Algorithm;

    fn key(n: u8) -> String {
        PublicKey::new(Algorithm::Ed25519, vec![n; 32]).unwrap().to_string()
    }

    #[test]
    fn link_admits_the_app_once_and_listens_on_loopback_only() {
        let dir = tempfile::tempdir().unwrap();
        let first = link(dir.path(), &key(7), DEFAULT_LABEL, None).unwrap();
        assert_eq!(first.addresses, ["127.0.0.1", "::1"]);
        assert!(first.cert.is_some());
        let setting = Settings::load(dir.path());
        assert_eq!(setting, Settings { on: true, loopback: true, port: 7488 });
        assert!(setting.binds().iter().all(|a| a.ip().is_loopback()));

        let again = link(dir.path(), &key(7), DEFAULT_LABEL, Some(9100)).unwrap();
        assert_eq!((again.port, &again.cert), (9100, &first.cert));
        let devices = devices::list(dir.path()).unwrap();
        assert_eq!(devices.len(), 1);
        assert_eq!(devices[0].label, DEFAULT_LABEL);
        // `identity` agrees with what was printed.
        assert_eq!(identity::info(dir.path()).unwrap(), again);
    }

    #[test]
    fn link_leaves_a_listener_that_is_on_for_every_interface() {
        let dir = tempfile::tempdir().unwrap();
        let on = Settings { on: true, loopback: false, port: 9200 };
        on.save(dir.path()).unwrap();
        let info = link(dir.path(), &key(1), DEFAULT_LABEL, None).unwrap();
        assert_eq!(Settings::load(dir.path()), on);
        assert_eq!((info.addresses, info.port), (vec!["127.0.0.1".to_string(), "::1".to_string()], 9200));
    }

    #[test]
    fn the_identity_is_handed_over_whole_and_only_into_a_folder_that_is_there() {
        let dir = tempfile::tempdir().unwrap();
        let info = link(&dir.path().join("data"), &key(2), DEFAULT_LABEL, None).unwrap();
        let to = dir.path().join("this-mac-link.json");
        hand_over(&info, &to).unwrap();
        assert_eq!(IdentityInfo::from_json(&std::fs::read_to_string(&to).unwrap()).unwrap(), info);
        assert!(hand_over(&info, &dir.path().join("none/x.json")).is_err());
    }

    #[test]
    fn link_refuses_what_is_not_a_key_and_changes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        assert!(link(dir.path(), "nope", DEFAULT_LABEL, None).is_err());
        assert_eq!(Settings::load(dir.path()), Settings::default());
        assert!(devices::list(dir.path()).unwrap().is_empty());
    }
}
