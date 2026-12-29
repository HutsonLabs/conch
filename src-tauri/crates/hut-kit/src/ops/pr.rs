//! Pull requests on the repo's own forge (core/forge.rs): GitHub's through `gh`, a Forgejo's (Spaces, Codeberg)
//! through its API. The epic flow and `[land] pr` open theirs here.
//!
//! A repo whose origin names no forge kit knows is asked through `gh`, which knows its own hosts.

use std::path::Path;
use std::process::Command;
use std::time::Duration;

use crate::core::forge::{self, Kind};
use crate::core::pyjson::Py;
use crate::core::run::git;
use crate::core::sys::{code_of, run_capture, text};
use crate::ops::spaces::{self, Spaces};

pub type R<T> = Result<T, String>;

/// How a Forgejo marks a draft: its default work-in-progress prefix.
const WIP: &str = "WIP: ";

/// A pull request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Pr {
    pub url: String,
    /// open, closed or merged.
    pub state: String,
    pub draft: bool,
}

enum Api {
    Gh,
    Forgejo(Spaces),
}

fn api(root: &Path) -> R<Api> {
    let Some(f) = forge::of(root)? else { return Ok(Api::Gh) };
    match f.kind {
        Kind::Github => Ok(Api::Gh),
        Kind::Gitlab => Err(format!("{} is a GitLab: kit can't open merge requests there yet; push the branch and open it on the site", f.host)),
        Kind::Forgejo => {
            let url = git(root, &["remote", "get-url", "origin"]).unwrap_or_default();
            let repo = forge::parse_remote(&url).1.ok_or_else(|| format!("origin names no OWNER/REPO: {url}"))?;
            spaces::client(Some(&repo), Some(&f.host)).map(Api::Forgejo).map_err(|e| e.to_string())
        }
    }
}

struct Gh {
    code: i32,
    stdout: String,
    stderr: String,
}

impl Gh {
    fn words(&self) -> &str {
        if self.stderr.is_empty() { self.stdout.trim() } else { self.stderr.trim() }
    }
}

fn gh(root: &Path, args: &[&str]) -> R<Gh> {
    let mut c = Command::new("gh");
    c.args(args).current_dir(root);
    match run_capture(c, None, Some(Duration::from_secs(60))) {
        Ok(Some(o)) => Ok(Gh { code: code_of(o.status), stdout: text(&o.stdout), stderr: text(&o.stderr) }),
        Ok(None) => Err(format!("gh {} timed out", args.iter().take(2).copied().collect::<Vec<_>>().join(" "))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            Err("`gh` isn't installed: https://cli.github.com, then `gh auth login`".into())
        }
        Err(e) => Err(format!("gh: {e}")),
    }
}

/// Forgejo's newest pull request from this repo's `head`, open only when `open`.
fn forgejo_find(s: &Spaces, head: &str, open: bool) -> R<Option<Py>> {
    let state = if open { "open" } else { "all" };
    let all = s.paged(&s.r(&format!("/pulls?state={state}&sort=newest")), 1000).map_err(|e| e.to_string())?;
    Ok(all.into_iter().find(|p| {
        p.at("head").at("ref").as_str() == Some(head)
            && p.at("head").at("repo").at("full_name").as_str().is_none_or(|n| n.eq_ignore_ascii_case(&s.repo))
    }))
}

fn from_forgejo(p: &Py) -> Pr {
    Pr {
        url: p.at("html_url").py_str(),
        state: if p.at("merged").truthy() { "merged".into() } else { p.at("state").py_str() },
        draft: p.at("draft").truthy() || p.at("title").as_str().is_some_and(|t| t.starts_with(WIP)),
    }
}

/// `head`'s latest pull request: an open one only when `open`, else any.
pub fn find(root: &Path, head: &str, open: bool) -> R<Option<Pr>> {
    match api(root)? {
        Api::Forgejo(s) => Ok(forgejo_find(&s, head, open)?.as_ref().map(from_forgejo)),
        Api::Gh => {
            let state = if open { "open" } else { "all" };
            let r = gh(root, &["pr", "list", "--head", head, "--state", state, "--json", "url,state,isDraft", "--limit", "1"])?;
            if r.code != 0 {
                return Err(format!("gh pr list: {}", r.words()));
            }
            let prs = crate::core::pyjson::loads(if r.stdout.is_empty() { "[]" } else { &r.stdout })
                .map_err(|e| format!("gh pr list: {e}"))?;
            Ok(prs.arr().first().map(|p| Pr {
                url: p.at("url").py_str(),
                state: p.at("state").as_str().unwrap_or("open").to_lowercase(),
                draft: p.at("isDraft").truthy(),
            }))
        }
    }
}

/// The open pull request for `head` (its URL), or a new draft of `head` into `base`.
pub fn draft(root: &Path, head: &str, base: &str, title: &str, body: &str) -> R<String> {
    if let Some(pr) = find(root, head, true)? {
        return Ok(pr.url);
    }
    match api(root)? {
        Api::Forgejo(s) => {
            let data = Py::obj()
                .with("head", head)
                .with("base", base)
                .with("title", format!("{WIP}{title}"))
                .with("body", body);
            let p = s.call("POST", &s.r("/pulls"), Some(&data)).map_err(|e| e.to_string())?;
            Ok(p.at("html_url").py_str())
        }
        Api::Gh => {
            let r = gh(root, &["pr", "create", "--draft", "--base", base, "--head", head, "--title", title, "--body", body])?;
            if r.code != 0 {
                return Err(format!("gh pr create: {}", r.words()));
            }
            Ok(r.stdout.trim().lines().last().unwrap_or("").to_string())
        }
    }
}

/// Mark `head`'s open draft ready for review; its URL, or None when it has no open pull request.
pub fn ready(root: &Path, head: &str) -> R<Option<String>> {
    match api(root)? {
        Api::Forgejo(s) => {
            let Some(p) = forgejo_find(&s, head, true)? else { return Ok(None) };
            let title = p.at("title").py_str();
            if let Some(t) = title.strip_prefix(WIP) {
                s.call("PATCH", &s.r(&format!("/pulls/{}", p.at("number").py_str())), Some(&Py::obj().with("title", t)))
                    .map_err(|e| e.to_string())?;
            }
            Ok(Some(p.at("html_url").py_str()))
        }
        Api::Gh => {
            let Some(pr) = find(root, head, true)? else { return Ok(None) };
            let r = gh(root, &["pr", "ready", &pr.url])?;
            if r.code != 0 {
                return Err(format!("gh pr ready: {}", r.words()));
            }
            Ok(Some(pr.url))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::http::testserver::{json, serve, Req};

    #[test]
    fn a_forgejo_pull_request_is_the_repos_own() {
        let srv = serve(|_: &Req| {
            json(200, r#"[{"number": 1, "title": "x", "state": "open", "html_url": "u1", "head": {"ref": "a", "repo": {"full_name": "fork/R"}}},
                {"number": 2, "title": "WIP: x", "state": "open", "html_url": "u2", "head": {"ref": "a", "repo": {"full_name": "O/R"}}},
                {"number": 3, "title": "y", "state": "closed", "merged": true, "html_url": "u3", "head": {"ref": "b", "repo": {"full_name": "O/R"}}}]"#)
        });
        let s = Spaces::new(&srv.base, "O/R", "t".into());
        let a = from_forgejo(&forgejo_find(&s, "a", true).unwrap().unwrap());
        assert_eq!(a, Pr { url: "u2".into(), state: "open".into(), draft: true });
        let b = from_forgejo(&forgejo_find(&s, "b", false).unwrap().unwrap());
        assert_eq!((b.state.as_str(), b.draft), ("merged", false));
        assert!(forgejo_find(&s, "c", true).unwrap().is_none());
    }
}
