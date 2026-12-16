// Remote ports: something on an SSH host starts listening, and term.hut
// forwards it to this machine over the connection it already has, the way
// VS Code's Remote-SSH Ports view does (ui/src/portsUi.js is the other half,
// docs/mockups/improvements #7).
//
// Two pieces live here, both deliberately small:
//
//   ports_scan     one exec of a fixed script on the host: its TCP listeners
//                  (`ss -ltnp`, else `lsof`, else `netstat`) and a pid/ppid/
//                  comm table for "started by". The text comes back raw; the
//                  parsing is pure JS (ui/src/ports.js), next to the diffing
//                  that decides what is new. The frontend only asks while a
//                  shell on that host is busy, so an idle workspace costs
//                  nothing.
//   ports_forward  a local listener on 127.0.0.1 (the remote's own port if
//                  it's free here, else the next free one), each accepted
//                  socket carried by a `direct-tcpip` channel on the pooled
//                  russh session (SshManager::direct_tcpip). No `ssh -L`, no
//                  second process, no second authentication: the forward
//                  rides the session the workspace's terminals already use,
//                  and a dropped link heals the same way theirs does — the
//                  next connection through the forward dials the pool afresh.
//
// Forwards belong to the daemon, not a window: every window (and a served
// browser page) sees the same list, and `ports://changed` tells them all
// when it moves. They end with the daemon; nothing is persisted, because a
// forward to a dev server that isn't running after a restart is noise.
//
// Only loopback is ever bound here. A forward is the remote's localhost made
// reachable from *this* machine's localhost, never from the network.

use hut_core::sync::LockExt;
use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddr, TcpListener as StdListener};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use tauri::Manager;

use crate::ssh::{Kill, SshConn, SshManager};

/// The listener and process probe, run under `sh` so a fish or nu login
/// shell on the host doesn't get to parse it. Each section starts with a
/// `#tool` line saying which program produced it. `ss -ltnp` names the
/// owning process only for the user's own sockets (everything else needs
/// root), which is exactly the line between "yours" and "the system's" the
/// Ports panel draws. macOS hosts have no `ss`, and their `netstat` can't
/// name a process, so `lsof` comes second.
const SCAN_SCRIPT: &str = r##"sh -c '
if command -v ss >/dev/null 2>&1; then echo "#ss"; ss -ltnp 2>/dev/null
elif command -v lsof >/dev/null 2>&1; then echo "#lsof"; lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null
elif command -v netstat >/dev/null 2>&1; then echo "#netstat"; netstat -ltnp 2>/dev/null || netstat -an -p tcp 2>/dev/null
else echo "#none"; fi
echo "#ps"; ps -A -o pid= -o ppid= -o comm= 2>/dev/null
'"##;

/// How far past the remote's port to look for a free local one before
/// letting the OS pick: `5173` busy here becomes `5174`, as Vite itself
/// would, rather than some 5-digit ephemeral port.
const NEARBY: u16 = 20;

/// One forward, as the UI lists it.
#[derive(serde::Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Forward {
    pub id: u64,
    pub conn: SshConn,
    /// What the host's sshd connects to: `localhost` for a loopback or
    /// wildcard listener, the address itself for one bound to a specific
    /// interface.
    pub remote_host: String,
    pub remote_port: u16,
    pub local_port: u16,
    /// Unix ms, for the panel's "since".
    pub started_at: u64,
}

struct Live {
    info: Forward,
    accept: tauri::async_runtime::JoinHandle<()>,
}

#[derive(Default)]
pub struct PortForwards {
    next: AtomicU64,
    live: Mutex<HashMap<u64, Live>>,
}

impl PortForwards {
    fn list(&self) -> Vec<Forward> {
        let mut out: Vec<Forward> = self.live.lock_unpoisoned().values().map(|l| l.info.clone()).collect();
        out.sort_by_key(|f| f.id);
        out
    }

    /// The forward carrying `conn`'s `remote_port`, made if there isn't one:
    /// forwarding is idempotent, so two windows (or a window and a served
    /// page) that both noticed the same dev server share one forward instead
    /// of racing for two local ports. The look-up, the bind and the insert
    /// happen under one hold of `live`, so a second caller for the same
    /// host:port waits and gets the first one's forward. The bind is a local
    /// syscall and `start` only spawns, so the hold is short. The bool says
    /// whether this call made the forward.
    fn claim_or_create(
        &self,
        conn: &SshConn,
        remote_host: Option<String>,
        remote_port: u16,
        local_port: Option<u16>,
        start: impl FnOnce(StdListener, &Forward) -> tauri::async_runtime::JoinHandle<()>,
    ) -> Result<(Forward, bool), String> {
        let mut live = self.live.lock_unpoisoned();
        let key = conn.key();
        if let Some(l) = live.values().find(|l| l.info.conn.key() == key && l.info.remote_port == remote_port) {
            return Ok((l.info.clone(), false));
        }
        let std_listener =
            bind_near(local_port.unwrap_or(remote_port)).map_err(|e| format!("can't listen locally: {e}"))?;
        std_listener.set_nonblocking(true).map_err(|e| e.to_string())?;
        let local = std_listener.local_addr().map_err(|e| e.to_string())?.port();
        let info = Forward {
            id: self.next.fetch_add(1, Ordering::SeqCst) + 1,
            conn: conn.clone(),
            remote_host: remote_host.filter(|h| !h.is_empty()).unwrap_or_else(|| "localhost".to_string()),
            remote_port,
            local_port: local,
            started_at: now_ms(),
        };
        let accept = start(std_listener, &info);
        live.insert(info.id, Live { info: info.clone(), accept });
        Ok((info, true))
    }
}

/// Bind 127.0.0.1 on `want` if it's free, else the next free port within
/// NEARBY, else any port the OS hands out. Privileged ports (a remote :80)
/// aren't tried: binding one here would need root.
pub(crate) fn bind_near(want: u16) -> std::io::Result<StdListener> {
    if want >= 1024 {
        for port in want..=want.saturating_add(NEARBY) {
            if let Ok(l) = StdListener::bind((Ipv4Addr::LOCALHOST, port)) {
                return Ok(l);
            }
        }
    }
    StdListener::bind((Ipv4Addr::LOCALHOST, 0))
}

/// Accept on `listener` forever, handing each socket to `open` for its far
/// end and pumping bytes both ways until either side closes. Generic over
/// the far end so the pump can be tested without an SSH host; in the app
/// the far end is a direct-tcpip channel's stream. A failed `open` (the host
/// refused the connect, the link is down) just closes that one socket — the
/// browser sees a reset and retries, and the forward stays up for when the
/// server is back.
///
/// Each far end comes with its connection's kill signal: when the pool lets
/// go of the SSH connection (⌘⇧R, an eviction), the socket it carries is
/// closed and the channel dropped with it, rather than holding the old
/// session open until the browser hangs up.
pub(crate) async fn serve<F, Fut, S>(listener: tokio::net::TcpListener, open: F)
where
    F: Fn(SocketAddr) -> Fut + Send + Sync + 'static,
    Fut: std::future::Future<Output = Result<(S, Kill), String>> + Send + 'static,
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let open = std::sync::Arc::new(open);
    loop {
        let Ok((mut tcp, from)) = listener.accept().await else {
            // EMFILE and friends: back off rather than spin.
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            continue;
        };
        let open = open.clone();
        tokio::spawn(async move {
            let Ok((mut far, kill)) = open(from).await else { return };
            tokio::select! {
                _ = tokio::io::copy_bidirectional(&mut tcp, &mut far) => {}
                () = kill.fired() => {}
            }
        });
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn announce(app: &tauri::AppHandle) {
    let list = app.state::<PortForwards>().list();
    crate::web::emit_all(app, "ports://changed", serde_json::json!({ "forwards": list }));
}

/// The host's listeners and process table, raw (see SCAN_SCRIPT). A failed
/// exec is an error; a host with none of the three tools answers `#none`.
#[tauri::command(async)]
pub fn ports_scan(ssh_mgr: tauri::State<'_, SshManager>, conn: SshConn) -> Result<String, String> {
    let (out, _err, _code) = ssh_mgr.exec(&conn, SCAN_SCRIPT)?;
    Ok(out)
}

/// Forward `conn`'s `remote_port` to a local port (`local_port` if given
/// and free, else the remote's own number or the next free one). Returns the
/// forward, existing or new.
#[tauri::command(async)]
pub fn ports_forward(
    app: tauri::AppHandle,
    conn: SshConn,
    remote_host: Option<String>,
    remote_port: u16,
    local_port: Option<u16>,
) -> Result<Forward, String> {
    let state = app.state::<PortForwards>();
    let handle = app.clone();
    let (info, created) = state.claim_or_create(&conn, remote_host, remote_port, local_port, |std_listener, info| {
        let (conn, target) = (info.conn.clone(), info.remote_host.clone());
        tauri::async_runtime::spawn(async move {
            let Ok(listener) = tokio::net::TcpListener::from_std(std_listener) else { return };
            serve(listener, move |from| {
                let (app, conn, target) = (handle.clone(), conn.clone(), target.clone());
                async move {
                    let (channel, kill) = app.state::<SshManager>().direct_tcpip(&conn, &target, remote_port, from).await?;
                    Ok((channel.into_stream(), kill))
                }
            })
            .await;
        })
    })?;
    if created {
        announce(&app);
    }
    Ok(info)
}

/// Stop a forward: its local port closes at once. Connections already
/// through it run to their natural end.
#[tauri::command]
pub fn ports_unforward(app: tauri::AppHandle, id: u64) {
    let gone = app.state::<PortForwards>().live.lock_unpoisoned().remove(&id);
    if let Some(l) = gone {
        l.accept.abort();
        announce(&app);
    }
}

/// The host's address as this machine reaches it, for "Open" to send the
/// browser straight to a server listening on the network rather than
/// through the forward: the dialed name (an ssh_config alias resolved to its
/// HostName) looked up, IPv4 first. The name itself if the lookup fails.
#[tauri::command(async)]
pub fn ports_address(conn: SshConn) -> String {
    use std::net::ToSocketAddrs;
    let name = crate::ssh::dial_hostname(&conn);
    let ips: Vec<std::net::IpAddr> =
        (name.as_str(), 0).to_socket_addrs().map(|a| a.map(|a| a.ip()).collect()).unwrap_or_default();
    ips.iter().find(|ip| ip.is_ipv4()).or(ips.first()).map(|ip| ip.to_string()).unwrap_or(name)
}

#[tauri::command]
pub fn ports_list(forwards: tauri::State<'_, PortForwards>) -> Vec<Forward> {
    forwards.list()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn bind_near_steps_past_a_busy_port() {
        // Find a free port, hold it, and ask for it: the next one comes back.
        let held = StdListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let busy = held.local_addr().unwrap().port();
        if busy >= u16::MAX - NEARBY {
            return; // nowhere to step up to; the OS put us at the very top
        }
        let got = bind_near(busy).unwrap();
        let port = got.local_addr().unwrap().port();
        assert_ne!(port, busy);
        assert!(port > busy && port <= busy + NEARBY, "{port} near {busy}");
        // A free port is taken as asked: the one just handed out, released.
        // (Not `busy` freed — a parallel test may grab an ephemeral port.)
        drop(got);
        let again = bind_near(port).unwrap();
        assert!(again.local_addr().unwrap().port() >= port);
    }

    #[test]
    fn bind_near_never_tries_a_privileged_port() {
        let l = bind_near(80).unwrap();
        let port = l.local_addr().unwrap().port();
        assert!(port >= 1024, "{port}");
        assert!(l.local_addr().unwrap().ip().is_loopback());
    }

    #[test]
    fn the_scan_script_runs_under_sh_and_marks_every_section() {
        assert!(SCAN_SCRIPT.starts_with("sh -c '"));
        // The script is single-quoted for sh: a quote inside would end it.
        assert_eq!(SCAN_SCRIPT.matches('\'').count(), 2);
        for tag in ["#ss", "#lsof", "#netstat", "#none", "#ps"] {
            assert!(SCAN_SCRIPT.contains(tag), "{tag}");
        }
    }

    #[test]
    fn the_scan_script_reads_this_machine() {
        // Runs the probe locally, the way a host's sshd would: whatever this
        // machine has (lsof on macOS, ss on Linux) answers, and the process
        // table follows.
        let script = SCAN_SCRIPT.strip_prefix("sh -c '").unwrap().strip_suffix('\'').unwrap();
        let out = std::process::Command::new("sh").arg("-c").arg(script).output().unwrap();
        let text = String::from_utf8_lossy(&out.stdout);
        let first = text.lines().next().unwrap_or("");
        assert!(["#ss", "#lsof", "#netstat", "#none"].contains(&first), "{text}");
        assert!(text.contains("\n#ps\n"), "{text}");
    }

    #[test]
    fn concurrent_forwards_of_one_port_share_one_forward() {
        // Two windows ask for the same host:port at the same moment: one
        // listener, one forward, both callers get it. The slow `start` widens
        // the window in which a non-atomic claim would let the second in.
        let pf = std::sync::Arc::new(PortForwards::default());
        let conn = SshConn { host: "build-box".into(), user: Some("dev".into()), port: None };
        let started = std::sync::Arc::new(AtomicU64::new(0));
        let gate = std::sync::Arc::new(std::sync::Barrier::new(2));
        let threads: Vec<_> = (0..2)
            .map(|_| {
                let (pf, conn, started, gate) = (pf.clone(), conn.clone(), started.clone(), gate.clone());
                std::thread::spawn(move || {
                    gate.wait();
                    pf.claim_or_create(&conn, None, 0, None, |_l, _f| {
                        started.fetch_add(1, Ordering::SeqCst);
                        std::thread::sleep(std::time::Duration::from_millis(100));
                        tauri::async_runtime::spawn(async {})
                    })
                    .unwrap()
                })
            })
            .collect();
        let got: Vec<(Forward, bool)> = threads.into_iter().map(|t| t.join().unwrap()).collect();
        assert_eq!(started.load(Ordering::SeqCst), 1);
        assert_eq!(pf.list().len(), 1);
        assert_eq!(got[0].0.id, got[1].0.id);
        assert_eq!(got[0].0.local_port, got[1].0.local_port);
        assert_eq!(got.iter().filter(|(_, created)| *created).count(), 1);
        // The same port on another host is a forward of its own.
        let other = SshConn { host: "pi-lab".into(), user: None, port: None };
        let (f, created) =
            pf.claim_or_create(&other, None, 0, None, |_l, _f| tauri::async_runtime::spawn(async {})).unwrap();
        assert!(created);
        assert_ne!(f.id, got[0].0.id);
        assert_eq!(pf.list().len(), 2);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn serve_pumps_both_ways_and_survives_a_refused_far_end() {
        // An echo server stands in for the remote dev server.
        let echo = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let echo_addr = echo.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                let (mut s, _) = echo.accept().await.unwrap();
                tokio::spawn(async move {
                    let (mut r, mut w) = s.split();
                    let _ = tokio::io::copy(&mut r, &mut w).await;
                });
            }
        });
        let front = bind_near(0).unwrap();
        front.set_nonblocking(true).unwrap();
        let front_addr = front.local_addr().unwrap();
        let refuse = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
        let r2 = refuse.clone();
        tokio::spawn(serve(tokio::net::TcpListener::from_std(front).unwrap(), move |_peer| {
            let refuse = r2.load(Ordering::SeqCst);
            async move {
                if refuse {
                    return Err("connect refused".to_string());
                }
                tokio::net::TcpStream::connect(echo_addr).await.map(|s| (s, Kill::never())).map_err(|e| e.to_string())
            }
        }));

        // Refused: the socket closes, the forward stays.
        let mut c = tokio::net::TcpStream::connect(front_addr).await.unwrap();
        let mut buf = [0u8; 8];
        assert_eq!(c.read(&mut buf).await.unwrap_or(0), 0);

        // The far end is back: bytes go through both ways.
        refuse.store(false, Ordering::SeqCst);
        let mut c = tokio::net::TcpStream::connect(front_addr).await.unwrap();
        c.write_all(b"ping").await.unwrap();
        let mut got = [0u8; 4];
        c.read_exact(&mut got).await.unwrap();
        assert_eq!(&got, b"ping");
    }

    /// A real forward against an SSH host: `HUT_PORTS_RIG=user@127.0.0.1:2299`
    /// (the user-sshd test rig) and a server listening on `HUT_PORTS_RIG_PORT`
    /// on that host. Ignored by default — it needs the rig and its
    /// known_hosts line.
    #[test]
    #[ignore]
    fn rig_forwards_over_the_pooled_session() {
        let spec = std::env::var("HUT_PORTS_RIG").expect("HUT_PORTS_RIG=user@host:port");
        let port: u16 = std::env::var("HUT_PORTS_RIG_PORT").expect("HUT_PORTS_RIG_PORT").parse().unwrap();
        let (user, rest) = spec.split_once('@').unwrap();
        let (host, ssh_port) = rest.rsplit_once(':').unwrap();
        let conn = SshConn { host: host.into(), user: Some(user.into()), port: Some(ssh_port.parse().unwrap()) };
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        rt.block_on(async {
            let mgr = std::sync::Arc::new(SshManager::default());
            let front = bind_near(port).unwrap();
            front.set_nonblocking(true).unwrap();
            let local = front.local_addr().unwrap();
            let (m, c) = (mgr.clone(), conn.clone());
            tokio::spawn(serve(tokio::net::TcpListener::from_std(front).unwrap(), move |from| {
                let (m, c) = (m.clone(), c.clone());
                async move {
                    let (channel, kill) = m.direct_tcpip(&c, "localhost", port, from).await?;
                    Ok((channel.into_stream(), kill))
                }
            }));
            // Two requests, one after the other, both on the one pooled session.
            for _ in 0..2 {
                let mut s = tokio::net::TcpStream::connect(local).await.unwrap();
                s.write_all(b"GET / HTTP/1.0\r\nHost: localhost\r\n\r\n").await.unwrap();
                let mut body = Vec::new();
                s.read_to_end(&mut body).await.unwrap();
                let text = String::from_utf8_lossy(&body);
                assert!(text.starts_with("HTTP/1."), "{text}");
                eprintln!("forwarded {}:{port} → {local}: {}", conn.host, text.lines().next().unwrap());
            }
            // And the scan sees the listener.
            let m = mgr.clone();
            let c = conn.clone();
            let out = tokio::task::spawn_blocking(move || m.exec(&c, SCAN_SCRIPT)).await.unwrap().unwrap();
            assert!(out.0.contains(&format!(":{port}")), "{}", out.0);
        });
    }
}
