//! The part of kit/bin/hosts.py that `kit deploy` uses for a mac-app device's
//! `host = "NAME"`: hosts.toml, is_local, resolve (the first reachable
//! address) and the ssh argv. A helper for ship.rs; it belongs with
//! ops/hosts.rs once `kit hosts` is ported.

use std::net::{TcpStream, ToSocketAddrs};
use std::path::PathBuf;
use std::process::Command;
use std::time::Duration;

use super::pyjson::Json;
use super::spaces::py_repr;
use super::util::{config_base, load_toml, run_capture, text};

pub const SSH_OPTS: &[&str] = &["-o", "BatchMode=yes", "-o", "ConnectTimeout=5"];
const TIMEOUT: Duration = Duration::from_millis(1500);

#[derive(Debug, Clone)]
pub struct Host {
    pub name: String,
    pub user: Option<String>,
    pub addrs: Vec<String>,
    pub aliases: Vec<String>,
    pub port: i64,
}

pub fn config_path() -> PathBuf {
    config_base().join("devkit").join("hosts.toml")
}

/// The hosts in hosts.toml ([] without one).
pub fn load_hosts() -> Vec<Host> {
    let Ok(Some(data)) = load_toml(&config_path()) else {
        return Vec::new();
    };
    let Json::Obj(hosts) = data.at("host") else {
        return Vec::new();
    };
    let strs = |v: &Json| v.arr().iter().map(Json::py_str).collect::<Vec<_>>();
    hosts
        .iter()
        .map(|(name, h)| Host {
            name: name.clone(),
            user: h.get("user").filter(|u| !u.is_null()).map(Json::py_str),
            addrs: strs(h.at("addrs")),
            aliases: strs(h.at("aliases")),
            port: h.get("port").and_then(Json::int).unwrap_or(22),
        })
        .collect()
}

pub fn find<'a>(name: &str, hosts: &'a [Host]) -> Option<&'a Host> {
    let n = name.to_lowercase();
    hosts
        .iter()
        .find(|h| h.name.to_lowercase() == n || h.aliases.iter().any(|a| a.to_lowercase() == n))
}

fn can_connect(addr: &str, port: i64) -> bool {
    let Ok(addrs) = (addr, port as u16).to_socket_addrs() else {
        return false;
    };
    addrs
        .into_iter()
        .any(|a| TcpStream::connect_timeout(&a, TIMEOUT).is_ok())
}

/// The first address, in order, that accepts a TCP connection on port; probed in parallel.
pub fn reachable(addrs: &[String], port: i64) -> Option<String> {
    let handles: Vec<_> = addrs
        .iter()
        .map(|a| {
            let a = a.clone();
            std::thread::spawn(move || can_connect(&a, port))
        })
        .collect();
    let ok: Vec<bool> = handles
        .into_iter()
        .map(|h| h.join().unwrap_or(false))
        .collect();
    addrs
        .iter()
        .zip(ok)
        .find(|(_, ok)| *ok)
        .map(|(a, _)| a.clone())
}

pub fn target(h: &Host, addr: &str) -> String {
    match h.user.as_deref().filter(|u| !u.is_empty()) {
        Some(u) => format!("{u}@{addr}"),
        None => addr.to_string(),
    }
}

fn hostname() -> Option<String> {
    extern "C" {
        fn gethostname(name: *mut std::os::raw::c_char, len: usize) -> i32;
    }
    let mut buf = [0u8; 256];
    let rc = unsafe { gethostname(buf.as_mut_ptr() as *mut std::os::raw::c_char, buf.len()) };
    if rc != 0 {
        return None;
    }
    let end = buf.iter().position(|b| *b == 0).unwrap_or(buf.len());
    Some(String::from_utf8_lossy(&buf[..end]).into_owned())
}

fn quiet(cmd: &[&str]) -> Option<String> {
    let mut c = Command::new(cmd[0]);
    c.args(&cmd[1..]);
    match run_capture(c, None, Some(Duration::from_secs(3))) {
        Ok(Some(o)) if o.status.success() => Some(text(&o.stdout)),
        _ => None,
    }
}

/// Names and addresses this machine answers to (best effort, no network).
pub fn local_names() -> Vec<String> {
    let mut names: Vec<String> = ["local", "localhost", "127.0.0.1", "::1"]
        .iter()
        .map(|s| s.to_string())
        .collect();
    for n in [hostname(), quiet(&["scutil", "--get", "LocalHostName"])]
        .into_iter()
        .flatten()
    {
        let n = n.trim().to_lowercase();
        if n.is_empty() {
            continue;
        }
        let short = n
            .strip_suffix(".local")
            .unwrap_or(&n)
            .split('.')
            .next()
            .unwrap_or("")
            .to_string();
        names.extend([n.clone(), short.clone(), format!("{short}.local")]);
    }
    let out = quiet(&["ifconfig"])
        .filter(|s| !s.is_empty())
        .or_else(|| quiet(&["ip", "-o", "addr"]))
        .unwrap_or_default();
    for line in out.lines() {
        let parts: Vec<&str> = line.split_whitespace().collect();
        for (i, w) in parts.iter().enumerate() {
            if (*w == "inet" || *w == "inet6") && i + 1 < parts.len() {
                let a = parts[i + 1]
                    .split('/')
                    .next()
                    .unwrap_or("")
                    .split('%')
                    .next()
                    .unwrap_or("");
                names.push(a.to_lowercase());
            }
        }
    }
    names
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

/// (user@addr, host) or the message saying what went wrong.
pub fn resolve(name: &str, hosts: &[Host]) -> Result<(String, Host), String> {
    let Some(h) = find(name, hosts) else {
        let mut known: Vec<&str> = hosts.iter().map(|h| h.name.as_str()).collect();
        known.sort();
        let known = if known.is_empty() {
            "none".to_string()
        } else {
            known.join(", ")
        };
        return Err(format!(
            "no host {} in {} (known: {known})",
            py_repr(name),
            config_path().display()
        ));
    };
    if h.addrs.is_empty() {
        return Err(format!(
            "host {} has no addrs in {}",
            h.name,
            config_path().display()
        ));
    }
    match reachable(&h.addrs, h.port) {
        Some(a) => Ok((target(h, &a), h.clone())),
        None => {
            let tried = h
                .addrs
                .iter()
                .map(|a| format!("{a}:{}", h.port))
                .collect::<Vec<_>>()
                .join(", ");
            Err(format!("{}: none reachable (tried {tried})", h.name))
        }
    }
}

pub fn ssh_argv(h: &Host, tgt: &str, cmd: &[String]) -> Vec<String> {
    let mut v: Vec<String> = vec!["ssh".into()];
    v.extend(SSH_OPTS.iter().map(|s| s.to_string()));
    if h.port != 22 {
        v.extend(["-p".to_string(), h.port.to_string()]);
    }
    v.push(tgt.to_string());
    v.extend(cmd.iter().cloned());
    v
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn find_reach_and_argv() {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port() as i64;
        let h = Host {
            name: "lab".into(),
            user: Some("tester".into()),
            addrs: vec!["nohost.invalid".into(), "127.0.0.1".into()],
            aliases: vec!["Laptop".into()],
            port,
        };
        let hosts = vec![h];
        assert_eq!(find("laptop", &hosts).unwrap().name, "lab");
        assert!(find("x", &hosts).is_none());
        let (tgt, h) = resolve("lab", &hosts).unwrap();
        assert_eq!(tgt, "tester@127.0.0.1");
        assert_eq!(
            ssh_argv(&h, &tgt, &["true".into()])[5..7],
            ["-p".to_string(), port.to_string()]
        );
        assert!(resolve("x", &hosts)
            .unwrap_err()
            .starts_with("no host 'x' in "));
        assert!(is_local("localhost", &hosts) && is_local("lab", &hosts)); // 127.0.0.1 is ours
    }
}
