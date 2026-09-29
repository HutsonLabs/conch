// The host environment the probe, the launch and the install share, read
// from a login shell — here a stand-in `$SHELL` whose "profile" sets what a
// real one would. One test in its own binary: the reading is process-wide.

use std::io::Read;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::Stdio;

fn write_exec(p: &Path, body: &str) {
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, body).unwrap();
    std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o755)).unwrap();
}

#[test]
fn what_the_install_puts_where_the_profile_says_the_probe_finds_and_the_launch_runs() {
    let home = std::env::temp_dir().join(format!("hut-toolpath-it-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&home);
    // The login shell: prints noise, then — only as a login shell — a
    // profile's XDG_CACHE_HOME and an rc file's PATH entry, then runs the
    // script it was given. Neither is in this process's environment.
    // PATH is hermetic, here and in the "profile": a bun or node of this
    // machine's must not stand in for the fixtures below.
    let shell = home.join("fake-shell");
    write_exec(
        &shell,
        &format!(
            "#!/bin/sh\necho 'Welcome!'\nexport XDG_CACHE_HOME={h}/xdg-cache\nexport PATH={h}/rc-bin:/usr/bin:/bin\nshift\nexec /bin/sh -c \"$1\"\n",
            h = home.display()
        ),
    );
    std::env::set_var("SHELL", &shell);
    std::env::set_var("HOME", &home);
    std::env::set_var("PATH", "/usr/bin:/bin");

    // Where Homebrew's bun puts `bun install -g` binaries when
    // XDG_CACHE_HOME is set: the path the probe used to miss.
    write_exec(&home.join("xdg-cache/.bun/bin/hut-fake-ls"), "#!/bin/sh\necho launched-$1 \"$XDG_CACHE_HOME\"\n");
    write_exec(&home.join("rc-bin/hut-rc-tool"), "#!/bin/sh\n");

    assert!(hut_core::toolpath::probe("hut-fake-ls"), "found under $XDG_CACHE_HOME/.bun/bin");
    assert!(hut_core::toolpath::probe("hut-rc-tool"), "found on the login shell's PATH");
    assert!(!hut_core::toolpath::probe("hut-not-there"));

    // The launch resolves the same file and hands it the same environment.
    let mut child = hut_core::toolpath::launch(&["hut-fake-ls".into(), "ok".into()], home.to_str().unwrap())
        .unwrap()
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut out = String::new();
    child.stdout.take().unwrap().read_to_string(&mut out).unwrap();
    child.wait().unwrap();
    assert_eq!(out.trim(), format!("launched-ok {}/xdg-cache", home.display()));

    // An install that lands a binary in ~/.local/bin (the no-sudo recipes'
    // target) is found at once: the install's own PATH has the dir first,
    // and the probe searches it.
    let status = hut_core::toolpath::install(
        "mkdir -p \"$HOME/.local/bin\" && printf '#!/bin/sh\\n' > \"$HOME/.local/bin/hut-new\" && chmod +x \"$HOME/.local/bin/hut-new\" && command -v hut-new",
    )
    .stdout(Stdio::null())
    .status()
    .unwrap();
    assert!(status.success(), "the install's PATH leads with ~/.local/bin");
    hut_core::toolpath::invalidate();
    assert!(hut_core::toolpath::probe("hut-new"));

    // An npm-packaged server is a node script; on a host with bun and no
    // node (a bun-only Linux box) it runs under bun rather than failing on
    // its shebang. Only checkable where there is no node to find.
    write_exec(&home.join(".bun/bin/bun"), "#!/bin/sh\necho bun-ran \"$@\"\n");
    write_exec(&home.join(".bun/bin/hut-node-ls"), "#!/usr/bin/env node\n");
    hut_core::toolpath::invalidate();
    let bun = hut_core::toolpath::resolve("bun");
    if hut_core::toolpath::resolve("node").is_none() && bun == Some(home.join(".bun/bin/bun")) {
        let out = hut_core::toolpath::launch(&["hut-node-ls".into(), "--stdio".into()], home.to_str().unwrap())
            .unwrap()
            .output()
            .unwrap();
        let script = home.join(".bun/bin/hut-node-ls");
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), format!("bun-ran {} --stdio", script.display()));
    } else {
        // /opt/homebrew/bin and /usr/local/bin are always searched.
        eprintln!("a node or bun of this machine's is on the search path: the bun fallback isn't reachable");
    }

    std::fs::remove_dir_all(&home).unwrap();
}
