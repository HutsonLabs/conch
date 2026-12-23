//! `kit epic`: work on a Jira epic in a repo whose main moves only by pull
//! request (the epic flow): its branch, worktree and draft PR, and its child
//! issues in Jira.
//!
//! Python: kit/bin/epic.py:main. The commit rule (`prefixed`, `check_subjects`,
//! `check_branch`) is here too, for `kit merge` and `kit push` (ws/) to call
//! once they're ported; until then the Python's copy serves them. Jira goes
//! through core::http (curl), PRs through `gh`.

use std::cell::RefCell;
use std::collections::HashMap;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use crate::Outcome;
use crate::core::{http, pyrepr as py_repr};
use crate::core::config::user_toml as user_config;
use crate::core::http::{base64, quote, urlencode};
use crate::core::integration::{active_epic, flow, home_branch, integration, is_epic_key as epic_key};
use crate::core::kit::{secret_get, spawn as spawn_self};
use crate::core::pyjson::{dumps_indent, loads_bytes, Py};
use crate::core::repo::{rev, root_of, state_dir, toplevel};
use crate::core::run::{git, git_check, git_out};
use crate::core::sys::{eprintln as err, println as out, run_capture, splitlines, take, text};
use crate::core::worktree::{ahead_count, git_worktrees};

/// `kit epic`'s usage (epic.py's docstring).
const USAGE: &str = include_str!("epic.txt");
/// The subject of the commit `kit epic start` opens a branch with: "<EPIC>: start epic: ...".
pub const START: &str = "start epic";

/// EpicError (and the RuntimeError of a failed git): `kit epic: MSG`, exit 1.
pub type R<T> = Result<T, String>;

fn net_env() -> Vec<(&'static str, String)> {
    let ssh = std::env::var("GIT_SSH_COMMAND")
        .ok()
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "ssh -o BatchMode=yes -o ConnectTimeout=10".into());
    vec![
        ("GIT_TERMINAL_PROMPT", "0".into()),
        ("GIT_SSH_COMMAND", ssh),
    ]
}

// ---------- Jira ----------

/// [(key, (summary, status))] of an epic's child issues.
pub type Children = Vec<(String, (String, String))>;

pub struct Jira {
    pub site: String,
    email: String,
    pub project: String,
    pub child_type: String,
    token: RefCell<Option<String>>,
    children: RefCell<HashMap<String, Children>>,
}

#[derive(Debug, Clone)]
pub struct Issue {
    pub key: String,
    pub summary: String,
    pub kind: String,
    pub parent: Option<String>,
    pub status: String,
}

fn s(j: &Py) -> String {
    if j.truthy() {
        j.py_str()
    } else {
        String::new()
    }
}

impl Jira {
    pub fn new() -> R<Jira> {
        let c = user_config("epics.toml");
        let c = c.at("jira");
        let site = std::env::var("KIT_JIRA_SITE")
            .ok()
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| s(c.at("site")));
        let site = site.trim_end_matches('/').to_string();
        let email = s(c.at("email"));
        if site.is_empty() || email.is_empty() {
            return Err("Jira isn't set up: add [jira] site and email (and project) to ~/.config/devkit/epics.toml".into());
        }
        let child_type = s(c.at("child_type"));
        Ok(Jira {
            site,
            email,
            project: s(c.at("project")),
            child_type: if child_type.is_empty() {
                "Task".into()
            } else {
                child_type
            },
            token: RefCell::new(None),
            children: RefCell::new(HashMap::new()),
        })
    }

    fn token(&self) -> R<String> {
        if let Some(t) = self.token.borrow().as_ref() {
            return Ok(t.clone());
        }
        let mut t = std::env::var("JIRA_API_TOKEN")
            .unwrap_or_default()
            .trim()
            .to_string();
        if t.is_empty() {
            t = secret_get("jira").map_err(|e| {
                format!(
                    "{e}: store an Atlassian API token with `kit secret set jira` \
                     (https://id.atlassian.com/manage-profile/security/api-tokens)"
                )
            })?;
        }
        *self.token.borrow_mut() = Some(t.clone());
        Ok(t)
    }

    fn call(
        &self,
        method: &str,
        path: &str,
        data: Option<&Py>,
        missing_ok: bool,
    ) -> R<Option<Py>> {
        let auth = base64(format!("{}:{}", self.email, self.token()?).as_bytes());
        let mut headers = vec![
            ("Authorization", format!("Basic {auth}")),
            ("Accept", "application/json".into()),
        ];
        let body = data.map(|d| {
            headers.push(("Content-Type", "application/json".into()));
            dumps_indent(d, None, true).into_bytes()
        });
        let r = http::request(
            method,
            &format!("{}{path}", self.site),
            &headers,
            body.as_deref(),
            30,
        )
        .map_err(|e| format!("Jira unreachable: {e}"))?;
        if r.status == 404 && missing_ok {
            return Ok(None);
        }
        if r.status >= 300 {
            let why = match loads_bytes(&r.body) {
                Ok(e) => {
                    let msgs: Vec<String> = e
                        .at("errorMessages")
                        .arr()
                        .iter()
                        .map(Py::py_str)
                        .collect();
                    if !msgs.is_empty() && !msgs.join("; ").is_empty() {
                        msgs.join("; ")
                    } else if e.at("errors").truthy() {
                        dumps_indent(e.at("errors"), None, true)
                    } else {
                        dumps_indent(&e, None, true)
                    }
                }
                Err(_) => String::from_utf8_lossy(&r.body[..r.body.len().min(200)]).into_owned(),
            };
            return Err(format!(
                "Jira {method} {}: HTTP {}: {why}",
                path.split('?').next().unwrap_or(path),
                r.status
            ));
        }
        if r.body.iter().all(u8::is_ascii_whitespace) {
            return Ok(Some(Py::obj()));
        }
        loads_bytes(&r.body)
            .map(Some)
            .map_err(|e| format!("Jira {method} {path}: {e}"))
    }

    pub fn url(&self, key: &str) -> String {
        format!("{}/browse/{key}", self.site)
    }

    pub fn issue(&self, key: &str) -> R<Option<Issue>> {
        let q = urlencode(&[("fields", "summary,issuetype,parent,status")]);
        let r = self.call(
            "GET",
            &format!("/rest/api/3/issue/{}?{q}", quote(key, "/")),
            None,
            true,
        )?;
        let Some(r) = r.filter(Py::truthy) else {
            return Ok(None);
        };
        let f = r.at("fields");
        let parent = f.at("parent").at("key");
        Ok(Some(Issue {
            key: r.get("key").map_or(key.to_string(), Py::py_str),
            summary: s(f.at("summary")),
            kind: s(f.at("issuetype").at("name")),
            parent: parent.truthy().then(|| parent.py_str()),
            status: s(f.at("status").at("name")),
        }))
    }

    pub fn create(
        &self,
        summary: &str,
        kind: &str,
        parent: Option<&str>,
        body: Option<&str>,
    ) -> R<String> {
        if self.project.is_empty() {
            return Err(
                "no Jira project: set project under [jira] in ~/.config/devkit/epics.toml".into(),
            );
        }
        let mut fields = Py::obj()
            .with("project", Py::obj().with("key", self.project.as_str()))
            .with("summary", take(&one_line(summary), 250))
            .with("issuetype", Py::obj().with("name", kind));
        if let Some(p) = parent {
            fields.set("parent", Py::obj().with("key", p));
        }
        if let Some(b) = body.filter(|b| !b.trim().is_empty()) {
            fields.set("description", adf(b));
        }
        let r = self.call(
            "POST",
            "/rest/api/3/issue",
            Some(&Py::obj().with("fields", fields)),
            false,
        )?;
        Ok(r.unwrap_or(Py::Null).at("key").py_str())
    }

    /// [(key, (summary, status))] of the epic's child issues, cached for this process.
    pub fn children(&self, epic: &str) -> R<Children> {
        if let Some(c) = self.children.borrow().get(epic) {
            return Ok(c.clone());
        }
        let mut out: Children = Vec::new();
        let mut token: Option<String> = None;
        loop {
            let mut q = Py::obj()
                .with("jql", format!("parent = {epic} ORDER BY key ASC"))
                .with("fields", Py::List(vec!["summary".into(), "status".into()]))
                .with("maxResults", 100);
            if let Some(t) = &token {
                q.set("nextPageToken", t.as_str());
            }
            let r = self
                .call("POST", "/rest/api/3/search/jql", Some(&q), false)?
                .unwrap_or(Py::Null);
            for i in r.at("issues").arr() {
                let f = i.at("fields");
                let k = i.at("key").py_str();
                out.retain(|(x, _)| *x != k);
                out.push((k, (s(f.at("summary")), s(f.at("status").at("name")))));
            }
            let next = r.at("nextPageToken");
            token = next.truthy().then(|| next.py_str());
            let last = r.get("isLast").is_none_or(Py::truthy);
            if last || token.is_none() {
                break;
            }
        }
        self.children
            .borrow_mut()
            .insert(epic.to_string(), out.clone());
        Ok(out)
    }

    fn remember(&self, epic: &str, key: &str, summary: &str, status: &str) -> R<()> {
        self.children(epic)?;
        let mut c = self.children.borrow_mut();
        let v = c.get_mut(epic).unwrap();
        match v.iter_mut().find(|(k, _)| k == key) {
            Some(e) => e.1 = (summary.to_string(), status.to_string()),
            None => v.push((key.to_string(), (summary.to_string(), status.to_string()))),
        }
        Ok(())
    }
}

pub fn one_line(t: &str) -> String {
    t.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Plain text as an Atlassian document: one paragraph per blank-line-separated block.
pub fn adf(t: &str) -> Py {
    let re = regex::Regex::new(r"\n\s*\n").unwrap();
    let mut content = Vec::new();
    for p in re.split(t.trim()).map(str::trim).filter(|p| !p.is_empty()) {
        let mut parts = Vec::new();
        for (i, line) in splitlines(p).into_iter().enumerate() {
            if i > 0 {
                parts.push(Py::obj().with("type", "hardBreak"));
            }
            if !line.is_empty() {
                parts.push(Py::obj().with("type", "text").with("text", line));
            }
        }
        content.push(
            Py::obj()
                .with("type", "paragraph")
                .with("content", Py::List(parts)),
        );
    }
    Py::obj()
        .with("type", "doc")
        .with("version", 1)
        .with("content", Py::List(content))
}

// ---------- the commit rule ----------

fn prefix_re() -> regex::Regex {
    regex::Regex::new(r"^\s*\[?([A-Z][A-Z0-9_]+-\d+)\]?(?:[:\s]\s*|$)").unwrap()
}

pub fn key_of(subject: &str) -> Option<String> {
    prefix_re().captures(subject).map(|c| c[1].to_string())
}

pub fn is_start(epic: &str, subject: &str) -> bool {
    subject.starts_with(&format!("{epic}: {START}"))
}

/// Err unless key is a child issue of epic.
pub fn check_child(j: &Jira, epic: &str, key: &str) -> R<()> {
    if j.children(epic)?.iter().any(|(k, _)| k == key) {
        return Ok(());
    }
    let Some(issue) = j.issue(key)? else {
        return Err(format!(
            "{key} is not a Jira issue (or this account can't see it)"
        ));
    };
    if issue.parent.as_deref() != Some(epic) {
        return Err(format!(
            "{key} is not a child of {epic} (its parent: {}). Start the commit with a child of {epic}: \
             `kit epic task \"Summary\"` files one",
            issue.parent.as_deref().unwrap_or("none")
        ));
    }
    j.remember(epic, key, &issue.summary, &issue.status)
}

/// msg, starting with the key of a child issue of epic: kept if it names one;
/// else a child is filed (summary: the subject, description: the body) and its
/// key put in front.
pub fn prefixed(j: &Jira, epic: &str, msg: &str) -> R<String> {
    let trimmed = msg.trim();
    let (subject, body) = trimmed.split_once('\n').unwrap_or((trimmed, ""));
    let mut subject = subject.to_string();
    let key = key_of(&subject);
    if key.as_deref().is_some_and(|k| k != epic) {
        check_child(j, epic, key.as_deref().unwrap())?;
        return Ok(msg.to_string());
    }
    if key.as_deref() == Some(epic) {
        let stripped = prefix_re().replace(&subject, "").trim().to_string();
        if !stripped.is_empty() {
            subject = stripped;
        }
    }
    if subject.trim().is_empty() {
        return Err("empty commit message: nothing to name the Jira child issue after".into());
    }
    let child = j.create(&subject, &j.child_type, Some(epic), Some(body))?;
    j.remember(epic, &child, &subject, "")?;
    err(&format!(
        "kit: filed {child} under {epic}: {} ({})",
        take(&one_line(&subject), 80),
        j.url(&child)
    ));
    Ok(format!(
        "{child}: {subject}{}",
        if body.is_empty() {
            String::new()
        } else {
            format!("\n{body}")
        }
    ))
}

/// Err naming every subject that doesn't start with a child of epic.
pub fn check_subjects(j: &Jira, epic: &str, subjects: &[String]) -> R<()> {
    let mut bad = Vec::new();
    for s in subjects {
        let key = key_of(s);
        if key.as_deref() == Some(epic) && is_start(epic, s) {
            continue;
        }
        match key.as_deref() {
            None => bad.push(format!("  {s}  (no child issue key)")),
            Some(k) if k == epic => bad.push(format!("  {s}  (no child issue key)")),
            Some(k) => {
                if let Err(e) = check_child(j, epic, k) {
                    bad.push(format!("  {s}  ({e})"));
                }
            }
        }
    }
    if bad.is_empty() {
        return Ok(());
    }
    Err(format!(
        "commits on {epic} must each start with the key of a Jira child issue of {epic} \
         (`kit epic task \"Summary\"` files one; reword with `git rebase -i` or land through \
         `kit merge`, which files them):\n{}",
        bad.join("\n")
    ))
}

/// kit merge's commit rule on an epic: every commit landing on it names a Jira child issue of
/// the epic first. Squashing, the landed message (`message`, else `proposed()`) gets a child
/// filed and its key put in front when it names none; the result is the message to land with
/// (None: keep the default). Not squashing, every subject must already name a child.
pub fn merge_rule(
    epic: &str,
    squash: bool,
    message: Option<&str>,
    subjects: &[String],
    proposed: impl FnOnce() -> R<String>,
) -> R<Option<String>> {
    merge_rule_with(&Jira::new()?, epic, squash, message, subjects, proposed)
}

/// [`merge_rule`] against a given Jira.
pub fn merge_rule_with(
    j: &Jira,
    epic: &str,
    squash: bool,
    message: Option<&str>,
    subjects: &[String],
    proposed: impl FnOnce() -> R<String>,
) -> R<Option<String>> {
    if !squash {
        check_subjects(j, epic, subjects)?;
        return Ok(message.map(str::to_string));
    }
    let proposed = match message {
        Some(m) => m.to_string(),
        None => proposed()?,
    };
    let fixed = prefixed(j, epic, &proposed)?;
    Ok((fixed != proposed || message.is_some()).then_some(fixed).or_else(|| message.map(str::to_string)))
}

/// check_subjects for every non-merge commit on epic's branch that base lacks; their count.
pub fn check_branch(j: &Jira, root: &Path, epic: &str, base: &str) -> R<usize> {
    let log = git(
        root,
        &[
            "log",
            "--no-merges",
            "--reverse",
            "--format=%s",
            &format!("{base}..refs/heads/{epic}"),
        ],
    )
    .unwrap_or_default();
    let subjects: Vec<String> = splitlines(&log).into_iter().map(str::to_string).collect();
    check_subjects(j, epic, &subjects)?;
    Ok(subjects.len())
}

// ---------- git and gh ----------

struct Gh {
    code: i32,
    stdout: String,
    stderr: String,
}

fn gh(root: &Path, args: &[&str]) -> R<Gh> {
    let mut c = Command::new("gh");
    c.args(args).current_dir(root);
    match run_capture(c, None, Some(Duration::from_secs(60))) {
        Ok(Some(o)) => Ok(Gh {
            code: crate::core::sys::code_of(o.status),
            stdout: text(&o.stdout),
            stderr: text(&o.stderr),
        }),
        Ok(None) => Err(format!(
            "gh {} timed out",
            args.iter().take(2).copied().collect::<Vec<_>>().join(" ")
        )),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            Err("`gh` isn't installed: https://cli.github.com, then `gh auth login`".into())
        }
        Err(e) => Err(format!("gh: {e}")),
    }
}

fn either(r: &Gh) -> String {
    if r.stderr.is_empty() {
        r.stdout.trim().to_string()
    } else {
        r.stderr.trim().to_string()
    }
}

fn find_pr(root: &Path, epic: &str) -> R<Option<String>> {
    let r = gh(
        root,
        &[
            "pr",
            "list",
            "--head",
            epic,
            "--state",
            "open",
            "--json",
            "url,isDraft",
            "--limit",
            "1",
        ],
    )?;
    if r.code != 0 {
        return Err(format!("gh pr list: {}", either(&r)));
    }
    let prs = crate::core::pyjson::loads(if r.stdout.is_empty() { "[]" } else { &r.stdout })
        .map_err(|e| format!("gh pr list: {e}"))?;
    Ok(prs.arr().first().map(|p| p.at("url").py_str()))
}

/// The open PR for `head` (its URL), or a new draft PR of `head` into `base` with `title` and
/// `body` (`gh pr create --draft`). Shared by the epic flow and `[land] pr` (ws/merge.rs).
pub fn draft_pr(root: &Path, head: &str, base: &str, title: &str, body: &str) -> R<String> {
    if let Some(url) = find_pr(root, head)? {
        return Ok(url);
    }
    let r = gh(
        root,
        &["pr", "create", "--draft", "--base", base, "--head", head, "--title", title, "--body", body],
    )?;
    if r.code != 0 {
        return Err(format!("gh pr create: {}", either(&r)));
    }
    Ok(r.stdout.trim().lines().last().unwrap_or("").to_string())
}

pub fn ensure_pr(j: &Jira, root: &Path, epic: &str, summary: Option<&str>) -> R<String> {
    let url = {
        let home = home_branch(root);
        let summary = summary
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                git(
                    root,
                    &["config", &format!("branch.{epic}.devkitEpicSummary")],
                )
                .filter(|s| !s.is_empty())
            })
            .unwrap_or_else(|| epic.to_string());
        let body = format!(
            "Jira epic: [{epic}]({})\n\nOpened by `kit epic start`. Each commit starts with the key of a Jira child issue of {epic}; \
             `kit epic status` lists them.",
            j.url(epic)
        );
        let title = format!("{epic}: {summary}");
        draft_pr(root, epic, &home, &title, &body)?
    };
    let _ = git_out(
        root,
        &["config", &format!("branch.{epic}.devkitPr"), &url],
        &[],
        None,
    );
    Ok(url)
}

/// Push `epic`'s local branch to origin (and track it): the epic flow's PR head, and `[land] pr`'s.
pub fn push_branch(root: &Path, epic: &str) -> R<()> {
    let spec = format!("refs/heads/{epic}:refs/heads/{epic}");
    let r = git_out(
        root,
        &["push", "--quiet", "-u", "origin", &spec],
        &net_env(),
        Some(Duration::from_secs(180)),
    );
    match r {
        Some(o) if o.status.success() => Ok(()),
        Some(o) => {
            let e = text(&o.stderr);
            let e = if e.is_empty() { text(&o.stdout) } else { e };
            let last = e
                .trim()
                .lines()
                .last()
                .map(|l| format!("[{}]", py_repr(l)))
                .unwrap_or_else(|| "[]".into());
            Err(format!("pushing {epic} to origin failed: {last}"))
        }
        None => Err(format!("pushing {epic} to origin timed out")),
    }
}

fn holder(root: &Path, branch: &str) -> Option<PathBuf> {
    git_worktrees(root)
        .into_iter()
        .find(|w| w.branch.as_deref() == Some(branch) && w.path.is_dir())
        .map(|w| w.path)
}

// ---------- commands ----------

fn name_of(root: &Path) -> String {
    root.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
}

fn need_epic_flow(root: &Path) -> R<()> {
    if flow(root) != "epic" {
        return Err(format!(
            "{} lands on {} directly (its flow is \"main\"); kit epic is for repos whose main moves only by PR \
             (`owners` in ~/.config/devkit/epics.toml, or `flow = \"epic\"` in .devkit.toml)",
            name_of(root),
            integration(root)
        ));
    }
    Ok(())
}

fn start(
    root: &Path,
    key: Option<&str>,
    new: Option<&str>,
    body: Option<&str>,
    pr: bool,
) -> R<i32> {
    need_epic_flow(root)?;
    let j = Jira::new()?;
    let home = home_branch(root);
    let (key, summary) = match new {
        Some(new) => {
            let key = j.create(new, "Epic", None, body)?;
            let summary = one_line(new);
            out(&format!("filed epic {key}: {summary} ({})", j.url(&key)));
            (key, summary)
        }
        None => {
            let key = key.unwrap_or("");
            if !epic_key(key) {
                return Err(format!("not a Jira key: {} (like QF-123)", py_repr(key)));
            }
            let Some(issue) = j.issue(key)? else {
                return Err(format!(
                    "{key} is not a Jira issue (or this account can't see it)"
                ));
            };
            if issue.kind.to_lowercase() != "epic" {
                return Err(format!(
                    "{key} is a {}, not an Epic: name its epic{}, or `--new` for a new one",
                    if issue.kind.is_empty() {
                        "non-epic"
                    } else {
                        &issue.kind
                    },
                    issue
                        .parent
                        .as_ref()
                        .map_or(String::new(), |p| format!(" ({p})"))
                ));
            }
            (key.to_string(), issue.summary)
        }
    };
    for r in [&home, &key] {
        let spec = format!("+refs/heads/{r}:refs/remotes/origin/{r}");
        let o = git_out(
            root,
            &["fetch", "--quiet", "--no-tags", "origin", &spec],
            &net_env(),
            Some(Duration::from_secs(180)),
        );
        let failed = o.as_ref().is_none_or(|o| !o.status.success());
        if failed && *r == home {
            let e = o.map(|o| {
                let e = text(&o.stderr);
                if e.is_empty() {
                    text(&o.stdout)
                } else {
                    e
                }
            });
            return Err(format!(
                "fetching origin/{home} failed: {}",
                e.unwrap_or_default().trim()
            ));
        }
    }
    if rev(root, &format!("refs/heads/{key}")).is_none() {
        if rev(root, &format!("refs/remotes/origin/{key}")).is_some() {
            git_check(root, &["branch", "--track", &key, &format!("origin/{key}")])?;
        } else {
            let base = if rev(root, &format!("refs/remotes/origin/{home}")).is_some() {
                format!("origin/{home}")
            } else {
                home.clone()
            };
            git_check(root, &["branch", "--no-track", &key, &base])?;
        }
    }
    let path = match holder(root, &key) {
        Some(p) => p,
        None => {
            let path = root.join(".worktrees").join(&key);
            let o = git_out(
                root,
                &[
                    OsStr::new("worktree"),
                    OsStr::new("add"),
                    path.as_os_str(),
                    OsStr::new(&key),
                ],
                &[],
                None,
            );
            if let Some(o) = o.filter(|o| !o.status.success()) {
                let e = text(&o.stderr);
                let e = if e.is_empty() { text(&o.stdout) } else { e };
                return Err(format!("git worktree add {}: {}", path.display(), e.trim()));
            }
            let log = state_dir(root, true).ok_or("no git directory")?.join("setup.log");
            spawn_self(
                &["setup-worktree", &path.to_string_lossy()],
                Some(&log),
            );
            path
        }
    };
    let base = if rev(root, &format!("refs/remotes/origin/{home}")).is_some() {
        format!("refs/remotes/origin/{home}")
    } else {
        format!("refs/heads/{home}")
    };
    if ahead_count(root, &format!("refs/heads/{key}"), &base) == 0 {
        // GitHub opens no PR for a branch with no commits
        let msg = format!("{key}: {START}: {summary}\n\n{}", j.url(&key));
        git_check(&path, &["commit", "-q", "--allow-empty", "-m", &msg])?;
    }
    git_check(root, &["config", "devkit.mainPinned", &key])?;
    git_check(
        root,
        &[
            "config",
            &format!("branch.{key}.devkitEpicSummary"),
            &summary,
        ],
    )?;
    out(&format!(
        "epic {key}: {summary}\n  branch {key}, worktree {}\n  active: agent worktrees branch from {key}, \
         kit merge lands on it, kit push pushes it",
        path.display()
    ));
    if !pr {
        return Ok(0);
    }
    push_branch(root, &key)?;
    out(&format!(
        "  draft PR: {}",
        ensure_pr(&j, root, &key, Some(&summary))?
    ));
    Ok(0)
}

fn task(root: &Path, summary: &str, body: Option<&str>, kind: Option<&str>) -> R<i32> {
    need_epic_flow(root)?;
    let Some(epic) = active_epic(root) else {
        return Err("no active epic: `kit epic start KEY` first".into());
    };
    let j = Jira::new()?;
    let kind = kind
        .filter(|k| !k.is_empty())
        .unwrap_or(&j.child_type)
        .to_string();
    let key = j.create(summary, &kind, Some(&epic), body)?;
    out(&key);
    err(&format!(
        "filed {key} under {epic}: {} ({}); start its commits with \"{key}: \"",
        one_line(summary),
        j.url(&key)
    ));
    Ok(0)
}

fn status(root: &Path) -> R<i32> {
    need_epic_flow(root)?;
    let (epic, home) = (active_epic(root), home_branch(root));
    let Some(epic) = epic else {
        out(&format!(
            "no active epic; {}'s {home} moves only by PR. `kit epic start KEY` (or --new SUMMARY)",
            name_of(root)
        ));
        return Ok(0);
    };
    let j = Jira::new()?;
    let (summary, st) = match j.issue(&epic)? {
        Some(i) => (i.summary, i.status),
        None => (String::new(), "?".into()),
    };
    let base = format!("refs/remotes/origin/{home}");
    out(&format!("epic {epic}: {summary} [{st}] {}", j.url(&epic)));
    out(&format!(
        "  branch {epic} at {}: ↑{} ↓{} origin/{home}",
        holder(root, &epic).map_or("(no worktree)".to_string(), |p| p.display().to_string()),
        ahead_count(root, &format!("refs/heads/{epic}"), &base),
        ahead_count(root, &base, &format!("refs/heads/{epic}"))
    ));
    let r = gh(
        root,
        &[
            "pr",
            "list",
            "--head",
            &epic,
            "--state",
            "all",
            "--json",
            "url,state,isDraft",
            "--limit",
            "1",
        ],
    )?;
    let prs = if r.code == 0 {
        crate::core::pyjson::loads(if r.stdout.is_empty() { "[]" } else { &r.stdout })
            .map_err(|e| format!("gh pr list: {e}"))?
    } else {
        Py::List(vec![])
    };
    match prs.arr().first() {
        Some(p) => out(&format!(
            "  PR: {} ({})",
            p.at("url").py_str(),
            if p.at("isDraft").truthy() {
                "draft".into()
            } else {
                p.at("state").py_str().to_lowercase()
            }
        )),
        None => out("  PR: none (kit push opens one)"),
    }
    let kids = j.children(&epic)?;
    out(&format!("  {} child issue(s):", kids.len()));
    for (k, (summary, status)) in &kids {
        out(&format!("    {k} [{status}] {summary}"));
    }
    match check_branch(&j, root, &epic, &base) {
        Ok(n) => out(&format!(
            "  {n} commit(s) not on origin/{home}, each naming a child of {epic}"
        )),
        Err(e) => out(&format!("  {e}")),
    }
    Ok(0)
}

fn ready(root: &Path) -> R<i32> {
    need_epic_flow(root)?;
    let Some(epic) = active_epic(root) else {
        return Err("no active epic".into());
    };
    let Some(url) = find_pr(root, &epic)? else {
        return Err(format!("{epic} has no open PR: `kit push` opens one"));
    };
    let r = gh(root, &["pr", "ready", &url])?;
    if r.code != 0 {
        return Err(format!("gh pr ready: {}", either(&r)));
    }
    out(&format!("{url} is ready for review"));
    Ok(0)
}

fn stop(root: &Path) -> R<i32> {
    let epic = active_epic(root);
    let _ = git_out(root, &["config", "--unset", "devkit.mainPinned"], &[], None);
    out(&format!(
        "no active epic{}",
        epic.map_or(String::new(), |e| format!(
            " (was {e}; its branch, worktree and PR stay)"
        ))
    ));
    Ok(0)
}

pub fn run(_cmd: &str, argv: &[String]) -> Outcome {
    if argv.is_empty() || argv[0] == "-h" || argv[0] == "--help" {
        out(USAGE);
        return Outcome::Exit(0);
    }
    let cmd = argv[0].as_str();
    let mut rest: Vec<String> = argv[1..].to_vec();
    let cwd = std::env::current_dir().unwrap_or_default();
    let Some(top) = toplevel(&cwd) else {
        err("kit epic: not in a git checkout");
        return Outcome::Exit(2);
    };
    let root = match root_of(&top).ok_or("not in a git checkout") {
        Ok(r) => r,
        Err(e) => {
            err(&format!("kit epic: {e}"));
            return Outcome::Exit(1);
        }
    };
    let opt = |rest: &mut Vec<String>, name: &str| -> R<Option<String>> {
        let Some(i) = rest.iter().position(|a| a == name) else {
            return Ok(None);
        };
        if i + 1 >= rest.len() {
            return Err(format!("{name} needs a value"));
        }
        let v = rest[i + 1].clone();
        rest.drain(i..i + 2);
        Ok(Some(v))
    };
    let result = (|| -> R<Option<i32>> {
        match cmd {
            "start" => {
                let body = opt(&mut rest, "--body")?;
                let new = opt(&mut rest, "--new")?.filter(|n| !n.is_empty());
                let no_pr = rest.iter().any(|a| a == "--no-pr");
                let args: Vec<&String> = rest.iter().filter(|a| !a.starts_with("--")).collect();
                if new.is_none() && args.len() != 1 {
                    return Err("kit epic start KEY | --new SUMMARY [--body TEXT]".into());
                }
                let key = if new.is_none() {
                    Some(args[0].as_str())
                } else {
                    None
                };
                start(&root, key, new.as_deref(), body.as_deref(), !no_pr).map(Some)
            }
            "task" => {
                let body = opt(&mut rest, "--body")?;
                let kind = opt(&mut rest, "--type")?;
                if rest.is_empty() {
                    return Err("kit epic task SUMMARY [--body TEXT] [--type TYPE]".into());
                }
                task(&root, &rest.join(" "), body.as_deref(), kind.as_deref()).map(Some)
            }
            "status" => status(&root).map(Some),
            "ready" => ready(&root).map(Some),
            "stop" => stop(&root).map(Some),
            _ => Ok(None),
        }
    })();
    match result {
        Ok(Some(code)) => Outcome::Exit(code),
        Ok(None) => {
            err(USAGE);
            Outcome::Exit(2)
        }
        Err(e) => {
            err(&format!("kit epic: {e}"));
            Outcome::Exit(1)
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::core::http::testserver::{json, serve};
    use super::*;
    use std::sync::{Arc, Mutex};

    #[test]
    fn keys_and_adf() {
        assert_eq!(key_of("QF-124: what changed").as_deref(), Some("QF-124"));
        assert_eq!(key_of("[QF-9] x").as_deref(), Some("QF-9"));
        assert_eq!(key_of("QF-9x").as_deref(), None);
        assert_eq!(key_of("plain"), None);
        assert!(is_start("QF-1", "QF-1: start epic: Big"));
        assert_eq!(one_line("  a \n b\t c "), "a b c");
        let d = adf("one\ntwo\n\n  three  \n\n\n");
        assert_eq!(
            dumps_indent(&d, None, false),
            r#"{"type": "doc", "version": 1, "content": [{"type": "paragraph", "content": [{"type": "text", "text": "one"}, {"type": "hardBreak"}, {"type": "text", "text": "two"}]}, {"type": "paragraph", "content": [{"type": "text", "text": "three"}]}]}"#
        );
    }

    /// A Jira with QF-1 (epic), QF-9 (child of QF-50) and whatever gets created.
    type Issues = Arc<Mutex<Vec<(String, Py)>>>;

    fn fake() -> (Jira, Issues) {
        let issues: Issues = Arc::new(Mutex::new(vec![
            (
                "QF-1".into(),
                Py::obj()
                    .with("summary", "Big")
                    .with("type", "Epic")
                    .with("parent", Py::Null),
            ),
            (
                "QF-9".into(),
                Py::obj()
                    .with("summary", "Other")
                    .with("type", "Task")
                    .with("parent", "QF-50"),
            ),
        ]));
        let st = issues.clone();
        let fields = |i: &Py| {
            Py::obj()
                .with("summary", i.at("summary").clone())
                .with("issuetype", Py::obj().with("name", i.at("type").clone()))
                .with("status", Py::obj().with("name", "To Do"))
                .with(
                    "parent",
                    if i.at("parent").truthy() {
                        Py::obj().with("key", i.at("parent").clone())
                    } else {
                        Py::Null
                    },
                )
        };
        let srv = serve(move |r| {
            assert_eq!(
                r.header("Authorization"),
                Some(format!("Basic {}", base64(b"me@x:tok")).as_str())
            );
            let mut st = st.lock().unwrap();
            let body = loads_bytes(&r.body).unwrap_or(Py::Null);
            if r.method == "GET" {
                let key = r
                    .path
                    .trim_start_matches("/rest/api/3/issue/")
                    .split('?')
                    .next()
                    .unwrap()
                    .to_string();
                return match st.iter().find(|(k, _)| *k == key) {
                    Some((k, i)) => json(
                        200,
                        &dumps_indent(
                            &Py::obj()
                                .with("key", k.as_str())
                                .with("fields", fields(i)),
                            None,
                            false,
                        ),
                    ),
                    None => json(404, r#"{"errorMessages": ["Issue does not exist"]}"#),
                };
            }
            if r.path == "/rest/api/3/issue" {
                let f = body.at("fields");
                let key = format!(
                    "{}-{}",
                    f.at("project").at("key").py_str(),
                    100 + st.len() - 2
                );
                st.push((
                    key.clone(),
                    Py::obj()
                        .with("summary", f.at("summary").clone())
                        .with("type", f.at("issuetype").at("name").clone())
                        .with("parent", f.at("parent").at("key").clone()),
                ));
                return json(201, &format!("{{\"key\": \"{key}\"}}"));
            }
            let parent = body
                .at("jql")
                .py_str()
                .split_whitespace()
                .nth(2)
                .unwrap()
                .to_string();
            let issues: Vec<Py> = st
                .iter()
                .filter(|(_, i)| i.at("parent").as_str() == Some(&parent))
                .map(|(k, i)| {
                    Py::obj()
                        .with("key", k.as_str())
                        .with("fields", fields(i))
                })
                .collect();
            json(
                200,
                &dumps_indent(
                    &Py::obj()
                        .with("isLast", true)
                        .with("issues", Py::List(issues)),
                    None,
                    false,
                ),
            )
        });
        let j = Jira {
            site: srv.base.clone(),
            email: "me@x".into(),
            project: "QF".into(),
            child_type: "Task".into(),
            token: RefCell::new(Some("tok".into())),
            children: RefCell::new(HashMap::new()),
        };
        (j, issues)
    }

    #[test]
    fn jira_issue_create_and_children() {
        let (j, issues) = fake();
        let i = j.issue("QF-1").unwrap().unwrap();
        assert_eq!(
            (i.kind.as_str(), i.summary.as_str(), i.parent),
            ("Epic", "Big", None)
        );
        assert!(j.issue("QF-404").unwrap().is_none());
        let k = j
            .create("Do a thing", "Task", Some("QF-1"), Some("why\n\nmore"))
            .unwrap();
        assert_eq!(k, "QF-100");
        assert_eq!(issues.lock().unwrap()[2].1.at("parent").as_str(), Some("QF-1"));
        assert_eq!(
            j.children("QF-1")
                .unwrap()
                .iter()
                .map(|c| c.0.as_str())
                .collect::<Vec<_>>(),
            ["QF-100"]
        );
    }

    #[test]
    fn the_commit_rule() {
        let (j, _) = fake();
        // a commit naming no child gets one filed, the epic's own key is replaced
        assert_eq!(
            prefixed(&j, "QF-1", "Add the x file").unwrap(),
            "QF-100: Add the x file"
        );
        assert_eq!(
            prefixed(&j, "QF-1", "QF-1: more\nbody").unwrap(),
            "QF-101: more\nbody"
        );
        assert_eq!(
            prefixed(&j, "QF-1", "QF-100: kept").unwrap(),
            "QF-100: kept"
        );
        let e = prefixed(&j, "QF-1", "QF-9: not ours").unwrap_err();
        assert!(
            e.contains("QF-9 is not a child of QF-1 (its parent: QF-50)"),
            "{e}"
        );
        assert!(prefixed(&j, "QF-1", "  ")
            .unwrap_err()
            .contains("empty commit message"));
        let subjects: Vec<String> = ["QF-1: start epic: Big", "QF-100: ok", "sneaky", "QF-1: x"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let e = check_subjects(&j, "QF-1", &subjects).unwrap_err();
        assert!(
            e.contains("  sneaky  (no child issue key)\n  QF-1: x  (no child issue key)"),
            "{e}"
        );
        assert!(!e.contains("QF-100: ok"));
    }

    #[test]
    fn merge_rule_files_or_keeps() {
        let (j, _) = fake();
        let subj = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        // squash, no -m: a proposed message naming no child gets one; it becomes the message
        let m = merge_rule_with(&j, "QF-1", true, None, &subj(&["Add x"]), || Ok("Add x".into())).unwrap();
        assert_eq!(m.as_deref(), Some("QF-100: Add x"));
        // a proposed message already naming a child is kept as the default (None)
        let m = merge_rule_with(&j, "QF-1", true, None, &subj(&["QF-100: y"]), || Ok("QF-100: y".into())).unwrap();
        assert_eq!(m, None);
        // -m is always what lands, prefixed when needed; proposed() isn't asked
        let m = merge_rule_with(&j, "QF-1", true, Some("QF-100: z"), &[], || panic!("not asked")).unwrap();
        assert_eq!(m.as_deref(), Some("QF-100: z"));
        // another epic's child is refused
        assert!(merge_rule_with(&j, "QF-1", true, Some("QF-9: no"), &[], || Ok(String::new())).is_err());
        // --no-squash: every subject must already name a child
        assert!(merge_rule_with(&j, "QF-1", false, None, &subj(&["QF-100: ok"]), || panic!("not asked")).unwrap().is_none());
        let e = merge_rule_with(&j, "QF-1", false, None, &subj(&["QF-100: ok", "plain"]), || Ok(String::new())).unwrap_err();
        assert!(e.contains("  plain  (no child issue key)"), "{e}");
    }
}
