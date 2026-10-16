// Open in term.hut from Spaces (docs/plans/spaces-open.md, "term.hut").
//
// A repository page's **Open in term.hut** sends the browser to
// `termhut://open?forge=<root_url>&ticket=<ticket>`. The OS hands that to
// us (tauri-plugin-deep-link: `get_current` for a cold start, `on_open_url`
// once running; single-instance's `deep-link` feature forwards a second
// launch's link). This module is the backend half of what happens next:
//
//  - the link is checked here (`parse_link`) and queued like a Finder open
//    (queue_opens in lib.rs): the frontend may not exist yet, so the event
//    is only a nudge and `take_pending_space_links` drains the queue;
//  - `space_key` makes sure ~/.ssh/id_ed25519 exists (the connect modal's
//    own `ssh_keygen`) and returns its public half and this computer's name;
//  - `space_redeem` posts the ticket and key to the forge, waiting out the
//    space's start (202, every 2 s for up to 3 minutes), and pins the
//    space's host key in known_hosts so the connect that follows doesn't
//    prompt;
//  - `space_checkout` clones the repository into the space's workdir (or
//    leaves an existing checkout be, moving a clean one to the ref) over one
//    SSH exec, and answers the folder's absolute path.
//
// The frontend (ui/src/spaceOpenUi.js) asks once per forge, saves the space
// as a server of kind "space", connects, and opens the folder.

use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{Emitter, Manager};

use crate::ssh::{SshConn, SshManager};

/// A launch link, checked: the forge's root URL (always ending in `/`) and
/// the one-time ticket.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Link {
    pub forge: String,
    pub ticket: String,
}

/// Check a `termhut://open?forge=&ticket=` link. The forge must be `https`,
/// or `http` to localhost / 127.0.0.1 for development: the ticket is a
/// credential and the answer carries the space's address and host key, so
/// neither crosses a network in the clear. Anything else is an Err with the
/// sentence the toast shows.
pub(crate) fn parse_link(raw: &str) -> Result<Link, String> {
    let url = tauri::Url::parse(raw.trim()).map_err(|_| "That term.hut link isn't valid.".to_string())?;
    if url.scheme() != "termhut" || url.host_str() != Some("open") {
        return Err(format!(
            "term.hut doesn't know what to do with {}://{}",
            url.scheme(),
            url.host_str().unwrap_or("")
        ));
    }
    let param = |name: &str| url.query_pairs().find(|(k, _)| k == name).map(|(_, v)| v.into_owned());
    let forge = param("forge").filter(|f| !f.is_empty()).ok_or("The link doesn't say which Spaces to open from.")?;
    let ticket = param("ticket")
        .filter(|t| !t.is_empty() && t.len() <= 512 && t.chars().all(|c| c.is_ascii_graphic()))
        .ok_or("The link has no valid ticket.")?;
    Ok(Link { forge: forge_root(&forge)?, ticket })
}

/// A forge's root URL, normalized to end in `/` (Spaces' ROOT_URL form), or
/// why it can't be used.
pub(crate) fn forge_root(raw: &str) -> Result<String, String> {
    let mut url = tauri::Url::parse(raw).map_err(|_| format!("{raw} isn't a web address."))?;
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1"));
    match url.scheme() {
        "https" => {}
        "http" if local => {}
        _ => return Err(format!("Refusing to open from {raw}: Spaces must be reached over https.")),
    }
    if url.host_str().is_none_or(str::is_empty) || !url.username().is_empty() || url.password().is_some() {
        return Err(format!("Refusing to open from {raw}."));
    }
    url.set_query(None);
    url.set_fragment(None);
    if !url.path().ends_with('/') {
        let path = format!("{}/", url.path());
        url.set_path(&path);
    }
    Ok(url.to_string())
}

// --- The queue --------------------------------------------------------------

/// Links handed to us from outside, waiting for the main window to claim
/// them: `{ forge, ticket }`, or `{ error }` for one that was refused (the
/// frontend toasts it). `seen` drops a link delivered twice — macOS's cold
/// start reports it both to `get_current` and as an open event, and a
/// ticket can be redeemed only once.
#[derive(Default)]
pub(crate) struct PendingLinks {
    queue: Mutex<Vec<Value>>,
    seen: Mutex<std::collections::HashSet<String>>,
}

impl PendingLinks {
    /// Queue `urls`, answering whether anything was added.
    pub(crate) fn push(&self, urls: &[String]) -> bool {
        let mut added = false;
        for raw in urls {
            // file:// opens and anything not ours belong to queue_opens.
            if !raw.starts_with("termhut:") {
                continue;
            }
            if !self.seen.lock().unwrap().insert(raw.clone()) {
                continue;
            }
            let item = match parse_link(raw) {
                Ok(l) => json!({ "forge": l.forge, "ticket": l.ticket }),
                Err(e) => json!({ "error": e }),
            };
            self.queue.lock().unwrap().push(item);
            added = true;
        }
        added
    }

    pub(crate) fn take(&self) -> Vec<Value> {
        std::mem::take(&mut *self.queue.lock().unwrap())
    }
}

/// Queue deep-link URLs, put the main window on screen and nudge it.
#[cfg(desktop)]
pub(crate) fn queue_links(app: &tauri::AppHandle, urls: Vec<tauri::Url>) {
    let urls: Vec<String> = urls.into_iter().map(String::from).collect();
    let Some(pending) = app.try_state::<PendingLinks>() else { return };
    if pending.push(&urls) {
        crate::create_main_window(app);
        let _ = app.emit("space://open", ());
    }
}

/// Take the links waiting. Main's alone, like take_pending_opens: the link
/// came from this machine's browser and puts main on screen for it.
#[tauri::command]
pub fn take_pending_space_links(webview: tauri::Webview, state: tauri::State<PendingLinks>) -> Vec<Value> {
    if webview.label() != crate::MAIN_WINDOW {
        return Vec::new();
    }
    state.take()
}

// --- The key -----------------------------------------------------------------

/// The public key to hand Spaces and the name of this computer
/// (`{ publicKey, device }`). Without ~/.ssh/id_ed25519 the connect modal's
/// own `ssh_keygen` makes one first; a private key without its `.pub` gets
/// its public half derived, as `ssh_pubkey` does.
#[tauri::command(async)]
pub fn space_key() -> Result<Value, String> {
    let identity = crate::ssh::HostStore::current().default_identity();
    if !identity.exists() && !identity.with_extension("pub").exists() {
        crate::ssh::ssh_keygen()?;
    }
    let public_key = crate::ssh::ssh_pubkey(identity.to_string_lossy().into_owned())?;
    Ok(json!({ "publicKey": public_key, "device": device_name() }))
}

/// What this computer is called, for the key's title in Spaces ("term.hut
/// (Hutson's MacBook)"): the Mac's Computer Name, else the host name.
fn device_name() -> String {
    #[cfg(target_os = "macos")]
    if let Some(name) = std::process::Command::new("/usr/sbin/scutil")
        .args(["--get", "ComputerName"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty())
    {
        return name;
    }
    crate::ssh::hostname()
}

// --- Redeem ------------------------------------------------------------------

/// How often a `202` (the space is still starting) is asked again, and for
/// how long before giving up.
pub(crate) const REDEEM_RETRY: Duration = Duration::from_secs(2);
pub(crate) const REDEEM_PATIENCE: Duration = Duration::from_secs(180);

/// What one answer from the redeem endpoint means.
#[derive(Debug, PartialEq)]
pub(crate) enum Answer {
    Ready(Value),
    Starting,
    Failed(String),
}

/// Read one redeem answer: 200 is the launch, 202 the space still starting,
/// and everything else a failure in the words the server chose (`message`,
/// and for a space that failed to start its `last_error`).
pub(crate) fn read_answer(status: u16, body: &str) -> Answer {
    let v: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    let message = v["message"].as_str().filter(|m| !m.is_empty());
    match status {
        200 => match check_launch(&v) {
            Ok(()) => Answer::Ready(v),
            Err(e) => Answer::Failed(format!("Spaces sent a launch term.hut can't use: {e}")),
        },
        202 => Answer::Starting,
        404 => Answer::Failed(
            "This link has already been used or has expired. Click Open in term.hut again.".into(),
        ),
        409 => {
            let why = v["last_error"].as_str().filter(|e| !e.is_empty()).or(message);
            Answer::Failed(match why {
                Some(why) => format!("Your space isn't running: {why}"),
                None => "Your space isn't running.".into(),
            })
        }
        422 if v["field"].as_str() == Some("public_key") => {
            Answer::Failed(format!("Spaces refused this computer's key: {}", message.unwrap_or("malformed key")))
        }
        _ => Answer::Failed(match message {
            Some(m) => format!("Spaces answered {status}: {m}"),
            None => format!("Spaces answered {status}."),
        }),
    }
}

/// The fields of a 200 the rest of the flow relies on.
fn check_launch(v: &Value) -> Result<(), String> {
    let space = &v["space"];
    for field in ["host", "user", "host_key", "workdir"] {
        if !space[field].as_str().is_some_and(|s| !s.is_empty()) {
            return Err(format!("no space.{field}"));
        }
    }
    if !space["port"].as_u64().is_some_and(|p| (1..=65535).contains(&p)) {
        return Err("no space.port".into());
    }
    if !v["launch"]["clone_url"].as_str().is_some_and(|s| !s.is_empty()) {
        return Err("no launch.clone_url".into());
    }
    Ok(())
}

/// Post the ticket until the space is up: `202` is asked again every
/// `retry` until `patience` runs out; anything else ends it.
pub(crate) async fn redeem(
    client: &reqwest::Client,
    forge: &str,
    body: &Value,
    retry: Duration,
    patience: Duration,
) -> Result<Value, String> {
    let url = tauri::Url::parse(forge)
        .and_then(|f| f.join("api/space/v1/termhut/desktop/redeem"))
        .map_err(|e| format!("{forge}: {e}"))?;
    let deadline = tokio::time::Instant::now() + patience;
    loop {
        let resp = client
            .post(url.clone())
            .header("Content-Type", "application/json")
            .header("Accept", "application/json")
            .body(body.to_string())
            .send()
            .await
            .map_err(|e| format!("Couldn't reach Spaces at {forge}: {e}"))?;
        let status = resp.status().as_u16();
        let text = resp.text().await.map_err(|e| format!("Couldn't read Spaces' answer: {e}"))?;
        match read_answer(status, &text) {
            Answer::Ready(v) => return Ok(v),
            Answer::Failed(e) => return Err(e),
            Answer::Starting if tokio::time::Instant::now() + retry > deadline => {
                return Err(format!(
                    "Your space is still starting after {} minutes. Try again in a moment.",
                    patience.as_secs() / 60
                ));
            }
            Answer::Starting => tokio::time::sleep(retry).await,
        }
    }
}

/// Redeem `ticket` at `forge` with this computer's key, and pin the space's
/// host key. Answers the redeem response verbatim (docs/plans/spaces-open.md,
/// "Desktop redeem").
#[tauri::command(async)]
pub async fn space_redeem(
    forge: String,
    ticket: String,
    public_key: Option<String>,
    device: Option<String>,
) -> Result<Value, String> {
    let forge = forge_root(&forge)?;
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(|e| e.to_string())?;
    let body = json!({ "ticket": ticket, "public_key": public_key, "device": device });
    let v = redeem(&client, &forge, &body, REDEEM_RETRY, REDEEM_PATIENCE).await?;
    let space = &v["space"];
    let conn = SshConn {
        host: space["host"].as_str().unwrap_or_default().to_string(),
        user: space["user"].as_str().map(String::from),
        port: space["port"].as_u64().map(|p| p as u16),
    };
    let known_hosts = crate::ssh::HostStore::current().known_hosts();
    pin_host_key(
        &known_hosts,
        &crate::ssh::dial_hostname(&conn),
        conn.port.unwrap_or(22),
        space["host_key"].as_str().unwrap_or_default(),
    )?;
    Ok(v)
}

// --- Host key ----------------------------------------------------------------

/// Record `[host]:port <key>` in `known_hosts` unless it's already there,
/// answering whether it was added. The same file and the same lookup the
/// connect checks against (ssh::HostStore), so that connect doesn't prompt.
/// A different key already pinned for that address is refused, never
/// replaced: that is what a man in the middle looks like.
pub(crate) fn pin_host_key(known_hosts: &Path, host: &str, port: u16, key_line: &str) -> Result<bool, String> {
    let mut parts = key_line.split_whitespace();
    let (Some(_algo), Some(b64)) = (parts.next(), parts.next()) else {
        return Err("Spaces sent no usable host key for your space.".into());
    };
    let key = russh::keys::parse_public_key_base64(b64)
        .map_err(|e| format!("Spaces sent a host key term.hut can't read: {e}"))?;
    match russh::keys::known_hosts::check_known_hosts_path(host, port, &key, known_hosts) {
        Ok(true) => Ok(false),
        Ok(false) => {
            if let Some(dir) = known_hosts.parent() {
                std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
            }
            russh::keys::known_hosts::learn_known_hosts_path(host, port, &key, known_hosts)
                .map_err(|e| format!("{}: {e}", known_hosts.display()))?;
            Ok(true)
        }
        Err(russh::keys::Error::KeyChanged { line }) => Err(format!(
            "The space's host key changed: {} line {line} pins a different key for [{host}]:{port}. \
             If you expect this (the space was rebuilt), remove that line and try again.",
            known_hosts.display()
        )),
        Err(e) => Err(format!("{}: {e}", known_hosts.display())),
    }
}

// --- Checkout ----------------------------------------------------------------

/// A path on the host as a shell word: a leading `~` becomes `"$HOME"`, the
/// rest is quoted.
fn host_path(path: &str) -> String {
    let q = crate::ssh::quote_arg;
    match path.strip_prefix('~') {
        Some("") => "\"$HOME\"".into(),
        Some(rest) if rest.starts_with('/') => format!("\"$HOME\"{}", q(rest)),
        _ => q(path),
    }
}

/// The script `space_checkout` runs on the space: clone `clone_url` into
/// `workdir` unless there's a checkout there (parent directories made), move
/// a clean tree to `git_ref` (`fetch` then `checkout`; a dirty one is left
/// alone), and print the folder's absolute path last. Git never prompts:
/// the space's credential helper answers for Spaces, or the step fails.
pub(crate) fn checkout_script(workdir: &str, clone_url: &str, git_ref: Option<&str>) -> String {
    let q = crate::ssh::quote_arg;
    let mut s = format!(
        "set -e\nexport GIT_TERMINAL_PROMPT=0\nd={dir}\n\
         if [ ! -e \"$d/.git\" ]; then\n  mkdir -p \"$(dirname \"$d\")\"\n  git clone -q -- {url} \"$d\" >&2\nfi\n\
         cd \"$d\"\n",
        dir = host_path(workdir),
        url = q(clone_url),
    );
    if let Some(r) = git_ref.filter(|r| !r.is_empty()) {
        s.push_str(&format!(
            "if [ -z \"$(git status --porcelain)\" ]; then\n  git fetch -q origin >&2\n  git checkout -q {r} -- >&2\nfi\n",
            r = q(r),
        ));
    }
    s.push_str("pwd -P\n");
    s
}

/// The folder a checkout script printed: its last line.
pub(crate) fn checkout_path(stdout: &str) -> Option<String> {
    stdout.lines().map(str::trim).rfind(|l| !l.is_empty()).map(String::from)
}

/// Clone (or update) the repository on the space and answer its absolute
/// path. One exec over the pooled SSH connection, like ports_scan.
#[tauri::command(async)]
pub fn space_checkout(
    ssh_mgr: tauri::State<'_, SshManager>,
    conn: SshConn,
    workdir: String,
    clone_url: String,
    git_ref: Option<String>,
) -> Result<String, String> {
    let script = checkout_script(&workdir, &clone_url, git_ref.as_deref());
    let (out, err, code) = ssh_mgr.exec(&conn, &format!("sh -c {}", crate::ssh::quote_arg(&script)))?;
    if code != 0 {
        let err = err.trim();
        return Err(if err.is_empty() { format!("git exited with {code}") } else { err.to_string() });
    }
    checkout_path(&out).ok_or_else(|| "the checkout printed no folder".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(tag: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!(
            "hut-space-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    // --- The link ---

    #[test]
    fn a_launch_link_names_the_forge_root_and_the_ticket() {
        let l = parse_link("termhut://open?forge=https%3A%2F%2Fspaces.hutson.cloud%2F&ticket=abc_123-x").unwrap();
        assert_eq!(l, Link { forge: "https://spaces.hutson.cloud/".into(), ticket: "abc_123-x".into() });
        // A root URL without its slash, or under a sub-path, still reads as a root.
        let l = parse_link("termhut://open?ticket=t&forge=https://git.example.com/spaces").unwrap();
        assert_eq!(l.forge, "https://git.example.com/spaces/");
    }

    #[test]
    fn plain_http_is_only_for_this_machine() {
        assert_eq!(parse_link("termhut://open?forge=http://localhost:3000/&ticket=t").unwrap().forge, "http://localhost:3000/");
        assert_eq!(parse_link("termhut://open?forge=http://127.0.0.1:3000&ticket=t").unwrap().forge, "http://127.0.0.1:3000/");
        for bad in [
            "termhut://open?forge=http://spaces.hutson.cloud/&ticket=t",
            "termhut://open?forge=ftp://spaces.hutson.cloud/&ticket=t",
            "termhut://open?forge=file:///etc/&ticket=t",
            "termhut://open?forge=https://me:pw@spaces.hutson.cloud/&ticket=t",
            "termhut://open?forge=javascript:alert(1)&ticket=t",
        ] {
            assert!(parse_link(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_link_missing_a_part_or_for_something_else_is_refused() {
        for bad in [
            "termhut://open?ticket=t",
            "termhut://open?forge=https://s.example/",
            "termhut://open?forge=https://s.example/&ticket=",
            "termhut://open?forge=https://s.example/&ticket=a%20b",
            "termhut://clone?forge=https://s.example/&ticket=t",
            "https://s.example/?forge=https://s.example/&ticket=t",
            "not a url",
        ] {
            assert!(parse_link(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn the_queue_keeps_our_links_once_and_says_why_one_was_refused() {
        let q = PendingLinks::default();
        let good = "termhut://open?forge=https://s.example/&ticket=t1".to_string();
        assert!(q.push(&[good.clone(), "file:///tmp/x.rs".into()]));
        // macOS reports a cold start's link twice: one redeem, not two.
        assert!(!q.push(std::slice::from_ref(&good)));
        assert!(q.push(&["termhut://open?forge=http://s.example/&ticket=t2".into()]));
        let items = q.take();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0], json!({ "forge": "https://s.example/", "ticket": "t1" }));
        assert!(items[1]["error"].as_str().unwrap().contains("https"));
        assert!(q.take().is_empty(), "drained");
    }

    // --- Redeem answers ---

    fn launch() -> Value {
        json!({
            "user": { "id": 1, "login": "homelab" },
            "launch": { "action": "open", "clone_url": "https://s.example/HutsonLabs/spaces.git", "ref": "main",
                        "path": null, "line": null },
            "space": { "name": "homelab's space", "host": "s.example", "port": 22001, "user": "space",
                       "host_key": "ssh-ed25519 AAAA", "workdir": "~/code/HutsonLabs/spaces" },
            "key": null,
            "forge": { "name": "Spaces", "root_url": "https://s.example/" },
        })
    }

    #[test]
    fn each_status_reads_as_the_contract_says() {
        assert_eq!(read_answer(200, &launch().to_string()), Answer::Ready(launch()));
        assert_eq!(read_answer(202, r#"{"state":"starting"}"#), Answer::Starting);
        let Answer::Failed(e) = read_answer(404, r#"{"code":"ticket_invalid","message":"ticket not found"}"#) else {
            panic!()
        };
        assert!(e.contains("already been used"), "{e}");
        let Answer::Failed(e) = read_answer(
            409,
            r#"{"code":"termhut_space_unavailable","message":"space unavailable","last_error":"image pull failed"}"#,
        ) else {
            panic!()
        };
        assert!(e.ends_with("image pull failed"), "{e}");
        let Answer::Failed(e) = read_answer(422, r#"{"field":"public_key","message":"not an ssh key"}"#) else {
            panic!()
        };
        assert!(e.contains("not an ssh key"), "{e}");
        let Answer::Failed(e) = read_answer(500, "<html>") else { panic!() };
        assert!(e.contains("500"), "{e}");
    }

    #[test]
    fn a_200_without_what_the_flow_needs_is_a_failure() {
        let mut v = launch();
        v["space"]["host_key"] = Value::Null;
        assert!(matches!(read_answer(200, &v.to_string()), Answer::Failed(e) if e.contains("host_key")));
        let mut v = launch();
        v["space"]["port"] = json!(0);
        assert!(matches!(read_answer(200, &v.to_string()), Answer::Failed(_)));
        let mut v = launch();
        v["launch"]["clone_url"] = Value::Null;
        assert!(matches!(read_answer(200, &v.to_string()), Answer::Failed(_)));
    }

    // --- Redeem over HTTP, against a stand-in for Spaces ---

    /// A one-connection-per-request HTTP server answering `replies` in order,
    /// and the request bodies it saw.
    async fn fake_spaces(replies: Vec<(u16, String)>) -> (String, tokio::task::JoinHandle<Vec<String>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let root = format!("http://127.0.0.1:{}/", listener.local_addr().unwrap().port());
        let task = tokio::spawn(async move {
            let mut seen = Vec::new();
            for (status, body) in replies {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                // Read the head, then Content-Length bytes of body.
                let (head_end, len) = loop {
                    let n = sock.read(&mut chunk).await.unwrap();
                    buf.extend_from_slice(&chunk[..n]);
                    let text = String::from_utf8_lossy(&buf).to_string();
                    if let Some(i) = text.find("\r\n\r\n") {
                        let len = text[..i]
                            .lines()
                            .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap()))
                            .unwrap_or(0);
                        break (i + 4, len);
                    }
                };
                while buf.len() < head_end + len {
                    let n = sock.read(&mut chunk).await.unwrap();
                    buf.extend_from_slice(&chunk[..n]);
                }
                let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
                assert!(head.starts_with("POST /api/space/v1/termhut/desktop/redeem "), "{head}");
                seen.push(String::from_utf8_lossy(&buf[head_end..head_end + len]).to_string());
                let resp = format!(
                    "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
                sock.shutdown().await.ok();
            }
            seen
        });
        (root, task)
    }

    #[tokio::test]
    async fn a_starting_space_is_asked_again_until_it_answers() {
        let starting = (202, r#"{"state":"starting"}"#.to_string());
        let (root, server) = fake_spaces(vec![starting.clone(), starting, (200, launch().to_string())]).await;
        let body = json!({ "ticket": "t1", "public_key": "ssh-ed25519 AAAA me", "device": "Mac" });
        let client = reqwest::Client::new();
        let v = redeem(&client, &root, &body, Duration::from_millis(10), Duration::from_secs(5)).await.unwrap();
        assert_eq!(v, launch());
        let seen = server.await.unwrap();
        assert_eq!(seen.len(), 3, "two 202s, then the launch");
        for b in seen {
            assert_eq!(serde_json::from_str::<Value>(&b).unwrap(), body);
        }
    }

    #[tokio::test]
    async fn a_failure_ends_the_wait_at_once_with_the_servers_words() {
        let (root, server) = fake_spaces(vec![
            (202, r#"{"state":"starting"}"#.into()),
            (409, r#"{"code":"termhut_space_unavailable","last_error":"no space left on device"}"#.into()),
        ])
        .await;
        let client = reqwest::Client::new();
        let e = redeem(&client, &root, &json!({ "ticket": "t" }), Duration::from_millis(10), Duration::from_secs(5))
            .await
            .unwrap_err();
        assert!(e.contains("no space left on device"), "{e}");
        assert_eq!(server.await.unwrap().len(), 2);
    }

    #[tokio::test]
    async fn a_space_that_never_starts_gives_up_after_the_patience() {
        let starting = (202, r#"{"state":"starting"}"#.to_string());
        let (root, _server) = fake_spaces(vec![starting; 50]).await;
        let client = reqwest::Client::new();
        let t0 = std::time::Instant::now();
        let e = redeem(&client, &root, &json!({ "ticket": "t" }), Duration::from_millis(20), Duration::from_millis(100))
            .await
            .unwrap_err();
        assert!(e.contains("still starting"), "{e}");
        assert!(t0.elapsed() < Duration::from_secs(3));
    }

    #[test]
    fn the_retry_is_every_two_seconds_for_three_minutes() {
        assert_eq!(REDEEM_RETRY, Duration::from_secs(2));
        assert_eq!(REDEEM_PATIENCE, Duration::from_secs(180));
    }

    // --- Host key ---

    /// A fresh ed25519 public key line, as a space's `.pub` reads.
    fn host_key(dir: &Path, name: &str) -> String {
        let path = dir.join(name);
        let out = std::process::Command::new("ssh-keygen")
            .args(["-q", "-t", "ed25519", "-N", "", "-C", "space", "-f"])
            .arg(&path)
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        std::fs::read_to_string(path.with_extension("pub")).unwrap().trim().to_string()
    }

    #[test]
    fn a_host_key_is_pinned_once_and_a_changed_one_is_refused() {
        let dir = tmp("pin");
        let (key_a, key_b) = (host_key(&dir, "a"), host_key(&dir, "b"));
        let blob = |k: &str| k.split_whitespace().take(2).collect::<Vec<_>>().join(" ");
        let kh = dir.join("ssh").join("known_hosts");
        assert!(pin_host_key(&kh, "s.example", 22001, &key_a).unwrap(), "added");
        let text = std::fs::read_to_string(&kh).unwrap();
        assert!(text.contains(&format!("[s.example]:22001 {}", blob(&key_a))), "{text}");
        assert!(!pin_host_key(&kh, "s.example", 22001, &key_a).unwrap(), "already there");
        assert_eq!(std::fs::read_to_string(&kh).unwrap(), text, "not written twice");
        // Another space on the same host is another address.
        assert!(pin_host_key(&kh, "s.example", 22002, &key_b).unwrap());
        let e = pin_host_key(&kh, "s.example", 22001, &key_b).unwrap_err();
        assert!(e.contains("host key changed"), "{e}");
        assert!(!std::fs::read_to_string(&kh).unwrap().contains(&format!("[s.example]:22001 {}", blob(&key_b))));
        assert!(pin_host_key(&kh, "s.example", 22003, "garbage").is_err());
        let _ = std::fs::remove_dir_all(dir);
    }

    // --- Checkout, run for real against a local repository ---

    fn git(dir: &Path, args: &[&str]) {
        let out = std::process::Command::new("git")
            .args(args)
            .current_dir(dir)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_AUTHOR_NAME", "t")
            .env("GIT_AUTHOR_EMAIL", "t@t")
            .env("GIT_COMMITTER_NAME", "t")
            .env("GIT_COMMITTER_EMAIL", "t@t")
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    }

    fn run_script(home: &Path, script: &str) -> (String, String, bool) {
        let out = std::process::Command::new("sh")
            .arg("-c")
            .arg(script)
            .env("HOME", home)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .output()
            .unwrap();
        (String::from_utf8_lossy(&out.stdout).into(), String::from_utf8_lossy(&out.stderr).into(), out.status.success())
    }

    /// An origin with `main` and a `feature` branch.
    fn origin(root: &Path) -> String {
        let src = root.join("src");
        std::fs::create_dir_all(&src).unwrap();
        git(&src, &["init", "-q", "-b", "main"]);
        std::fs::write(src.join("README"), "one\n").unwrap();
        git(&src, &["add", "."]);
        git(&src, &["commit", "-q", "-m", "one"]);
        git(&src, &["checkout", "-q", "-b", "feature"]);
        std::fs::write(src.join("FEATURE"), "f\n").unwrap();
        git(&src, &["add", "."]);
        git(&src, &["commit", "-q", "-m", "feature"]);
        git(&src, &["checkout", "-q", "main"]);
        src.to_string_lossy().into_owned()
    }

    fn head(dir: &Path) -> String {
        let out = std::process::Command::new("git").args(["rev-parse", "--abbrev-ref", "HEAD"]).current_dir(dir).output().unwrap();
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    #[test]
    fn checkout_clones_into_a_new_workdir_and_prints_its_path() {
        let root = tmp("clone");
        let home = root.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let url = origin(&root);
        let (out, err, ok) = run_script(&home, &checkout_script("~/code/HutsonLabs/spaces", &url, Some("feature")));
        assert!(ok, "{err}");
        let path = checkout_path(&out).unwrap();
        let want = home.join("code/HutsonLabs/spaces").canonicalize().unwrap();
        assert_eq!(path, want.to_string_lossy());
        assert!(want.join(".git").exists());
        assert_eq!(head(&want), "feature");
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn checkout_moves_a_clean_tree_to_the_ref_and_leaves_a_dirty_one_alone() {
        let root = tmp("update");
        let home = root.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let url = origin(&root);
        let script = |r: &str| checkout_script("~/w", &url, Some(r));
        assert!(run_script(&home, &script("main")).2);
        let w = home.join("w");
        assert_eq!(head(&w), "main");
        // Clean: fetched and switched.
        let (_, err, ok) = run_script(&home, &script("feature"));
        assert!(ok, "{err}");
        assert_eq!(head(&w), "feature");
        // Dirty: left exactly as it is.
        std::fs::write(w.join("README"), "edited\n").unwrap();
        let (out, err, ok) = run_script(&home, &script("main"));
        assert!(ok, "{err}");
        assert_eq!(head(&w), "feature");
        assert_eq!(std::fs::read_to_string(w.join("README")).unwrap(), "edited\n");
        assert!(checkout_path(&out).is_some());
        // No ref: nothing moves.
        let (_, _, ok) = run_script(&home, &checkout_script("~/w", &url, None));
        assert!(ok);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn checkout_quotes_what_it_was_sent() {
        let s = checkout_script("~/code/a b'c", "https://s.example/x.git; rm -rf ~", Some("--upload-pack=evil"));
        assert!(s.contains(r#"d="$HOME"'/code/a b'\''c'"#), "{s}");
        assert!(s.contains("-- 'https://s.example/x.git; rm -rf ~'"), "{s}");
        assert!(s.contains("checkout -q '--upload-pack=evil' --"), "{s}");
        assert_eq!(host_path("~"), "\"$HOME\"");
        assert_eq!(host_path("/srv/app"), "'/srv/app'");
        assert_eq!(host_path("~bob/x"), "'~bob/x'");
    }

    #[test]
    fn a_failed_clone_fails_the_script() {
        let root = tmp("fail");
        let (_, err, ok) = run_script(&root, &checkout_script("~/w", &root.join("nope").to_string_lossy(), None));
        assert!(!ok);
        assert!(!err.is_empty());
        let _ = std::fs::remove_dir_all(root);
    }
}
