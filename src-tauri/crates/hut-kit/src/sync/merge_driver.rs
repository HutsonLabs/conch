//! `kit merge-driver install|union-sorted|regen|jj-union-sorted|jj-regen|finish`: kit's merge
//! drivers as git (`%O %A %B %P`) and jj (`$base $left $right $output $path`) run them.
//!
//! Python: kit/bin/land.py `merge_driver`, `driver`, `jj_driver`, `register_drivers`,
//! `conflict_markers`, `read`. The merging itself is core::drivers'.
//!
//! `install` registers this binary (`<kit> merge-driver <kind> %O %A %B %P`) where the Python
//! registered `<python> kit/bin/kit`. A manifest that doesn't parse is reported and read as empty,
//! as land.py's `config` did; a failed write or git call is `kit merge-driver: <error>`, exit 1.

use std::path::{Path, PathBuf};

use crate::core::config::load;
use crate::core::drivers::{finish_regen, rebasing, record_regen, regen_command, union_sorted};
use crate::core::kit::exe;
use crate::core::repo::MANIFEST;
use crate::core::run::{git, run_git, Cmd};
use crate::hooks::guard::py::quote;
use crate::sync::sync::read_text;
use crate::Outcome;

/// (driver name, kind, description), as land.py's DRIVERS.
const DRIVERS: [(&str, &str, &str); 2] = [
    ("kit-union-sorted", "union-sorted", "kit: union of both sides' entries, re-sorted"),
    ("kit-regen", "regen", "kit: regenerate with the owning [[merge]]/[[derive]] command"),
];

/// Global git config for both drivers, `run` being how to invoke kit (quoted). Idempotent.
fn register_drivers(run: &str) -> Result<Vec<&'static str>, String> {
    for (name, kind, desc) in DRIVERS {
        for (k, v) in [("name", desc.to_string()), ("driver", format!("{run} merge-driver {kind} %O %A %B %P"))] {
            let o = Cmd::new("git").args(["config", "--global", &format!("merge.{name}.{k}"), &v]).cwd("/").output();
            if !o.ok() {
                return Err(format!("git config --global merge.{name}.{k}: exit {}", o.code));
            }
        }
    }
    Ok(DRIVERS.iter().map(|d| d.0).collect())
}

/// Leave git's usual conflict in A; exit status like a driver's.
fn conflict_markers(a: &str, o: &str, b: &str) -> i32 {
    let r = run_git(Path::new("."), &["merge-file", "-L", "ours", "-L", "base", "-L", "theirs", a, o, b]);
    i32::from(!r.ok())
}

fn read(p: &str) -> Option<String> {
    read_text(Path::new(p)).ok()
}

/// land.py's `toplevel(cwd) or Path(cwd)`.
fn top_of(cwd: &str) -> PathBuf {
    git(Path::new(cwd), &["rev-parse", "--show-toplevel"]).filter(|t| !t.is_empty()).map_or_else(|| PathBuf::from(cwd), PathBuf::from)
}

fn union(o: &str, a: &str, b: &str, path: &str) -> Option<String> {
    let (o, a, b) = (read(o)?, read(a)?, read(b)?);
    union_sorted(&o, &a, &b, path)
}

/// The regen command for `path`. A manifest that doesn't parse is reported and read as empty
/// (land.py's `config`).
fn regen_for(top: &Path, path: &str) -> Option<String> {
    match load(top) {
        Ok(cfg) => regen_command(&cfg.unwrap_or_default(), path),
        Err(e) => {
            eprintln!("kit: {}: {e}", top.join(MANIFEST).display());
            None
        }
    }
}

/// A write that failed: what Python raised, as one line.
fn failed(what: &str, e: std::io::Error) -> Outcome {
    eprintln!("kit merge-driver: {what}: {e}");
    Outcome::Exit(1)
}

const USAGE: &str = "usage: kit merge-driver install | finish [DIR] | union-sorted|regen %O %A %B %P | \
                     jj-union-sorted|jj-regen $base $left $right $output $path";

/// A git merge driver: the result in A, exit 0 when it merged cleanly.
fn driver(kind: &str, o: &str, a: &str, b: &str, path: &str) -> Outcome {
    let code = match kind {
        "union-sorted" => match union(o, a, b, path) {
            Some(merged) => match std::fs::write(a, merged) {
                Ok(()) => 0,
                Err(e) => return failed(a, e),
            },
            None => {
                eprintln!("kit-union-sorted: {path} isn't one sorted entry per line/table; left as a normal conflict");
                conflict_markers(a, o, b)
            }
        },
        "regen" => {
            let top = top_of(".");
            match regen_for(&top, path) {
                None => {
                    eprintln!("kit-regen: no [[merge]] or [[derive]] in {MANIFEST} owns {path}; left as a normal conflict");
                    conflict_markers(a, o, b)
                }
                Some(run) if !rebasing(&top) => {
                    eprintln!("kit-regen: {path} conflicts outside a rebase; resolve it with `{run}` after the merge");
                    conflict_markers(a, o, b)
                }
                Some(run) => {
                    // A (the branch rebased onto) stays; `kit merge` regenerates after.
                    record_regen(&top, path, &run);
                    0
                }
            }
        }
        _ => {
            eprintln!("kit merge-driver: unknown driver {}", crate::core::pyrepr(kind));
            2
        }
    };
    Outcome::Exit(code)
}

/// The same drivers as jj merge tools: the result goes to `output`; non-zero leaves the path
/// conflicted. In a jj rebase `left` is the destination, so regen keeps left.
fn jj_driver(kind: &str, base: &str, left: &str, right: &str, output: &str, path: &str) -> Outcome {
    let code = match kind {
        "jj-union-sorted" => match union(base, left, right, path) {
            Some(merged) => match std::fs::write(output, merged) {
                Ok(()) => 0,
                Err(e) => return failed(output, e),
            },
            None => {
                eprintln!("kit-union-sorted: {path} isn't one sorted entry per line/table; left conflicted");
                1
            }
        },
        "jj-regen" => {
            let top = top_of(".");
            match regen_for(&top, path) {
                None => {
                    eprintln!("kit-regen: no [[merge]] or [[derive]] in {MANIFEST} owns {path}; left conflicted");
                    1
                }
                Some(run) => {
                    if let Err(e) = std::fs::copy(left, output) {
                        return failed(output, e);
                    }
                    record_regen(&top, path, &run);
                    0
                }
            }
        }
        _ => {
            eprintln!("kit merge-driver: unknown driver {}", crate::core::pyrepr(kind));
            2
        }
    };
    Outcome::Exit(code)
}

pub fn run(_cmd: &str, argv: &[String]) -> Outcome {
    let Some(first) = argv.first() else {
        eprintln!("{USAGE}");
        return Outcome::Exit(2);
    };
    match first.as_str() {
        "install" => {
            let run = quote(&exe().to_string_lossy());
            match register_drivers(&run) {
                Ok(names) => {
                    for n in names {
                        println!("merge.{n}.driver registered (global git config)");
                    }
                    Outcome::Exit(0)
                }
                Err(e) => {
                    eprintln!("kit merge-driver: {e}");
                    Outcome::Exit(1)
                }
            }
        }
        "finish" => {
            let dir = argv.get(1).cloned().unwrap_or_else(|| crate::core::repo::cwd().to_string_lossy().into_owned());
            let Some(top) = git(Path::new(&dir), &["rev-parse", "--show-toplevel"]).filter(|t| !t.is_empty()) else {
                eprintln!("kit merge-driver: {dir}: not a git checkout");
                return Outcome::Exit(1);
            };
            for p in finish_regen(Path::new(&top), &mut std::io::stderr()) {
                println!("regenerated {p}");
            }
            Outcome::Exit(0)
        }
        k if k.starts_with("jj-") && argv.len() == 6 => jj_driver(k, &argv[1], &argv[2], &argv[3], &argv[4], &argv[5]),
        _ if argv.len() != 5 => {
            eprintln!("{USAGE}");
            Outcome::Exit(2)
        }
        k => driver(k, &argv[1], &argv[2], &argv[3], &argv[4]),
    }
}
