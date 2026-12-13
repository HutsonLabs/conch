//! Desktop notifications, off when `KIT_NO_NOTIFY` is set.
//!
//! Python: kit/bin/kit `notify_cmd`, `notify`.

/// This platform's notification command, or None (KIT_NO_NOTIFY set, or nothing to call).
/// `system`: "Darwin", "Linux", ...; `has_notify_send`: whether notify-send is on PATH.
pub fn notify_cmd(title: &str, msg: &str, system: &str, has_notify_send: bool) -> Option<Vec<String>> {
    if std::env::var_os("KIT_NO_NOTIFY").is_some_and(|v| !v.is_empty()) {
        return None;
    }
    let msg: String = msg.chars().take(200).collect();
    if system == "Darwin" {
        // An AppleScript string literal can't hold a raw quote or backslash.
        let q = |t: &str| t.replace('\\', "/").replace('"', "'");
        let script = format!("display notification \"{}\" with title \"{}\"", q(&msg), q(title));
        return Some(vec!["osascript".into(), "-e".into(), script]);
    }
    has_notify_send.then(|| vec!["notify-send".into(), title.into(), msg])
}

/// The platform name Python's `platform.system()` gives.
pub fn system() -> &'static str {
    if cfg!(target_os = "macos") {
        "Darwin"
    } else if cfg!(target_os = "linux") {
        "Linux"
    } else {
        "Other"
    }
}

/// Show a notification (nothing when KIT_NO_NOTIFY is set); waits for the command.
pub fn notify(title: &str, msg: &str) {
    let has = super::jj::which("notify-send").is_some();
    if let Some(cmd) = notify_cmd(title, msg, system(), has) {
        let _ = super::run::Cmd::new(&cmd[0]).args(&cmd[1..]).output();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn commands_per_platform() {
        if std::env::var_os("KIT_NO_NOTIFY").is_some() {
            assert_eq!(notify_cmd("t", "m", "Darwin", true), None);
            return;
        }
        let mac = notify_cmd("a \"b\"", "c\\d", "Darwin", false).unwrap();
        assert_eq!(mac[2], "display notification \"c/d\" with title \"a 'b'\"");
        assert_eq!(notify_cmd("t", "m", "Linux", true).unwrap(), vec!["notify-send", "t", "m"]);
        assert_eq!(notify_cmd("t", "m", "Linux", false), None);
        assert_eq!(notify_cmd("t", &"x".repeat(300), "Linux", true).unwrap()[2].len(), 200);
    }
}
