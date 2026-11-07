//! term.hut as the desktop's terminal: the windows `xdg-terminal-exec` opens.
//!
//! Omarchy (and any desktop that follows the xdg-terminal-exec proposal)
//! opens "a terminal" through `xdg-terminal-exec`, which runs the first entry
//! of `~/.config/xdg-terminals.list` with the entry's own spelling of each
//! request (packaging/linux/term.hut-terminal.desktop's X-TerminalArg* keys):
//!
//!   term-hut --terminal [--dir=D] [--app-id=ID] [--title=T] [--hold] [-e CMD ARG…]
//!
//! Super+Return is `--dir=<the focused terminal's cwd>`; Omarchy's menus run
//! their TUIs (btop, the wifi and bluetooth pickers, updates) as
//! `--app-id=org.omarchy.<x> -e <cmd>`, and its Hyprland rules float them by
//! that app id. Each request is one window onto ui/term.html — one xterm on
//! one shell (or on CMD), not the workspace — opened by the running app when
//! there is one (the single-instance handoff), so a new terminal is a new
//! webview, not a new process. A `-e` window closes when its command ends,
//! unless `--hold`.

use serde::Serialize;
use std::path::Path;

/// The flag the desktop entry's Exec starts with.
pub const ARG: &str = "--terminal";
/// Window labels: `term-<n>` (capabilities/default.json lists the pattern).
pub const PREFIX: &str = "term-";

/// One terminal request, as ui/src/termWindow.js reads it (`__HUT_TERM__`).
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
pub struct Launch {
    /// The shell's working directory; None: HOME.
    pub dir: Option<String>,
    /// The Wayland app id the window carries, for the compositor's rules.
    #[serde(skip)]
    pub app_id: Option<String>,
    pub title: Option<String>,
    /// What to run instead of the login shell; empty: the shell.
    pub command: Vec<String>,
    /// Keep the window open after the command ends.
    pub hold: bool,
}

/// `args` (argv without the program) → the request, when it is a terminal
/// launch: the first argument is `--terminal`. Everything after `-e` is the
/// command, verbatim. Relative directories are `cwd`'s, the launching
/// process's; a directory that doesn't exist falls back to HOME. Unknown
/// flags are ignored, as a terminal ignores what it doesn't know.
pub fn parse(args: &[String], cwd: &Path) -> Option<Launch> {
    if args.first().map(String::as_str) != Some(ARG) {
        return None;
    }
    let mut out = Launch::default();
    let mut it = args[1..].iter();
    let take = |v: Option<&String>| v.cloned().filter(|s| !s.is_empty());
    while let Some(a) = it.next() {
        let (flag, inline) = match a.split_once('=') {
            Some((f, v)) if f.starts_with("--") => (f, Some(v.to_string())),
            _ => (a.as_str(), None),
        };
        match flag {
            "-e" | "--" => {
                out.command = it.by_ref().cloned().collect();
                break;
            }
            "--hold" => out.hold = true,
            "--dir" | "--working-directory" => {
                out.dir = inline.or_else(|| take(it.next()));
            }
            "--app-id" | "--class" => out.app_id = inline.or_else(|| take(it.next())),
            "--title" => out.title = inline.or_else(|| take(it.next())),
            _ => {}
        }
    }
    out.dir = out
        .dir
        .map(|d| cwd.join(d))
        .filter(|p| p.is_dir())
        .map(|p| p.to_string_lossy().into_owned());
    out.app_id = out.app_id.filter(|id| valid_app_id(id));
    Some(out)
}

/// An app id a compositor will take: non-empty, printable ASCII without
/// spaces (reverse-DNS in practice).
fn valid_app_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 255 && id.bytes().all(|b| b.is_ascii_graphic())
}

/// The window's title before the shell sets its own: the request's, else
/// the command's name, else the app's.
pub fn title(l: &Launch) -> String {
    l.title
        .clone()
        .or_else(|| {
            l.command.first().map(|c| {
                Path::new(c)
                    .file_name()
                    .map(|f| f.to_string_lossy().into_owned())
                    .unwrap_or_else(|| c.clone())
            })
        })
        .unwrap_or_else(|| "term.hut".into())
}

/// The lowest `term-<n>` not in use.
fn next_label<'a>(labels: impl Iterator<Item = &'a str>) -> String {
    let used: std::collections::HashSet<u32> = labels
        .filter_map(|l| l.strip_prefix(PREFIX)?.parse().ok())
        .collect();
    let n = (1..).find(|n| !used.contains(n)).unwrap_or(1);
    format!("{PREFIX}{n}")
}

/// Open the window for `launch`. Any thread: the build and the app id are
/// done on the main thread, back to back, so the id is set before the window
/// is first drawn (see set_app_id).
#[cfg(target_os = "linux")]
pub fn open(app: &tauri::AppHandle, launch: Launch) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || open_on_main(&handle, launch));
}

#[cfg(target_os = "linux")]
fn open_on_main(app: &tauri::AppHandle, launch: Launch) {
    use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
    let windows = app.webview_windows();
    let label = next_label(windows.keys().map(String::as_str));
    // A closed window's label is refused shells until it is live again.
    crate::reopen_gui_label(app, &label);
    let script = format!(
        "window.__HUT_TERM__ = {};",
        serde_json::to_string(&launch).unwrap_or_else(|_| "{}".into())
    );
    let built = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("term.html".into()))
        .title(title(&launch))
        .inner_size(960.0, 600.0)
        .min_inner_size(320.0, 160.0)
        .visible(false)
        .initialization_script(&script)
        .build();
    let window = match built {
        Ok(w) => w,
        Err(e) => {
            eprintln!("terminal window: create failed: {e}");
            return;
        }
    };
    let _ = window.show();
    if let Some(id) = &launch.app_id {
        set_app_id(&window, id);
    }
    let _ = window.set_focus();
    crate::web::refresh_state_file(app);
}

/// Give the window its own Wayland app id. GTK names every toplevel after
/// the program (g_get_prgname) when it is shown; xdg_toplevel.set_app_id is
/// double-buffered, so setting it again in the same main-loop turn, before
/// the first buffer is committed, is what the compositor sees when the
/// window maps — when Hyprland applies its window rules. X11 has no per-window
/// equivalent that GTK exposes after realize; there the id is skipped.
#[cfg(target_os = "linux")]
fn set_app_id(window: &tauri::WebviewWindow, id: &str) {
    use gtk::glib::translate::ToGlibPtr;
    use gtk::prelude::*;
    type SetAppId = unsafe extern "C" fn(*mut gtk::gdk::ffi::GdkWindow, *const std::ffi::c_char);
    let Ok(gtk_win) = window.gtk_window() else {
        return;
    };
    let Some(gdk_win) = gtk_win.window() else {
        return;
    };
    if gdk_win.display().type_().name() != "GdkWaylandDisplay" {
        return;
    }
    // Looked up rather than linked: a GTK built without the Wayland backend
    // still runs the app (on X11), it just has no such symbol.
    let sym = unsafe {
        libc::dlsym(
            libc::RTLD_DEFAULT,
            c"gdk_wayland_window_set_application_id".as_ptr(),
        )
    };
    if sym.is_null() {
        return;
    }
    let Ok(cid) = std::ffi::CString::new(id) else {
        return;
    };
    unsafe {
        let set: SetAppId = std::mem::transmute(sym);
        set(gdk_win.to_glib_none().0, cid.as_ptr());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(s: &[&str]) -> Vec<String> {
        s.iter().map(|a| a.to_string()).collect()
    }

    #[test]
    fn not_a_terminal_launch() {
        assert!(parse(&args(&[]), Path::new("/")).is_none());
        assert!(parse(&args(&["README.md"]), Path::new("/")).is_none());
        assert!(parse(&args(&["web", "--terminal"]), Path::new("/")).is_none());
    }

    #[test]
    fn super_return_and_omarchys_tuis() {
        let tmp = std::env::temp_dir();
        let dir = tmp.to_string_lossy().into_owned();
        let l = parse(
            &args(&["--terminal", &format!("--dir={dir}")]),
            Path::new("/"),
        )
        .unwrap();
        assert_eq!(l.dir.as_deref(), Some(dir.as_str()));
        assert!(l.command.is_empty());

        let l = parse(
            &args(&[
                "--terminal",
                "--app-id=org.omarchy.btop",
                "--title=btop",
                "-e",
                "btop",
                "--no-color",
            ]),
            Path::new("/"),
        )
        .unwrap();
        assert_eq!(l.app_id.as_deref(), Some("org.omarchy.btop"));
        assert_eq!(l.title.as_deref(), Some("btop"));
        assert_eq!(
            l.command,
            ["btop", "--no-color"],
            "after -e everything is the command's"
        );
        assert!(!l.hold);
    }

    #[test]
    fn spaced_flags_hold_relative_and_missing_dirs() {
        let tmp = std::env::temp_dir();
        let l = parse(
            &args(&[
                "--terminal",
                "--working-directory",
                ".",
                "--hold",
                "--class",
                "x.y",
            ]),
            &tmp,
        )
        .unwrap();
        assert_eq!(l.dir, Some(tmp.join(".").to_string_lossy().into_owned()));
        assert!(l.hold);
        assert_eq!(l.app_id.as_deref(), Some("x.y"));
        let l = parse(
            &args(&["--terminal", "--dir=/no/such/dir", "--app-id=has space"]),
            &tmp,
        )
        .unwrap();
        assert_eq!(l.dir, None, "a missing directory falls back to HOME");
        assert_eq!(l.app_id, None);
    }

    #[test]
    fn titles_and_labels() {
        let mut l = Launch::default();
        assert_eq!(title(&l), "term.hut");
        l.command = args(&["/usr/bin/btop"]);
        assert_eq!(title(&l), "btop");
        l.title = Some("Activity".into());
        assert_eq!(title(&l), "Activity");
        assert_eq!(
            next_label(["main", "term-1", "term-3"].into_iter()),
            "term-2"
        );
        assert_eq!(next_label(["main", "quick"].into_iter()), "term-1");
    }
}
