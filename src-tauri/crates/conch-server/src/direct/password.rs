// Admission by host-account password (CD12, #81; docs/plans/conch-direct.html
// §3 D1, §4, §5 issue 12). A device that is not yet admitted may prove that it
// can log in to the account this server runs as, by sending the account's
// password on the TLS session (admit.rs reads it; nothing else reads it).
//
// The check is the OS's own login stack: PAM, service `login`. On Linux that is
// the distribution's PAM stack (pam_unix, or whatever it is configured to use).
// On macOS the same PAM stack ends in `pam_opendirectory.so`, so the password is
// checked by OpenDirectory, and not by a second, Conch-only, password store.
// (`dscl . -authonly` would do the same, but it takes the password as an argument,
// where `ps` can show it to other users, so it is not used.)
//
// The password is never logged, never stored, and never put in an error or a
// `Debug` string. It is copied only into the buffer PAM reads for its prompt,
// and our own copies are zeroized after use. PAM frees its copy itself, and
// libpam does not zero it, so that one copy is out of our hands.
//
// Rate limit, per device key (the fingerprint of the key the handshake proved):
// at most `MAX_FAILURES` failed passwords in a `WINDOW`; the attempt that
// makes the count reach `MAX_FAILURES` starts a `LOCKOUT`, during which every
// attempt is refused with `rate_limited` without the password being checked.
// A success clears the device's count. The state is in memory, so a restart of
// the server clears it.

use std::collections::HashMap;
use std::ffi::{c_char, CStr};
use std::io;
#[cfg(feature = "pam")]
use std::ffi::{c_int, c_void, CString};
use std::ptr;
use std::sync::Mutex;
use std::time::{Duration, Instant};

#[cfg(feature = "pam")]
use zeroize::Zeroize;

/// The PAM service the password is checked under.
#[cfg(feature = "pam")]
pub const PAM_SERVICE: &CStr = c"login";

/// Failed attempts a device key may make in one window before it is locked.
pub const MAX_FAILURES: u32 = 5;

/// The window the failures are counted in, from its first failure.
pub const WINDOW: Duration = Duration::from_secs(10 * 60);

/// How long a device key is refused after it reaches `MAX_FAILURES`.
pub const LOCKOUT: Duration = Duration::from_secs(10 * 60);

/// Per-device failure counts. Keyed by the device's fingerprint text.
#[derive(Debug, Default)]
pub struct Limiter {
    strikes: HashMap<String, Strikes>,
}

#[derive(Debug)]
struct Strikes {
    window_start: Instant,
    failures: u32,
    locked_until: Option<Instant>,
}

impl Limiter {
    /// Whether `device` is locked at `now`.
    pub fn locked(&self, device: &str, now: Instant) -> bool {
        self.strikes.get(device).and_then(|s| s.locked_until).is_some_and(|until| now < until)
    }

    /// Count a failed password for `device` at `now`.
    pub fn failed(&mut self, device: &str, now: Instant) {
        self.prune(now);
        let s = self.strikes.entry(device.to_string()).or_insert(Strikes { window_start: now, failures: 0, locked_until: None });
        if now.duration_since(s.window_start) >= WINDOW {
            s.window_start = now;
            s.failures = 0;
        }
        s.failures += 1;
        if s.failures >= MAX_FAILURES {
            s.locked_until = Some(now + LOCKOUT);
        }
    }

    /// A password was accepted for `device`: its count starts again.
    pub fn succeeded(&mut self, device: &str) {
        self.strikes.remove(device);
    }

    /// Drops entries that can no longer affect a decision, so a stream of
    /// device keys cannot grow the map without bound.
    fn prune(&mut self, now: Instant) {
        self.strikes.retain(|_, s| s.locked_until.is_some_and(|until| now < until) || now.duration_since(s.window_start) < WINDOW);
    }
}

/// Why a check could not give an answer (the OS stack is unavailable). Says nothing
/// about the password.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Unavailable(pub i32);

/// Checks a password against an account, with the OS's own login stack.
pub trait AccountCheck: Send + Sync {
    /// `Ok(true)` if `password` is `account`'s, `Ok(false)` if not.
    fn verify(&self, account: &str, password: &str) -> Result<bool, Unavailable>;
}

/// The result of one password attempt.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Admitted,
    /// Refused for the password (or the account name): counted as a failure.
    Wrong,
    /// The device is locked out: the password was not checked.
    Locked,
    /// The OS check could not run: not counted, not the device's fault.
    Unavailable,
}

/// The check when PAM is not built in (`--no-default-features`): there is no
/// way to check a password, so every attempt is answered `Unavailable`, which
/// admit.rs refuses (`method_not_allowed`). It is never `Ok(true)`.
#[cfg(not(feature = "pam"))]
pub struct NoPam;

#[cfg(not(feature = "pam"))]
impl AccountCheck for NoPam {
    fn verify(&self, _account: &str, _password: &str) -> Result<bool, Unavailable> {
        Err(Unavailable(-1))
    }
}

/// What the server holds for password admission: the account it runs as, the
/// check, and the rate-limit state.
pub struct Guard {
    account: String,
    check: Box<dyn AccountCheck>,
    limiter: Mutex<Limiter>,
}

impl Guard {
    /// The guard for the account this process runs as, checked by PAM.
    #[cfg(feature = "pam")]
    pub fn host() -> io::Result<Guard> {
        Ok(Guard::new(host_account()?, Box::new(Pam)))
    }

    #[cfg(not(feature = "pam"))]
    pub fn host() -> io::Result<Guard> {
        Ok(Guard::new(host_account()?, Box::new(NoPam)))
    }

    pub fn new(account: String, check: Box<dyn AccountCheck>) -> Guard {
        Guard { account, check, limiter: Mutex::new(Limiter::default()) }
    }

    /// The account the password must be for.
    pub fn account(&self) -> &str {
        &self.account
    }

    /// One attempt by `device` (its fingerprint text) to be admitted as `account`
    /// with `password`. Every path that is not `Unavailable` moves the limiter.
    pub fn attempt(&self, device: &str, account: &str, password: &str, now: Instant) -> Outcome {
        let mut limiter = self.limiter.lock().unwrap_or_else(|e| e.into_inner());
        if limiter.locked(device, now) {
            return Outcome::Locked;
        }
        let verdict = if account != self.account { Ok(false) } else { self.check.verify(account, password) };
        match verdict {
            Ok(true) => {
                limiter.succeeded(device);
                Outcome::Admitted
            }
            Ok(false) => {
                limiter.failed(device, now);
                Outcome::Wrong
            }
            Err(_) => Outcome::Unavailable,
        }
    }
}

/// The name of the account this process runs as.
pub fn host_account() -> io::Result<String> {
    // SAFETY: getuid has no preconditions.
    let uid = unsafe { libc::getuid() };
    let mut pwd: libc::passwd = unsafe { std::mem::zeroed() };
    let mut buf = vec![0u8; 16 * 1024];
    let mut found: *mut libc::passwd = ptr::null_mut();
    // SAFETY: `pwd`, `buf` and `found` are valid for the sizes given; getpwuid_r
    // writes only within them.
    let rc = unsafe { libc::getpwuid_r(uid, &mut pwd, buf.as_mut_ptr() as *mut c_char, buf.len(), &mut found) };
    if rc != 0 || found.is_null() {
        return Err(io::Error::other("this user has no account name"));
    }
    // SAFETY: on success pw_name points into `buf`, a NUL-terminated string.
    let name = unsafe { CStr::from_ptr(pwd.pw_name) };
    name.to_str().map(str::to_string).map_err(|_| io::Error::other("the account name is not UTF-8"))
}

/// PAM, through libpam's C API.
#[cfg(feature = "pam")]
pub struct Pam;

#[cfg(feature = "pam")]
const PAM_SUCCESS: c_int = 0;
#[cfg(feature = "pam")]
const PAM_CONV_ERR: c_int = 19;
#[cfg(feature = "pam")]
const PAM_PROMPT_ECHO_OFF: c_int = 1;
#[cfg(feature = "pam")]
const MAX_PROMPTS: usize = 16;

#[cfg(feature = "pam")]
#[repr(C)]
struct PamMessage {
    msg_style: c_int,
    msg: *const c_char,
}

#[cfg(feature = "pam")]
#[repr(C)]
struct PamResponse {
    resp: *mut c_char,
    resp_retcode: c_int,
}

#[cfg(feature = "pam")]
#[repr(C)]
struct PamConv {
    conv: Option<extern "C" fn(c_int, *mut *const PamMessage, *mut *mut PamResponse, *mut c_void) -> c_int>,
    appdata_ptr: *mut c_void,
}

#[cfg(feature = "pam")]
#[link(name = "pam")]
#[cfg(feature = "pam")]
extern "C" {
    fn pam_start(service: *const c_char, user: *const c_char, conv: *const PamConv, handle: *mut *mut c_void) -> c_int;
    fn pam_authenticate(handle: *mut c_void, flags: c_int) -> c_int;
    fn pam_end(handle: *mut c_void, status: c_int) -> c_int;
}

/// The conversation: answers each no-echo prompt with the password (a copy PAM
/// frees), and each other prompt with nothing.
#[cfg(feature = "pam")]
extern "C" fn converse(n: c_int, messages: *mut *const PamMessage, responses: *mut *mut PamResponse, appdata: *mut c_void) -> c_int {
    if n <= 0 || n as usize > MAX_PROMPTS || appdata.is_null() {
        return PAM_CONV_ERR;
    }
    // SAFETY: `appdata` is the `CString` `verify` passed, alive for the call.
    let password = unsafe { &*(appdata as *const CString) };
    // SAFETY: PAM passes `n` messages, and the reply array is one calloc'd entry each.
    let out = unsafe { libc::calloc(n as usize, std::mem::size_of::<PamResponse>()) } as *mut PamResponse;
    if out.is_null() {
        return PAM_CONV_ERR;
    }
    for i in 0..n as usize {
        // SAFETY: `i < n`, so the message pointer is one PAM gave us.
        let message = unsafe { &**messages.add(i) };
        if message.msg_style == PAM_PROMPT_ECHO_OFF {
            // SAFETY: `out[i]` is inside the array; the copy is NUL-terminated and PAM frees it.
            let copy = unsafe { libc::strdup(password.as_ptr()) };
            if copy.is_null() {
                for j in 0..i {
                    // SAFETY: entries before `i` hold PAM-owned copies or null.
                    unsafe { libc::free((*out.add(j)).resp as *mut c_void) };
                }
                // SAFETY: `out` is the calloc'd array.
                unsafe { libc::free(out as *mut c_void) };
                return PAM_CONV_ERR;
            }
            unsafe { (*out.add(i)).resp = copy };
        }
    }
    // SAFETY: `responses` is PAM's out-pointer.
    unsafe { *responses = out };
    PAM_SUCCESS
}

#[cfg(feature = "pam")]
impl AccountCheck for Pam {
    fn verify(&self, account: &str, password: &str) -> Result<bool, Unavailable> {
        let (Ok(user), Ok(secret)) = (CString::new(account), CString::new(password)) else {
            // A NUL byte is in the name or the password: neither is a valid login.
            return Ok(false);
        };
        let conv = PamConv { conv: Some(converse), appdata_ptr: &secret as *const CString as *mut c_void };
        let mut handle: *mut c_void = ptr::null_mut();
        // SAFETY: the strings and `conv` outlive the calls; `handle` is written by pam_start.
        let started = unsafe { pam_start(PAM_SERVICE.as_ptr(), user.as_ptr(), &conv, &mut handle) };
        if started != PAM_SUCCESS {
            return Err(Unavailable(started));
        }
        // SAFETY: `handle` came from a successful pam_start.
        let rc = unsafe { pam_authenticate(handle, 0) };
        // SAFETY: as above; pam_end releases the handle.
        unsafe { pam_end(handle, rc) };
        // Our copy of the password goes now, whatever the answer was.
        let mut bytes = secret.into_bytes();
        bytes.zeroize();
        Ok(rc == PAM_SUCCESS)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const T0: fn() -> Instant = Instant::now;

    #[test]
    fn five_failures_in_a_window_lock_the_device_for_ten_minutes() {
        let mut l = Limiter::default();
        let t = T0();
        for i in 0..MAX_FAILURES {
            assert!(!l.locked("dev", t), "not locked before failure {}", i + 1);
            l.failed("dev", t + Duration::from_secs(i as u64));
        }
        assert!(l.locked("dev", t + Duration::from_secs(5)), "the fifth failure locks");
        assert!(l.locked("dev", t + LOCKOUT - Duration::from_secs(1)));
        assert!(!l.locked("dev", t + LOCKOUT + Duration::from_secs(5)), "the lock ends after ten minutes");
    }

    #[test]
    fn failures_in_separate_windows_do_not_add_up() {
        let mut l = Limiter::default();
        let t = T0();
        for _ in 0..4 {
            l.failed("dev", t);
        }
        // The window closed; the next failure starts a new count.
        l.failed("dev", t + WINDOW + Duration::from_secs(1));
        assert!(!l.locked("dev", t + WINDOW + Duration::from_secs(2)));
    }

    #[test]
    fn another_device_is_not_locked_by_this_ones_failures() {
        let mut l = Limiter::default();
        let t = T0();
        for _ in 0..MAX_FAILURES {
            l.failed("a", t);
        }
        assert!(l.locked("a", t));
        assert!(!l.locked("b", t));
    }

    #[test]
    fn a_success_clears_the_count() {
        let mut l = Limiter::default();
        let t = T0();
        for _ in 0..4 {
            l.failed("dev", t);
        }
        l.succeeded("dev");
        l.failed("dev", t);
        assert!(!l.locked("dev", t));
    }

    /// The real PAM stack, on an account that does not exist: it is refused
    /// (not an error), and no real account's password is tried.
    #[cfg(feature = "pam")]
    #[test]
    fn pam_refuses_an_account_that_does_not_exist() {
        let name = "conch-no-such-account-cd12";
        assert_eq!(Pam.verify(name, "any password"), Ok(false));
    }

    #[cfg(feature = "pam")]
    #[test]
    fn a_nul_in_the_password_is_refused_without_asking_pam() {
        assert_eq!(Pam.verify("anyone", "bad\0password"), Ok(false));
    }

    /// Without PAM, the host's guard refuses every password, the account's own
    /// included: there is no check to pass, so nothing is admitted.
    #[cfg(not(feature = "pam"))]
    #[test]
    fn without_pam_the_host_guard_denies_every_password() {
        let guard = Guard::host().unwrap();
        let account = guard.account().to_string();
        for password in ["", "anything", "the account's own password"] {
            assert_eq!(guard.attempt("device", &account, password, Instant::now()), Outcome::Unavailable);
        }
        assert_eq!(NoPam.verify(&account, ""), Err(Unavailable(-1)));
    }

    #[test]
    fn the_host_account_has_a_name() {
        assert!(!host_account().unwrap().is_empty());
    }
}
