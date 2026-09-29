// A burst of first callers reads the login shell once, and a reading that
// began before an invalidate isn't kept. Its own binary: the reading is
// process-wide.

use std::os::unix::fs::PermissionsExt;

#[test]
fn concurrent_first_callers_share_one_reading_and_invalidate_wins() {
    let home = std::env::temp_dir().join(format!("hut-toolpath-once-{}", std::process::id()));
    std::fs::create_dir_all(&home).unwrap();
    let log = home.join("runs");
    // A slow rc file that counts its runs.
    let shell = home.join("fake-shell");
    std::fs::write(
        &shell,
        format!("#!/bin/sh\necho run >> {}\nsleep 0.3\nshift\nexec /bin/sh -c \"$1\"\n", log.display()),
    )
    .unwrap();
    std::fs::set_permissions(&shell, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::env::set_var("SHELL", &shell);
    std::env::set_var("HOME", &home);
    let runs = || std::fs::read_to_string(&log).unwrap_or_default().lines().count();

    let callers: Vec<_> = (0..8).map(|_| std::thread::spawn(hut_core::toolpath::env)).collect();
    for c in callers {
        c.join().unwrap();
    }
    assert_eq!(runs(), 1, "one login shell for eight first callers");
    hut_core::toolpath::env();
    assert_eq!(runs(), 1, "and kept");

    // An invalidate while a reading is under way: that reading is not the
    // one kept, so the next caller reads again.
    hut_core::toolpath::invalidate();
    let reader = std::thread::spawn(hut_core::toolpath::env);
    std::thread::sleep(std::time::Duration::from_millis(100));
    hut_core::toolpath::invalidate();
    reader.join().unwrap();
    hut_core::toolpath::env();
    assert_eq!(runs(), 3);
    std::fs::remove_dir_all(&home).unwrap();
}
