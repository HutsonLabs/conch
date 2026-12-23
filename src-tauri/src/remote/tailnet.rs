// "Also allow over Tailscale" (#66): an SSH workspace's session may reach
// the host's daemon over its tailnet listener (#65) instead of an SSH proxy.
//
// Per host, the only thing kept is where the listener is: the host's
// tailnet name and port (`TailnetHosts`, `tailnet-hosts.json` in the app's
// config dir), keyed like the SSH pool (`SshConn::key`). No record means
// off, the default. The session's transport (`session::for_app`) is a
// `hut_client::tailnet::Preferred` that reads the record at every attempt:
// tailnet when there is one and it answers, else SSH, resuming the same
// session either way. Nothing else is stored: no key, no token. Tailscale's
// own login is the identity, which the host's tailscaled checks (WhoIs)
// before the listener reads a byte.
//
// Turning it on from a device that has SSH to the host runs `conch-server
// tailnet on --json` there (installing the server first, as a connect
// would) and records what it reports: the host's tailnet IPv4 address
// (`addresses`), not its MagicDNS name. The status only has the addresses,
// a 100.x address is the node's for as long as it is in the tailnet, and it
// works on a device whose tailnet has MagicDNS off. A device without SSH to
// the host (an iPad whose key isn't on it) records a name the user types
// instead: the address the Mac's dialog showed, or a MagicDNS name. Turning
// it off forgets the record and, where SSH works, runs `tailnet off` there.
//
// The listener exists only while a daemon started over SSH runs on the
// host (it idles out with its last client), so the checks below say so in
// as many words when the tailnet answers but nothing listens.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use hut_client::tailnet::{self as link, Probe, Target, DEFAULT_PORT};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::ssh::{quote_arg as q, SshConn, SshManager};

/// The record file, in the app's config dir.
pub const FILE: &str = "tailnet-hosts.json";

/// How long a probe waits for the listener's answer to `Hello`.
pub const PROBE_WAIT: Duration = Duration::from_secs(5);

/// How long `conch-server tailnet on|off` may take on the host.
const EXEC_WAIT: Duration = Duration::from_secs(20);

/// Each host's tailnet listener, as this device knows it.
#[derive(Default)]
pub struct TailnetHosts {
    path: Option<PathBuf>,
    map: Mutex<BTreeMap<String, Stored>>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, Deserialize)]
struct Stored {
    name: String,
    port: u16,
}

impl TailnetHosts {
    /// The records in `path` (none if it is missing or unreadable), saved
    /// back there on every change.
    pub fn load(path: PathBuf) -> Self {
        let map = std::fs::read(&path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Self { path: Some(path), map: Mutex::new(map) }
    }

    /// Where `conn`'s listener is, if it is on for this device.
    pub fn get(&self, conn: &SshConn) -> Option<Target> {
        self.lock().get(&conn.key()).map(|s| Target { name: s.name.clone(), port: s.port })
    }

    /// Record `target` for `conn` (`None`: forget it, off).
    pub fn set(&self, conn: &SshConn, target: Option<Target>) -> Result<(), String> {
        let mut map = self.lock();
        match target {
            Some(t) => map.insert(conn.key(), Stored { name: t.name, port: t.port }),
            None => map.remove(&conn.key()),
        };
        let Some(path) = &self.path else { return Ok(()) };
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(&*map).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, path).map_err(|e| e.to_string())
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, BTreeMap<String, Stored>> {
        self.map.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

/// `conch-server tailnet … --json`.
#[derive(Debug, Clone, Deserialize)]
pub struct HostStatus {
    pub tailnet: String,
    pub port: u16,
    #[serde(default)]
    pub addresses: Vec<String>,
    #[serde(default)]
    pub owner: Option<String>,
    #[serde(default)]
    pub tailscaled: String,
}

/// Where to dial, from what the host reported: its first tailnet IPv4
/// address (an IPv6 one if it has none). `Err` says why there is none.
pub fn pick_target(status: &HostStatus) -> Result<Target, String> {
    let addrs: Vec<std::net::SocketAddr> = status.addresses.iter().filter_map(|a| a.parse().ok()).collect();
    let pick = addrs.iter().find(|a| a.is_ipv4()).or_else(|| addrs.first());
    match pick {
        Some(a) => Ok(Target { name: a.ip().to_string(), port: status.port }),
        None if status.tailscaled != "ok" && !status.tailscaled.is_empty() => {
            Err(format!("Tailscale isn't usable on the host: {}", status.tailscaled))
        }
        None => Err("the host has no tailnet address: is Tailscale up there?".to_string()),
    }
}

/// Run `conch-server tailnet <verb> --json` on `conn`'s host with the binary
/// a connect installs (installing it first if need be).
fn host_tailnet(ssh: &SshManager, conn: &SshConn, opts: &super::install::InstallOptions, verb: &str) -> Result<HostStatus, String> {
    let installed = super::install::install(ssh, conn, opts, &mut |_| {}).map_err(|e| e.detail)?;
    let cmd = format!("{} tailnet {verb} --json", q(&installed.binary));
    match ssh.exec_within(conn, &cmd, EXEC_WAIT)? {
        (out, _, 0) => serde_json::from_str(out.trim()).map_err(|e| format!("{e}: {}", out.trim())),
        (_, err, code) => Err(format!("conch-server tailnet {verb}: exit {code}: {}", err.trim())),
    }
}

/// What a probe found, in the words the dialog and doctor show.
pub fn probe_text(target: &Target, p: &Probe) -> (bool, String) {
    match (&p.reachable, &p.admitted) {
        (Err(why), _) => (false, why.clone()),
        (Ok(()), Some(Ok(build))) => (true, format!("{}:{} answers (conch-server {build})", target.name, target.port)),
        (Ok(()), Some(Err(why))) => (false, why.clone()),
        (Ok(()), None) => (false, "no answer".into()),
    }
}

fn probe_json(target: &Target, p: &Probe) -> Value {
    let (ok, text) = probe_text(target, p);
    json!({ "ok": ok, "reachable": p.reachable.is_ok(), "admitted": matches!(p.admitted, Some(Ok(_))), "text": text })
}

fn state_json(target: Option<&Target>, probe: Option<Value>) -> Value {
    json!({
        "on": target.is_some(),
        "name": target.map(|t| t.name.clone()),
        "port": target.map(|t| t.port),
        "check": probe,
    })
}

/// `remote_tailnet {conn, on?, name?, port?, check?, forgetOnly?}`:
/// - without `on`: this device's setting for the host, `{on, name, port,
///   check}`, `check` (a probe of the listener) only when asked for;
/// - `on: true` with a `name`: record it (a device without SSH to the
///   host), then probe;
/// - `on: true`: turn the listener on over SSH, record the host's tailnet
///   address, then probe;
/// - `on: false`: forget the record and, where SSH works, turn the
///   listener off on the host (`hostOff` says whether that happened);
///   with `forgetOnly`, just forget it (a phone's try that didn't answer).
pub async fn command(app: &tauri::AppHandle, args: &Value) -> Result<Value, String> {
    use tauri::Manager;
    let conn: SshConn = serde_json::from_value(args.get("conn").cloned().unwrap_or(Value::Null)).map_err(|e| format!("bad arg conn: {e}"))?;
    let sessions = app.state::<super::session::Sessions>();
    let hosts = sessions.tailnet_hosts().clone();
    let on = args.get("on").and_then(Value::as_bool);
    let name = args.get("name").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    let port = args.get("port").and_then(Value::as_u64).and_then(|p| u16::try_from(p).ok()).filter(|p| *p != 0);
    let opts = sessions.install_settings().options(&conn);
    let ssh_side = |verb: &'static str| {
        let (app, conn, opts) = (app.clone(), conn.clone(), opts.clone());
        tauri::async_runtime::spawn_blocking(move || host_tailnet(&app.state::<SshManager>(), &conn, &opts, verb))
    };
    match on {
        None => {
            let target = hosts.get(&conn);
            let check = match (&target, args.get("check").and_then(Value::as_bool)) {
                (Some(t), Some(true)) => Some(probe_json(t, &link::probe(t, PROBE_WAIT).await)),
                _ => None,
            };
            Ok(state_json(target.as_ref(), check))
        }
        Some(true) => {
            let mut owner = None;
            let target = match name {
                Some(name) => Target { name, port: port.unwrap_or(DEFAULT_PORT) },
                None => {
                    let status = ssh_side("on").await.map_err(|e| e.to_string())??;
                    owner = status.owner.clone();
                    match pick_target(&status) {
                        Ok(t) => t,
                        Err(why) => {
                            // Nothing to dial: leave the host as it was.
                            let _ = ssh_side("off").await;
                            return Err(why);
                        }
                    }
                }
            };
            hosts.set(&conn, Some(target.clone()))?;
            tracing::info!(host = %conn.host, target = %format!("{}:{}", target.name, target.port), "tailnet on");
            let probe = link::probe(&target, PROBE_WAIT).await;
            let mut out = state_json(Some(&target), Some(probe_json(&target, &probe)));
            // Whose devices the host admits: its Tailscale login.
            out["owner"] = json!(owner);
            Ok(out)
        }
        Some(false) => {
            hosts.set(&conn, None)?;
            let mut out = state_json(None, None);
            if args.get("forgetOnly").and_then(Value::as_bool) == Some(true) {
                return Ok(out);
            }
            let host_off = ssh_side("off").await.map_err(|e| e.to_string()).and_then(|r| r);
            tracing::info!(host = %conn.host, host_off = ?host_off.as_ref().map(|s| s.tailnet.clone()), "tailnet off");
            out["hostOff"] = json!(host_off.is_ok());
            Ok(out)
        }
    }
}

/// The tauri command for `command`.
#[tauri::command]
pub async fn remote_tailnet(app: tauri::AppHandle, request: tauri::ipc::Request<'_>) -> Result<Value, String> {
    let args = match request.body() {
        tauri::ipc::InvokeBody::Json(v) => v.clone(),
        _ => Value::Null,
    };
    command(&app, &args).await
}

/// Doctor's tailnet line: the host's setting (`tailnet status --json`, over
/// SSH with the verified `binary`) and, when it is on, a probe of the first
/// tailnet address from here. Blocking.
pub fn doctor_check(ssh: &SshManager, conn: &SshConn, binary: &str) -> Result<DoctorTailnet, String> {
    let cmd = format!("{} tailnet status --json", q(binary));
    let status: HostStatus = match ssh.exec_within(conn, &cmd, EXEC_WAIT)? {
        (out, _, 0) => serde_json::from_str(out.trim()).map_err(|e| format!("{e}: {}", out.trim()))?,
        (_, err, code) => return Err(format!("exit {code}: {}", err.trim())),
    };
    if status.tailnet != "on" {
        return Ok(DoctorTailnet { on: false, target: None, probe: None, why: None });
    }
    let target = match pick_target(&status) {
        Ok(t) => t,
        Err(why) => return Ok(DoctorTailnet { on: true, target: None, probe: None, why: Some(why) }),
    };
    let probe = crate::ssh::block_on(link::probe(&target, PROBE_WAIT));
    Ok(DoctorTailnet { on: true, target: Some(target), probe: Some(probe), why: None })
}

/// What doctor found of the host's tailnet listener.
#[derive(Debug, Clone)]
pub struct DoctorTailnet {
    pub on: bool,
    pub target: Option<Target>,
    pub probe: Option<Probe>,
    /// Why there is nothing to probe though it is on.
    pub why: Option<String>,
}

impl DoctorTailnet {
    /// The report line: `off`, `on, <addr> answers (…)`, or what failed.
    pub fn text(&self) -> String {
        match (self.on, &self.target, &self.probe, &self.why) {
            (false, ..) => "off".to_string(),
            (true, _, _, Some(why)) => format!("on, but {why}"),
            (true, Some(t), Some(p), None) => {
                let (ok, text) = probe_text(t, p);
                let stage = match (&p.reachable, &p.admitted) {
                    (Err(_), _) => "not reachable",
                    (Ok(()), Some(Ok(_))) => "reachable, admitted",
                    _ => "reachable, not admitted",
                };
                format!("on, {stage}{}: {text}", if ok { "" } else { " (fail)" })
            }
            _ => "on".to_string(),
        }
    }

    pub fn json(&self) -> Value {
        json!({
            "on": self.on,
            "target": self.target.as_ref().map(|t| format!("{}:{}", t.name, t.port)),
            "reachable": self.probe.as_ref().map(|p| p.reachable.is_ok()),
            "admitted": self.probe.as_ref().map(|p| matches!(p.admitted, Some(Ok(_)))),
            "text": self.text(),
        })
    }
}

/// A transport target reader over `hosts` for `conn`, what `Preferred`
/// calls at every attempt.
pub fn target_for(hosts: Arc<TailnetHosts>, conn: SshConn) -> hut_client::tailnet::TargetFor {
    Arc::new(move || hosts.get(&conn))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn conn(host: &str) -> SshConn {
        SshConn { host: host.into(), user: Some("me".into()), port: None }
    }

    #[test]
    fn off_by_default_and_kept_across_a_restart() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE);
        let hosts = TailnetHosts::load(path.clone());
        assert_eq!(hosts.get(&conn("box")), None, "no record: off");
        let t = Target { name: "100.101.102.103".into(), port: 7488 };
        hosts.set(&conn("box"), Some(t.clone())).unwrap();
        assert_eq!(TailnetHosts::load(path.clone()).get(&conn("box")), Some(t));
        assert_eq!(TailnetHosts::load(path.clone()).get(&conn("other")), None);
        hosts.set(&conn("box"), None).unwrap();
        assert_eq!(TailnetHosts::load(path.clone()).get(&conn("box")), None);
        // Only the name and port are kept.
        let text = std::fs::read_to_string(&path).unwrap();
        assert_eq!(text.trim(), "{}");
    }

    #[test]
    fn the_target_is_the_hosts_tailnet_ipv4_address() {
        let st = |json: &str| serde_json::from_str::<HostStatus>(json).unwrap();
        let on = st(r#"{"tailnet":"on","port":7488,"addresses":["[fd7a:115c:a1e0::1]:7488","100.64.1.2:7488"],"owner":"o@x","tailscaled":"ok","settings":"/x"}"#);
        assert_eq!(pick_target(&on), Ok(Target { name: "100.64.1.2".into(), port: 7488 }));
        let v6 = st(r#"{"tailnet":"on","port":9000,"addresses":["[fd7a:115c:a1e0::1]:9000"],"tailscaled":"ok"}"#);
        assert_eq!(pick_target(&v6), Ok(Target { name: "fd7a:115c:a1e0::1".into(), port: 9000 }));
        let down = st(r#"{"tailnet":"on","port":7488,"addresses":[],"owner":null,"tailscaled":"tailscaled is not reachable"}"#);
        assert!(pick_target(&down).unwrap_err().contains("tailscaled is not reachable"));
    }

    #[test]
    fn doctor_says_plainly_when_nothing_listens() {
        let t = Target { name: "100.64.1.2".into(), port: 7488 };
        let none = DoctorTailnet {
            on: true,
            target: Some(t.clone()),
            probe: Some(Probe { reachable: Err("nothing is listening on 100.64.1.2:7488: …".into()), admitted: None }),
            why: None,
        };
        assert!(none.text().starts_with("on, not reachable (fail): nothing is listening"), "{}", none.text());
        let ok = DoctorTailnet { probe: Some(Probe { reachable: Ok(()), admitted: Some(Ok("26.11.5".into())) }), ..none.clone() };
        assert_eq!(ok.text(), "on, reachable, admitted: 100.64.1.2:7488 answers (conch-server 26.11.5)");
        let refused = DoctorTailnet { probe: Some(Probe { reachable: Ok(()), admitted: Some(Err("refused".into())) }), ..none };
        assert_eq!(refused.text(), "on, reachable, not admitted (fail): refused");
        assert_eq!(DoctorTailnet { on: false, target: None, probe: None, why: None }.text(), "off");
    }
}
