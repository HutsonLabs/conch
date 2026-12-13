//! `kit hosts`, `kit host NAME`, `kit ssh NAME [CMD...]`: named machines.
//!
//! Python: kit/bin/hosts.py (its docstring is `kit hosts --help`). The machines
//! are `[host.NAME]` tables in $XDG_CONFIG_HOME/devkit/hosts.toml; `host`
//! resolves NAME (or an alias, case-insensitively) to user@addr for the first
//! address, in the listed order, that accepts a TCP connection on the ssh
//! port within 1.5 s (all probed at once). [`load_hosts`], [`resolve`],
//! [`is_local`] and [`ssh_argv`] are what ship.py's devices use.
//!
//! A hosts.toml that the Python would choke on (bad TOML, a port that isn't an
//! integer) goes to the Python, so its traceback stays the reference.

use std::net::{TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::time::Duration;

use super::util2::{self, Json};
use crate::Outcome;

const HELP: &str = include_str!("help/hosts.txt");
const TIMEOUT: Duration = Duration::from_millis(1500);
pub const SSH_OPTS: [&str; 4] = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5"];

/// One `[host.NAME]` table.
#[derive(Debug, Clone, PartialEq)]
pub struct Host {
    pub name: String,
    /// TOML's value (None when absent): JSON shows it as is.
    pub user: Json,
    pub addrs: Vec<String>,
    pub note: Json,
    pub aliases: Vec<String>,
    pub port: i64,
}

impl Host {
    fn to_json(&self) -> Json {
        Json::Obj(vec![
            ("name".into(), Json::str(&self.name)),
            ("user".into(), self.user.clone()),
            ("addrs".into(), Json::Arr(self.addrs.iter().map(Json::str).collect())),
            ("note".into(), self.note.clone()),
            ("aliases".into(), Json::Arr(self.aliases.iter().map(Json::str).collect())),
            ("port".into(), Json::Int(self.port)),
        ])
    }

    fn user(&self) -> Option<String> {
        match &self.user {
            Json::Str(s) if !s.is_empty() => Some(s.clone()),
            v if v.truthy() => Some(util2::py_dumps(v, None)),
            _ => None,
        }
    }
}

pub fn config_path() -> PathBuf {
    util2::xdg_config().join("devkit").join("hosts.toml")
}

fn strings(v: Option<&Json>) -> Option<Vec<String>> {
    match v {
        None | Some(Json::Null) => Some(Vec::new()),
        Some(Json::Arr(a)) => a.iter().map(|x| x.as_str().map(String::from)).collect(),
        Some(v) if !v.truthy() => Some(Vec::new()),
        _ => None,
    }
}

/// The hosts in file order; Ok(empty) without a file; Err when the file is
/// something hosts.py would raise on.
pub fn load_hosts(path: Option<&Path>) -> Result<Vec<Host>, String> {
    let p = path.map(Path::to_path_buf).unwrap_or_else(config_path);
    if !p.is_file() {
        return Ok(Vec::new());
    }
    let text = std::fs::read_to_string(&p).map_err(|e| e.to_string())?;
    let data = util2::parse_toml(&text)?;
    let mut out = Vec::new();
    let tables = match data.get("host") {
        None => return Ok(out),
        Some(v) if !v.truthy() => return Ok(out),
        Some(Json::Obj(t)) => t,
        Some(_) => return Err("host is not a table".into()),
    };
    for (name, h) in tables {
        if !matches!(h, Json::Obj(_)) {
            return Err(format!("host.{name} is not a table"));
        }
        let port = match h.get("port") {
            None => 22,
            Some(Json::Int(i)) => *i,
            Some(_) => return Err(format!("host.{name}.port is not an integer")),
        };
        out.push(Host {
            name: name.clone(),
            user: h.get("user").cloned().unwrap_or(Json::Null),
            addrs: strings(h.get("addrs")).ok_or("addrs must be strings")?,
            note: h.get("note").cloned().unwrap_or(Json::str("")),
            aliases: strings(h.get("aliases")).ok_or("aliases must be strings")?,
            port,
        });
    }
    Ok(out)
}

/// The host NAME names, by name or alias, case-insensitively.
pub fn find<'a>(name: &str, hosts: &'a [Host]) -> Option<&'a Host> {
    let n = name.to_lowercase();
    hosts
        .iter()
        .find(|h| h.name.to_lowercase() == n || h.aliases.iter().any(|a| a.to_lowercase() == n))
}

pub fn can_connect(addr: &str, port: i64, timeout: Duration) -> bool {
    let Ok(port) = u16::try_from(port) else {
        return false;
    };
    let Ok(addrs) = (addr, port).to_socket_addrs() else {
        return false;
    };
    addrs.into_iter().any(|a| TcpStream::connect_timeout(&a, timeout).is_ok())
}

/// The first address, in order, that accepts a TCP connection on port; probed in parallel.
pub fn reachable(addrs: &[String], port: i64, timeout: Duration) -> Option<String> {
    let probes: Vec<_> = addrs
        .iter()
        .map(|a| {
            let a = a.clone();
            std::thread::spawn(move || can_connect(&a, port, timeout))
        })
        .collect();
    for (addr, p) in addrs.iter().zip(probes) {
        if p.join().unwrap_or(false) {
            return Some(addr.clone());
        }
    }
    None
}

pub fn target(h: &Host, addr: &str) -> String {
    match h.user() {
        Some(u) => format!("{u}@{addr}"),
        None => addr.to_string(),
    }
}

/// Names and addresses this machine answers to (best effort, no network).
pub fn local_names() -> Vec<String> {
    let mut names: Vec<String> = ["local", "localhost", "127.0.0.1", "::1"].map(String::from).to_vec();
    let add = |n: String, names: &mut Vec<String>| {
        if !names.contains(&n) {
            names.push(n);
        }
    };
    let hostname = {
        let mut buf = [0u8; 256];
        let ok = unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) } == 0;
        ok.then(|| {
            let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
            String::from_utf8_lossy(&buf[..end]).into_owned()
        })
    };
    for n in [hostname, quiet(&["scutil", "--get", "LocalHostName"])].into_iter().flatten() {
        let n = n.trim().to_lowercase();
        if n.is_empty() {
            continue;
        }
        let short = n.strip_suffix(".local").unwrap_or(&n).split('.').next().unwrap_or("").to_string();
        add(n.clone(), &mut names);
        add(short.clone(), &mut names);
        add(format!("{short}.local"), &mut names);
    }
    let out = quiet(&["ifconfig"]).or_else(|| quiet(&["ip", "-o", "addr"])).unwrap_or_default();
    for line in out.lines() {
        let parts: Vec<&str> = line.split_whitespace().collect();
        for (i, w) in parts.iter().enumerate() {
            if (*w == "inet" || *w == "inet6") && i + 1 < parts.len() {
                let a = parts[i + 1].split('/').next().unwrap_or("");
                add(a.split('%').next().unwrap_or("").to_lowercase(), &mut names);
            }
        }
    }
    names
}

/// A command's stdout when it exits 0 (within 3 s), else None.
fn quiet(argv: &[&str]) -> Option<String> {
    let (tx, rx) = std::sync::mpsc::channel();
    let argv: Vec<String> = argv.iter().map(|s| s.to_string()).collect();
    std::thread::spawn(move || {
        let a: Vec<&str> = argv.iter().map(String::as_str).collect();
        let _ = tx.send(util2::run(&a, None, &[]).ok());
    });
    let r = rx.recv_timeout(Duration::from_secs(3)).ok()??;
    (r.code == 0).then_some(r.stdout)
}

/// True when NAME is this machine: "local", or a host whose name, alias or address is ours.
pub fn is_local(name: &str, hosts: &[Host]) -> bool {
    let n = name.to_lowercase();
    if n == "local" || n == "localhost" {
        return true;
    }
    let Some(h) = find(name, hosts) else {
        return false;
    };
    let ours = local_names();
    std::iter::once(&h.name)
        .chain(&h.aliases)
        .chain(&h.addrs)
        .any(|x| ours.contains(&x.to_lowercase()))
}

/// (user@addr, the host) or what went wrong.
pub fn resolve<'a>(name: &str, hosts: &'a [Host]) -> (Option<String>, Option<&'a Host>, String) {
    let Some(h) = find(name, hosts) else {
        let mut known: Vec<&str> = hosts.iter().map(|h| h.name.as_str()).collect();
        known.sort();
        let known = if known.is_empty() { "none".to_string() } else { known.join(", ") };
        return (
            None,
            None,
            format!("no host {} in {} (known: {known})", super::secret::py_repr(name), config_path().display()),
        );
    };
    if h.addrs.is_empty() {
        return (None, Some(h), format!("host {} has no addrs in {}", h.name, config_path().display()));
    }
    match reachable(&h.addrs, h.port, TIMEOUT) {
        Some(addr) => (Some(target(h, &addr)), Some(h), String::new()),
        None => {
            let tried: Vec<String> = h.addrs.iter().map(|a| format!("{a}:{}", h.port)).collect();
            (None, Some(h), format!("{}: none reachable (tried {})", h.name, tried.join(", ")))
        }
    }
}

pub fn ssh_argv(h: Option<&Host>, tgt: &str, cmd: &[String]) -> Vec<String> {
    let mut argv: Vec<String> = vec!["ssh".into()];
    argv.extend(SSH_OPTS.iter().map(|s| s.to_string()));
    if let Some(h) = h.filter(|h| h.port != 22) {
        argv.extend(["-p".to_string(), h.port.to_string()]);
    }
    argv.push(tgt.to_string());
    argv.extend(cmd.iter().cloned());
    argv
}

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
                Json::Str(s) => s.clone(),
                v => util2::py_dumps(v, None),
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
    util2::eprintln(&format!("kit {cmd}: {}: {e}", config_path().display()));
    Outcome::Exit(1)
}

pub fn run(cmd: &str, args: &[String]) -> Outcome {
    if cmd == "hosts" {
        if args.first().is_some_and(|a| a == "-h" || a == "--help") {
            util2::println(HELP);
            return Outcome::Exit(0);
        }
        let hosts = match load_hosts(None) {
            Ok(h) => h,
            Err(e) => return broken(cmd, &e),
        };
        if args.iter().any(|a| a == "--json") {
            let rows = Json::Arr(hosts.iter().map(Host::to_json).collect());
            util2::println(&util2::py_dumps(&rows, Some(2)));
        } else {
            util2::println(&listing(&hosts));
        }
        return Outcome::Exit(0);
    }
    if args.is_empty() || args[0] == "-h" || args[0] == "--help" {
        util2::eprintln(&format!(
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
        util2::eprintln(&format!("kit {cmd}: {msg}"));
        return Outcome::Exit(1);
    };
    if cmd == "host" {
        util2::println(&tgt);
        return Outcome::Exit(0);
    }
    let argv = ssh_argv(entry, &tgt, &args[1..]);
    let e = util2::exec(&argv, None);
    util2::eprintln(&format!("kit ssh: {}: {}", argv[0], util2::strerror(&e)));
    Outcome::Exit(1)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::secret::tests::tempdir;
    use std::net::TcpListener;

    fn listener() -> (TcpListener, i64) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port() as i64;
        (l, port)
    }

    fn write_cfg(port: i64) -> PathBuf {
        let d = tempdir("hosts");
        let p = d.join("hosts.toml");
        std::fs::write(
            &p,
            format!(
                "\n[host.m1pro64]\nuser = \"hutson\"\naddrs = [\"nohost.invalid\", \"127.0.0.1\"]\nnote = \"Bear Beta test Mac\"\naliases = [\"laptop\"]\nport = {port}\n\n[host.gone]\nuser = \"homelab\"\naddrs = [\"nohost.invalid\", \"alsonot.invalid\"]\n"
            ),
        )
        .unwrap();
        p
    }

    #[test]
    fn load_alias_and_listing() {
        let (_l, port) = listener();
        let hs = load_hosts(Some(&write_cfg(port))).unwrap();
        assert_eq!(hs[0].addrs, vec!["nohost.invalid", "127.0.0.1"]);
        assert_eq!(find("LAPTOP", &hs).unwrap().name, "m1pro64");
        assert!(find("nope", &hs).is_none());
        assert_eq!(hs[1].port, 22);
        assert_eq!(hs[1].note, Json::str(""));
        let text = listing(&hs);
        assert_eq!(
            text,
            "m1pro64 (laptop)  hutson@nohost.invalid   Bear Beta test Mac\ngone              homelab@nohost.invalid"
        );
        let json = util2::py_dumps(&Json::Arr(hs.iter().map(Host::to_json).collect()), Some(2));
        assert!(json.starts_with("[\n  {\n    \"name\": \"m1pro64\",\n    \"user\": \"hutson\",\n    \"addrs\": [\n"));
        assert!(load_hosts(Some(Path::new("/nonexistent/hosts.toml"))).unwrap().is_empty());
    }

    #[test]
    fn reachable_keeps_order_and_resolve_says_what_was_tried() {
        let (_l, port) = listener();
        let (_other, _) = listener();
        let addrs = ["nohost.invalid", "127.0.0.1", "localhost"].map(String::from);
        assert_eq!(reachable(&addrs, port, TIMEOUT).as_deref(), Some("127.0.0.1"));
        assert_eq!(reachable(&["nohost.invalid".to_string()], port, TIMEOUT), None);
        let hs = load_hosts(Some(&write_cfg(port))).unwrap();
        let (t, h, _) = resolve("laptop", &hs);
        assert_eq!(t.as_deref(), Some("hutson@127.0.0.1"));
        assert_eq!(
            ssh_argv(h, "hutson@127.0.0.1", &["uname".into()]),
            ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "-p", &port.to_string(), "hutson@127.0.0.1", "uname"]
        );
        let (t, _, msg) = resolve("gone", &hs);
        assert!(t.is_none());
        assert!(msg.contains("nohost.invalid:22, alsonot.invalid:22"), "{msg}");
        let (_, _, msg) = resolve("mystery", &hs);
        assert!(msg.starts_with("no host 'mystery' in ") && msg.ends_with("(known: gone, m1pro64)"), "{msg}");
    }

    #[test]
    fn local() {
        let (_l, port) = listener();
        let hs = load_hosts(Some(&write_cfg(port))).unwrap();
        assert!(is_local("local", &hs));
        assert!(!is_local("gone", &hs));
        assert!(is_local("m1pro64", &hs)); // 127.0.0.1 is this machine
    }

    #[test]
    fn template_parses() {
        let t = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../kit/standard/templates/hosts.toml");
        let hs = load_hosts(Some(Path::new(t))).unwrap();
        assert!(hs.iter().any(|h| h.name == "m1pro64"));
        assert!(hs.iter().all(|h| h.user().is_some() && !h.addrs.is_empty()));
    }
}
