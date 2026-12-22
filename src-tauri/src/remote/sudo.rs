// The sudo step of the direct install (`remote.direct`, CD9): after the host
// has a verified `conch-server`, run `conch-server service install` as root
// through `sudo -S -p ''` over the SSH exec channel, with the admin password
// fed on stdin.
//
// The password is the one secret here, and it is held to these rules:
// - it is a parameter of one call (`remote_sudo_install`), held in an
//   `AdminPassword` for that call only, and wiped when the call returns;
// - it reaches the host on stdin, never in the command line (argv on the
//   host would show it to every user), and nothing is written to a file;
// - it is never logged, never in `Debug` output, and never in an error
//   string: every host output that goes into an error is scrubbed of it first.
//
// No sudo is a clear stop, not a retry. The account's sudo rights are read
// from what sudo itself says when it runs: `sudo -n -l` is not used, because
// it also fails for an account whose sudo needs a password, which is the
// common case and not a missing grant.
//
// Limit: the password's bytes also pass through the SSH library's buffers
// and the Tauri IPC payload, which this code can't wipe; only the copies
// this module owns are zeroed.

use std::fmt;

use zeroize::Zeroize;

use super::install::{sh, InstallOptions};
use super::session::identifier;
use crate::ssh::{quote_arg as q, SshConn, SshManager, EXEC_DEADLINE};

/// The admin password for one sudo call. No `Clone`, no `Debug` of the value,
/// and the buffer is wiped on drop.
pub struct AdminPassword(String);

impl AdminPassword {
    pub fn new(password: String) -> Self {
        Self(password)
    }

    /// The line sudo reads from stdin: the password and a newline.
    fn stdin_line(&self) -> Vec<u8> {
        let mut line = Vec::with_capacity(self.0.len() + 1);
        line.extend_from_slice(self.0.as_bytes());
        line.push(b'\n');
        line
    }

    /// The password's text, for scrubbing host output. Private to this module.
    fn text(&self) -> &str {
        &self.0
    }
}

impl Drop for AdminPassword {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

impl fmt::Debug for AdminPassword {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("AdminPassword(<redacted>)")
    }
}

/// `remote.direct` gates the sudo step. Off is an error here, so nothing
/// runs; the install itself never reads the setting.
pub fn require_direct(opts: &InstallOptions) -> Result<(), String> {
    if opts.remote_direct {
        Ok(())
    } else {
        Err("remote.direct is off: the sudo step is skipped and the install is unchanged".into())
    }
}

/// The host command: `sudo -S -p ''` reads the password from stdin and
/// prompts with nothing. The binary and identifier are quoted words; the
/// password is not an argument of any kind.
pub fn service_install_script(binary: &str, identifier: &str) -> String {
    format!("sudo -S -p '' -- {} service install --identifier {}", q(binary), q(identifier))
}

/// What the sudo step stopped on. Every variant's text is safe to show: the
/// password is never in it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SudoStop {
    /// The account can't run sudo at all. Stop; don't retry.
    NoSudo,
    /// sudo refused the password. Stop; the user may enter it again.
    PasswordRejected,
    /// sudo or the service install exited non-zero. `detail` is scrubbed.
    Failed { code: i32, detail: String },
    /// The SSH exec itself failed. `detail` is scrubbed.
    Transport(String),
}

impl fmt::Display for SudoStop {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            SudoStop::NoSudo => f.write_str(
                "this account has no sudo access on this host, so the service can't be installed. \
                 The install stopped and nothing was changed. Use an account that can run sudo, or ask the host's admin.",
            ),
            SudoStop::PasswordRejected => f.write_str(
                "the admin password was not accepted. The install stopped at the service step; enter the password again to retry.",
            ),
            SudoStop::Failed { code, detail } if detail.is_empty() => {
                write!(f, "conch-server service install failed (sudo exit {code})")
            }
            SudoStop::Failed { code, detail } => {
                write!(f, "conch-server service install failed (sudo exit {code}): {detail}")
            }
            SudoStop::Transport(detail) => write!(f, "the sudo step could not run on the host: {detail}"),
        }
    }
}

const NO_SUDO: [&str; 4] = [
    "is not in the sudoers file",
    "is not allowed to execute",
    "is not allowed to run sudo",
    "may not run sudo",
];

const PASSWORD_REJECTED: [&str; 4] = [
    "incorrect password",
    "Sorry, try again",
    "no password was provided",
    "Authentication failure",
];

/// Classify a finished sudo run from its exit code and (already scrubbed)
/// stderr. The match is on sudo's own fixed wording.
pub fn classify(code: i32, stderr: &str) -> Result<(), SudoStop> {
    if code == 0 {
        return Ok(());
    }
    if NO_SUDO.iter().any(|m| stderr.contains(m)) {
        return Err(SudoStop::NoSudo);
    }
    if PASSWORD_REJECTED.iter().any(|m| stderr.contains(m)) {
        return Err(SudoStop::PasswordRejected);
    }
    let detail = stderr.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or_default();
    Err(SudoStop::Failed { code, detail: detail.chars().take(200).collect() })
}

/// `text` with every copy of the password replaced. An empty password
/// scrubs nothing (there is nothing to hide, and replacing "" would mangle
/// the text).
fn scrub(text: &str, password: &AdminPassword) -> String {
    if password.text().is_empty() {
        return text.to_string();
    }
    text.replace(password.text(), "<redacted>")
}

/// Run `conch-server service install` on `conn`'s host as root through sudo,
/// with the password on stdin. `binary` is the verified server's path.
pub fn service_install(
    ssh: &SshManager,
    conn: &SshConn,
    binary: &str,
    identifier: &str,
    password: &AdminPassword,
) -> Result<(), SudoStop> {
    let script = sh(&service_install_script(binary, identifier));
    let mut stdin = password.stdin_line();
    let ran = ssh.exec_with_stdin(conn, &script, &stdin, EXEC_DEADLINE);
    stdin.zeroize();
    match ran {
        Err(why) => Err(SudoStop::Transport(scrub(&why, password))),
        Ok((_out, err, code)) => classify(code, &scrub(&err, password)),
    }
}

/// `remote_sudo_install {conn, password}`: the sudo step after a successful
/// install, behind `remote.direct`. The password is this call's only copy
/// (plus the ones the transport holds, see the module note) and is wiped
/// when the call returns. Errors are scrubbed `SudoStop` texts.
#[tauri::command(async)]
pub fn remote_sudo_install(
    ssh: tauri::State<'_, SshManager>,
    sessions: tauri::State<'_, super::session::Sessions>,
    conn: SshConn,
    password: String,
) -> Result<(), String> {
    let password = AdminPassword::new(password);
    require_direct(&sessions.install_settings().options(&conn))?;
    let binary = super::holders::server_bin(&ssh, &conn).map_err(|_| {
        "conch-server is not installed on this host yet; run the install first".to_string()
    })?;
    service_install(&ssh, &conn, &binary, &identifier(&conn), &password).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    const PW: &str = "hunter2-correct-horse";

    fn pw() -> AdminPassword {
        AdminPassword::new(PW.into())
    }

    #[test]
    fn the_host_command_takes_the_password_on_stdin_not_in_argv() {
        let script = service_install_script("/home/alice/.local/share/term-hut/server/conch-server-x", "fnkz6il");
        assert_eq!(
            script,
            "sudo -S -p '' -- '/home/alice/.local/share/term-hut/server/conch-server-x' service install --identifier 'fnkz6il'"
        );
        assert!(!script.contains(PW));
        assert!(script.contains("-S -p ''"), "stdin mode with an empty prompt");
        // The password line is what goes to stdin, once, newline-terminated.
        assert_eq!(pw().stdin_line(), format!("{PW}\n").into_bytes());
    }

    #[test]
    fn a_hostile_binary_path_is_quoted_as_one_word() {
        let script = service_install_script("/tmp/a b;rm -rf x/conch-server", "id");
        assert!(script.contains("'/tmp/a b;rm -rf x/conch-server'"), "{script}");
    }

    #[test]
    fn debug_never_shows_the_password() {
        let shown = format!("{:?}", pw());
        assert_eq!(shown, "AdminPassword(<redacted>)");
        assert!(!shown.contains("hunter2"));
    }

    #[test]
    fn errors_never_carry_the_password_even_when_the_host_echoes_it() {
        let echoed = format!("sudo: {PW}: command not found\nservice install needs root");
        let scrubbed = scrub(&echoed, &pw());
        assert!(!scrubbed.contains(PW));
        let stop = classify(1, &scrubbed).unwrap_err();
        let text = stop.to_string();
        assert!(!text.contains(PW), "{text}");
        assert!(text.contains("<redacted>"));
        let transport = SudoStop::Transport(scrub(&format!("channel {PW} closed"), &pw())).to_string();
        assert!(!transport.contains(PW), "{transport}");
    }

    #[test]
    fn a_wrong_password_is_reported_without_it() {
        let stop = classify(1, "Sorry, try again.\nsudo: 1 incorrect password attempt").unwrap_err();
        assert_eq!(stop, SudoStop::PasswordRejected);
        assert!(!stop.to_string().contains(PW));
    }

    #[test]
    fn no_sudo_stops_with_a_clear_message_and_no_retry_text() {
        for stderr in [
            "alice is not in the sudoers file.  This incident will be reported.",
            "Sorry, user alice is not allowed to execute '/usr/bin/true' as root on host.",
            "sudo: Sorry, user alice may not run sudo on host.",
        ] {
            let stop = classify(1, stderr).unwrap_err();
            assert_eq!(stop, SudoStop::NoSudo, "{stderr}");
            let text = stop.to_string();
            assert!(text.contains("no sudo access"), "{text}");
            assert!(text.contains("nothing was changed"), "{text}");
        }
    }

    #[test]
    fn success_is_ok_whatever_stderr_says() {
        assert_eq!(classify(0, "anything"), Ok(()));
    }

    #[test]
    fn other_failures_keep_a_short_scrubbed_detail() {
        let stop = classify(2, "\n  conch-server: service install needs root\nmore").unwrap_err();
        assert_eq!(stop, SudoStop::Failed { code: 2, detail: "conch-server: service install needs root".into() });
        assert_eq!(
            SudoStop::Failed { code: 2, detail: String::new() }.to_string(),
            "conch-server service install failed (sudo exit 2)"
        );
    }

    #[test]
    fn an_empty_password_scrubs_nothing() {
        assert_eq!(scrub("plain text", &AdminPassword::new(String::new())), "plain text");
    }

    #[test]
    fn the_flag_off_stops_before_anything_runs() {
        let off = InstallOptions::default();
        assert!(!off.remote_direct, "remote.direct defaults to off");
        assert!(require_direct(&off).unwrap_err().contains("unchanged"));
        let on = InstallOptions { remote_direct: true, ..Default::default() };
        assert_eq!(require_direct(&on), Ok(()));
    }
}
