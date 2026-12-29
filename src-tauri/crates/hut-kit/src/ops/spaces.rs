//! `kit spaces`: the Spaces (Forgejo) API for this checkout's repo.
//!
//! Python: kit/bin/spaces.py:main. Output, JSON and exit codes are the
//! Python's. `issue verify` (kit land's check, land.py) and arguments argparse
//! would reject or explain (`-h` in a subcommand, abbreviated options, bad
//! values) fall through to the Python, which prints argparse's own messages.

use std::cell::RefCell;
use std::time::{Duration, Instant};

use crate::Outcome;
use crate::core::forge::{self, Forge, Kind};
use crate::core::http::{self, base64, quote, Resp, urlencode};
use crate::core::pyjson::{dumps_indent, loads_bytes, Py};
use crate::core::sys::{eprintln as err, println as out, take};
use crate::core::time::now;
use crate::help::ArgError;

const HELP: &str = include_str!("help/spaces.txt");

const MANIFEST_TYPES: &str = "application/vnd.oci.image.index.v1+json, \
application/vnd.docker.distribution.manifest.list.v2+json, \
application/vnd.oci.image.manifest.v1+json, \
application/vnd.docker.distribution.manifest.v2+json";

/// Why a command failed. Every kind ends the command with `kit spaces: MSG`
/// and exit 1; release-check retries `Api` and `Conn` until its deadline.
#[derive(Debug, Clone)]
pub enum E {
    /// An HTTP status the call didn't accept (ApiError).
    Api { status: u16, msg: String },
    /// No response at all (ConnectionError).
    Conn(String),
    /// Anything else (RuntimeError, die()).
    Other(String),
}

impl std::fmt::Display for E {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            E::Api { msg, .. } | E::Conn(msg) | E::Other(msg) => f.write_str(msg),
        }
    }
}

pub type R<T> = Result<T, E>;

/// (digest, content-type, body) of a registry manifest.
type Manifest = (Option<String>, Option<String>, Vec<u8>);

fn api_error(method: &str, url: &str, status: u16, body: &[u8]) -> E {
    let mut t = String::from_utf8_lossy(body).trim().to_string();
    if let Ok(j) = crate::core::pyjson::loads(&t) {
        let m = j.at("message");
        if m.truthy() {
            t = m.py_str();
        }
    }
    E::Api {
        status,
        msg: format!("{method} {url}: HTTP {status} {}", take(&t, 300)),
    }
}

fn parse(body: &[u8]) -> R<Option<Py>> {
    if body.iter().all(u8::is_ascii_whitespace) {
        return Ok(None);
    }
    loads_bytes(body).map(Some).map_err(E::Other)
}

/// Python's `repr(str)`.
pub fn py_repr(s: &str) -> String {
    let q = if s.contains('\'') && !s.contains('"') {
        '"'
    } else {
        '\''
    };
    let mut o = String::new();
    o.push(q);
    for c in s.chars() {
        match c {
            '\\' => o.push_str("\\\\"),
            '\n' => o.push_str("\\n"),
            '\r' => o.push_str("\\r"),
            '\t' => o.push_str("\\t"),
            c if c == q => {
                o.push('\\');
                o.push(c)
            }
            c if (c as u32) < 0x20 || c as u32 == 0x7f => {
                o.push_str(&format!("\\x{:02x}", c as u32))
            }
            c => o.push(c),
        }
    }
    o.push(q);
    o
}

// ---------- the client ----------

pub struct Spaces {
    pub base: String,
    pub repo: String,
    kind: Kind,
    tok: String,
    user: RefCell<Option<String>>,
    packages: RefCell<Option<Vec<String>>>,
}

impl Spaces {
    pub fn new(base: &str, repo: &str, tok: String) -> Spaces {
        Spaces {
            base: base.trim_end_matches('/').to_string(),
            repo: repo.to_string(),
            kind: Kind::Forgejo,
            tok,
            user: RefCell::new(None),
            packages: RefCell::new(None),
        }
    }

    /// The same client for a forge of `kind`.
    pub fn speaking(mut self, kind: Kind) -> Spaces {
        self.kind = kind;
        self
    }

    pub fn is_github(&self) -> bool {
        self.kind == Kind::Github
    }

    /// Err naming `what` on a forge that hasn't got it.
    fn needs_forgejo(&self, what: &str) -> R<()> {
        if self.kind == Kind::Forgejo {
            return Ok(());
        }
        Err(E::Other(format!("{what} is for Forgejo forges; {} is on {}", self.repo, self.kind.name())))
    }

    /// What names a label in an issue's `labels`: its id, on GitHub its name.
    pub fn label_ref(&self, label: &Py) -> Py {
        label.at(if self.is_github() { "name" } else { "id" }).clone()
    }

    /// urlparse(base).netloc.
    pub fn host(&self) -> String {
        let rest = self
            .base
            .split_once("://")
            .map_or(self.base.as_str(), |(_, r)| r);
        rest.split(['/', '?', '#']).next().unwrap_or("").to_string()
    }

    pub fn url(&self, path: &str) -> String {
        if path.starts_with("http://") || path.starts_with("https://") {
            return path.to_string();
        }
        let p = path.strip_prefix("/api/v1").unwrap_or(path).trim_start_matches('/');
        if self.is_github() {
            // The same paths as Forgejo's but for the page size's name.
            let p = p.replace("?limit=", "?per_page=").replace("&limit=", "&per_page=");
            return format!("{}/{p}", self.base);
        }
        format!("{}/api/v1/{p}", self.base)
    }

    /// (status, headers, body); Err(Api) unless the status is in `ok` (None: any).
    pub fn raw(
        &self,
        method: &str,
        path: &str,
        data: Option<Vec<u8>>,
        ok: Option<&[u16]>,
    ) -> R<Resp> {
        let url = self.url(path);
        let mut headers = vec![("Accept", "application/json".to_string())];
        // The token is this forge's: an absolute URL elsewhere is asked without it.
        if url.strip_prefix(&self.base).is_some_and(|r| r.is_empty() || r.starts_with(['/', '?'])) {
            headers.push(("Authorization", format!("token {}", self.tok)));
        }
        if data.is_some() {
            headers.push(("Content-Type", "application/json".to_string()));
        }
        let r = http::request(method, &url, &headers, data.as_deref(), 60).map_err(E::Conn)?;
        if let Some(ok) = ok {
            if !ok.contains(&r.status) {
                return Err(api_error(
                    method,
                    &url.replace(&self.base, ""),
                    r.status,
                    &r.body,
                ));
            }
        }
        Ok(r)
    }

    pub fn call(&self, method: &str, path: &str, data: Option<&Py>) -> R<Py> {
        let body = data.map(|d| dumps_indent(d, None, true).into_bytes());
        let r = self.raw(method, path, body, Some(&[200, 201, 202, 204]))?;
        Ok(parse(&r.body)?.unwrap_or(Py::Null))
    }

    pub fn get(&self, path: &str, missing_ok: bool) -> R<Option<Py>> {
        let r = self.raw("GET", path, None, None)?;
        if r.status == 404 && missing_ok {
            return Ok(None);
        }
        if r.status != 200 {
            return Err(api_error("GET", path, r.status, &r.body));
        }
        parse(&r.body)
    }

    /// Every item of a list endpoint, page by page.
    pub fn paged(&self, path: &str, cap: usize) -> R<Vec<Py>> {
        let limit = 50;
        let sep = if path.contains('?') { "&" } else { "?" };
        let mut items = Vec::new();
        let mut page = 1;
        while items.len() < cap {
            let got = self.get(&format!("{path}{sep}limit={limit}&page={page}"), false)?;
            let batch: Vec<Py> = match got {
                Some(Py::List(v)) => v,
                Some(Py::Obj(kv)) => kv
                    .into_iter()
                    .find_map(|(_, v)| if let Py::List(a) = v { Some(a) } else { None })
                    .unwrap_or_default(),
                _ => Vec::new(),
            };
            let n = batch.len();
            // GitHub lists pull requests among issues.
            items.extend(batch.into_iter().filter(|i| !(self.is_github() && i.at("pull_request").truthy())));
            if n < limit {
                break;
            }
            page += 1;
        }
        Ok(items)
    }

    pub fn r(&self, path: &str) -> String {
        format!("/repos/{}{}", self.repo, path)
    }

    fn user(&self) -> R<String> {
        if let Some(u) = self.user.borrow().as_ref() {
            return Ok(u.clone());
        }
        let u = self
            .get("/user", false)?
            .unwrap_or(Py::Null)
            .at("login")
            .py_str();
        *self.user.borrow_mut() = Some(u.clone());
        Ok(u)
    }

    pub fn milestone_id(&self, m: &str) -> R<i64> {
        if !m.is_empty() && m.bytes().all(|c| c.is_ascii_digit()) {
            if let Ok(n) = m.parse() {
                return Ok(n);
            }
        }
        let id = if self.is_github() { "number" } else { "id" };
        let found = self.paged(&self.r("/milestones?state=all"), 2000)?;
        for ms in &found {
            if ms.at("title").as_str() == Some(m) {
                return Ok(ms.at(id).int().unwrap_or(0));
            }
        }
        let short: Vec<i64> = found
            .iter()
            .filter(|ms| ms.at("title").py_str().split_whitespace().next() == Some(m))
            .map(|ms| ms.at(id).int().unwrap_or(0))
            .collect();
        if short.len() == 1 {
            return Ok(short[0]);
        }
        Err(E::Other(format!(
            "no milestone {} in {}{}",
            py_repr(m),
            self.repo,
            if short.is_empty() { "" } else { " (ambiguous)" }
        )))
    }

    pub fn label_ids(&self, names: &[String]) -> R<Vec<Py>> {
        if names.is_empty() {
            return Ok(Vec::new());
        }
        let mut have: Vec<(String, Py)> = Vec::new();
        for l in self.paged(&self.r("/labels"), 2000)? {
            let n = l.at("name").py_str();
            have.retain(|(k, _)| *k != n);
            have.push((n, self.label_ref(&l)));
        }
        let owner = self.repo.split('/').next().unwrap_or("");
        match self.paged(&format!("/orgs/{owner}/labels"), 2000) {
            Ok(org) => {
                for l in org {
                    let n = l.at("name").py_str();
                    if !have.iter().any(|(k, _)| *k == n) {
                        have.push((n, self.label_ref(&l)));
                    }
                }
            }
            Err(E::Api { .. }) => {} // a user, not an org
            Err(e) => return Err(e),
        }
        let missing: Vec<&String> = names
            .iter()
            .filter(|n| !have.iter().any(|(k, _)| k == *n))
            .collect();
        if !missing.is_empty() {
            let mut known: Vec<&String> = have.iter().map(|(k, _)| k).collect();
            known.sort();
            let known = known
                .iter()
                .map(|s| s.as_str())
                .collect::<Vec<_>>()
                .join(", ");
            return Err(E::Other(format!(
                "no label {} in {} (have: {})",
                missing
                    .iter()
                    .map(|m| py_repr(m))
                    .collect::<Vec<_>>()
                    .join(", "),
                self.repo,
                if known.is_empty() {
                    "none".into()
                } else {
                    known
                }
            )));
        }
        Ok(names
            .iter()
            .map(|n| have.iter().find(|(k, _)| k == n).unwrap().1.clone())
            .collect())
    }

    /// Recent Actions runs, newest first, in one shape.
    pub fn runs(&self, limit: usize) -> R<Vec<Py>> {
        let or = |a: &Py, b: &Py| if a.truthy() { a.clone() } else { b.clone() };
        match self.get(&self.r(&format!("/actions/runs?limit={limit}")), false) {
            Ok(data) => {
                let data = data.unwrap_or(Py::Null);
                let mut out = Vec::new();
                for r in data.at("workflow_runs").arr() {
                    let g = |k: &str| r.at(k).clone();
                    let s = |a: &str, b: &str| or(r.at(a), &or(r.at(b), &Py::from("")));
                    out.push(
                        Py::obj()
                            .with("id", g("id"))
                            .with("number", or(r.at("index_in_repo"), r.at("run_number")))
                            .with(
                                "workflow",
                                or(r.at("workflow_id"), &or(r.at("path"), r.at("name"))),
                            )
                            .with("ref", s("prettyref", "head_branch"))
                            .with("event", s("trigger_event", "event"))
                            .with("status", s("conclusion", "status"))
                            .with("title", s("title", "display_title"))
                            .with("created", or(r.at("created"), r.at("created_at")))
                            .with("started", or(r.at("started"), r.at("run_started_at")))
                            .with("stopped", or(r.at("stopped"), r.at("completed_at")))
                            .with("url", or(r.at("html_url"), r.at("url"))),
                    );
                }
                out.truncate(limit);
                return Ok(out);
            }
            Err(E::Api { status: 404, .. }) => {}
            Err(e) => return Err(e),
        }
        // Older Forgejo/Gitea: only per-job "tasks"; fold the jobs of one run together.
        let data = self
            .get(
                &self.r(&format!("/actions/tasks?limit={}", (limit * 4).min(50))),
                false,
            )?
            .unwrap_or(Py::Null);
        let mut by_run: Vec<(Py, Py, Vec<String>)> = Vec::new();
        for t in data.at("workflow_runs").arr() {
            let key = or(t.at("url"), t.at("run_number"));
            let i = match by_run.iter().position(|(k, _, _)| *k == key) {
                Some(i) => i,
                None => {
                    let s = |k: &str| or(t.at(k), &Py::from(""));
                    let r = Py::obj()
                        .with("id", t.at("run_number").clone())
                        .with("number", t.at("run_number").clone())
                        .with("workflow", t.at("workflow_id").clone())
                        .with("ref", s("head_branch"))
                        .with("event", s("event"))
                        .with("title", s("display_title"))
                        .with("created", t.at("created_at").clone())
                        .with("started", t.at("run_started_at").clone())
                        .with("stopped", t.at("updated_at").clone())
                        .with("url", t.at("url").clone());
                    by_run.push((key, r, Vec::new()));
                    by_run.len() - 1
                }
            };
            by_run[i]
                .2
                .push(or(t.at("status"), &Py::from("")).py_str());
        }
        let mut out = Vec::new();
        for (_, mut r, st) in by_run {
            let status = ["failure", "cancelled"]
                .iter()
                .find(|s| st.iter().any(|x| x == *s))
                .map(|s| s.to_string())
                .unwrap_or_else(|| {
                    if st.iter().all(|s| s == "success") {
                        "success".into()
                    } else {
                        st.iter()
                            .find(|s| *s != "success")
                            .cloned()
                            .unwrap_or_default()
                    }
                });
            r.set("status", status);
            out.push(r);
        }
        out.truncate(limit);
        Ok(out)
    }

    pub fn release(&self, version: &str, tag: Option<&str>) -> R<Option<Py>> {
        for t in tags_for(version, tag) {
            if let Some(rel) =
                self.get(&self.r(&format!("/releases/tags/{}", quote(&t, "/"))), true)?
            {
                if rel.truthy() {
                    return Ok(Some(rel));
                }
            }
        }
        Ok(None)
    }

    /// Names of the container packages linked to this repo.
    pub fn packages(&self) -> R<Vec<String>> {
        if let Some(p) = self.packages.borrow().as_ref() {
            return Ok(p.clone());
        }
        let p = self.find_packages()?;
        *self.packages.borrow_mut() = Some(p.clone());
        Ok(p)
    }

    fn find_packages(&self) -> R<Vec<String>> {
        let (owner, name) = self.repo.split_once('/').unwrap_or((&self.repo, ""));
        let items = match self.paged(
            &format!(
                "/packages/{owner}?type=container&q={}",
                quote(&name.to_lowercase(), "/")
            ),
            200,
        ) {
            Ok(i) => i,
            Err(E::Api { .. }) => return Ok(Vec::new()),
            Err(e) => return Err(e),
        };
        let mut found: Vec<String> = Vec::new();
        for p in items {
            let linked = p
                .at("repository")
                .at("full_name")
                .as_str()
                .unwrap_or("")
                .to_lowercase();
            let n = p.at("name").py_str();
            if linked == self.repo.to_lowercase() && !found.contains(&n) {
                found.push(n);
            }
        }
        Ok(found)
    }

    pub fn image(&self, package: &str) -> String {
        format!(
            "{}/{}",
            self.repo.split('/').next().unwrap_or("").to_lowercase(),
            package.to_lowercase()
        )
    }

    fn registry_token(&self, image: &str, scope: &str) -> R<String> {
        let r = http::request("GET", &format!("{}/v2/", self.base), &[], None, 60).map_err(E::Conn)?;
        let auth = r.header("www-authenticate").unwrap_or("");
        let grab = |k: &str| {
            regex::Regex::new(&format!(r#"{k}="([^"]+)""#))
                .unwrap()
                .captures(auth)
                .map(|c| c[1].to_string())
        };
        let realm = grab("realm").unwrap_or_else(|| format!("{}/v2/token", self.base));
        let service = grab("service").unwrap_or_else(|| "container_registry".into());
        let basic = base64(format!("{}:{}", self.user()?, self.tok).as_bytes());
        let q = urlencode(&[
            ("service", &service),
            ("scope", &format!("repository:{image}:{scope}")),
        ]);
        let r = http::request(
            "GET",
            &format!("{realm}?{q}"),
            &[("Authorization", format!("Basic {basic}"))],
            None,
            60,
        )
        .map_err(E::Conn)?;
        if r.status != 200 {
            return Err(api_error("GET", "/v2/token", r.status, &r.body));
        }
        let data = parse(&r.body)?.unwrap_or(Py::Null);
        let t = data.at("token");
        Ok(if t.truthy() {
            t.py_str()
        } else {
            data.at("access_token").py_str()
        })
    }

    /// (digest, content-type, body) of image:tag; None if there's no such tag.
    fn manifest(&self, image: &str, tag: &str, rt: &str, method: &str) -> R<Option<Manifest>> {
        let r = http::request(
            method,
            &format!("{}/v2/{image}/manifests/{tag}", self.base),
            &[
                ("Authorization", format!("Bearer {rt}")),
                ("Accept", MANIFEST_TYPES.to_string()),
            ],
            None,
            60,
        )
        .map_err(E::Conn)?;
        if r.status == 404 {
            return Ok(None);
        }
        if r.status != 200 {
            return Err(api_error(
                method,
                &format!("/v2/{image}/manifests/{tag}"),
                r.status,
                &r.body,
            ));
        }
        Ok(Some((
            r.header("docker-content-digest").map(str::to_string),
            r.header("content-type").map(str::to_string),
            r.body,
        )))
    }

    /// (VERSION's digest, latest's digest).
    fn digests(&self, package: &str, version: &str) -> R<(Option<String>, Option<String>)> {
        let image = self.image(package);
        let rt = self.registry_token(&image, "pull")?;
        let mut want = None;
        for tag in image_tags(version) {
            want = self.manifest(&image, &tag, &rt, "HEAD")?.and_then(|m| m.0);
            if want.is_some() {
                break;
            }
        }
        let got = self
            .manifest(&image, "latest", &rt, "HEAD")?
            .and_then(|m| m.0);
        Ok((want, got))
    }

    fn retag_latest(&self, package: &str, version: &str) -> R<String> {
        let image = self.image(package);
        let rt = self.registry_token(&image, "pull,push")?;
        let mut found = None;
        for tag in image_tags(version) {
            if let Some((Some(d), ctype, body)) = self.manifest(&image, &tag, &rt, "GET")? {
                found = Some((d, ctype, body));
                break;
            }
        }
        let Some((digest, ctype, body)) = found else {
            return Err(E::Other(format!(
                "the registry has no {}/{image}:{version}",
                self.host()
            )));
        };
        let mut hs = vec![("Authorization", format!("Bearer {rt}"))];
        // Python sends Content-Type: None as the string "None"; a manifest always has one.
        hs.push(("Content-Type", ctype.unwrap_or_else(|| "None".into())));
        let r = http::request(
            "PUT",
            &format!("{}/v2/{image}/manifests/latest", self.base),
            &hs,
            Some(&body),
            60,
        )
        .map_err(E::Conn)?;
        if ![200, 201, 202].contains(&r.status) {
            return Err(api_error(
                "PUT",
                &format!("/v2/{image}/manifests/latest"),
                r.status,
                &r.body,
            ));
        }
        Ok(digest)
    }
}

pub fn bare(version: &str) -> &str {
    match version.strip_prefix('v') {
        Some(rest) if rest.starts_with(|c: char| c.is_ascii_digit()) => rest,
        _ => version,
    }
}

/// The git tags VERSION may be on: [TAG] if given, else vV, V.
pub fn tags_for(version: &str, tag: Option<&str>) -> Vec<String> {
    if let Some(t) = tag.filter(|t| !t.is_empty()) {
        return vec![t.to_string()];
    }
    let v = bare(version);
    vec![format!("v{v}"), v.to_string()]
}

/// The registry tags VERSION's image may have: V, then vV.
pub fn image_tags(version: &str) -> Vec<String> {
    let v = bare(version);
    vec![v.to_string(), format!("v{v}")]
}

pub use crate::core::forge::parse_remote;

fn origin() -> Option<String> {
    let o = std::process::Command::new("git")
        .args(["remote", "get-url", "origin"])
        .stdin(std::process::Stdio::null())
        .output()
        .ok()?;
    o.status
        .success()
        .then(|| String::from_utf8_lossy(&o.stdout).trim().to_string())
}

fn env_nonempty(k: &str) -> Option<String> {
    std::env::var(k).ok().filter(|v| !v.is_empty())
}

/// Spaces, HutsonLabs' Forgejo.
pub const HOST: &str = "repos.hutson.cloud";

/// The token for `forge`, and only for it: `$SPACES_TOKEN` is Spaces', every other is the
/// forge's own `kit secret`, or for GitHub without one `gh`'s login.
fn token(f: &Forge) -> R<String> {
    if f.name == "spaces" {
        if let Some(t) = env_nonempty("SPACES_TOKEN").map(|t| t.trim().to_string()).filter(|t| !t.is_empty()) {
            return Ok(t);
        }
    }
    let Some(name) = &f.secret else {
        let r = crate::core::run::Cmd::new("gh").args(["auth", "token", "--hostname", f.host.as_str()]).output();
        let t = r.stdout.trim();
        return if r.ok() && !t.is_empty() {
            Ok(t.to_string())
        } else {
            Err(E::Other(format!("no login for {}: `gh auth login --hostname {}`", f.host, f.host)))
        };
    };
    crate::core::kit::secret_get(name).map_err(|e| {
        E::Other(format!(
            "{e}: store the token with `kit secret set {name} < FILE` (or kit secret import)"
        ))
    })
}

/// The client for the cwd's checkout (`client(a)`): --repo/--host, else
/// $SPACES_REPO/$SPACES_HOST, else origin; the host defaults to repos.hutson.cloud. The host has to
/// be a forge kit knows (core/forge.rs), which says what API it speaks and which token is its own;
/// one on this machine (a test's, a tunnel) stands for Spaces.
pub fn client(repo: Option<&str>, host: Option<&str>) -> R<Spaces> {
    let (rhost, rrepo) = origin().map(|o| parse_remote(&o)).unwrap_or((None, None));
    let repo = repo
        .filter(|r| !r.is_empty())
        .map(str::to_string)
        .or_else(|| env_nonempty("SPACES_REPO"))
        .or(rrepo);
    let host = host
        .filter(|h| !h.is_empty())
        .map(str::to_string)
        .or_else(|| env_nonempty("SPACES_HOST"))
        .or(rhost);
    let Some(repo) = repo else {
        return Err(E::Other(
            "no repo: run inside a checkout whose origin is on a forge, or pass --repo OWNER/NAME"
                .into(),
        ));
    };
    let host = host.unwrap_or_else(|| HOST.into());
    let (scheme, rest) = host.split_once("://").unwrap_or(("https", host.as_str()));
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let local = forge::is_loopback(authority);
    let known = if local { forge::all().into_iter().find(|f| f.name == "spaces") } else { forge::at(authority) };
    let Some(f) = known else {
        return Err(E::Other(format!(
            "{authority} is no forge kit knows, so it gets no token: name it in ~/.config/devkit/forges.toml \
             ([forge.NAME] kind = \"forgejo\", host = \"{authority}\", secret = \"NAME\")"
        )));
    };
    if f.kind == Kind::Gitlab {
        return Err(E::Other(format!("{} is a GitLab: kit has no GitLab API yet (git, landing and `kit push` work)", f.host)));
    }
    if scheme != "https" && !local {
        return Err(E::Other(format!("{host}: a token goes over https only")));
    }
    let base = if local { format!("{scheme}://{authority}") } else { f.api() };
    Ok(Spaces::new(&base, &repo, token(&f)?).speaking(f.kind))
}

pub fn ago(ts: &Py) -> String {
    let Some(s) = ts.as_str().filter(|s| !s.is_empty() && !s.starts_with("0001")) else {
        return "-".into();
    };
    let Some((t, _)) = crate::core::time::iso(s) else {
        return "-".into();
    };
    let s = (now() - t).trunc() as i64;
    for (unit, n) in [("d", 86400), ("h", 3600), ("m", 60)] {
        if s >= n {
            return format!("{}{unit} ago", s / n);
        }
    }
    format!("{}s ago", s.max(0))
}

pub fn took(a: &Py, b: &Py) -> String {
    let (Some(a), Some(b)) = (a.as_str(), b.as_str()) else {
        return "-".into();
    };
    let (Some((x, _)), Some((y, _))) = (crate::core::time::iso(a), crate::core::time::iso(b)) else {
        return "-".into();
    };
    let s = (y - x).trunc() as i64;
    if s < 0 || a.starts_with("0001") || b.starts_with("0001") {
        return "-".into();
    }
    if s >= 60 {
        format!("{}m{:02}s", s / 60, s % 60)
    } else {
        format!("{s}s")
    }
}

fn dump(obj: &Py) {
    out(&dumps_indent(obj, Some(2), false));
}

fn issue_line(i: &Py) -> String {
    let labels: Vec<String> = i
        .at("labels")
        .arr()
        .iter()
        .map(|l| l.at("name").py_str())
        .collect();
    let labels = labels.join(",");
    let ms = i.at("milestone").at("title");
    let mut extra = String::new();
    if ms.truthy() {
        extra.push_str(&format!("  [{}]", ms.py_str()));
    }
    if !labels.is_empty() {
        extra.push_str(&format!("  ({labels})"));
    }
    format!(
        "#{:<5} {:<6} {}{extra}",
        i.at("number").py_str(),
        i.at("state").py_str(),
        i.at("title").py_str()
    )
}

/// `read_text(src)`: stdin for "-", else the file (universal newlines, as
/// Path.read_text); Err is die()'s message.
pub fn read_text(src: &str) -> Result<String, String> {
    if src == "-" {
        let mut s = String::new();
        let mut b = Vec::new();
        std::io::Read::read_to_end(&mut std::io::stdin(), &mut b).map_err(|e| e.to_string())?;
        s.push_str(&String::from_utf8_lossy(&b));
        return Ok(s);
    }
    match std::fs::read(src) {
        Ok(b) => Ok(String::from_utf8_lossy(&b)
            .replace("\r\n", "\n")
            .replace('\r', "\n")),
        Err(e) => {
            let n = e.raw_os_error().unwrap_or(0);
            let msg = e.to_string();
            let msg = msg.split(" (os error").next().unwrap_or(&msg).to_string();
            Err(format!("[Errno {n}] {msg}: {}", py_repr(src)))
        }
    }
}

// ---------- arguments ----------

/// The parsed command line (argparse's Namespace).
#[derive(Debug, Default, Clone)]
pub struct Args {
    pub cmd: String,
    pub action: String,
    pub repo: Option<String>,
    pub host: Option<String>,
    pub json: bool,
    pub milestone: Option<String>,
    pub state: String,
    pub label: Vec<String>,
    pub number: i64,
    pub title: String,
    pub body: Option<String>,
    pub comment: Option<String>,
    pub text: String,
    pub description: Option<String>,
    pub limit: i64,
    pub version: String,
    pub wait: i64,
    pub package: Option<String>,
    pub tag: Option<String>,
    pub demote_newer: bool,
    /// release-check: no run on the tag is expected (the release run built everything).
    pub no_tag_run: bool,
    pub method: String,
    pub path: String,
}

/// An option value argparse would take: not another option (a negative number is fine).
fn value_ok(v: &str) -> bool {
    !v.starts_with('-')
        || v == "-"
        || regex::Regex::new(r"^-\d+$|^-\d*\.\d+$")
            .unwrap()
            .is_match(v)
}

/// argparse, for the shapes spaces.py accepts; None for anything it would
/// reject or answer with help (the Python then prints its message).
pub fn parse_args(argv: &[String]) -> Option<Args> {
    let mut a = Args {
        state: "open".into(),
        limit: 15,
        wait: 2400,
        ..Default::default()
    };
    // (option, takes a value) for each subcommand, besides the common ones
    let mut i = 0;
    // the leading common options, then the subcommand (and, for issue/milestone, the action)
    let mut level_words: Vec<String> = Vec::new();
    let need_words = |w: &[String]| -> usize {
        match w.first().map(String::as_str) {
            Some("issue") | Some("milestone") => 2,
            _ => 1,
        }
    };
    let mut pos: Vec<String> = Vec::new();
    while i < argv.len() {
        let t = &argv[i];
        let in_sub = level_words.len() >= need_words(&level_words) && !level_words.is_empty();
        if t.starts_with('-') && t != "-" && !(in_sub && !t.starts_with("--") && value_ok(t)) {
            let (name, inline) = match t.split_once('=') {
                Some((n, v)) if n.starts_with("--") => (n.to_string(), Some(v.to_string())),
                _ => (t.clone(), None),
            };
            let takes = match name.as_str() {
                "--json" => false,
                "--repo" | "--host" => true,
                _ if !in_sub => return None,
                n => match (
                    level_words[0].as_str(),
                    level_words.get(1).map(String::as_str),
                    n,
                ) {
                    ("issues", _, "--milestone" | "--state" | "--label") => true,
                    ("issue", Some("create"), "--milestone" | "--label") => true,
                    ("issue", Some("close"), "--comment") => true,
                    ("milestone", Some("create"), "--description") => true,
                    ("runs", _, "--limit") => true,
                    ("release-check", _, "--wait" | "--package" | "--tag") => true,
                    ("latest", _, "--package" | "--tag") => true,
                    ("latest", _, "--demote-newer") => false,
                    ("release-check", _, "--no-tag-run") => false,
                    _ => return None,
                },
            };
            let val = if takes {
                match inline {
                    Some(v) => Some(v),
                    None => {
                        let v = argv.get(i + 1)?;
                        if !value_ok(v) {
                            return None;
                        }
                        i += 1;
                        Some(v.clone())
                    }
                }
            } else {
                if inline.is_some() {
                    return None;
                }
                None
            };
            match (name.as_str(), val) {
                ("--json", _) => a.json = true,
                ("--demote-newer", _) => a.demote_newer = true,
                ("--no-tag-run", _) => a.no_tag_run = true,
                ("--repo", v) => a.repo = v,
                ("--host", v) => a.host = v,
                ("--milestone", v) => a.milestone = v,
                ("--state", Some(v)) => {
                    if !["open", "closed", "all"].contains(&v.as_str()) {
                        return None;
                    }
                    a.state = v
                }
                ("--label", Some(v)) => a.label.push(v),
                ("--comment", v) => a.comment = v,
                ("--description", v) => a.description = v,
                ("--limit", Some(v)) => a.limit = crate::core::sys::py_int(&v)?,
                ("--wait", Some(v)) => a.wait = crate::core::sys::py_int(&v)?,
                ("--package", v) => a.package = v,
                ("--tag", v) => a.tag = v,
                _ => return None,
            }
        } else if !in_sub {
            level_words.push(t.clone());
            let ok = match level_words.len() {
                1 => [
                    "issues",
                    "issue",
                    "milestone",
                    "runs",
                    "release-check",
                    "latest",
                    "api",
                ]
                .contains(&t.as_str()),
                _ => match level_words[0].as_str() {
                    "issue" => {
                        ["show", "create", "close", "verify", "comment"].contains(&t.as_str())
                    }
                    _ => ["list", "create"].contains(&t.as_str()),
                },
            };
            if !ok {
                return None;
            }
        } else {
            pos.push(t.clone());
        }
        i += 1;
    }
    if level_words.is_empty() || level_words.len() < need_words(&level_words) {
        return None;
    }
    a.cmd = level_words[0].clone();
    a.action = level_words.get(1).cloned().unwrap_or_default();
    // positionals: (required, optional) names per subcommand
    let p = |n: usize| pos.get(n).cloned();
    let count = |req: usize, opt: usize| pos.len() >= req && pos.len() <= req + opt;
    match (a.cmd.as_str(), a.action.as_str()) {
        ("issues", _) | ("runs", _) | ("milestone", "list") => {
            if !count(0, 0) {
                return None;
            }
        }
        ("issue", "show" | "close" | "verify") => {
            if !count(1, 0) {
                return None;
            }
            a.number = crate::core::sys::py_int(&pos[0])?;
        }
        ("issue", "create") => {
            if !count(1, 1) {
                return None;
            }
            a.title = pos[0].clone();
            a.body = p(1);
        }
        ("issue", "comment") => {
            if !count(2, 0) {
                return None;
            }
            a.number = crate::core::sys::py_int(&pos[0])?;
            a.text = pos[1].clone();
        }
        ("milestone", "create") => {
            if !count(1, 0) {
                return None;
            }
            a.title = pos[0].clone();
        }
        ("release-check" | "latest", _) => {
            if !count(1, 0) {
                return None;
            }
            a.version = pos[0].clone();
        }
        ("api", _) => {
            if !count(2, 1) {
                return None;
            }
            a.method = pos[0].clone();
            a.path = pos[1].clone();
            a.body = p(2);
        }
        _ => return None,
    }
    Some(a)
}

// ---------- commands ----------

fn cmd_issues(s: &Spaces, a: &Args) -> R<i32> {
    let mut q = format!("?state={}&type=issues", a.state);
    if let Some(m) = a.milestone.as_deref().filter(|m| !m.is_empty()) {
        q += &format!("&{}={}", if s.is_github() { "milestone" } else { "milestones" }, s.milestone_id(m)?);
    }
    if let Some(l) = a.label.last().filter(|l| !l.is_empty()) {
        q += &format!("&labels={}", quote(l, "/"));
    }
    let mut items = s.paged(&s.r(&format!("/issues{q}")), 2000)?;
    if a.json {
        dump(&Py::List(items));
        return Ok(0);
    }
    items.sort_by_key(|i| i.at("number").int().unwrap_or(0));
    for i in &items {
        out(&issue_line(i));
    }
    if items.is_empty() {
        out(&format!("no {} issues in {}", a.state, s.repo));
    }
    Ok(0)
}

fn cmd_issue(s: &Spaces, a: &Args) -> R<i32> {
    let n = a.number;
    match a.action.as_str() {
        "show" => {
            let i = s
                .get(&s.r(&format!("/issues/{n}")), false)?
                .unwrap_or(Py::Null);
            let comments = if i.at("comments").truthy() {
                s.paged(&s.r(&format!("/issues/{n}/comments")), 2000)?
            } else {
                Vec::new()
            };
            if a.json {
                dump(&i.clone().with("comments_list", Py::List(comments)));
                return Ok(0);
            }
            out(&issue_line(&i));
            out(&i.get("html_url").map_or(String::new(), Py::py_str));
            let body = i.at("body");
            let body = if body.truthy() {
                body.py_str()
            } else {
                String::new()
            };
            if !body.trim().is_empty() {
                out(&format!("\n{}", body.trim_end()));
            }
            for c in &comments {
                let b = c.at("body");
                let b = if b.truthy() {
                    b.py_str()
                } else {
                    String::new()
                };
                out(&format!(
                    "\n--- {}, {}\n{}",
                    c.at("user").at("login").py_str(),
                    ago(c.at("created_at")),
                    b.trim_end()
                ));
            }
        }
        "create" => {
            let body = match a.body.as_deref().filter(|b| !b.is_empty()) {
                Some(b) => read_text(b).map_err(E::Other)?,
                None => String::new(),
            };
            for i in s.paged(&s.r("/issues?state=open&type=issues"), 2000)? {
                if i.at("title").as_str() == Some(a.title.as_str()) {
                    if a.json {
                        dump(&i);
                    } else {
                        out(&format!(
                            "exists: #{} {}",
                            i.at("number").py_str(),
                            i.at("html_url").py_str()
                        ));
                    }
                    return Ok(0);
                }
            }
            let mut data = Py::obj()
                .with("title", a.title.as_str())
                .with("body", body);
            if let Some(m) = a.milestone.as_deref().filter(|m| !m.is_empty()) {
                data.set("milestone", s.milestone_id(m)?);
            }
            if !a.label.is_empty() {
                data.set("labels", Py::List(s.label_ids(&a.label)?));
            }
            let i = s.call("POST", &s.r("/issues"), Some(&data))?;
            if a.json {
                dump(&i);
            } else {
                out(&format!(
                    "#{} {}",
                    i.at("number").py_str(),
                    i.at("html_url").py_str()
                ));
            }
        }
        "close" => {
            if let Some(c) = a.comment.as_deref().filter(|c| !c.is_empty()) {
                s.call(
                    "POST",
                    &s.r(&format!("/issues/{n}/comments")),
                    Some(&Py::obj().with("body", c)),
                )?;
            }
            let i = s.call(
                "PATCH",
                &s.r(&format!("/issues/{n}")),
                Some(&Py::obj().with("state", "closed")),
            )?;
            if a.json {
                dump(&i);
            } else {
                out(&format!("closed #{n}"));
            }
        }
        "comment" => {
            let text = if a.text == "-" {
                read_text("-").map_err(E::Other)?
            } else {
                a.text.clone()
            };
            let c = s.call(
                "POST",
                &s.r(&format!("/issues/{n}/comments")),
                Some(&Py::obj().with("body", text)),
            )?;
            if a.json {
                dump(&c);
            } else {
                out(&format!(
                    "commented on #{n} {}",
                    c.get("html_url").map_or(String::new(), Py::py_str)
                ));
            }
        }
        _ => {}
    }
    Ok(0)
}

fn cmd_milestone(s: &Spaces, a: &Args) -> R<i32> {
    if a.action == "list" {
        let items = s.paged(&s.r("/milestones?state=all"), 2000)?;
        if a.json {
            dump(&Py::List(items));
            return Ok(0);
        }
        for m in &items {
            let due = m.at("due_on");
            let due = if due.truthy() {
                take(&due.py_str(), 10)
            } else {
                String::new()
            };
            out(&format!(
                "{:<5} {:<6} {:>3} open {:>3} closed  {}{}",
                m.at("id").py_str(),
                m.at("state").py_str(),
                m.at("open_issues").py_str(),
                m.at("closed_issues").py_str(),
                m.at("title").py_str(),
                if due.is_empty() {
                    String::new()
                } else {
                    format!("  due {due}")
                }
            ));
        }
        if items.is_empty() {
            out(&format!("no milestones in {}", s.repo));
        }
        return Ok(0);
    }
    for m in s.paged(&s.r("/milestones?state=all"), 2000)? {
        if m.at("title").as_str() == Some(a.title.as_str()) {
            if a.json {
                dump(&m);
            } else {
                out(&format!("exists: {} {}", m.at("id").py_str(), a.title));
            }
            return Ok(0);
        }
    }
    let desc = match a.description.as_deref().filter(|d| !d.is_empty()) {
        Some(d) => read_text(d).map_err(E::Other)?,
        None => String::new(),
    };
    let m = s.call(
        "POST",
        &s.r("/milestones"),
        Some(
            &Py::obj()
                .with("title", a.title.as_str())
                .with("description", desc),
        ),
    )?;
    if a.json {
        dump(&m);
    } else {
        out(&format!("{} {}", m.at("id").py_str(), a.title));
    }
    Ok(0)
}

fn cmd_runs(s: &Spaces, a: &Args) -> R<i32> {
    let runs = s.runs(a.limit.max(0) as usize)?;
    if a.json {
        dump(&Py::List(runs));
        return Ok(0);
    }
    for r in &runs {
        out(&format!(
            "#{:<5} {:<9} {:<14} {:<20} {:>8}  {:>7}  {}",
            r.at("number").py_str(),
            r.at("status").py_str(),
            r.at("workflow").py_str(),
            take(&r.at("ref").py_str(), 20),
            ago(r.at("created")),
            took(r.at("started"), r.at("stopped")),
            take(&r.at("title").py_str(), 70)
        ));
    }
    if runs.is_empty() {
        out(&format!("no Actions runs in {}", s.repo));
    }
    Ok(0)
}

fn json_cmp(a: &Py, b: &Py) -> std::cmp::Ordering {
    match (a, b) {
        (Py::Int(x), Py::Int(y)) => x.cmp(y),
        _ => match (a.float(), b.float()) {
            (Some(x), Some(y)) if !matches!(a, Py::Str(_)) && !matches!(b, Py::Str(_)) => {
                x.partial_cmp(&y).unwrap_or(std::cmp::Ordering::Equal)
            }
            _ => a.py_str().cmp(&b.py_str()),
        },
    }
}

/// ([(ok, line)], fatal): each condition release-check waits for. `tag_run`: a run on the tag
/// is expected (false: the repo's release run builds everything, so none on the tag is not
/// missing; one there, a rebuild, still has to be green).
pub fn release_state(
    s: &Spaces,
    version: &str,
    package: Option<&str>,
    tag: Option<&str>,
    tag_run: bool,
) -> R<(Vec<(bool, String)>, bool)> {
    let tags = tags_for(version, tag);
    let img_tag = image_tags(version).remove(0);
    let mut lines = Vec::new();
    let mut fatal = false;
    let mut newest: Vec<(Py, Py)> = Vec::new();
    for r in s.runs(50)? {
        let wf = r.at("workflow").clone();
        if r.at("ref")
            .as_str()
            .is_some_and(|x| tags.iter().any(|t| t == x))
            && !newest.iter().any(|(k, _)| *k == wf)
        {
            newest.push((wf, r));
        }
    }
    if newest.is_empty() && tag_run {
        lines.push((false, format!("no Actions run for {} yet", tags[0])));
    } else if newest.is_empty() {
        lines.push((true, format!("no Actions run for {} (none expected: --no-tag-run)", tags[0])));
    }
    newest.sort_by(|a, b| json_cmp(&a.0, &b.0));
    for (wf, r) in &newest {
        let st = r.at("status").py_str();
        let (wf, rf, url) = (wf.py_str(), r.at("ref").py_str(), r.at("url").py_str());
        if st == "success" {
            lines.push((true, format!("run {wf} on {rf}: success ({url})")));
        } else if ["failure", "cancelled", "skipped"].contains(&st.as_str()) {
            fatal = true;
            lines.push((false, format!("run {wf} on {rf}: {st} ({url})")));
        } else {
            let st = if st.is_empty() {
                "pending".to_string()
            } else {
                st
            };
            lines.push((false, format!("run {wf} on {rf}: {st} ({url})")));
        }
    }
    match s.release(version, tag)? {
        None => lines.push((
            false,
            format!("no Spaces release for {}", tags.join(" or ")),
        )),
        Some(rel) if rel.at("draft").truthy() => lines.push((
            false,
            format!(
                "Spaces release {} is a draft ({})",
                rel.at("tag_name").py_str(),
                rel.at("html_url").py_str()
            ),
        )),
        Some(rel) => {
            let pre = if rel.at("prerelease").truthy() {
                " (prerelease)"
            } else {
                ""
            };
            lines.push((
                true,
                format!(
                    "Spaces release {}{pre}: {}",
                    rel.at("tag_name").py_str(),
                    rel.at("html_url").py_str()
                ),
            ));
        }
    }
    let pkgs = match package.filter(|p| !p.is_empty()) {
        Some(p) => vec![p.to_string()],
        None => s.packages()?,
    };
    for p in pkgs {
        let img = format!("{}/{}", s.host(), s.image(&p));
        let (want, got) = s.digests(&p, version)?;
        match want {
            None => lines.push((false, format!("registry has no {img}:{img_tag}"))),
            Some(w) if Some(&w) != got.as_ref() => lines.push((
                false,
                format!(
                    "{img}:latest is {}, not {img_tag} ({w})",
                    got.unwrap_or_else(|| "missing".into())
                ),
            )),
            Some(w) => lines.push((true, format!("{img}:latest = {img_tag} ({w})"))),
        }
    }
    Ok((lines, fatal))
}

fn cmd_release_check(s: &Spaces, a: &Args) -> R<i32> {
    s.needs_forgejo("release-check")?;
    let start = Instant::now();
    let deadline = a.wait as f64;
    let left = |start: Instant| deadline - start.elapsed().as_secs_f64();
    let interval: f64 = std::env::var("KIT_SPACES_POLL")
        .ok()
        .and_then(|v| v.trim().parse().ok())
        .unwrap_or(15.0);
    let pkg = a.package.as_deref().filter(|p| !p.is_empty());
    let has_pkg = pkg.is_some() || !s.packages()?.is_empty();
    err(&format!(
        "Waiting for {} {}: the release run, the Spaces release{} (up to {}m)…",
        s.repo,
        tags_for(&a.version, a.tag.as_deref())[0],
        if has_pkg { ", registry :latest" } else { "" },
        a.wait.div_euclid(60)
    ));
    let mut last: Option<Vec<String>> = None;
    let (lines, fatal, ok) = loop {
        let (lines, fatal) = match release_state(s, &a.version, pkg, a.tag.as_deref(), !a.no_tag_run) {
            Ok(x) => x,
            Err(e @ (E::Api { .. } | E::Conn(_))) => (vec![(false, e.to_string())], false),
            Err(e) => return Err(e),
        };
        let ok = lines.iter().all(|(o, _)| *o);
        let waiting: Vec<String> = lines
            .iter()
            .filter(|(o, _)| !o)
            .map(|(_, l)| l.clone())
            .collect();
        if ok || fatal || left(start) <= 0.0 {
            break (lines, fatal, ok);
        }
        if last.as_ref() != Some(&waiting) {
            err(&format!("  waiting: {}", waiting.join("; ")));
            last = Some(waiting);
        }
        let nap = interval.min(left(start)).max(0.0);
        std::thread::sleep(Duration::from_secs_f64(nap));
    };
    if a.json {
        let checks = lines
            .iter()
            .map(|(o, l)| Py::obj().with("ok", *o).with("text", l.as_str()))
            .collect::<Vec<_>>();
        dump(&Py::obj().with("ok", ok).with("checks", Py::List(checks)));
    } else {
        for (o, l) in &lines {
            out(&format!("{:<8} {l}", if *o { "ok" } else { "MISSING" }));
        }
    }
    let name = format!("{} {}", s.repo.split('/').nth(1).unwrap_or(""), a.version);
    if ok {
        crate::core::notify::notify(
            "kit spaces",
            &format!("{name}: released (run green, release up, :latest)"),
        );
        return Ok(0);
    }
    let mut why = lines
        .iter()
        .filter(|(o, _)| !o)
        .map(|(_, l)| l.as_str())
        .collect::<Vec<_>>()
        .join("; ");
    if !fatal && left(start) <= 0.0 {
        why = format!("gave up after {}s: {why}", a.wait);
    }
    err(&format!(
        "kit spaces: release-check {} failed: {why}",
        a.version
    ));
    crate::core::notify::notify("kit spaces", &format!("{name}: NOT released: {why}"));
    Ok(1)
}

fn cmd_latest(s: &Spaces, a: &Args) -> R<i32> {
    s.needs_forgejo("latest")?;
    let tag = a.tag.as_deref();
    let Some(mut rel) = s.release(&a.version, tag)? else {
        return Err(E::Other(format!(
            "no Spaces release for {}",
            tags_for(&a.version, tag).join(" or ")
        )));
    };
    let mut lines: Vec<String> = Vec::new();
    let rel_path = |r: &Py| s.r(&format!("/releases/{}", r.at("id").py_str()));
    if rel.at("draft").truthy() || rel.at("prerelease").truthy() {
        rel = s.call(
            "PATCH",
            &rel_path(&rel),
            Some(&Py::obj().with("draft", false).with("prerelease", false)),
        )?;
        lines.push(format!(
            "release {}: published (was draft/prerelease)",
            rel.at("tag_name").py_str()
        ));
    }
    let mut cur = s.get(&s.r("/releases/latest"), true)?;
    let is_other = |c: &Option<Py>| {
        c.as_ref()
            .is_some_and(|c| c.truthy() && c.at("id") != rel.at("id"))
    };
    if is_other(&cur) {
        let newer: Vec<Py> = s
            .paged(&s.r("/releases"), 200)?
            .into_iter()
            .filter(|r| {
                !r.at("draft").truthy()
                    && !r.at("prerelease").truthy()
                    && r.at("id") != rel.at("id")
                    && r.at("created_at").py_str() >= rel.at("created_at").py_str()
            })
            .collect();
        if a.demote_newer {
            for r in &newer {
                s.call(
                    "PATCH",
                    &rel_path(r),
                    Some(&Py::obj().with("prerelease", true)),
                )?;
                lines.push(format!(
                    "release {}: marked prerelease (it outranked {})",
                    r.at("tag_name").py_str(),
                    rel.at("tag_name").py_str()
                ));
            }
            cur = s.get(&s.r("/releases/latest"), true)?;
        }
        if is_other(&cur) {
            for l in &lines {
                out(l);
            }
            return Err(E::Other(format!(
                "Spaces' latest release is {}, newer than {} ({}); rerun with --demote-newer to mark them prereleases",
                cur.unwrap().at("tag_name").py_str(),
                rel.at("tag_name").py_str(),
                newer.iter().map(|r| r.at("tag_name").py_str()).collect::<Vec<_>>().join(", ")
            )));
        }
    }
    lines.push(format!(
        "release {}: latest ({})",
        rel.at("tag_name").py_str(),
        rel.at("html_url").py_str()
    ));
    let pkgs = match a.package.as_deref().filter(|p| !p.is_empty()) {
        Some(p) => vec![p.to_string()],
        None => s.packages()?,
    };
    let it = image_tags(&a.version).remove(0);
    for p in pkgs {
        let img = format!("{}/{}", s.host(), s.image(&p));
        let (want, got) = s.digests(&p, &a.version)?;
        let Some(w) = want else {
            return Err(E::Other(format!("the registry has no {img}:{it}")));
        };
        if Some(&w) != got.as_ref() {
            s.retag_latest(&p, &a.version)?;
            let (w2, g2) = s.digests(&p, &a.version)?;
            if w2 != g2 {
                return Err(E::Other(format!(
                    "pushed {img}:latest but it reads back as {}, not {}",
                    g2.unwrap_or_else(|| "None".into()),
                    w2.unwrap_or_else(|| "None".into())
                )));
            }
            // Python reports the digests it read back, so "was" names the new one too.
            lines.push(format!(
                "{img}:latest -> {it} ({}), was {}",
                w2.unwrap_or_default(),
                g2.unwrap_or_else(|| "missing".into())
            ));
        } else {
            lines.push(format!("{img}:latest = {it} already ({w})"));
        }
    }
    for l in &lines {
        out(l);
    }
    Ok(0)
}

fn cmd_api(s: &Spaces, a: &Args) -> R<i32> {
    let data = match a.body.as_deref().filter(|b| !b.is_empty()) {
        Some(b) => Some(read_text(b).map_err(E::Other)?.into_bytes()),
        None => None,
    };
    let m = a.method.to_uppercase();
    let r = s.raw(&m, &a.path, data, None)?;
    let mut text = String::from_utf8_lossy(&r.body).into_owned();
    if let Ok(j) = crate::core::pyjson::loads(&text) {
        text = dumps_indent(&j, Some(2), false);
    }
    if !text.is_empty() {
        out(&text);
    }
    if !(200..300).contains(&r.status) {
        err(&format!("kit spaces: {m} {}: HTTP {}", a.path, r.status));
        return Ok(1);
    }
    Ok(0)
}

const USAGE: &str = "kit spaces [-h] [--repo REPO] [--host HOST] [--json]\n                  {issues,issue,milestone,runs,release-check,latest,api} ...";
const SUBS: &[&str] = &["issues", "issue", "milestone", "runs", "release-check", "latest", "api"];

/// What argparse would have said about a command line [`parse_args`] refused: a missing or
/// unknown subcommand or action, a value that isn't an integer, else the arguments it couldn't use.
fn arg_error(args: &[String]) -> ArgError {
    let words: Vec<&String> = args.iter().filter(|a| !a.starts_with('-')).collect();
    let Some(cmd) = words.first() else {
        return ArgError::new("kit spaces", USAGE, "the following arguments are required: cmd");
    };
    if !SUBS.contains(&cmd.as_str()) {
        return ArgError::choice("kit spaces", USAGE, "cmd", cmd, SUBS);
    }
    let actions: &[&str] = match cmd.as_str() {
        "issue" => &["show", "create", "close", "verify", "comment"],
        "milestone" => &["list", "create"],
        _ => &[],
    };
    let prog = format!("kit spaces {cmd}");
    let usage = format!("kit spaces {cmd} [-h] ... (kit spaces -h)");
    if !actions.is_empty() {
        match words.get(1) {
            None => return ArgError::new(prog, usage, "the following arguments are required: action"),
            Some(a) if !actions.contains(&a.as_str()) => return ArgError::choice(&prog, &usage, "action", a, actions),
            _ => {}
        }
    }
    for (i, a) in args.iter().enumerate() {
        if ["--limit", "--wait"].contains(&a.as_str()) {
            if let Some(v) = args.get(i + 1).filter(|v| crate::core::sys::py_int(v).is_none()) {
                return ArgError::new(prog, usage, format!("argument {a}: invalid int value: '{v}'"));
            }
        }
    }
    let skip = if actions.is_empty() { 1 } else { 2 };
    let rest: Vec<String> = args.iter().skip_while(|a| *a != *cmd).skip(skip).cloned().collect();
    ArgError::new(prog, usage, format!("invalid arguments: {} (kit spaces -h lists each command's)", rest.join(" ")))
}

pub fn run(_cmd: &str, args: &[String]) -> Outcome {
    if args.is_empty() || ["-h", "--help", "help"].contains(&args[0].as_str()) {
        out(HELP);
        return Outcome::Exit(0);
    }
    if let Some(code) = crate::ws::land::spaces_verify(args) {
        return Outcome::Exit(code); // kit land's acceptance check (ws/land.rs)
    }
    if args.iter().any(|a| a == "-h" || a == "--help") {
        out(HELP);
        return Outcome::Exit(0);
    }
    let Some(a) = parse_args(args) else {
        return arg_error(args).report();
    };
    let s = match client(a.repo.as_deref(), a.host.as_deref()) {
        Ok(s) => s,
        Err(e) => return die(&e),
    };
    let r = match a.cmd.as_str() {
        "issues" => cmd_issues(&s, &a),
        "issue" => cmd_issue(&s, &a),
        "milestone" => cmd_milestone(&s, &a),
        "runs" => cmd_runs(&s, &a),
        "release-check" => cmd_release_check(&s, &a),
        "latest" => cmd_latest(&s, &a),
        _ => cmd_api(&s, &a),
    };
    match r {
        Ok(code) => Outcome::Exit(code),
        Err(e) => die(&e),
    }
}

fn die(e: &E) -> Outcome {
    err(&format!("kit spaces: {e}"));
    Outcome::Exit(1)
}

#[cfg(test)]
mod tests {
    use crate::core::http::testserver::{json, serve, Reply, Req};
    use super::*;
    use std::sync::{Arc, Mutex};

    fn v(args: &[&str]) -> Vec<String> {
        args.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn a_token_goes_to_its_own_forge_only() {
        for host in ["evil.example", "https://evil.example", "repos.hutson.cloud.evil.example", "http://repos.hutson.cloud"] {
            let e = client(Some("O/R"), Some(host)).err().expect(host).to_string();
            assert!(e.contains("no forge kit knows") || e.contains("https only"), "{host}: {e}");
        }
        assert!(client(Some("O/R"), Some("gitlab.com")).err().unwrap().to_string().contains("GitLab"));
        // An absolute URL elsewhere is asked without the token; the forge's own gets it.
        let elsewhere = serve(|_: &Req| json(200, "{}"));
        let home = serve(|_: &Req| json(200, "{}"));
        let s = Spaces::new(&home.base, "O/R", "tok".into());
        s.raw("GET", &format!("{}/x", elsewhere.base), None, None).unwrap();
        s.raw("GET", "/version", None, None).unwrap();
        assert_eq!(elsewhere.requests.lock().unwrap()[0].header("Authorization"), None);
        assert_eq!(home.requests.lock().unwrap()[0].header("Authorization"), Some("token tok"));
    }

    #[test]
    fn github_takes_its_own_names() {
        let srv = serve(|r: &Req| {
            if r.path.starts_with("/repos/O/R/issues?") {
                return json(200, r#"[{"number": 1, "title": "a"}, {"number": 2, "title": "pr", "pull_request": {"url": "x"}}]"#);
            }
            if r.path.starts_with("/repos/O/R/milestones") {
                return json(200, r#"[{"id": 900, "number": 3, "title": "M1"}]"#);
            }
            if r.path.starts_with("/repos/O/R/labels") {
                return json(200, r#"[{"id": 77, "name": "bug"}]"#);
            }
            json(404, "{}")
        });
        let s = Spaces::new(&srv.base, "O/R", "tok".into()).speaking(Kind::Github);
        assert_eq!(s.paged(&s.r("/issues?state=open"), 100).unwrap().len(), 1, "a pull request is no issue");
        assert_eq!(s.milestone_id("M1").unwrap(), 3);
        assert_eq!(s.label_ids(&["bug".into()]).unwrap(), vec![Py::from("bug")]);
        assert!(srv.requests.lock().unwrap().iter().all(|r| !r.path.contains("/api/v1") && r.path.contains("per_page=50")));
        assert!(s.needs_forgejo("latest").is_err());
    }

    #[test]
    fn parse_remote_forms() {
        let p = |u| parse_remote(u);
        let want = |h: &str, r: &str| (Some(h.to_string()), Some(r.to_string()));
        assert_eq!(
            p("ssh://git@spaces.hutson.cloud:2222/HutsonLabs/devkit.git"),
            want("spaces.hutson.cloud", "HutsonLabs/devkit")
        );
        assert_eq!(
            p("ssh://spaces.hutson.cloud:2222/HutsonLabs/mediamoose.git"),
            want("spaces.hutson.cloud", "HutsonLabs/mediamoose")
        );
        assert_eq!(
            p("https://spaces.hutson.cloud/HutsonLabs/mediamoose.git"),
            want("spaces.hutson.cloud", "HutsonLabs/mediamoose")
        );
        assert_eq!(
            p("https://spaces.hutson.cloud/HutsonLabs/term.hut"),
            want("spaces.hutson.cloud", "HutsonLabs/term.hut")
        );
        assert_eq!(
            p("git@spaces.hutson.cloud:HutsonLabs/Hearth.git"),
            want("spaces.hutson.cloud", "HutsonLabs/Hearth")
        );
        assert_eq!(
            p("ssh://git@repos.hutson.cloud:2222/HutsonLabs/devkit.git"),
            want("repos.hutson.cloud", "HutsonLabs/devkit")
        );
        assert_eq!(
            p("ssh://repos.hutson.cloud:2222/HutsonLabs/mediamoose.git"),
            want("repos.hutson.cloud", "HutsonLabs/mediamoose")
        );
        assert_eq!(
            p("https://repos.hutson.cloud/HutsonLabs/mediamoose.git"),
            want("repos.hutson.cloud", "HutsonLabs/mediamoose")
        );
        assert_eq!(
            p("https://repos.hutson.cloud/HutsonLabs/term.hut"),
            want("repos.hutson.cloud", "HutsonLabs/term.hut")
        );
        assert_eq!(
            p("git@repos.hutson.cloud:HutsonLabs/Hearth.git"),
            want("repos.hutson.cloud", "HutsonLabs/Hearth")
        );
        assert_eq!(p("git@host:2222/x"), (None, None));
        assert_eq!(
            p("http://127.0.0.1:8080/O/R"),
            want("127.0.0.1:8080", "O/R")
        );
    }

    #[test]
    fn tags() {
        assert_eq!(tags_for("1.2.3", None), ["v1.2.3", "1.2.3"]);
        assert_eq!(tags_for("v1.2.3", None), ["v1.2.3", "1.2.3"]);
        assert_eq!(tags_for("1.2.3", Some("app-1.2.3")), ["app-1.2.3"]);
        assert_eq!(image_tags("v1.2.3"), ["1.2.3", "v1.2.3"]);
        assert_eq!(bare("vx"), "vx");
    }

    #[test]
    fn argparse_shapes() {
        let a = parse_args(&v(&[
            "--json",
            "issue",
            "create",
            "T",
            "-",
            "--label",
            "a",
            "--label=b",
            "--repo",
            "O/R",
        ]))
        .unwrap();
        assert_eq!(
            (a.cmd.as_str(), a.action.as_str(), a.title.as_str()),
            ("issue", "create", "T")
        );
        assert_eq!(
            (
                a.body.as_deref(),
                a.label.clone(),
                a.json,
                a.repo.as_deref()
            ),
            (Some("-"), v(&["a", "b"]), true, Some("O/R"))
        );
        let a = parse_args(&v(&["runs", "--limit", "-1"])).unwrap();
        assert_eq!(a.limit, -1);
        // argparse's own errors and help fall through to the Python
        for bad in [
            &["issues", "--state", "nope"][..],
            &["issues", "--mile", "M"],
            &["--milestone", "M", "issues"],
            &["issue"],
            &["issue", "show"],
            &["issue", "show", "x"],
            &["issue", "show", "1", "-h"],
            &["runs", "extra"],
            &["issue", "close", "1", "--comment", "-x"],
            &["latest", "1", "--json=1"],
            &["nope"],
        ] {
            assert!(parse_args(&v(bad)).is_none(), "{bad:?}");
        }
    }

    /// A fake Forgejo with the routes the tests use.
    struct Forge {
        issues: Vec<Py>,
        runs: Vec<Py>,
        releases: Vec<Py>,
        manifests: Vec<(String, Vec<u8>)>,
    }

    fn sha(b: &[u8]) -> String {
        // a stand-in digest: unique per body, stable
        let mut h: u64 = 1469598103934665603;
        for x in b {
            h = (h ^ *x as u64).wrapping_mul(1099511628211);
        }
        format!("sha256:{h:016x}")
    }

    fn handle(f: &Arc<Mutex<Forge>>, r: &Req, base: &str) -> Reply {
        let mut f = f.lock().unwrap();
        let (p, q) = r.path.split_once('?').unwrap_or((&r.path, ""));
        let qp = |k: &str| {
            q.split('&')
                .find_map(|kv| kv.strip_prefix(&format!("{k}=")))
                .map(str::to_string)
        };
        if p == "/v2/" {
            return (
                401,
                vec![(
                    "WWW-Authenticate".into(),
                    format!("Bearer realm=\"{base}/v2/token\",service=\"container_registry\""),
                )],
                vec![],
            );
        }
        if p == "/v2/token" {
            if r.header("Authorization") != Some(&format!("Basic {}", base64(b"me:tok"))) {
                return json(401, "{}");
            }
            return json(200, r#"{"token": "reg"}"#);
        }
        if p.starts_with("/v2/") {
            assert_eq!(r.header("Authorization"), Some("Bearer reg"));
            let tag = p.rsplit('/').next().unwrap().to_string();
            if r.method == "PUT" {
                f.manifests.retain(|(t, _)| *t != tag);
                f.manifests.push((tag, r.body.clone()));
                return (201, vec![], vec![]);
            }
            return match f.manifests.iter().find(|(t, _)| *t == tag) {
                None => json(404, "{}"),
                Some((_, m)) => (
                    200,
                    vec![
                        (
                            "Content-Type".into(),
                            "application/vnd.oci.image.index.v1+json".into(),
                        ),
                        ("Docker-Content-Digest".into(), sha(m)),
                    ],
                    m.clone(),
                ),
            };
        }
        if r.header("Authorization") != Some("token tok") {
            return json(401, r#"{"message": "bad token"}"#);
        }
        let api = "/api/v1/repos/O/R";
        let body = crate::core::pyjson::loads_bytes(&r.body).unwrap_or(Py::obj());
        let page = |items: &[Py]| {
            let limit: usize = qp("limit").and_then(|l| l.parse().ok()).unwrap_or(50);
            let page: usize = qp("page").and_then(|l| l.parse().ok()).unwrap_or(1);
            Py::List(
                items
                    .iter()
                    .skip((page - 1) * limit)
                    .take(limit)
                    .cloned()
                    .collect(),
            )
        };
        let ok = |j: &Py| json(200, &dumps_indent(j, None, false));
        match (r.method.as_str(), p) {
            ("GET", "/api/v1/user") => json(200, r#"{"login": "me"}"#),
            ("GET", x) if x == format!("{api}/issues") => {
                let st = qp("state").unwrap_or("open".into());
                let items: Vec<Py> = f.issues.iter().filter(|i| st == "all" || i.at("state").as_str() == Some(&st)).cloned().collect();
                ok(&page(&items))
            }
            ("POST", x) if x == format!("{api}/issues") => {
                let n = f.issues.len() as i64 + 1;
                let i = Py::obj().with("number", n).with("title", body.at("title").clone()).with("state", "open")
                    .with("html_url", format!("http://x/O/R/issues/{n}")).with("posted", body.clone());
                f.issues.push(i.clone());
                json(201, &dumps_indent(&i, None, false))
            }
            (m, x) if x.starts_with(&format!("{api}/issues/")) => {
                let rest = &x[api.len() + 8..];
                let n: usize = rest.split('/').next().unwrap().parse().unwrap();
                let i = &mut f.issues[n - 1];
                if rest.contains('/') {
                    return json(201, r#"{"html_url": "c"}"#);
                }
                if m == "PATCH" {
                    i.set("state", body.at("state").clone());
                }
                ok(i)
            }
            ("GET", x) if x == format!("{api}/milestones") => ok(&page(&[crate::core::pyjson::loads(r#"{"id": 7, "title": "M05 · Networking", "state": "open", "open_issues": 1, "closed_issues": 0, "due_on": null}"#).unwrap()])),
            ("GET", x) if x == format!("{api}/labels") => ok(&page(&[crate::core::pyjson::loads(r#"{"id": 3, "name": "bug"}"#).unwrap()])),
            ("GET", "/api/v1/orgs/O/labels") => json(404, "{}"),
            ("GET", x) if x == format!("{api}/actions/runs") => ok(&Py::obj().with("workflow_runs", Py::List(f.runs.clone()))),
            ("GET", x) if x.starts_with(&format!("{api}/releases/tags/")) => {
                let tag = x.rsplit('/').next().unwrap();
                match f.releases.iter().find(|r| r.at("tag_name").as_str() == Some(tag)) {
                    Some(r) => ok(r),
                    None => json(404, r#"{"message": "not found"}"#),
                }
            }
            ("GET", x) if x == format!("{api}/releases/latest") => {
                let mut pubs: Vec<&Py> = f.releases.iter().filter(|r| !r.at("draft").truthy() && !r.at("prerelease").truthy()).collect();
                pubs.sort_by_key(|r| std::cmp::Reverse(r.at("created_at").py_str()));
                pubs.first().map_or(json(404, "{}"), |r| ok(r))
            }
            ("GET", x) if x == format!("{api}/releases") => ok(&page(&f.releases)),
            ("PATCH", x) if x.starts_with(&format!("{api}/releases/")) => {
                let id: i64 = x.rsplit('/').next().unwrap().parse().unwrap();
                let rel = f.releases.iter_mut().find(|r| r.at("id").int() == Some(id)).unwrap();
                if let Py::Obj(kv) = &body {
                    for (k, v) in kv {
                        rel.set(k, v.clone());
                    }
                }
                ok(rel)
            }
            ("GET", "/api/v1/packages/O") => ok(&page(&[crate::core::pyjson::loads(r#"{"name": "r", "repository": {"full_name": "O/R"}}"#).unwrap()])),
            _ => json(404, &format!("{{\"message\": \"no route {} {p}\"}}", r.method)),
        }
    }

    type Fixture = (Arc<Mutex<Forge>>, Spaces, Arc<Mutex<Vec<Req>>>);

    fn forge() -> Fixture {
        let issues = (1..=60)
            .map(|n| {
                Py::obj()
                    .with("number", n as i64)
                    .with("title", format!("issue {n}"))
                    .with("state", "open")
                    .with("html_url", format!("http://x/O/R/issues/{n}"))
            })
            .collect();
        let f = Arc::new(Mutex::new(Forge {
            issues,
            runs: vec![],
            releases: vec![],
            manifests: vec![],
        }));
        let base = Arc::new(Mutex::new(String::new()));
        let (f2, b2) = (f.clone(), base.clone());
        let srv = serve(move |r| handle(&f2, r, &b2.lock().unwrap()));
        *base.lock().unwrap() = srv.base.clone();
        (f, Spaces::new(&srv.base, "O/R", "tok".into()), srv.requests)
    }

    fn release(id: i64, tag: &str, created: &str, pre: bool) -> Py {
        Py::obj()
            .with("id", id)
            .with("tag_name", tag)
            .with("draft", false)
            .with("prerelease", pre)
            .with("created_at", created)
            .with("html_url", format!("http://x/O/R/releases/tag/{tag}"))
    }

    #[test]
    fn pages_lookups_and_errors() {
        let (_, s, reqs) = forge();
        assert_eq!(
            s.paged(&s.r("/issues?state=open&type=issues"), 2000)
                .unwrap()
                .len(),
            60
        );
        assert_eq!(
            reqs.lock()
                .unwrap()
                .iter()
                .filter(|r| r.path.contains("/issues?"))
                .count(),
            2
        );
        assert_eq!(s.milestone_id("M05").unwrap(), 7);
        assert_eq!(s.milestone_id("12").unwrap(), 12);
        assert_eq!(
            s.milestone_id("M9").unwrap_err().to_string(),
            "no milestone 'M9' in O/R"
        );
        assert_eq!(s.label_ids(&v(&["bug"])).unwrap(), vec![Py::Int(3)]);
        assert_eq!(
            s.label_ids(&v(&["nope"])).unwrap_err().to_string(),
            "no label 'nope' in O/R (have: bug)"
        );
        let bad = Spaces::new(&s.base, "O/R", "wrong".into());
        let e = bad.paged(&bad.r("/issues"), 10).unwrap_err();
        assert!(matches!(e, E::Api { status: 401, .. }));
        assert_eq!(
            e.to_string(),
            "GET /repos/O/R/issues?limit=50&page=1: HTTP 401 bad token"
        );
    }

    #[test]
    fn release_state_and_latest() {
        let (f, s, reqs) = forge();
        {
            let mut f = f.lock().unwrap();
            f.runs = vec![crate::core::pyjson::loads(r#"{"id": 103, "index_in_repo": 3, "workflow_id": "release.yml", "prettyref": "v1.2.3", "status": "success", "title": "run 3", "created": "2026-11-24T00:00:00Z", "started": "2026-11-24T00:00:00Z", "stopped": "2026-11-24T00:01:30Z", "html_url": "u3"}"#).unwrap()];
            f.releases = vec![
                release(1, "v1.2.3", "2026-11-24T00:00:00Z", true),
                release(2, "v1.2.4", "2026-11-25T00:00:00Z", false),
            ];
            f.manifests = vec![
                ("1.2.3".into(), b"{\"v\": \"1.2.3\"}".to_vec()),
                ("latest".into(), b"{\"v\": \"1.2.4\"}".to_vec()),
            ];
        }
        let runs = s.runs(15).unwrap();
        assert_eq!(took(runs[0].at("started"), runs[0].at("stopped")), "1m30s");
        let (lines, fatal) = release_state(&s, "1.2.3", None, None, true).unwrap();
        assert!(!fatal);
        assert_eq!(
            lines[0],
            (true, "run release.yml on v1.2.3: success (u3)".to_string())
        );
        // A run on the tag counts the same when none is expected.
        let (other, _) = release_state(&s, "1.2.3", None, None, false).unwrap();
        assert_eq!(
            other[0],
            (true, "run release.yml on v1.2.3: success (u3)".to_string())
        );
        // No run on the tag: missing, unless the release run built everything.
        let (other, fatal) = release_state(&s, "1.2.4", None, None, true).unwrap();
        assert_eq!(
            (other[0].clone(), fatal),
            ((false, "no Actions run for v1.2.4 yet".to_string()), false)
        );
        let (other, _) = release_state(&s, "1.2.4", None, None, false).unwrap();
        assert_eq!(
            other[0],
            (true, "no Actions run for v1.2.4 (none expected: --no-tag-run)".to_string())
        );
        assert_eq!(
            lines[1].1,
            "Spaces release v1.2.3 (prerelease): http://x/O/R/releases/tag/v1.2.3"
        );
        assert!(
            lines[2].1.contains(":latest is sha256:") && !lines[2].0,
            "{:?}",
            lines[2]
        );
        let a = Args {
            version: "1.2.3".into(),
            ..Default::default()
        };
        let e = cmd_latest(&s, &a).unwrap_err();
        assert!(e.to_string().contains("--demote-newer"), "{e}");
        let a = Args {
            version: "1.2.3".into(),
            demote_newer: true,
            ..Default::default()
        };
        assert_eq!(cmd_latest(&s, &a).unwrap(), 0);
        let f = f.lock().unwrap();
        assert!(
            !f.releases[0].at("prerelease").truthy() && f.releases[1].at("prerelease").truthy()
        );
        assert_eq!(
            f.manifests.iter().find(|(t, _)| t == "latest").unwrap().1,
            b"{\"v\": \"1.2.3\"}"
        );
        let put = reqs
            .lock()
            .unwrap()
            .iter()
            .find(|r| r.method == "PUT")
            .cloned()
            .unwrap();
        assert_eq!(
            put.header("Content-Type"),
            Some("application/vnd.oci.image.index.v1+json")
        );
    }

    #[test]
    fn formatting() {
        let i = crate::core::pyjson::loads(r#"{"number": 7, "state": "open", "title": "T", "labels": [{"name": "a"}, {"name": "b"}], "milestone": {"title": "M1"}}"#).unwrap();
        assert_eq!(issue_line(&i), "#7     open   T  [M1]  (a,b)");
        assert_eq!(ago(&Py::Null), "-");
        assert_eq!(ago(&Py::from("0001-01-01T00:00:00Z")), "-");
        assert_eq!(
            took(
                &Py::from("2026-11-24T00:00:00Z"),
                &Py::from("2026-11-24T00:00:09Z")
            ),
            "9s"
        );
        assert_eq!(py_repr("it's"), "\"it's\"");
        assert_eq!(py_repr("a'b\"c"), "'a\\'b\"c'");
    }
}
