//! `kit hosts`, `kit host NAME`, `kit ssh NAME [CMD...]`: named machines.
//!
//! Python: kit/bin/hosts.py (its docstring is `kit hosts --help`). The machines and how NAME
//! resolves are core/hosts.rs; this is the command line.

use crate::Outcome;
use crate::core::hosts::{config_path, Host, load_hosts, resolve, ssh_argv, target};
use crate::core::pyjson::{dumps, dumps_with, Py};
use crate::core::sys::{eprintln, exec, println, strerror};

const HELP: &str = include_str!("help/hosts.txt");

fn pad(s: &str, w: usize) -> String {
    format!("{s}{}", " ".repeat(w.saturating_sub(s.chars().count())))
}

pub fn listing(hosts: &[Host]) -> String {
    if hosts.is_empty() {
        return format!("no hosts yet: add [host.NAME] tables to {}", config_path().display());
    }
    let rows: Vec<(String, String, String)> = hosts
        .iter()
        .map(|h| {
            let first = h.addrs.first().map_or("-".to_string(), |a| target(h, a));
            let aka = if h.aliases.is_empty() {
                String::new()
            } else {
                format!(" ({})", h.aliases.join(", "))
            };
            let note = match &h.note {
                Py::Str(s) => s.clone(),
                v => dumps(v),
            };
            (h.name.clone() + &aka, first, note)
        })
        .collect();
    let w0 = rows.iter().map(|r| r.0.chars().count()).max().unwrap_or(0);
    let w1 = rows.iter().map(|r| r.1.chars().count()).max().unwrap_or(0);
    rows.iter()
        .map(|(a, b, c)| format!("{}  {}  {c}", pad(a, w0), pad(b, w1)).trim_end().to_string())
        .collect::<Vec<_>>()
        .join("\n")
}

/// hosts.toml that doesn't parse, or has the wrong shape (the Python raised): one line naming the
/// file, exit 1.
fn broken(cmd: &str, e: &str) -> Outcome {
    eprintln(&format!("kit {cmd}: {}: {e}", config_path().display()));
    Outcome::Exit(1)
}

pub fn run(cmd: &str, args: &[String]) -> Outcome {
    if cmd == "hosts" {
        if args.first().is_some_and(|a| a == "-h" || a == "--help") {
            println(HELP);
            return Outcome::Exit(0);
        }
        let hosts = match load_hosts(None) {
            Ok(h) => h,
            Err(e) => return broken(cmd, &e),
        };
        if args.iter().any(|a| a == "--json") {
            let rows = Py::List(hosts.iter().map(Host::to_json).collect());
            println(&dumps_with(&rows, Some(2), false));
        } else {
            println(&listing(&hosts));
        }
        return Outcome::Exit(0);
    }
    if args.is_empty() || args[0] == "-h" || args[0] == "--help" {
        eprintln(&format!(
            "usage: kit {cmd} NAME{}",
            if cmd == "ssh" { " [CMD...]" } else { "" }
        ));
        return Outcome::Exit(2);
    }
    let hosts = match load_hosts(None) {
        Ok(h) => h,
        Err(e) => return broken(cmd, &e),
    };
    let (tgt, entry, msg) = resolve(&args[0], &hosts);
    let Some(tgt) = tgt else {
        eprintln(&format!("kit {cmd}: {msg}"));
        return Outcome::Exit(1);
    };
    if cmd == "host" {
        println(&tgt);
        return Outcome::Exit(0);
    }
    let argv = ssh_argv(entry, &tgt, &args[1..]);
    let e = exec(&argv, None);
    eprintln(&format!("kit ssh: {}: {}", argv[0], strerror(&e)));
    Outcome::Exit(1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn listing_pads_columns() {
        let d = crate::ops::secret::tests::tempdir("hosts");
        let p = d.join("hosts.toml");
        std::fs::write(&p, "[host.m1pro64]\nuser = \"hutson\"\naddrs = [\"nohost.invalid\"]\nnote = \"Bear Beta test Mac\"\naliases = [\"laptop\"]\n\n[host.gone]\nuser = \"homelab\"\naddrs = [\"nohost.invalid\"]\n").unwrap();
        let hs = load_hosts(Some(&p)).unwrap();
        assert_eq!(
            listing(&hs),
            "m1pro64 (laptop)  hutson@nohost.invalid   Bear Beta test Mac\ngone              homelab@nohost.invalid"
        );
    }
}
