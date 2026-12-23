// Open in Conch from Spaces (docs/plans/spaces-open.md, "term.hut").
//
// A repository page's **Open in Conch** sends the browser to
// `conch://clone?forge=<root_url>&ticket=<ticket>` (`termhut://` from a
// Spaces that predates the rename: both schemes are registered and parsed,
// forever — a saved link or an old forge can't be updated). The app itself
// only ever makes `conch://` links. The OS hands that to
// us (tauri-plugin-deep-link: `get_current` for a cold start, `on_open_url`
// once running; single-instance's `deep-link` feature forwards a second
// launch's link). This module is the backend half of what happens next:
//
//  - the link is checked here (`parse_link`) and queued like a Finder open
//    (queue_opens in lib.rs): the frontend may not exist yet, so the event
//    is only a nudge and `take_pending_spaces_links` drains the queue;
//  - `spaces_key` makes sure ~/.ssh/id_ed25519 exists (the connect modal's
//    own `ssh_keygen`) and returns its public half and this computer's name;
//  - `spaces_redeem` posts the ticket and key to the forge and answers the
//    repository, the launch and the user;
//  - `spaces_start_folder` says where the folder picker starts;
//  - `spaces_clone` clones the repository into the chosen folder on this
//    computer (or opens the checkout already there), carries out the launch
//    on a clean tree, and answers the folder's path;
//  - `spaces_server_redeem` and `spaces_server_clone` are the same two
//    steps for a clone onto an SSH server ("Onto a server" below): the key
//    posted is the server's own, and every git step runs there, over the
//    app's pooled SSH connection (`SshManager::exec`, as host_facts and the
//    remote holders probe reach a host). The iPad has no local machine, so this
//    is its only way; the desktop offers it beside "This Mac".
//
// The frontend (ui/src/spacesLinkUi.js) shows one sheet — where the clone
// goes, the forge's trust folded in — and opens the folder as a project
// there.

use hut_core::sync::LockExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::{Emitter, Manager};

/// The link schemes this app answers: `conch`, the one it makes, and
/// `termhut`, the name before the rename, which old forges, saved line links
/// and other devices' older builds still send.
pub(crate) const SCHEMES: [&str; 2] = ["conch", "termhut"];

/// Whether `scheme` is one of ours.
pub(crate) fn our_scheme(scheme: &str) -> bool {
    SCHEMES.contains(&scheme)
}

/// Whether a raw deep link is ours (before parsing: `file://` opens and the
/// rest belong to queue_opens).
pub(crate) fn is_our_link(raw: &str) -> bool {
    let raw = raw.trim_start();
    SCHEMES.iter().any(|s| {
        raw.len() > s.len() && raw.as_bytes()[s.len()] == b':' && raw[..s.len()].eq_ignore_ascii_case(s)
    })
}

/// A launch link, checked: the forge's root URL (always ending in `/`) and
/// the one-time ticket.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Link {
    pub forge: String,
    pub ticket: String,
}

/// Check a `conch://clone?forge=&ticket=` (or `termhut://…`) link. The
/// forge must be `https`, or `http` to localhost / 127.0.0.1 for
/// development: the ticket is a
/// credential, so it never crosses a network in the clear. Anything else is
/// an Err with the sentence the toast shows.
pub(crate) fn parse_link(raw: &str) -> Result<Link, String> {
    let url = tauri::Url::parse(raw.trim()).map_err(|_| "That Conch link isn't valid.".to_string())?;
    if !our_scheme(url.scheme()) || url.host_str() != Some("clone") {
        return Err(format!(
            "Conch doesn't know what to do with {}://{}",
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

// --- Line links (#25) --------------------------------------------------------

/// A link to a terminal line, `conch://pane/<id>?line=<n>` (or
/// `termhut://…`), checked: the pane's durable key (ui/src/shellKeys.js, exported to its shell as
/// $TERMHUT_PANE_ID) and the 1-based absolute line (ui/src/lineLinks.js).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PaneLink {
    pub pane: String,
    pub line: u64,
}

/// The pane keys the frontend mints and will look up: `sh_` and 6–32 of
/// `[a-z0-9]` (shellKeys.js PANE_KEY_RE).
pub(crate) fn pane_key_ok(k: &str) -> bool {
    k.strip_prefix("sh_").is_some_and(|r| {
        (6..=32).contains(&r.len()) && r.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
    })
}

/// What a shell is told about its pane, so a script can build a line link
/// for itself: `TERMHUT_PANE_ID=<key>`. None for a term id that isn't a pane
/// key (no link could reach it).
pub(crate) fn pane_env(term_id: &str) -> Option<(&'static str, String)> {
    pane_key_ok(term_id).then(|| ("TERMHUT_PANE_ID", term_id.to_string()))
}

/// Check a `conch://pane/<id>?line=<n>` (or `termhut://…`) link; Err is
/// the toast's sentence.
pub(crate) fn parse_pane_link(raw: &str) -> Result<PaneLink, String> {
    let bad = || "That link to a terminal line isn't valid.".to_string();
    let url = tauri::Url::parse(raw.trim()).map_err(|_| bad())?;
    if !our_scheme(url.scheme()) || url.host_str() != Some("pane") {
        return Err(bad());
    }
    let pane = url.path().trim_start_matches('/');
    let pane = pane.strip_suffix('/').unwrap_or(pane);
    if !pane_key_ok(pane) {
        return Err(bad());
    }
    let line = url
        .query_pairs()
        .find(|(k, _)| k == "line")
        .filter(|(_, v)| !v.is_empty() && v.len() <= 13 && v.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|(_, v)| v.parse::<u64>().ok())
        .filter(|n| (1..=1u64 << 40).contains(n))
        .ok_or_else(bad)?;
    Ok(PaneLink { pane: pane.to_string(), line })
}

/// How long a line link counts as the same delivery: macOS reports a cold
/// start's link twice, but the same line clicked again later is meant.
const PANE_REPEAT: Duration = Duration::from_secs(2);

// --- The queue --------------------------------------------------------------

/// Links handed to us from outside, waiting for the main window to claim
/// them: `{ forge, ticket }`, `{ pane, line }`, or `{ error }` for one that
/// was refused (the frontend toasts it). `seen` drops a clone link delivered
/// twice — macOS's cold start reports it both to `get_current` and as an
/// open event, and a ticket can be redeemed only once. A line link may be
/// followed any number of times, so `recent` drops only the same one again
/// within PANE_REPEAT.
#[derive(Default)]
pub(crate) struct PendingLinks {
    queue: Mutex<Vec<Value>>,
    seen: Mutex<std::collections::HashSet<String>>,
    recent: Mutex<Option<(String, Instant)>>,
}

impl PendingLinks {
    /// Queue `urls`, answering whether anything was added.
    pub(crate) fn push(&self, urls: &[String]) -> bool {
        self.push_at(urls, Instant::now())
    }

    /// `push`, at `now` (the tests' clock).
    pub(crate) fn push_at(&self, urls: &[String], now: Instant) -> bool {
        let mut added = false;
        for raw in urls {
            // file:// opens and anything not ours belong to queue_opens.
            if !is_our_link(raw) {
                continue;
            }
            // Routed by host: conch://pane/… is a line link, everything
            // else goes to parse_link (which names what it doesn't know).
            let is_pane = tauri::Url::parse(raw.trim()).is_ok_and(|u| u.host_str() == Some("pane"));
            if is_pane {
                let mut recent = self.recent.lock_unpoisoned();
                let repeat = recent
                    .as_ref()
                    .is_some_and(|(r, at)| r == raw && now.saturating_duration_since(*at) < PANE_REPEAT);
                *recent = Some((raw.clone(), now));
                if repeat {
                    continue;
                }
            } else if !self.seen.lock_unpoisoned().insert(raw.clone()) {
                continue;
            }
            let item = if is_pane {
                match parse_pane_link(raw) {
                    // The whole link rides along: its cross-device half (host,
                    // project, install, line hashes) is the frontend's to check
                    // and use (ui/src/lineLinks.js parseLineLink).
                    Ok(l) => json!({ "pane": l.pane, "line": l.line, "url": raw.trim() }),
                    Err(e) => json!({ "error": e }),
                }
            } else {
                match parse_link(raw) {
                    Ok(l) => json!({ "forge": l.forge, "ticket": l.ticket }),
                    Err(e) => json!({ "error": e }),
                }
            };
            self.queue.lock_unpoisoned().push(item);
            added = true;
        }
        added
    }

    pub(crate) fn take(&self) -> Vec<Value> {
        std::mem::take(&mut *self.queue.lock_unpoisoned())
    }
}

/// Queue deep-link URLs, put the main window on screen and nudge it.
pub(crate) fn queue_links(app: &tauri::AppHandle, urls: Vec<tauri::Url>) {
    let urls: Vec<String> = urls.into_iter().map(String::from).collect();
    let Some(pending) = app.try_state::<PendingLinks>() else { return };
    if pending.push(&urls) {
        crate::create_main_window(app);
        let _ = app.emit("spaces://clone", ());
    }
}

/// Take the links waiting. Main's alone, like take_pending_opens: the link
/// came from this machine's browser and puts main on screen for it.
#[tauri::command]
pub fn take_pending_spaces_links(webview: tauri::Webview, state: tauri::State<PendingLinks>) -> Vec<Value> {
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
#[cfg(desktop)]
#[tauri::command(async)]
pub fn spaces_key() -> Result<Value, String> {
    let identity = crate::ssh::HostStore::current().default_identity();
    if !identity.exists() && !identity.with_extension("pub").exists() {
        crate::ssh::ssh_keygen()?;
    }
    let public_key = crate::ssh::ssh_pubkey(identity.to_string_lossy().into_owned())?;
    Ok(json!({ "publicKey": public_key, "device": device_name() }))
}

/// What this computer is called, for the key's title in Spaces ("term.hut
/// (Hutson's MacBook)"): the Mac's Computer Name, else the host name.
/// Desktop only, with spaces_key: on a phone the key is a server's.
#[cfg(desktop)]
fn device_name() -> String {
    #[cfg(target_os = "macos")]
    if let Some(name) = Command::new("/usr/sbin/scutil")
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

/// Read the redeem answer: 200 is the launch, and everything else a failure
/// in the words the server chose (`message`).
pub(crate) fn read_answer(status: u16, body: &str) -> Result<Value, String> {
    let v: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    let message = v["message"].as_str().filter(|m| !m.is_empty());
    match status {
        200 => check_launch(&v)
            .map(|()| v)
            .map_err(|e| format!("Spaces sent a launch Conch can't use: {e}")),
        404 => Err("This link has already been used or has expired. Click Open in Conch again.".into()),
        422 if v["field"].as_str() == Some("public_key") => {
            Err(format!("Spaces refused this computer's key: {}", message.unwrap_or("malformed key")))
        }
        _ => Err(match message {
            Some(m) => format!("Spaces answered {status}: {m}"),
            None => format!("Spaces answered {status}."),
        }),
    }
}

/// A ref, branch or refspec from the launch that git will take as one: not
/// empty, no leading `-` (an option), no whitespace.
fn ref_ok(s: &str) -> bool {
    !s.is_empty() && !s.starts_with('-') && !s.chars().any(|c| c.is_whitespace() || c.is_control())
}

/// A repository name that is one folder: not empty, no separators, not `.`
/// or `..`.
fn name_ok(s: &str) -> bool {
    !s.is_empty() && s != "." && s != ".." && !s.contains(['/', '\\']) && !s.starts_with('-')
}

/// The fields of a 200 the rest of the flow relies on.
fn check_launch(v: &Value) -> Result<(), String> {
    let repo = &v["repo"];
    for field in ["owner", "full_name", "clone_url"] {
        if !repo[field].as_str().is_some_and(|s| !s.is_empty()) {
            return Err(format!("no repo.{field}"));
        }
    }
    if !repo["name"].as_str().is_some_and(name_ok) {
        return Err("no repo.name".into());
    }
    let launch = &v["launch"];
    let needs: &[&str] = match launch["action"].as_str() {
        Some("open" | "edit_file") => &[],
        Some("checkout_pr") => &["fetch", "branch"],
        Some("work_on_issue") => &["ref", "branch"],
        _ => return Err("no launch.action".into()),
    };
    for field in needs {
        if launch[field].is_null() {
            return Err(format!("no launch.{field}"));
        }
    }
    for field in ["ref", "fetch", "branch"] {
        if !launch[field].is_null() && !launch[field].as_str().is_some_and(ref_ok) {
            return Err(format!("launch.{field} isn't a ref"));
        }
    }
    Ok(())
}

/// Post the ticket once and read the answer.
pub(crate) async fn redeem(client: &reqwest::Client, forge: &str, body: &Value) -> Result<Value, String> {
    let url = tauri::Url::parse(forge)
        .and_then(|f| f.join("api/space/v1/termhut/redeem"))
        .map_err(|e| format!("{forge}: {e}"))?;
    let resp = client
        .post(url)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
        .body(body.to_string())
        .send()
        .await
        .map_err(|e| format!("Couldn't reach Spaces at {forge}: {e}"))?;
    let status = resp.status().as_u16();
    let text = resp.text().await.map_err(|e| format!("Couldn't read Spaces' answer: {e}"))?;
    read_answer(status, &text)
}

/// Redeem `ticket` at `forge` with this computer's key. Answers the redeem
/// response verbatim (docs/plans/spaces-open.md, "Redeem").
#[tauri::command(async)]
pub async fn spaces_redeem(
    forge: String,
    ticket: String,
    public_key: Option<String>,
    device: Option<String>,
) -> Result<Value, String> {
    let forge = forge_root(&forge)?;
    let body = json!({ "ticket": ticket, "public_key": public_key, "device": device });
    redeem(&http()?, &forge, &body).await
}

/// The client a redeem posts with: bounded, so a forge that never answers
/// fails the step instead of holding the panel.
fn http() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(|e| e.to_string())
}

// --- The folder --------------------------------------------------------------

/// Where the folder picker starts: the folder last chosen for this forge if
/// it is still there, else ~/code/<owner>, else ~/code, else home.
pub(crate) fn start_folder(last: Option<&Path>, home: &Path, owner: &str, is_dir: impl Fn(&Path) -> bool) -> PathBuf {
    let code = home.join("code");
    let owner_dir = name_ok(owner).then(|| code.join(owner));
    last.map(Path::to_path_buf)
        .into_iter()
        .chain(owner_dir)
        .chain([code])
        .find(|p| is_dir(p))
        .unwrap_or_else(|| home.to_path_buf())
}

#[tauri::command]
pub fn spaces_start_folder(last: Option<String>, owner: String) -> Result<String, String> {
    let home = std::env::var_os("HOME").map(PathBuf::from).ok_or("no HOME")?;
    let last = last.filter(|l| !l.is_empty()).map(PathBuf::from);
    Ok(start_folder(last.as_deref(), &home, &owner, Path::is_dir).to_string_lossy().into_owned())
}

/// A remote URL in the form two spellings of one repository share: no
/// trailing `/` or `.git`, the scheme and host in lower case.
fn url_key(url: &str) -> String {
    let u = url.trim().trim_end_matches('/');
    let u = u.strip_suffix(".git").unwrap_or(u);
    match u.split_once("://") {
        Some((scheme, rest)) => {
            let (host, path) = rest.split_once('/').unwrap_or((rest, ""));
            format!("{}://{}/{path}", scheme.to_ascii_lowercase(), host.to_ascii_lowercase())
        }
        None => u.to_string(),
    }
}

/// Is `origin` this repository, by either of its URLs?
pub(crate) fn same_repo(origin: &str, urls: &[&str]) -> bool {
    let o = url_key(origin);
    !o.is_empty() && urls.iter().any(|u| !u.is_empty() && url_key(u) == o)
}

/// Where the repository goes: `<chosen>/<name>`, unless the chosen folder
/// is itself a checkout of it (`chosen_origin` is its `origin`).
pub(crate) fn clone_target(chosen: &Path, name: &str, chosen_origin: Option<&str>, urls: &[&str]) -> PathBuf {
    if chosen_origin.is_some_and(|o| same_repo(o, urls)) {
        chosen.to_path_buf()
    } else {
        chosen.join(name)
    }
}

/// The URL to clone: SSH when the server has it and Spaces has our key,
/// else HTTPS.
pub(crate) fn clone_url(repo: &Value, key_sent: bool) -> Option<&str> {
    let ssh = repo["ssh_url"].as_str().filter(|s| key_sent && !s.is_empty());
    ssh.or_else(|| repo["clone_url"].as_str().filter(|s| !s.is_empty()))
}

// --- Git ---------------------------------------------------------------------

/// Run git in `dir`, answering its trimmed stdout, or its stderr as the
/// error. Never prompts: a host key is accepted the first time (pinned
/// after), and a missing credential fails the step instead of hanging.
fn git(dir: &Path, args: &[&str]) -> Result<String, String> {
    let out = Command::new("git")
        .args(args)
        .current_dir(dir)
        .env("GIT_SSH_COMMAND", "ssh -o StrictHostKeyChecking=accept-new")
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .map_err(|e| format!("Couldn't run git: {e}"))?;
    if out.status.success() {
        return Ok(String::from_utf8_lossy(&out.stdout).trim().to_string());
    }
    let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
    Err(if err.is_empty() { format!("git {} failed", args.first().unwrap_or(&"")) } else { err })
}

/// The machine a clone lands on: this computer (`Here`) or an SSH server
/// (`Remote`, "Onto a server" below). clone_and_launch walks the same steps
/// on either, so a server's checkout is found, refused or brought to the
/// launch by exactly the rules this computer's is.
pub(crate) trait Host {
    /// git in `dir`: its trimmed stdout, or its stderr as the error.
    fn git(&self, dir: &Path, args: &[&str]) -> Result<String, String>;
    /// Does `dir/.git` exist?
    fn is_checkout(&self, dir: &Path) -> bool;
    /// `dir` with its symlinks resolved, as the project is anchored.
    fn real(&self, dir: &Path) -> PathBuf;
}

/// This computer.
pub(crate) struct Here;

impl Host for Here {
    fn git(&self, dir: &Path, args: &[&str]) -> Result<String, String> {
        git(dir, args)
    }
    fn is_checkout(&self, dir: &Path) -> bool {
        dir.join(".git").exists()
    }
    fn real(&self, dir: &Path) -> PathBuf {
        dir.canonicalize().unwrap_or_else(|_| dir.to_path_buf())
    }
}

/// The `origin` of the checkout at `dir`, if it is one and has one.
fn origin_of(host: &impl Host, dir: &Path) -> Option<String> {
    if !host.is_checkout(dir) {
        return None;
    }
    host.git(dir, &["remote", "get-url", "origin"]).ok().filter(|o| !o.is_empty())
}

/// What a launch asks of a clean tree, as git argument lists, given the
/// branch checked out now and whether the launch's branch exists here
/// (docs/plans/spaces-open.md, "Launch").
pub(crate) fn launch_steps(launch: &Value, current: Option<&str>, branch_exists: bool) -> Vec<Vec<String>> {
    let s = |k: &str| launch[k].as_str().unwrap_or_default().to_string();
    let args = |a: &[&str]| a.iter().map(|x| x.to_string()).collect::<Vec<_>>();
    match launch["action"].as_str() {
        Some("open" | "edit_file") if launch["ref"].is_string() => {
            vec![args(&["fetch", "origin"]), args(&["checkout", &s("ref"), "--"])]
        }
        Some("checkout_pr") => {
            let (fetch, branch) = (s("fetch"), s("branch"));
            if current == Some(branch.as_str()) {
                // git won't fetch into the branch checked out: bring it up
                // to the pull request's head instead.
                vec![args(&["fetch", "origin", &fetch]), args(&["merge", "--ff-only", "FETCH_HEAD"])]
            } else {
                vec![args(&["fetch", "origin", &format!("{fetch}:{branch}")]), args(&["checkout", &branch, "--"])]
            }
        }
        Some("work_on_issue") => {
            let branch = s("branch");
            if branch_exists {
                vec![args(&["checkout", &branch, "--"])]
            } else {
                vec![
                    args(&["fetch", "origin"]),
                    args(&["checkout", "-b", &branch, &format!("origin/{}", s("ref")), "--"]),
                ]
            }
        }
        _ => Vec::new(),
    }
}

/// Clone the repository into `chosen` (or open the checkout there), carry
/// out the launch on a clean tree, and answer `{ root, dirty }`: the
/// folder's path, and whether its uncommitted changes left it as it was.
/// `resp` is the redeem answer; `key_sent` whether it carried our key.
pub(crate) fn clone_and_launch(chosen: &Path, resp: &Value, key_sent: bool) -> Result<Value, String> {
    clone_and_launch_on(&Here, chosen, resp, key_sent)
}

/// clone_and_launch on `host`.
pub(crate) fn clone_and_launch_on(host: &impl Host, chosen: &Path, resp: &Value, key_sent: bool) -> Result<Value, String> {
    check_launch(resp)?;
    let repo = &resp["repo"];
    let urls: Vec<&str> = ["clone_url", "ssh_url"].iter().filter_map(|k| repo[*k].as_str()).collect();
    let name = repo["name"].as_str().unwrap_or_default();
    let target = clone_target(chosen, name, origin_of(host, chosen).as_deref(), &urls);
    if host.is_checkout(&target) {
        match origin_of(host, &target) {
            Some(o) if same_repo(&o, &urls) => {}
            _ => return Err(format!("{} is a checkout of another repository", target.display())),
        }
    } else {
        let url = clone_url(repo, key_sent).ok_or("Spaces sent no URL to clone")?;
        let target_s = target.to_string_lossy();
        host.git(chosen, &["clone", "-q", "--", url, &target_s])?;
        set_identity(host, &target, &resp["user"]);
    }
    let dirty = !host.git(&target, &["status", "--porcelain"])?.is_empty();
    if !dirty {
        let current = host.git(&target, &["symbolic-ref", "-q", "--short", "HEAD"]).ok();
        let branch = resp["launch"]["branch"].as_str().unwrap_or_default();
        let exists = !branch.is_empty()
            && host.git(&target, &["rev-parse", "-q", "--verify", &format!("refs/heads/{branch}")]).is_ok();
        for step in launch_steps(&resp["launch"], current.as_deref(), exists) {
            let step: Vec<&str> = step.iter().map(String::as_str).collect();
            host.git(&target, &step)?;
        }
    }
    let root = host.real(&target);
    Ok(json!({ "root": root.to_string_lossy(), "dirty": dirty }))
}

/// Who commits in a new clone, when the global config doesn't say: the
/// Spaces user. Best effort; a commit without them asks git's own way.
fn set_identity(host: &impl Host, target: &Path, user: &Value) {
    let name = user["full_name"].as_str().filter(|s| !s.is_empty()).or(user["login"].as_str());
    for (key, value) in [("user.name", name), ("user.email", user["email"].as_str())] {
        let Some(value) = value.filter(|v| !v.is_empty()) else { continue };
        // `git config --get` exits 1 for a key that isn't set.
        if host.git(target, &["config", "--global", "--get", key]).is_err() {
            let _ = host.git(target, &["config", "--local", key, value]);
        }
    }
}

/// The Cloning step: `chosen` is the folder the user picked, `resp` the
/// redeem answer.
#[tauri::command(async)]
pub fn spaces_clone(chosen: String, resp: Value, key_sent: bool) -> Result<Value, String> {
    let chosen = PathBuf::from(chosen);
    if !chosen.is_dir() {
        return Err(format!("{} isn't a folder", chosen.display()));
    }
    clone_and_launch(&chosen, &resp, key_sent)
}

// --- Onto a server -----------------------------------------------------------
//
// The same flow with the clone on an SSH server the user has saved: the
// iPad's only destination, and one of the desktop's. Nothing new dials: each
// step is one `SshManager::exec` on the pooled connection the server's
// projects already use, as host_facts and ports_scan reach a host — not the
// conch-server session, which serves a project's files and git once it is
// open, and may still be installing when the link arrives.
//
// Everything that reaches the remote shell is quoted (`q`, ssh.rs's rule):
// the folder typed in the sheet, the clone URL and every git argument. The
// refs and the repository name were already checked by check_launch
// (ref_ok, name_ok), so quoting is the second fence, not the only one.

/// git and ssh-keygen where a non-login shell may not look for them.
const REMOTE_PATH: &str = "PATH=\"$PATH:/usr/local/bin:/opt/homebrew/bin\"; export PATH; ";

/// How long a step on the server may take: a clone of a big repository
/// over a slow link is minutes, not EXEC_DEADLINE's seconds.
const REMOTE_STEP: Duration = Duration::from_secs(15 * 60);

fn q(s: &str) -> String {
    crate::ssh::quote_arg(s)
}

/// Make sure the server has ~/.ssh/id_ed25519, as spaces_key does here, and
/// print its public half and the server's name as `key\t…` / `device\t…`
/// lines. A key made here has no passphrase, like ssh_keygen's: git on the
/// server has no one to type one. stdin is /dev/null so a key that does have
/// one fails `ssh-keygen -y` rather than waiting for it.
pub(crate) const SERVER_KEY_SCRIPT: &str = r#"K="$HOME/.ssh/id_ed25519"
if [ ! -f "$K" ] && [ ! -f "$K.pub" ]; then
  mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh" &&
  ssh-keygen -q -t ed25519 -N '' -C "$(id -un)@$(hostname)" -f "$K" </dev/null >/dev/null || exit 1
fi
if [ -f "$K.pub" ]; then P=$(cat "$K.pub"); else P=$(ssh-keygen -y -f "$K" </dev/null) || exit 1; fi
printf 'key\t%s\n' "$P"
printf 'device\t%s\n' "$(hostname -s 2>/dev/null || uname -n)"
"#;

/// Read SERVER_KEY_SCRIPT's answer: the public key and the server's name
/// (`host`, the name it is saved under, when it printed none).
pub(crate) fn read_server_key(out: &str, host: &str) -> Result<(String, String), String> {
    let field = |k: &str| {
        out.lines()
            .filter_map(|l| l.split_once('\t'))
            .find(|(key, _)| *key == k)
            .map(|(_, v)| v.trim().to_string())
            .filter(|v| !v.is_empty())
    };
    let key = field("key")
        .filter(|k| k.starts_with("ssh-") || k.starts_with("ecdsa-"))
        .ok_or_else(|| format!("{host} has no public key at ~/.ssh/id_ed25519.pub"))?;
    Ok((key, field("device").unwrap_or_else(|| host.to_string())))
}

/// A folder typed for the server, as a shell word: `~` and `~/…` are under
/// $HOME (servers.js expandHome's rule, for a path the frontend couldn't
/// expand), a relative path is taken from home as splitTyped takes it, an
/// absolute one is itself. `~user` isn't ours to resolve.
pub(crate) fn remote_dir_word(path: &str) -> Result<String, String> {
    let p = path.trim();
    if p.is_empty() || p.contains(['\0', '\n', '\r']) {
        return Err("That isn't a folder name.".into());
    }
    if p == "~" {
        return Ok("\"$HOME\"".into());
    }
    if let Some(rest) = p.strip_prefix("~/") {
        return Ok(format!("\"$HOME\"/{}", q(rest)));
    }
    if p.starts_with('~') {
        return Err(format!("{p}: write the folder as ~/… or a full path."));
    }
    if p.starts_with('/') {
        return Ok(q(p));
    }
    Ok(format!("\"$HOME\"/{}", q(p)))
}

/// The command that makes the chosen folder on the server (a fresh
/// server's ~/code may not exist yet) and prints its real path.
pub(crate) fn remote_prepare(path: &str) -> Result<String, String> {
    Ok(format!("D={}; mkdir -p -- \"$D\" && cd -- \"$D\" && pwd -P", remote_dir_word(path)?))
}

/// The command for one git step in `dir` on the server: never prompting,
/// a Spaces host key accepted the first time — the local git()'s rules.
pub(crate) fn remote_git(dir: &Path, args: &[&str]) -> String {
    let args: Vec<String> = args.iter().map(|a| q(a)).collect();
    format!(
        "{REMOTE_PATH}cd -- {} && GIT_SSH_COMMAND='ssh -o StrictHostKeyChecking=accept-new' GIT_TERMINAL_PROMPT=0 git {}",
        q(&dir.to_string_lossy()),
        args.join(" ")
    )
}

/// One command's run on a server: (stdout, stderr, exit code), or why it
/// could not run.
pub(crate) type Ran = Result<(String, String, i32), String>;

/// A server, reached by `run` (a command → stdout, stderr, exit code):
/// `SshManager::exec_within` in the app, `sh -c` in the tests, so the very
/// strings a server runs are run against a real repository there.
pub(crate) struct Remote<F: Fn(&str) -> Ran> {
    pub run: F,
}

impl<F: Fn(&str) -> Ran> Remote<F> {
    /// stdout of `cmd`, trimmed, or its stderr (else `what` failed) as the error.
    fn ok(&self, cmd: &str, what: &str) -> Result<String, String> {
        let (out, err, code) = (self.run)(cmd)?;
        if code == 0 {
            return Ok(out.trim().to_string());
        }
        let err = err.trim();
        Err(if err.is_empty() { format!("{what} failed") } else { err.to_string() })
    }

    /// The chosen folder, made if missing, as its real path on the server.
    pub(crate) fn prepare(&self, path: &str) -> Result<PathBuf, String> {
        let real = self.ok(&remote_prepare(path)?, &format!("making {path}"))?;
        let real = real.lines().last().unwrap_or_default().trim();
        if !real.starts_with('/') {
            return Err(format!("{path} isn't a folder on the server"));
        }
        Ok(PathBuf::from(real))
    }
}

impl<F: Fn(&str) -> Ran> Host for Remote<F> {
    fn git(&self, dir: &Path, args: &[&str]) -> Result<String, String> {
        self.ok(&remote_git(dir, args), &format!("git {}", args.first().unwrap_or(&"")))
    }
    fn is_checkout(&self, dir: &Path) -> bool {
        let cmd = format!("[ -e {} ]", q(&dir.join(".git").to_string_lossy()));
        matches!((self.run)(&cmd), Ok((_, _, 0)))
    }
    fn real(&self, dir: &Path) -> PathBuf {
        let cmd = format!("cd -- {} && pwd -P", q(&dir.to_string_lossy()));
        self.ok(&cmd, "pwd")
            .ok()
            .and_then(|p| p.lines().last().map(str::to_string))
            .filter(|p| p.starts_with('/'))
            .map_or_else(|| dir.to_path_buf(), PathBuf::from)
    }
}

/// The key step for a server: make sure it has ~/.ssh/id_ed25519, and
/// redeem the ticket with that key and the server's name, so Spaces lets the
/// server (not this device) clone, fetch and push. Answers the redeem
/// response, as spaces_redeem does.
#[tauri::command(async)]
pub fn spaces_server_redeem(
    ssh_mgr: tauri::State<'_, crate::ssh::SshManager>,
    conn: crate::ssh::SshConn,
    forge: String,
    ticket: String,
) -> Result<Value, String> {
    let forge = forge_root(&forge)?;
    let (out, err, code) = ssh_mgr.exec(&conn, &format!("{REMOTE_PATH}{SERVER_KEY_SCRIPT}"))?;
    if code != 0 {
        let err = err.trim();
        return Err(format!(
            "Couldn't set up a key on {}{}",
            conn.host,
            if err.is_empty() { String::new() } else { format!(": {err}") }
        ));
    }
    let (public_key, device) = read_server_key(&out, &conn.host)?;
    let body = json!({ "ticket": ticket, "public_key": public_key, "device": device });
    crate::ssh::block_on(async { redeem(&http()?, &forge, &body).await })
}

/// The Cloning step on a server: `chosen` is the folder from the sheet (as
/// typed: `~` is the server's home), `resp` the redeem answer. Answers
/// `{ root, dirty }` with the root a path on the server.
#[tauri::command(async)]
pub fn spaces_server_clone(
    ssh_mgr: tauri::State<'_, crate::ssh::SshManager>,
    conn: crate::ssh::SshConn,
    chosen: String,
    resp: Value,
    key_sent: bool,
) -> Result<Value, String> {
    let remote = Remote { run: |cmd: &str| ssh_mgr.exec_within(&conn, cmd, REMOTE_STEP) };
    let chosen = remote.prepare(&chosen)?;
    clone_and_launch_on(&remote, &chosen, &resp, key_sent)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!(
            "hut-spaces-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        std::fs::create_dir_all(&d).unwrap();
        d.canonicalize().unwrap()
    }

    // --- The link ---

    #[test]
    fn a_clone_link_names_the_forge_root_and_the_ticket() {
        let l = parse_link("termhut://clone?forge=https%3A%2F%2Fspaces.hutson.cloud%2F&ticket=abc_123-x").unwrap();
        assert_eq!(l, Link { forge: "https://spaces.hutson.cloud/".into(), ticket: "abc_123-x".into() });
        // A root URL without its slash, or under a sub-path, still reads as a root.
        let l = parse_link("termhut://clone?ticket=t&forge=https://git.example.com/spaces").unwrap();
        assert_eq!(l.forge, "https://git.example.com/spaces/");
    }

    #[test]
    fn plain_http_is_only_for_this_machine() {
        assert_eq!(parse_link("termhut://clone?forge=http://localhost:3000/&ticket=t").unwrap().forge, "http://localhost:3000/");
        assert_eq!(parse_link("termhut://clone?forge=http://127.0.0.1:3000&ticket=t").unwrap().forge, "http://127.0.0.1:3000/");
        for bad in [
            "termhut://clone?forge=http://spaces.hutson.cloud/&ticket=t",
            "termhut://clone?forge=ftp://spaces.hutson.cloud/&ticket=t",
            "termhut://clone?forge=file:///etc/&ticket=t",
            "termhut://clone?forge=https://me:pw@spaces.hutson.cloud/&ticket=t",
            "termhut://clone?forge=https://me@spaces.hutson.cloud/&ticket=t",
            "termhut://clone?forge=javascript:alert(1)&ticket=t",
        ] {
            assert!(parse_link(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_link_missing_a_part_or_for_something_else_is_refused() {
        for bad in [
            "termhut://clone?ticket=t",
            "termhut://clone?forge=https://s.example/",
            "termhut://clone?forge=https://s.example/&ticket=",
            "termhut://clone?forge=https://s.example/&ticket=a%20b",
            // The hosted space's link is gone.
            "termhut://open?forge=https://s.example/&ticket=t",
            "https://s.example/?forge=https://s.example/&ticket=t",
            "not a url",
        ] {
            assert!(parse_link(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn the_queue_keeps_our_links_once_and_says_why_one_was_refused() {
        let q = PendingLinks::default();
        let good = "termhut://clone?forge=https://s.example/&ticket=t1".to_string();
        assert!(q.push(&[good.clone(), "file:///tmp/x.rs".into()]));
        // macOS reports a cold start's link twice: one redeem, not two.
        assert!(!q.push(std::slice::from_ref(&good)));
        assert!(q.push(&["termhut://clone?forge=http://s.example/&ticket=t2".into()]));
        let items = q.take();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0], json!({ "forge": "https://s.example/", "ticket": "t1" }));
        assert!(items[1]["error"].as_str().unwrap().contains("https"));
        assert!(q.take().is_empty(), "drained");
    }

    // --- Line links (#25) ---

    #[test]
    fn a_line_link_names_the_pane_and_the_line() {
        let l = parse_pane_link("termhut://pane/sh_lx2k9a7q3f?line=42").unwrap();
        assert_eq!(l, PaneLink { pane: "sh_lx2k9a7q3f".into(), line: 42 });
        assert_eq!(parse_pane_link(" termhut://pane/sh_lx2k9a7q3f/?line=1&x=y ").unwrap().line, 1);
        for bad in [
            "termhut://pane/sh_lx2k9a7q3f",
            "termhut://pane/sh_lx2k9a7q3f?line=",
            "termhut://pane/sh_lx2k9a7q3f?line=0",
            "termhut://pane/sh_lx2k9a7q3f?line=-1",
            "termhut://pane/sh_lx2k9a7q3f?line=99999999999999999999",
            "termhut://pane/?line=3",
            "termhut://pane/t1?line=3",
            "termhut://pane/sh_BAD%21x?line=3",
            "termhut://pane/sh_lx2k9a7q3f/more?line=3",
            "termhut://clone/sh_lx2k9a7q3f?line=3",
        ] {
            assert!(parse_pane_link(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_shell_is_told_its_pane_only_when_the_pane_has_a_key() {
        assert_eq!(pane_env("sh_lx2k9a7q3f"), Some(("TERMHUT_PANE_ID", "sh_lx2k9a7q3f".to_string())));
        // An older or foreign term id names nothing a link could reach.
        assert_eq!(pane_env("t1"), None);
        assert_eq!(pane_env("sh_x;rm"), None);
    }

    #[test]
    fn the_queue_routes_each_termhut_link_by_its_host() {
        let q = PendingLinks::default();
        let t0 = Instant::now();
        assert!(q.push_at(
            &[
                "termhut://pane/sh_lx2k9a7q3f?line=7".into(),
                "termhut://clone?forge=https://s.example/&ticket=t1".into(),
                "termhut://pane/nope?line=7".into(),
                "termhut://somewhere?x=1".into(),
            ],
            t0,
        ));
        let items = q.take();
        assert_eq!(items.len(), 4);
        assert_eq!(
            items[0],
            json!({ "pane": "sh_lx2k9a7q3f", "line": 7, "url": "termhut://pane/sh_lx2k9a7q3f?line=7" })
        );
        assert_eq!(items[1], json!({ "forge": "https://s.example/", "ticket": "t1" }));
        assert!(items[2]["error"].is_string(), "a bad line link is toasted");
        assert!(items[3]["error"].as_str().unwrap().contains("termhut://somewhere"));
    }

    #[test]
    fn conch_links_and_termhut_links_read_the_same_forever() {
        // conch:// is what the app makes; termhut:// is what an old Spaces,
        // a saved link or another device's older build still sends.
        for scheme in ["conch", "termhut", "CONCH"] {
            let l = parse_link(&format!("{scheme}://clone?forge=https://s.example&ticket=t1")).unwrap();
            assert_eq!(l, Link { forge: "https://s.example/".into(), ticket: "t1".into() }, "{scheme}");
            let p = parse_pane_link(&format!("{scheme}://pane/sh_lx2k9a7q3f?line=9")).unwrap();
            assert_eq!(p, PaneLink { pane: "sh_lx2k9a7q3f".into(), line: 9 }, "{scheme}");
        }
        for bad in ["conchx://clone?forge=https://s.example&ticket=t1", "hut://pane/sh_lx2k9a7q3f?line=9"] {
            assert!(parse_link(bad).is_err() && parse_pane_link(bad).is_err(), "{bad}");
        }
        assert!(is_our_link("conch://pane/x") && is_our_link(" termhut:x") && is_our_link("Conch://x"));
        assert!(!is_our_link("conch") && !is_our_link("conchx://x") && !is_our_link("file:///conch:x"));
    }

    #[test]
    fn the_queue_takes_both_schemes_and_leaves_the_rest() {
        let q = PendingLinks::default();
        let t0 = Instant::now();
        assert!(q.push_at(
            &[
                "conch://pane/sh_lx2k9a7q3f?line=7".into(),
                "termhut://pane/sh_lx2k9a7q3f?line=8".into(),
                "conch://clone?forge=https://s.example/&ticket=c1".into(),
                "file:///tmp/conch.rs".into(),
                "https://s.example/".into(),
            ],
            t0,
        ));
        let items = q.take();
        assert_eq!(items.len(), 3);
        assert_eq!(items[0]["url"], "conch://pane/sh_lx2k9a7q3f?line=7");
        assert_eq!(items[1]["line"], 8);
        assert_eq!(items[2], json!({ "forge": "https://s.example/", "ticket": "c1" }));
    }

    #[test]
    fn a_line_link_opens_again_later_but_not_twice_at_once() {
        let q = PendingLinks::default();
        let link = "termhut://pane/sh_lx2k9a7q3f?line=7".to_string();
        let t0 = Instant::now();
        assert!(q.push_at(std::slice::from_ref(&link), t0));
        // A cold start's double report.
        assert!(!q.push_at(std::slice::from_ref(&link), t0 + Duration::from_millis(300)));
        // Clicked again a while later: it goes to the line again.
        assert!(q.push_at(std::slice::from_ref(&link), t0 + Duration::from_secs(5)));
        assert_eq!(q.take().len(), 2);
    }

    // --- The redeem answer ---

    fn launch(action: &str) -> Value {
        json!({
            "user": { "id": 1, "login": "homelab", "full_name": "Homelab", "email": "h@s.example" },
            "repo": { "owner": "HutsonLabs", "name": "spaces", "full_name": "HutsonLabs/spaces",
                      "html_url": "https://s.example/HutsonLabs/spaces",
                      "clone_url": "https://s.example/HutsonLabs/spaces.git",
                      "ssh_url": "ssh://git@s.example:2222/HutsonLabs/spaces.git" },
            "launch": { "action": action, "ref": "main", "path": null, "line": null, "fetch": null, "branch": null },
            "key": null,
            "forge": { "name": "Spaces", "root_url": "https://s.example/" },
        })
    }

    #[test]
    fn each_status_reads_as_the_contract_says() {
        assert_eq!(read_answer(200, &launch("open").to_string()), Ok(launch("open")));
        let e = read_answer(404, r#"{"code":"ticket_invalid","message":"ticket not found"}"#).unwrap_err();
        assert!(e.contains("already been used"), "{e}");
        let e = read_answer(422, r#"{"field":"public_key","message":"not an ssh key"}"#).unwrap_err();
        assert!(e.contains("not an ssh key"), "{e}");
        let e = read_answer(500, "<html>").unwrap_err();
        assert!(e.contains("500"), "{e}");
    }

    #[test]
    fn a_200_without_what_the_flow_needs_is_a_failure() {
        let broken = |f: &dyn Fn(&mut Value)| {
            let mut v = launch("open");
            f(&mut v);
            read_answer(200, &v.to_string()).is_err()
        };
        assert!(broken(&|v| v["repo"]["clone_url"] = Value::Null));
        assert!(broken(&|v| v["repo"]["name"] = json!("../etc")));
        assert!(broken(&|v| v["launch"]["action"] = json!("rm")));
        assert!(broken(&|v| v["launch"]["ref"] = json!("--upload-pack=evil")));
        assert!(broken(&|v| v["launch"]["action"] = json!("checkout_pr")), "a pull request needs fetch and branch");
        // ssh_url is null when the server's SSH is off; that's fine.
        assert!(!broken(&|v| v["repo"]["ssh_url"] = Value::Null));
    }

    /// A one-request HTTP server answering `status` and `body`, and the
    /// request head and body it saw.
    async fn fake_spaces(status: u16, body: String) -> (String, tokio::task::JoinHandle<(String, String)>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let root = format!("http://127.0.0.1:{}/", listener.local_addr().unwrap().port());
        let task = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = Vec::new();
            let mut chunk = [0u8; 4096];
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
            let resp = format!(
                "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
            sock.shutdown().await.ok();
            (
                String::from_utf8_lossy(&buf[..head_end]).to_string(),
                String::from_utf8_lossy(&buf[head_end..head_end + len]).to_string(),
            )
        });
        (root, task)
    }

    #[tokio::test]
    async fn the_ticket_is_posted_once_to_the_redeem_endpoint() {
        let (root, server) = fake_spaces(200, launch("open").to_string()).await;
        let body = json!({ "ticket": "t1", "public_key": "ssh-ed25519 AAAA me", "device": "Mac" });
        let v = redeem(&reqwest::Client::new(), &root, &body).await.unwrap();
        assert_eq!(v, launch("open"));
        let (head, sent) = server.await.unwrap();
        assert!(head.starts_with("POST /api/space/v1/termhut/redeem "), "{head}");
        assert_eq!(serde_json::from_str::<Value>(&sent).unwrap(), body);
    }

    // --- The folder ---

    #[test]
    fn the_picker_starts_at_the_last_folder_then_the_owners_then_home() {
        let home = Path::new("/h");
        let have = |dirs: &'static [&'static str]| move |p: &Path| dirs.iter().any(|d| Path::new(d) == p);
        let last = Some(Path::new("/w/repos"));
        assert_eq!(start_folder(last, home, "HutsonLabs", have(&["/w/repos", "/h/code/HutsonLabs"])), Path::new("/w/repos"));
        assert_eq!(start_folder(last, home, "HutsonLabs", have(&["/h/code/HutsonLabs"])), Path::new("/h/code/HutsonLabs"));
        assert_eq!(start_folder(None, home, "HutsonLabs", have(&["/h/code"])), Path::new("/h/code"));
        assert_eq!(start_folder(None, home, "HutsonLabs", have(&[])), home);
        // An owner that isn't one folder name never builds a path.
        assert_eq!(start_folder(None, home, "../x", have(&["/h/x"])), home);
    }

    #[test]
    fn origin_matches_either_url_however_it_is_spelled() {
        let urls = ["https://s.example/HutsonLabs/spaces.git", "ssh://git@s.example:2222/HutsonLabs/spaces.git"];
        for same in [
            "https://s.example/HutsonLabs/spaces.git",
            "https://s.example/HutsonLabs/spaces",
            "https://S.Example/HutsonLabs/spaces/",
            "ssh://git@s.example:2222/HutsonLabs/spaces",
        ] {
            assert!(same_repo(same, &urls), "{same}");
        }
        for other in ["https://s.example/HutsonLabs/other.git", "https://github.com/HutsonLabs/spaces.git", ""] {
            assert!(!same_repo(other, &urls), "{other}");
        }
    }

    #[test]
    fn the_repository_goes_in_the_chosen_folder_unless_that_is_it() {
        let urls = ["https://s.example/o/r.git"];
        let chosen = Path::new("/code/o");
        assert_eq!(clone_target(chosen, "r", None, &urls), Path::new("/code/o/r"));
        assert_eq!(clone_target(chosen, "r", Some("https://s.example/o/other.git"), &urls), Path::new("/code/o/r"));
        assert_eq!(clone_target(Path::new("/code/o/r"), "r", Some("https://s.example/o/r"), &urls), Path::new("/code/o/r"));
    }

    #[test]
    fn ssh_is_used_only_with_a_key_sent_and_ssh_on() {
        let v = launch("open");
        assert_eq!(clone_url(&v["repo"], true), Some("ssh://git@s.example:2222/HutsonLabs/spaces.git"));
        assert_eq!(clone_url(&v["repo"], false), Some("https://s.example/HutsonLabs/spaces.git"));
        let mut off = v["repo"].clone();
        off["ssh_url"] = Value::Null;
        assert_eq!(clone_url(&off, true), Some("https://s.example/HutsonLabs/spaces.git"));
    }

    #[test]
    fn each_launch_is_its_git_steps() {
        let steps = |l: Value, cur: Option<&str>, exists: bool| -> Vec<String> {
            launch_steps(&l, cur, exists).into_iter().map(|s| s.join(" ")).collect()
        };
        assert_eq!(steps(launch("open")["launch"].clone(), None, false), ["fetch origin", "checkout main --"]);
        let mut no_ref = launch("edit_file")["launch"].clone();
        no_ref["ref"] = Value::Null;
        assert!(steps(no_ref, None, false).is_empty());
        let pr = json!({ "action": "checkout_pr", "ref": "main", "fetch": "refs/pull/7/head", "branch": "pr-7" });
        assert_eq!(steps(pr.clone(), Some("main"), false), ["fetch origin refs/pull/7/head:pr-7", "checkout pr-7 --"]);
        assert_eq!(steps(pr, Some("pr-7"), true), ["fetch origin refs/pull/7/head", "merge --ff-only FETCH_HEAD"]);
        let issue = json!({ "action": "work_on_issue", "ref": "main", "fetch": null, "branch": "issue-12" });
        assert_eq!(steps(issue.clone(), Some("main"), false), ["fetch origin", "checkout -b issue-12 origin/main --"]);
        assert_eq!(steps(issue, Some("main"), true), ["checkout issue-12 --"]);
    }

    // --- Clone and launch, for real against a local repository ---

    fn run(dir: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .args(args)
            .current_dir(dir)
            .env("GIT_AUTHOR_NAME", "t")
            .env("GIT_AUTHOR_EMAIL", "t@t")
            .env("GIT_COMMITTER_NAME", "t")
            .env("GIT_COMMITTER_EMAIL", "t@t")
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    /// An origin repository `<root>/src/o/r.git`-like folder with `main`, a
    /// `feature` branch and a pull request head; answers its URL.
    fn origin(root: &Path) -> String {
        let src = root.join("origin").join("r");
        std::fs::create_dir_all(&src).unwrap();
        run(&src, &["init", "-q", "-b", "main"]);
        std::fs::write(src.join("README"), "one\n").unwrap();
        run(&src, &["add", "."]);
        run(&src, &["commit", "-q", "-m", "one"]);
        run(&src, &["checkout", "-q", "-b", "feature"]);
        std::fs::write(src.join("FEATURE"), "f\n").unwrap();
        run(&src, &["add", "."]);
        run(&src, &["commit", "-q", "-m", "feature"]);
        run(&src, &["update-ref", "refs/pull/7/head", "HEAD"]);
        run(&src, &["checkout", "-q", "main"]);
        src.to_string_lossy().into_owned()
    }

    fn resp(url: &str, launch: Value) -> Value {
        json!({
            "user": { "login": "homelab", "full_name": "Homelab", "email": "h@s.example" },
            "repo": { "owner": "o", "name": "r", "full_name": "o/r", "clone_url": url, "ssh_url": null },
            "launch": launch,
        })
    }

    fn head(dir: &Path) -> String {
        run(dir, &["rev-parse", "--abbrev-ref", "HEAD"])
    }

    #[test]
    fn a_clone_lands_in_the_chosen_folder_and_takes_the_launch() {
        let root = tmp("clone");
        let url = origin(&root);
        let code = root.join("code");
        std::fs::create_dir_all(&code).unwrap();
        let open = json!({ "action": "open", "ref": "feature", "path": null, "line": null, "fetch": null, "branch": null });
        let v = clone_and_launch(&code, &resp(&url, open.clone()), false).unwrap();
        let r = code.join("r");
        assert_eq!(v, json!({ "root": r.to_string_lossy(), "dirty": false }));
        assert_eq!(run(&r, &["remote", "get-url", "origin"]), url);
        assert_eq!(head(&r), "feature");
        // Choosing the checkout itself opens it, not a clone inside it.
        let v = clone_and_launch(&r, &resp(&url, open), false).unwrap();
        assert_eq!(v["root"], json!(r.to_string_lossy()));
        assert!(!r.join("r").exists());
        // A pull request, then an issue branch off main.
        let pr = json!({ "action": "checkout_pr", "ref": "main", "fetch": "refs/pull/7/head", "branch": "pr-7" });
        clone_and_launch(&code, &resp(&url, pr.clone()), false).unwrap();
        assert_eq!(head(&r), "pr-7");
        clone_and_launch(&code, &resp(&url, pr), false).unwrap();
        assert_eq!(head(&r), "pr-7", "again, on the branch: brought up to date");
        let issue = json!({ "action": "work_on_issue", "ref": "main", "fetch": null, "branch": "issue-3" });
        clone_and_launch(&code, &resp(&url, issue.clone()), false).unwrap();
        assert_eq!(head(&r), "issue-3");
        assert!(!r.join("FEATURE").exists(), "branched from main");
        run(&r, &["checkout", "-q", "main"]);
        clone_and_launch(&code, &resp(&url, issue), false).unwrap();
        assert_eq!(head(&r), "issue-3", "an existing branch is checked out");
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn a_dirty_tree_is_left_alone_and_another_repository_is_refused() {
        let root = tmp("dirty");
        let url = origin(&root);
        let code = root.join("code");
        std::fs::create_dir_all(&code).unwrap();
        let open = |r: &str| json!({ "action": "open", "ref": r, "path": null, "line": null, "fetch": null, "branch": null });
        clone_and_launch(&code, &resp(&url, open("main")), false).unwrap();
        let r = code.join("r");
        std::fs::write(r.join("README"), "edited\n").unwrap();
        let v = clone_and_launch(&code, &resp(&url, open("feature")), false).unwrap();
        assert_eq!(v["dirty"], json!(true));
        assert_eq!(head(&r), "main");
        assert_eq!(std::fs::read_to_string(r.join("README")).unwrap(), "edited\n");
        // A checkout of something else where this one would go.
        let other = code.join("elsewhere");
        std::fs::create_dir_all(other.join("r")).unwrap();
        run(&other.join("r"), &["init", "-q"]);
        run(&other.join("r"), &["remote", "add", "origin", "https://s.example/x/r.git"]);
        let e = clone_and_launch(&other, &resp(&url, open("main")), false).unwrap_err();
        assert!(e.ends_with("is a checkout of another repository"), "{e}");
        let _ = std::fs::remove_dir_all(root);
    }

    // --- Onto a server ---

    #[test]
    fn a_folder_typed_for_the_server_is_one_shell_word_under_its_home() {
        assert_eq!(remote_dir_word("~").unwrap(), "\"$HOME\"");
        assert_eq!(remote_dir_word(" ~/code ").unwrap(), "\"$HOME\"/'code'");
        assert_eq!(remote_dir_word("code/o").unwrap(), "\"$HOME\"/'code/o'");
        assert_eq!(remote_dir_word("/srv/git").unwrap(), "'/srv/git'");
        // Quotes, `$`, backticks and `;` stay inside the word.
        assert_eq!(remote_dir_word("/x/it's $(rm -rf ~);`id`").unwrap(), "'/x/it'\\''s $(rm -rf ~);`id`'");
        for bad in ["", "  ", "~root/x", "/a\nb", "/a\0b"] {
            assert!(remote_dir_word(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn every_git_argument_reaches_the_server_quoted() {
        let cmd = remote_git(Path::new("/h/co de"), &["clone", "-q", "--", "https://s.example/o/r.git", "/h/co de/r"]);
        assert!(cmd.starts_with(REMOTE_PATH), "{cmd}");
        assert!(cmd.ends_with(
            "cd -- '/h/co de' && GIT_SSH_COMMAND='ssh -o StrictHostKeyChecking=accept-new' GIT_TERMINAL_PROMPT=0 \
             git 'clone' '-q' '--' 'https://s.example/o/r.git' '/h/co de/r'"
        ), "{cmd}");
        assert!(remote_git(Path::new("/h"), &["checkout", "a'b"]).ends_with("git 'checkout' 'a'\\''b'"));
    }

    #[test]
    fn the_servers_key_answer_is_read_by_line() {
        let out = "motd\nkey\tssh-ed25519 AAAA dev@box\ndevice\tbuild-box\n";
        assert_eq!(read_server_key(out, "box").unwrap(), ("ssh-ed25519 AAAA dev@box".into(), "build-box".into()));
        // No name printed: the one the server is saved under.
        assert_eq!(read_server_key("key\tssh-ed25519 AAAA\n", "box").unwrap().1, "box");
        assert!(read_server_key("key\t\ndevice\tbox\n", "box").is_err());
        assert!(read_server_key("key\tnot a key\n", "box").is_err());
    }

    /// A "server" that is `sh -c` on this machine with `home` as its $HOME:
    /// the commands the app sends over SSH, run for real.
    fn sh_server(home: &Path) -> Remote<impl Fn(&str) -> Ran> {
        let home = home.to_path_buf();
        Remote {
            run: move |cmd: &str| {
                let out = Command::new("sh")
                    .arg("-c")
                    .arg(cmd)
                    .env("HOME", &home)
                    .env("GIT_AUTHOR_NAME", "t")
                    .env("GIT_AUTHOR_EMAIL", "t@t")
                    .env("GIT_COMMITTER_NAME", "t")
                    .env("GIT_COMMITTER_EMAIL", "t@t")
                    .output()
                    .map_err(|e| e.to_string())?;
                Ok((
                    String::from_utf8_lossy(&out.stdout).into_owned(),
                    String::from_utf8_lossy(&out.stderr).into_owned(),
                    out.status.code().unwrap_or(-1),
                ))
            },
        }
    }

    #[test]
    fn the_server_makes_its_key_once_and_names_itself() {
        let home = tmp("srvkey");
        let server = sh_server(&home);
        let script = format!("{REMOTE_PATH}{SERVER_KEY_SCRIPT}");
        let (out, err, code) = (server.run)(&script).unwrap();
        assert_eq!(code, 0, "{err}");
        let (key, device) = read_server_key(&out, "box").unwrap();
        assert!(key.starts_with("ssh-ed25519 "), "{key}");
        assert!(!device.is_empty());
        assert!(home.join(".ssh/id_ed25519").exists());
        // Again: the same key, not a new one.
        let (again, _, _) = (server.run)(&script).unwrap();
        assert_eq!(read_server_key(&again, "box").unwrap().0, key);
        // A private key without its .pub has its public half derived.
        std::fs::remove_file(home.join(".ssh/id_ed25519.pub")).unwrap();
        let (derived, _, _) = (server.run)(&script).unwrap();
        assert!(read_server_key(&derived, "box").unwrap().0.starts_with("ssh-ed25519 "));
        let _ = std::fs::remove_dir_all(home);
    }

    #[test]
    fn a_clone_onto_a_server_lands_where_the_sheet_said_and_takes_the_launch() {
        let root = tmp("srvclone");
        let url = origin(&root);
        let home = root.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let server = sh_server(&home);
        // A folder that doesn't exist yet, with a space and a quote in it.
        let chosen = server.prepare("~/co de's").unwrap();
        assert_eq!(chosen, home.join("co de's"));
        assert!(chosen.is_dir());
        let open = json!({ "action": "open", "ref": "feature", "path": null, "line": null, "fetch": null, "branch": null });
        let v = clone_and_launch_on(&server, &chosen, &resp(&url, open.clone()), false).unwrap();
        let r = chosen.join("r");
        assert_eq!(v, json!({ "root": r.to_string_lossy(), "dirty": false }));
        assert_eq!(head(&r), "feature");
        // The checkout already there is opened, not cloned again; choosing it
        // itself opens it too (clone_target, as on this computer).
        clone_and_launch_on(&server, &chosen, &resp(&url, open.clone()), false).unwrap();
        let v = clone_and_launch_on(&server, &server.prepare(&r.to_string_lossy()).unwrap(), &resp(&url, open), false).unwrap();
        assert_eq!(v["root"], json!(r.to_string_lossy()));
        assert!(!r.join("r").exists());
        let pr = json!({ "action": "checkout_pr", "ref": "main", "fetch": "refs/pull/7/head", "branch": "pr-7" });
        clone_and_launch_on(&server, &chosen, &resp(&url, pr), false).unwrap();
        assert_eq!(head(&r), "pr-7");
        // A dirty tree is left as it is.
        std::fs::write(r.join("README"), "edited\n").unwrap();
        let issue = json!({ "action": "work_on_issue", "ref": "main", "fetch": null, "branch": "issue-3" });
        let v = clone_and_launch_on(&server, &chosen, &resp(&url, issue), false).unwrap();
        assert_eq!(v["dirty"], json!(true));
        assert_eq!(head(&r), "pr-7");
        // Someone else's checkout where this one would go is refused.
        let other = server.prepare("~/elsewhere").unwrap();
        std::fs::create_dir_all(other.join("r")).unwrap();
        run(&other.join("r"), &["init", "-q"]);
        run(&other.join("r"), &["remote", "add", "origin", "https://s.example/x/r.git"]);
        let open = json!({ "action": "open", "ref": "main", "path": null, "line": null, "fetch": null, "branch": null });
        let e = clone_and_launch_on(&server, &other, &resp(&url, open), false).unwrap_err();
        assert!(e.ends_with("is a checkout of another repository"), "{e}");
        let _ = std::fs::remove_dir_all(root);
    }
}
