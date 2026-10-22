//! The `__disclaim` trampoline (src/disclaim.rs) is what keeps macOS privacy
//! prompts attributed to the tool a pane runs instead of the term.hut daemon
//! — the Docker Desktop / ECR prompt-storm fix. These tests pin both halves:
//! the exec passthrough and the actual responsibility flip.
#![cfg(target_os = "macos")]

use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

fn bin() -> &'static str {
    env!("CARGO_BIN_EXE_term-hut")
}

/// pid's TCC responsible pid, via the same private libSystem surface the
/// trampoline uses to set it. -1 on failure.
fn responsible_pid(pid: i32) -> i32 {
    unsafe {
        let sym = libc::dlsym(
            libc::RTLD_DEFAULT,
            c"responsibility_get_pid_responsible_for_pid".as_ptr(),
        );
        if sym.is_null() {
            return -1;
        }
        let f: unsafe extern "C" fn(libc::c_int) -> libc::c_int = std::mem::transmute(sym);
        f(pid)
    }
}

#[test]
fn trampoline_execs_the_wrapped_command() {
    let out = Command::new(bin())
        .args(["__disclaim", "/bin/echo", "hi"])
        .output()
        .expect("spawn trampoline");
    assert!(out.status.success());
    assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "hi");
}

#[test]
fn trampoline_makes_the_command_its_own_responsible_process() {
    // Sanity: a plain child inherits an ancestor as responsible — if this
    // ever reads as self-responsible the assertion below proves nothing.
    // That happens when the test itself runs under a disclaimed or detached
    // launcher (a background agent's shell, some CI runners), where every
    // child is its own responsible process; the flip can't be observed
    // there, so the test says so and stops instead of failing.
    let mut plain = Command::new("/bin/sleep").arg("5").spawn().expect("spawn sleep");
    let plain_pid = plain.id() as i32;
    let control = responsible_pid(plain_pid);
    let _ = plain.kill();
    let _ = plain.wait();
    if control == plain_pid {
        eprintln!("skipped: an undisclaimed child is already self-responsible here, so the flip can't be observed");
        return;
    }

    let mut child = Command::new(bin())
        .args(["__disclaim", "/bin/sleep", "5"])
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn trampoline");
    let pid = child.id() as i32;
    // SETEXEC keeps the pid, so once the trampoline has re-exec'd, the same
    // pid reads as its own responsible process. Poll past the exec race.
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut got = responsible_pid(pid);
    while got != pid && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(50));
        got = responsible_pid(pid);
    }
    let _ = child.kill();
    let _ = child.wait();
    assert_eq!(got, pid, "trampolined command must be disclaimed (self-responsible)");
}
