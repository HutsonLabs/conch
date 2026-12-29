//! Forges: the hosts repos live on, what API each speaks, and which secret opens it.
//!
//! `~/.config/devkit/forges.toml` names them, one `[forge.NAME]` each:
//!
//! ```toml
//! [forge.codeberg]
//! kind = "forgejo"          # forgejo | github | gitlab
//! host = "codeberg.org"
//! aliases = []              # other names the host's origins carry
//! secret = "codeberg"       # `kit secret get codeberg`
//! ```
//!
//! Spaces, GitHub, Codeberg and gitlab.com are known without it ([`builtin`]); an entry of the
//! same name replaces one. A repo is on the forge its origin's host names, or the one
//! `[forge] use = "NAME"` in its `.devkit.toml` picks.
//!
//! A token belongs to one forge and goes to no other host: a host no forge names gets none.

use std::path::Path;

use super::config::load_or_default;
use super::run::git;
use super::state::user_config;

/// The API a forge speaks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Forgejo,
    Github,
    Gitlab,
}

impl Kind {
    pub fn parse(s: &str) -> Option<Kind> {
        match s.to_lowercase().as_str() {
            "forgejo" | "gitea" => Some(Kind::Forgejo),
            "github" => Some(Kind::Github),
            "gitlab" => Some(Kind::Gitlab),
            _ => None,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Kind::Forgejo => "forgejo",
            Kind::Github => "github",
            Kind::Gitlab => "gitlab",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Forge {
    pub name: String,
    pub kind: Kind,
    /// Its web host, with a port where it has one.
    pub host: String,
    pub aliases: Vec<String>,
    /// The `kit secret` holding its token; None: its own CLI's login (`gh`).
    pub secret: Option<String>,
}

impl Forge {
    fn new(name: &str, kind: Kind, host: &str, aliases: &[&str], secret: Option<&str>) -> Forge {
        Forge {
            name: name.into(),
            kind,
            host: host.into(),
            aliases: aliases.iter().map(|a| a.to_string()).collect(),
            secret: secret.map(str::to_string),
        }
    }

    /// Whether `host` is this forge's (its own name or an alias), whatever its case.
    pub fn is_at(&self, host: &str) -> bool {
        self.host.eq_ignore_ascii_case(host) || self.aliases.iter().any(|a| a.eq_ignore_ascii_case(host))
    }

    /// Where its API's paths hang off.
    pub fn api(&self) -> String {
        match self.kind {
            Kind::Github if self.host.eq_ignore_ascii_case("github.com") => "https://api.github.com".into(),
            Kind::Github => format!("https://{}/api/v3", self.host),
            _ => format!("https://{}", self.host),
        }
    }
}

/// The forges kit knows with no forges.toml.
pub fn builtin() -> Vec<Forge> {
    vec![
        Forge::new("spaces", Kind::Forgejo, "repos.hutson.cloud", &["spaces.hutson.cloud"], Some("spaces")),
        Forge::new("github", Kind::Github, "github.com", &["ssh.github.com"], None),
        Forge::new("codeberg", Kind::Forgejo, "codeberg.org", &[], Some("codeberg")),
        Forge::new("gitlab", Kind::Gitlab, "gitlab.com", &["altssh.gitlab.com"], None),
    ]
}

/// `[forge.*]` of a parsed forges.toml over the built-in ones. An entry with no host or a kind kit
/// doesn't know is left out, and said on stderr.
pub fn with(cfg: &toml::Table) -> Vec<Forge> {
    let mut all = builtin();
    let Some(entries) = cfg.get("forge").and_then(|f| f.as_table()) else { return all };
    for (name, e) in entries {
        let get = |k: &str| e.get(k).and_then(|v| v.as_str()).map(str::to_string).filter(|v| !v.is_empty());
        let (Some(host), Some(kind)) = (get("host"), get("kind").and_then(|k| Kind::parse(&k))) else {
            eprintln!("kit: forges.toml: [forge.{name}] needs a host and a kind (forgejo, github or gitlab); ignored");
            continue;
        };
        let aliases = e
            .get("aliases")
            .and_then(|a| a.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
            .unwrap_or_default();
        let secret = get("secret").or_else(|| (kind == Kind::Forgejo).then(|| name.clone()));
        all.retain(|f| f.name != *name && !f.is_at(&host));
        all.push(Forge { name: name.clone(), kind, host, aliases, secret });
    }
    all
}

/// Every forge kit knows here.
pub fn all() -> Vec<Forge> {
    with(&user_config("forges.toml"))
}

/// The forge at `host`, if kit knows one.
pub fn at(host: &str) -> Option<Forge> {
    all().into_iter().find(|f| f.is_at(host))
}

/// Whether `host` (perhaps with a port) is this machine.
pub fn is_loopback(host: &str) -> bool {
    let name = if let Some(v6) = host.strip_prefix('[') { v6.split(']').next().unwrap_or("") } else { host.split(':').next().unwrap_or("") };
    matches!(name, "localhost" | "127.0.0.1" | "::1")
}

/// The forge the repo at `root` is on: `[forge] use` in its .devkit.toml, else origin's host.
/// Err: a `use` naming no forge.
pub fn of(root: &Path) -> Result<Option<Forge>, String> {
    let named = load_or_default(root).raw.get("forge").and_then(|f| f.get("use")).and_then(|u| u.as_str()).map(str::to_string);
    if let Some(name) = named {
        return all()
            .into_iter()
            .find(|f| f.name == name)
            .map(Some)
            .ok_or_else(|| format!("[forge] use = {name:?} names no forge kit knows (~/.config/devkit/forges.toml)"));
    }
    let url = git(root, &["remote", "get-url", "origin"]).unwrap_or_default();
    Ok(parse_remote(&url).0.and_then(|h| at(&h)))
}

/// (host, "Owner/repo") from a git remote URL; host keeps an http(s) port, drops an ssh one.
pub fn parse_remote(url: &str) -> (Option<String>, Option<String>) {
    let url = url.trim();
    let (host, path) = if let Some((scheme, rest)) = url.split_once("://") {
        let Some((authority, path)) = rest.split_once('/') else { return (None, None) };
        let host = authority.rsplit('@').next().unwrap_or("");
        let host = match scheme {
            "http" | "https" => host,
            "ssh" => host.split(':').next().unwrap_or(""),
            _ => return (None, None),
        };
        (host, path)
    } else {
        // scp-like: [user@]host:path; `host:22/path` isn't one.
        let Some((head, path)) = url.split_once(':') else { return (None, None) };
        if head.contains('/') || path.split_once('/').is_some_and(|(p, _)| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit())) {
            return (None, None);
        }
        (head.rsplit('@').next().unwrap_or(""), path)
    };
    if host.is_empty() {
        return (None, None);
    }
    let path = path.trim_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path);
    let parts: Vec<&str> = path.split('/').collect();
    let repo = (parts.len() >= 2).then(|| parts[parts.len() - 2..].join("/"));
    (Some(host.to_string()), repo)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg(t: &str) -> Vec<Forge> {
        with(&toml::from_str(t).unwrap())
    }

    #[test]
    fn known_hosts_need_no_config() {
        let all = cfg("");
        let at = |h: &str| all.iter().find(|f| f.is_at(h)).map(|f| (f.name.as_str(), f.kind));
        assert_eq!(at("repos.hutson.cloud"), Some(("spaces", Kind::Forgejo)));
        assert_eq!(at("Spaces.Hutson.Cloud"), Some(("spaces", Kind::Forgejo)));
        assert_eq!(at("codeberg.org"), Some(("codeberg", Kind::Forgejo)));
        assert_eq!(at("github.com"), Some(("github", Kind::Github)));
        assert_eq!(at("example.com"), None);
        assert_eq!(at("github.com.evil.example"), None);
    }

    #[test]
    fn an_entry_adds_or_replaces() {
        let all = cfg("[forge.work]\nkind = \"gitea\"\nhost = \"git.work.example:3000\"\n[forge.spaces]\nkind = \"forgejo\"\nhost = \"new.example\"\nsecret = \"s2\"\n[forge.bad]\nhost = \"x\"\n");
        let work = all.iter().find(|f| f.is_at("git.work.example:3000")).unwrap();
        assert_eq!((work.kind, work.secret.as_deref()), (Kind::Forgejo, Some("work")));
        assert!(!all.iter().any(|f| f.is_at("repos.hutson.cloud")), "spaces was replaced");
        assert!(!all.iter().any(|f| f.name == "bad"));
    }

    #[test]
    fn api_roots() {
        let f = |n: &str| builtin().into_iter().find(|f| f.name == n).unwrap().api();
        assert_eq!(f("github"), "https://api.github.com");
        assert_eq!(f("spaces"), "https://repos.hutson.cloud");
    }

    #[test]
    fn loopback_only_by_name() {
        assert!(is_loopback("127.0.0.1:80") && is_loopback("localhost") && is_loopback("[::1]:9"));
        assert!(!is_loopback("127.0.0.1.evil.example") && !is_loopback("localhost.example"));
    }
}
