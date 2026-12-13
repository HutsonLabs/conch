//! `kit repo-standard audit|adopt`: audit repos against the devkit repo standard, scaffold what's missing.
//!
//! Python: kit/bin/repo-standard (still on PATH; with $KIT_BIN set, or a
//! compiled kit on PATH, it execs `kit repo-standard`). The templates adopt
//! copies are read at run time from the kit checkout's standard/templates/,
//! as the script reads them from beside itself.

use std::collections::BTreeSet;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

use regex::Regex;

use super::util2::{self, Json};
use crate::Outcome;

const SRC: &str = include_str!("../../../../../kit/bin/repo-standard");
const STD_IGNORES: [&str; 6] = [
    ".env",
    ".env.local",
    ".worktrees/x",
    ".claude/worktrees/x",
    ".claude/settings.local.json",
    ".DS_Store",
];
const LOCKFILES: [&str; 10] = [
    "Cargo.lock", "bun.lock", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "uv.lock",
    "poetry.lock", "Package.resolved", "go.sum", "Gemfile.lock",
];
const RUN_BEGIN: &str = "<!-- gen:run:begin -->";
const RUN_END: &str = "<!-- gen:run:end -->";
const SECRETS_SH: &str = r#"#!/bin/sh
# Secret scan over the full history. Required in CI; locally it warns if gitleaks
# isn't installed (brew install gitleaks) rather than blocking the push.
if ! command -v gitleaks >/dev/null 2>&1; then
  if [ -n "${CI:-}" ]; then echo "gitleaks not installed" >&2; exit 1; fi
  echo "secrets: gitleaks not installed locally; skipped (CI still runs it)" >&2
  exit 0
fi
exec gitleaks git --no-banner --redact .
"#;

/// Settings the script reads from its environment and location.
pub struct Ctx {
    pub templates: PathBuf,
    pub spaces_runner: String,
    pub roots: Vec<String>,
    /// Extra environment for git (tests: an isolated config).
    pub git_env: Vec<(String, String)>,
}

impl Ctx {
    fn from_env() -> Ctx {
        let var = |k: &str| std::env::var(k).ok();
        Ctx {
            templates: util2::kit_dir()
                .unwrap_or_else(|| PathBuf::from("kit"))
                .join("standard/templates"),
            spaces_runner: var("STANDARD_RUNNER").unwrap_or_else(|| "macos".into()),
            roots: var("DEVKIT_ROOTS")
                .unwrap_or_else(|| util2::home().join("code").to_string_lossy().into_owned())
                .split_whitespace()
                .map(String::from)
                .collect(),
            git_env: Vec::new(),
        }
    }

    fn git_ran(&self, repo: &Path, args: &[&str]) -> util2::Ran {
        let r = repo.to_string_lossy();
        let mut argv = vec!["git", "-C", &r];
        argv.extend_from_slice(args);
        let envs: Vec<(&str, &str)> = self.git_env.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
        util2::run(&argv, None, &envs).unwrap_or(util2::Ran { code: 127, ..Default::default() })
    }

    /// `git -C repo ARGS`: stdout stripped, "" on failure.
    fn git(&self, repo: &Path, args: &[&str]) -> String {
        let r = self.git_ran(repo, args);
        if r.code == 0 {
            r.stdout.trim().to_string()
        } else {
            String::new()
        }
    }

    fn tracked(&self, repo: &Path) -> Vec<String> {
        // Not stripped: ls-files -z output keeps its NULs.
        let r = self.git_ran(repo, &["ls-files", "-z"]);
        let out = if r.code == 0 { r.stdout.trim().to_string() } else { String::new() };
        out.split('\0').filter(|p| !p.is_empty()).map(String::from).collect()
    }

    fn default_branch(&self, repo: &Path) -> String {
        let r = self.git(repo, &["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"]);
        if !r.is_empty() {
            return r.split_once('/').map_or(String::new(), |(_, b)| b.to_string());
        }
        for b in ["main", "master", "dev"] {
            if !self.git(repo, &["show-ref", "--verify", &format!("refs/heads/{b}")]).is_empty() {
                return b.into();
            }
        }
        let cur = self.git(repo, &["branch", "--show-current"]);
        if cur.is_empty() { "main".into() } else { cur }
    }

    fn forge_of(&self, repo: &Path) -> String {
        if self.git(repo, &["remote", "get-url", "origin"]).contains("github.com") {
            "github".into()
        } else {
            "spaces".into()
        }
    }

    fn find_repos(&self) -> Vec<PathBuf> {
        let mut out = Vec::new();
        for root in &self.roots {
            let base = util2::expanduser(root);
            let mut found: Vec<PathBuf> = fs::read_dir(&base)
                .map(|rd| rd.flatten().map(|e| e.path().join(".git")).filter(|g| g.exists()).collect())
                .unwrap_or_default();
            found.sort();
            out.extend(found.into_iter().filter(|g| g.is_dir()).map(|g| g.parent().unwrap().to_path_buf()));
        }
        out
    }
}

/// `read_text(errors="ignore")`.
fn read_lossy(p: &Path) -> Option<String> {
    let b = fs::read(p).ok()?;
    Some(String::from_utf8_lossy(&b).replace('\u{FFFD}', ""))
}

fn dirname(f: &str) -> &str {
    f.rfind('/').map_or("", |i| &f[..i])
}

fn basename(f: &str) -> &str {
    f.rfind('/').map_or(f, |i| &f[i + 1..])
}

// ---------------------------------------------------------------- detection

#[derive(Debug, Clone)]
struct Js {
    dir: String,
    pm: &'static str,
    scripts: Vec<String>,
}

#[derive(Debug, Clone)]
struct Info {
    files: Vec<String>,
    rust: bool,
    rust_deny: bool,
    rust_lock: bool,
    js: Vec<Js>,
    swift: bool,
    swift_pkg: bool,
    swift_format: bool,
    python: bool,
    shell: bool,
}

fn package_dirs(files: &[String]) -> Vec<String> {
    let mut dirs: Vec<String> = files
        .iter()
        .filter(|f| basename(f) == "package.json" && !f.contains("node_modules") && f.matches('/').count() <= 2)
        .map(|f| dirname(f).to_string())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    dirs.sort_by(|a, b| (a.matches('/').count(), a).cmp(&(b.matches('/').count(), b)));
    dirs
}

fn detect(ctx: &Ctx, repo: &Path) -> Info {
    let files = ctx.tracked(repo);
    let names: BTreeSet<&str> = files.iter().map(String::as_str).collect();
    let mut js = Vec::new();
    for d in package_dirs(&files) {
        let base = if d.is_empty() { String::new() } else { format!("{d}/") };
        let has = |f: &str| names.contains(format!("{base}{f}").as_str());
        let pm = if has("bun.lock") || has("bun.lockb") {
            "bun"
        } else if has("pnpm-lock.yaml") {
            "pnpm"
        } else {
            "npm"
        };
        let scripts = read_lossy(&repo.join(&base).join("package.json"))
            .and_then(|t| util2::parse_json(&t).ok())
            .and_then(|j| j.get("scripts").and_then(Json::as_obj).map(|o| o.iter().map(|(k, _)| k.clone()).collect()))
            .unwrap_or_default();
        js.push(Js { dir: d, pm, scripts });
    }
    Info {
        rust: names.contains("Cargo.toml"),
        rust_deny: names.contains("deny.toml"),
        rust_lock: names.contains("Cargo.lock"),
        js,
        swift: files.iter().any(|f| f.ends_with(".swift") || f.ends_with("project.yml") || f.ends_with("Package.swift")),
        swift_pkg: names.contains("Package.swift"),
        swift_format: names.contains(".swift-format"),
        python: names.contains("pyproject.toml"),
        shell: files.iter().any(|f| f.ends_with(".sh")),
        files,
    }
}

// ---------------------------------------------------------------- audit

/// `fnmatch.fnmatchcase(name, pat)`.
pub fn fnmatchcase(name: &str, pat: &str) -> bool {
    let p: Vec<char> = pat.chars().collect();
    let mut re = String::from("(?s)^");
    let mut i = 0;
    while i < p.len() {
        let c = p[i];
        i += 1;
        match c {
            '*' => re.push_str(".*"),
            '?' => re.push('.'),
            '[' => {
                let mut j = i;
                if j < p.len() && p[j] == '!' {
                    j += 1;
                }
                if j < p.len() && p[j] == ']' {
                    j += 1;
                }
                while j < p.len() && p[j] != ']' {
                    j += 1;
                }
                if j >= p.len() {
                    re.push_str("\\[");
                } else {
                    let mut body: String = p[i..j].iter().collect();
                    i = j + 1;
                    let neg = body.starts_with('!');
                    if neg {
                        body.remove(0);
                    }
                    let mut set = String::from(if neg { "[^" } else { "[" });
                    for ch in body.chars() {
                        if matches!(ch, '\\' | '[' | ']' | '^' | '&' | '~') {
                            set.push('\\');
                        }
                        set.push(ch);
                    }
                    set.push(']');
                    re.push_str(&set);
                }
            }
            c => re.push_str(&regex::escape(&c.to_string())),
        }
    }
    re.push('$');
    Regex::new(&re).is_ok_and(|r| r.is_match(name))
}

fn str_or_list(v: Option<&Json>) -> Vec<String> {
    match v {
        Some(Json::Str(s)) => vec![s.clone()],
        Some(Json::Arr(a)) => a.iter().filter_map(|x| x.as_str().map(String::from)).collect(),
        _ => Vec::new(),
    }
}

/// Tracked files something regenerates: lockfiles, [[derive]] outputs, [[merge]] paths.
fn generated_files(repo: &Path, files: &[String]) -> Vec<String> {
    let cfg = repo.join(".devkit.toml");
    let cfg = if cfg.is_file() {
        fs::read_to_string(&cfg).ok().and_then(|t| util2::parse_toml(&t).ok()).unwrap_or(Json::obj())
    } else {
        Json::obj()
    };
    let mut globs = Vec::new();
    for (table, key) in [("derive", "outputs"), ("merge", "path")] {
        for d in cfg.get(table).and_then(Json::as_arr).into_iter().flatten() {
            globs.extend(str_or_list(d.get(key)));
        }
    }
    files
        .iter()
        .filter(|f| LOCKFILES.contains(&basename(f)) || globs.iter().any(|g| fnmatchcase(f, g)))
        .cloned()
        .collect()
}

/// Generated files with no merge driver in .gitattributes.
fn without_driver(ctx: &Ctx, repo: &Path, files: &[String]) -> Vec<String> {
    let gen = generated_files(repo, files);
    if gen.is_empty() {
        return Vec::new();
    }
    let mut args = vec!["check-attr", "-z", "merge", "--"];
    args.extend(gen.iter().map(String::as_str));
    let out = ctx.git_ran(repo, &args).stdout;
    let f: Vec<&str> = out.split('\0').collect();
    let mut have = BTreeSet::new();
    let mut i = 0;
    while i + 2 < f.len() {
        if !matches!(f[i + 2], "unspecified" | "unset" | "set" | "") {
            have.insert(f[i]);
        }
        i += 3;
    }
    gen.iter().filter(|g| !have.contains(g.as_str())).cloned().collect()
}

/// `len(re.findall(r"uses:\s*(?!actions/checkout|\./)", text))`.
fn count_uses(text: &str) -> usize {
    let mut n = 0;
    let mut rest = text;
    while let Some(i) = rest.find("uses:") {
        let after = &rest[i + 5..];
        let ws = after.len() - after.trim_start().len();
        let next = &after[ws..];
        // With any whitespace, \s* backtracks onto it and the lookahead passes.
        if ws > 0 || !(next.starts_with("actions/checkout") || next.starts_with("./")) {
            n += 1;
        }
        rest = &after[ws..];
    }
    n
}

fn gate_state(repo: &Path, names: &BTreeSet<&str>) -> &'static str {
    if !names.contains("scripts/gate") {
        return "-";
    }
    if util2::access_x(&repo.join("scripts/gate")) { "Y" } else { "~" }
}

fn run_index_state(repo: &Path, names: &BTreeSet<&str>) -> &'static str {
    let doc = ["AGENTS.md", "CLAUDE.md"].into_iter().find(|f| names.contains(f));
    let text = doc.and_then(|d| read_lossy(&repo.join(d))).unwrap_or_default();
    if !text.contains(RUN_BEGIN) || !text.contains(RUN_END) {
        return "-";
    }
    let Some(toml) = read_lossy(&repo.join(".devkit.toml")) else {
        return "~";
    };
    let doc = doc.unwrap();
    // re.split(r"(?m)^(?=\s*\[)", toml): chunks start at line starts followed by \s*[.
    let starts_table = Regex::new(r"\A\s*\[").unwrap();
    let mut cuts = vec![0];
    for (i, _) in toml.char_indices() {
        if (i == 0 || toml.as_bytes()[i - 1] == b'\n') && starts_table.is_match(&toml[i..]) {
            cuts.push(i);
        }
    }
    cuts.push(toml.len());
    let check = Regex::new(r"\A\s*\[\[(derive|splice|check)\]\]").unwrap();
    for w in cuts.windows(2) {
        let table = &toml[w[0]..w[1]];
        if check.is_match(table) && table.contains(doc) {
            return "Y";
        }
    }
    "~"
}

fn audit_repo(ctx: &Ctx, repo: &Path) -> Vec<(&'static str, String)> {
    let files = ctx.tracked(repo);
    let names: BTreeSet<&str> = files.iter().map(String::as_str).collect();
    let hp = ctx.git(repo, &["config", "core.hooksPath"]);
    let forge = ctx.forge_of(repo);
    let yml = |f: &str| f.ends_with(".yml") || f.ends_with(".yaml");
    let gh_wf: Vec<&String> = files.iter().filter(|f| f.starts_with(".github/workflows/") && yml(f)).collect();
    let sp_wf = files.iter().any(|f| f.starts_with(".workflows/") && yml(f));
    let ci = if forge == "spaces" {
        if sp_wf {
            "Y".to_string()
        } else if !gh_wf.is_empty() {
            let bad: usize = gh_wf.iter().map(|f| count_uses(&read_lossy(&repo.join(f)).unwrap_or_default())).sum();
            if bad > 0 { format!("gh({bad})") } else { "gh".into() }
        } else {
            "-".into()
        }
    } else if gh_wf.is_empty() {
        "-".into()
    } else {
        "Y".into()
    };
    let mut args = vec!["-c", "core.excludesFile=/dev/null", "check-ignore", "--no-index"];
    args.extend(STD_IGNORES);
    let ignored = ctx.git_ran(repo, &args).stdout.split_whitespace().count();
    let config_like = Regex::new(r"(^|/)(\.claude/|\.mcp\.json$|\.githooks/|scripts/hooks/|\.github/)").unwrap();
    let abs_hits = files
        .iter()
        .filter(|f| config_like.is_match(f))
        .filter(|f| read_lossy(&repo.join(f)).is_some_and(|t| t.contains("/Users/")))
        .count();
    let ok = |b: bool| if b { "Y" } else { "-" }.to_string();
    let any = |re: &str| {
        let r = Regex::new(re).unwrap();
        files.iter().any(|f| r.is_match(f))
    };
    let hooks = if hp == ".githooks" && files.iter().any(|f| f.starts_with(".githooks/")) {
        "Y"
    } else if hp.starts_with('/') {
        "abs"
    } else if !hp.is_empty() || files.iter().any(|f| f.starts_with(".githooks/") || f.starts_with("scripts/git-hooks/")) {
        "~"
    } else {
        "-"
    };
    let license = Regex::new(r"(?i)^LICEN[CS]E").unwrap();
    let merge = if generated_files(repo, &files).is_empty() {
        "n/a".to_string()
    } else {
        let nd = without_driver(ctx, repo, &files);
        if nd.is_empty() { "Y".into() } else { format!("-({})", nd.len()) }
    };
    vec![
        ("forge", forge.clone()),
        ("agents.md", ok(names.contains("AGENTS.md") || names.contains("CLAUDE.md"))),
        ("claude-cfg", ok(names.contains(".claude/settings.json"))),
        ("no-local-cfg", ok(!names.contains(".claude/settings.local.json"))),
        ("hooks", hooks.into()),
        (
            "check.sh",
            ok(names.contains("scripts/check.sh")
                || files.iter().any(|f| f.starts_with("xtask/"))
                || any(r"(^|/)(check|gates)\.sh$")),
        ),
        ("bootstrap", ok(any(r"(^|/)(bootstrap|setup)\.sh$"))),
        ("attribution", ok(files.iter().any(|f| f.contains("attribution")))),
        ("ci", ci),
        (
            "dependabot",
            if forge == "spaces" {
                "n/a".into()
            } else {
                ok(names.contains(".github/dependabot.yml") || names.contains("renovate.json"))
            },
        ),
        ("gitignore", format!("{ignored}/{}", STD_IGNORES.len())),
        ("editorconfig", ok(names.contains(".editorconfig"))),
        ("license", ok(files.iter().filter(|f| !f.contains('/')).any(|f| license.is_match(basename(f))))),
        ("pr-tmpl", ok(files.iter().any(|f| f.to_lowercase().contains("pull_request_template")))),
        ("no-abs-paths", if abs_hits == 0 { "Y".into() } else { format!("-({abs_hits})") }),
        ("gate", gate_state(repo, &names).into()),
        ("run-index", run_index_state(repo, &names).into()),
        ("merge-drivers", merge),
    ]
}

fn pad(s: &str, w: usize) -> String {
    format!("{s}{}", " ".repeat(w.saturating_sub(s.chars().count())))
}

fn resolve(p: &str) -> PathBuf {
    util2::realpath(&util2::expanduser(p))
}

fn name_of(p: &Path) -> String {
    p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

fn cmd_audit(ctx: &Ctx, args: &[String], out: &mut Vec<String>) -> i32 {
    let repos: Vec<PathBuf> = if args.is_empty() {
        ctx.find_repos()
    } else {
        args.iter().map(|a| resolve(a)).collect()
    };
    let rows: Vec<(String, Vec<(&str, String)>)> = repos.iter().map(|r| (name_of(r), audit_repo(ctx, r))).collect();
    if rows.is_empty() {
        out.push("no repos found".into());
        return 1;
    }
    let cols: Vec<&str> = rows[0].1.iter().map(|(c, _)| *c).collect();
    let w = rows.iter().map(|(n, _)| n.chars().count()).max().unwrap_or(0);
    out.push(format!("{}  {}", pad("repo", w), cols.join("  ")));
    for (name, res) in &rows {
        let cells: Vec<String> = res.iter().map(|(c, v)| pad(v, c.len())).collect();
        out.push(format!("{}  {}", pad(name, w), cells.join("  ")));
    }
    let all = format!("{}/{}", STD_IGNORES.len(), STD_IGNORES.len());
    let good = ["Y", "n/a", "spaces", "github", all.as_str()];
    let full = rows.iter().filter(|(_, r)| r.iter().all(|(_, v)| good.contains(&v.as_str()))).count();
    out.push(format!(
        "\n{full}/{} repos fully conform. Y=present  -=missing  ~=present but inactive  abs=absolute hooksPath",
        rows.len()
    ));
    out.push("gate: scripts/gate (--affected --fix --json contract)  run-index: AGENTS.md gen:run block; ~ = nothing keeps it fresh".into());
    out.push("ci on Spaces: gh(N) = only .github/workflows, with N `uses:` actions the spacer runner can't run".into());
    out.push("merge-drivers: -(N) = N committed generated files (lockfiles, [[derive]]/[[merge]] outputs) with no merge=kit-regen (or other driver) in .gitattributes".into());
    0
}

// ---------------------------------------------------------------- adopt

fn check_steps(info: &Info) -> Vec<String> {
    let mut s: Vec<String> = Vec::new();
    if info.rust {
        let locked = if info.rust_lock { " --locked" } else { "" };
        s.push("step fmt       -              cargo fmt --all -- --check".into());
        s.push(format!("step clippy    slow           cargo clippy --workspace --all-targets{locked} -- -D warnings"));
        s.push(format!("step test      slow           cargo test --workspace{locked}"));
        if info.rust_deny {
            s.push("step deny      slow           cargo deny check".into());
        }
    }
    for p in &info.js {
        let d = if p.dir.is_empty() { "." } else { p.dir.as_str() };
        let tag = if p.dir.is_empty() { String::new() } else { format!("-{}", p.dir.replace('/', "-")) };
        let run = match p.pm {
            "bun" => format!("bun run --cwd {d}"),
            "pnpm" => format!("pnpm -C {d}"),
            _ => format!("npm --prefix {d} run"),
        };
        for (script, flags) in [("typecheck", "-"), ("lint", "-"), ("test", "slow"), ("build", "slow")] {
            if p.scripts.iter().any(|x| x == script) {
                s.push(format!("step {} {} {run} {script}", pad(&format!("{script}{tag}"), 10), pad(flags, 14)));
            }
        }
    }
    if info.swift && info.swift_format {
        s.push("step swiftfmt   -              swift format lint --strict --recursive .".into());
    }
    if info.swift_pkg {
        s.push("step swifttest  slow           swift test".into());
    }
    if info.python {
        s.push("step ruff       -              ruff check .".into());
        s.push("step ruff-fmt   -              ruff format --check .".into());
    }
    if info.shell {
        s.push("step shellcheck -              sh -c 'git ls-files -z \"*.sh\" | xargs -0 shellcheck -S warning'".into());
    }
    s.push("step attribution slow          python3 scripts/gates/attribution.py files --all".into());
    s.push("step secrets    slow           scripts/gates/secrets.sh".into());
    s.into_iter().map(|x| format!("  {x}")).collect()
}

fn gate_langs(info: &Info) -> Vec<&'static str> {
    [
        ("rust", info.rust),
        ("js", !info.js.is_empty()),
        ("swift", info.swift),
        ("python", info.python),
        ("shell", info.shell),
    ]
    .into_iter()
    .filter(|(_, on)| *on)
    .map(|(l, _)| l)
    .collect()
}

fn install_step(p: &Js) -> String {
    let d = if p.dir.is_empty() { "." } else { p.dir.as_str() };
    let cmd = match p.pm {
        "bun" => "bun install --frozen-lockfile",
        "pnpm" => "pnpm install --frozen-lockfile",
        _ => "npm ci",
    };
    format!("      - run: {cmd}\n        working-directory: {d}\n")
}

fn ci_setup(info: &Info) -> (String, String) {
    let runner = if info.swift { "macos-latest" } else { "ubuntu-latest" };
    let mut steps = String::new();
    if info.rust {
        steps.push_str("      - uses: dtolnay/rust-toolchain@stable\n        with:\n          components: rustfmt, clippy\n");
        if info.rust_deny {
            steps.push_str("      - uses: taiki-e/install-action@v2\n        with:\n          tool: cargo-deny\n");
        }
    }
    let pms: BTreeSet<&str> = info.js.iter().map(|p| p.pm).collect();
    if pms.contains("bun") {
        steps.push_str("      - uses: oven-sh/setup-bun@v2\n");
    }
    if pms.contains("npm") || pms.contains("pnpm") {
        steps.push_str("      - uses: actions/setup-node@v4\n        with:\n          node-version: lts/*\n");
    }
    if pms.contains("pnpm") {
        steps.push_str("      - uses: pnpm/action-setup@v4\n");
    }
    for p in &info.js {
        steps.push_str(&install_step(p));
    }
    if info.python {
        steps.push_str("      - uses: astral-sh/setup-uv@v6\n      - run: uv tool install ruff\n");
    }
    steps.push_str("      - uses: taiki-e/install-action@v2\n        with:\n          tool: gitleaks\n");
    (runner.into(), steps)
}

fn spaces_setup(info: &Info) -> String {
    info.js.iter().map(install_step).collect()
}

fn dependabot(info: &Info) -> String {
    let mut eco: Vec<(String, String)> = vec![("github-actions".into(), "/".into())];
    if info.rust {
        eco.push(("cargo".into(), "/".into()));
    }
    for p in &info.js {
        eco.push((if p.pm == "bun" { "bun" } else { "npm" }.into(), format!("/{}", p.dir)));
    }
    if info.python {
        eco.push(("pip".into(), "/".into()));
    }
    let mut out = vec!["version: 2".to_string(), "updates:".to_string()];
    for (e, d) in eco {
        out.push(format!("  - package-ecosystem: {e}"));
        out.push(format!("    directory: \"{d}\""));
        out.push("    schedule:".into());
        out.push("      interval: weekly".into());
        out.push("    open-pull-requests-limit: 5".into());
    }
    out.join("\n") + "\n"
}

/// Python's repr of a list of str.
fn py_list(items: &[&str]) -> String {
    let inner: Vec<String> = items.iter().map(|s| super::secret::py_repr(s)).collect();
    format!("[{}]", inner.join(", "))
}

fn exists_or_link(p: &Path) -> bool {
    p.exists() || fs::symlink_metadata(p).is_ok_and(|m| m.file_type().is_symlink())
}

/// `adopt`'s output lines and exit code; errors go to `err`.
fn cmd_adopt(ctx: &Ctx, args: &[String], out: &mut Vec<String>, err: &mut Vec<String>) -> i32 {
    let (mut dry, mut only, mut forge_override, mut pos) = (false, None::<BTreeSet<String>>, String::new(), Vec::new());
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--dry-run" => dry = true,
            "--only" => only = Some(it.next().map_or("", String::as_str).split(',').map(String::from).collect()),
            "--forge" => forge_override = it.next().cloned().unwrap_or_default(),
            _ => pos.push(a.clone()),
        }
    }
    if pos.is_empty() {
        out.push(util2::docstring(SRC));
        return 2;
    }
    let repo = resolve(&pos[0]);
    if !repo.join(".git").exists() {
        err.push(format!("{} is not a git repo", repo.display()));
        return 2;
    }
    let info = detect(ctx, &repo);
    let branch = ctx.default_branch(&repo);
    let forge = if forge_override.is_empty() { ctx.forge_of(&repo) } else { forge_override };
    let (runner, setup) = if forge == "spaces" {
        (ctx.spaces_runner.clone(), spaces_setup(&info))
    } else {
        ci_setup(&info)
    };
    let subst: Vec<(String, String)> = vec![
        ("@REPO@".into(), name_of(&repo)),
        ("@DEFAULT_BRANCH@".into(), branch.clone()),
        ("@RUNNER@".into(), runner.clone()),
        ("@SETUP@".into(), setup),
        ("LANGS = None  # @LANGS@".into(), format!("LANGS = {}  #", py_list(&gate_langs(&info)))),
        (
            "  true # @STEPS@ (repo-standard adopt replaces this line with detected steps)\n".into(),
            check_steps(&info).join("\n") + "\n",
        ),
    ];
    let mut actions: Vec<String> = Vec::new();
    let want = |key: &str| only.as_ref().is_none_or(|o| o.contains(key));
    let tpl = |rel: &str| fs::read_to_string(ctx.templates.join(rel)).unwrap_or_default();
    let put = |actions: &mut Vec<String>, rel: &str, content: String, mode: u32, key: &str| {
        if !want(key) {
            return;
        }
        let dest = repo.join(rel);
        if exists_or_link(&dest) {
            actions.push(format!("  keep    {rel} (exists)"));
            return;
        }
        let mut content = content;
        for (k, v) in &subst {
            content = content.replace(k.as_str(), v);
        }
        actions.push(format!("  add     {rel}"));
        if !dry {
            if let Some(p) = dest.parent() {
                let _ = fs::create_dir_all(p);
            }
            let _ = fs::write(&dest, content);
            let _ = fs::set_permissions(&dest, fs::Permissions::from_mode(mode));
        }
    };
    let has_agents = repo.join("AGENTS.md").exists() || repo.join("CLAUDE.md").exists();
    if !has_agents {
        put(&mut actions, "AGENTS.md", tpl("AGENTS.md"), 0o644, "agents");
        put(&mut actions, "CLAUDE.md", tpl("CLAUDE.md"), 0o644, "agents");
    } else {
        actions.push("  keep    AGENTS.md/CLAUDE.md (exists; compare with standard/templates/AGENTS.md)".into());
    }
    put(&mut actions, ".claude/settings.json", tpl(".claude/settings.json"), 0o644, "claude");
    put(&mut actions, ".editorconfig", tpl(".editorconfig"), 0o644, "editorconfig");
    for h in ["pre-commit", "commit-msg", "pre-push"] {
        let rel = format!(".githooks/{h}");
        put(&mut actions, &rel, tpl(&rel), 0o755, "hooks");
    }
    put(&mut actions, "scripts/check.sh", tpl("scripts/check.sh"), 0o755, "check.sh");
    put(&mut actions, "scripts/gate", tpl("scripts/gate"), 0o755, "gate");
    put(&mut actions, ".devkit.toml", tpl(".devkit.toml"), 0o644, "devkit");
    put(&mut actions, "scripts/bootstrap.sh", tpl("scripts/bootstrap.sh"), 0o755, "bootstrap");
    put(&mut actions, "scripts/gates/attribution.py", tpl("scripts/gates/attribution.py"), 0o755, "attribution");
    put(&mut actions, "scripts/gates/attribution-allow.txt", tpl("scripts/gates/attribution-allow.txt"), 0o644, "attribution");
    put(&mut actions, "scripts/gates/secrets.sh", SECRETS_SH.into(), 0o755, "secrets");
    if forge == "spaces" {
        if info.files.iter().any(|f| f.starts_with(".workflows/")) && want("ci") {
            actions.push("  keep    .workflows (Spaces CI exists; make sure it runs scripts/check.sh)".into());
        } else {
            put(&mut actions, ".workflows/check.yml", tpl(".workflows/check.yml"), 0o644, "ci");
            if info.files.iter().any(|f| f.starts_with(".github/workflows/")) && want("ci") {
                actions.push("  NOTE    .github/workflows is now ignored by Spaces; port anything still needed to run: steps in .workflows/".into());
            }
        }
    } else {
        if info.files.iter().any(|f| f.starts_with(".github/workflows/")) && want("ci") {
            actions.push("  keep    .github/workflows (CI exists; make sure it runs scripts/check.sh)".into());
        } else {
            put(&mut actions, ".github/workflows/check.yml", tpl(".github/workflows/check.yml"), 0o644, "ci");
        }
        put(&mut actions, ".github/dependabot.yml", dependabot(&info), 0o644, "dependabot");
    }
    put(&mut actions, ".github/pull_request_template.md", tpl(".github/pull_request_template.md"), 0o644, "pr-tmpl");

    if want("gitignore") {
        let gi = repo.join(".gitignore");
        let cur = if gi.exists() { fs::read_to_string(&gi).unwrap_or_default() } else { String::new() };
        let lines: BTreeSet<&str> = cur.lines().collect();
        let std_tpl = tpl(".gitignore.standard");
        let block: Vec<&str> = std_tpl
            .lines()
            .filter(|l| !l.is_empty() && (l.starts_with('#') || !lines.contains(l)))
            .collect();
        let new: Vec<&str> = block.iter().copied().filter(|l| !l.starts_with('#')).collect();
        if !new.is_empty() {
            actions.push(format!("  append  .gitignore: {}", new.join(", ")));
            if !dry {
                let sep = if cur.trim().is_empty() { "" } else { "\n\n" };
                let _ = fs::write(&gi, format!("{}{sep}{}\n", cur.trim_end_matches('\n'), block.join("\n")));
            }
        }
    }

    if want("hooks") {
        let hp = ctx.git(&repo, &["config", "core.hooksPath"]);
        if hp.is_empty() {
            actions.push("  config  core.hooksPath=.githooks".into());
            if !dry {
                ctx.git(&repo, &["config", "core.hooksPath", ".githooks"]);
            }
        } else if hp != ".githooks" {
            actions.push(format!(
                "  WARN    core.hooksPath is {}; left alone (standard is relative .githooks)",
                super::secret::py_repr(&hp)
            ));
        }
    }

    if info.files.iter().any(|f| f == ".claude/settings.local.json") {
        actions.push("  WARN    .claude/settings.local.json is tracked; run: git rm --cached .claude/settings.local.json".into());
    }
    let license = Regex::new(r"(?i)^LICEN[CS]E").unwrap();
    let any_license = fs::read_dir(&repo)
        .map(|rd| rd.flatten().any(|e| license.is_match(&e.file_name().to_string_lossy())))
        .unwrap_or(false);
    if !repo.join("LICENSE").exists() && !any_license {
        actions.push("  TODO    no LICENSE (pick one deliberately; not scaffolded)".into());
    }

    out.push(format!(
        "{} ({}; forge {forge}, default branch {branch}, CI runner {runner})",
        repo.display(),
        if dry { "dry run" } else { "applied" }
    ));
    out.push(actions.join("\n"));
    if !dry {
        out.push("\nnext: review `git status`, edit AGENTS.md, run scripts/bootstrap.sh && scripts/check.sh, commit on a branch".into());
    }
    0
}

pub fn run(_cmd: &str, args: &[String]) -> Outcome {
    if args.is_empty() || args[0] == "-h" || args[0] == "--help" {
        util2::println(&util2::docstring(SRC));
        return Outcome::Exit(0);
    }
    let ctx = Ctx::from_env();
    let (mut out, mut err) = (Vec::new(), Vec::new());
    let code = match args[0].as_str() {
        "audit" => cmd_audit(&ctx, &args[1..], &mut out),
        "adopt" => cmd_adopt(&ctx, &args[1..], &mut out, &mut err),
        _ => {
            util2::eprintln(&util2::docstring(SRC));
            return Outcome::Exit(2);
        }
    };
    for l in out {
        util2::println(&l);
    }
    for l in err {
        util2::eprintln(&l);
    }
    Outcome::Exit(code)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::secret::tests::tempdir;

    fn test_ctx(home: &Path) -> Ctx {
        let cfg = home.join(".gitconfig");
        fs::write(&cfg, "[user]\n\tname = t\n\temail = t@example.com\n[init]\n\tdefaultBranch = main\n").unwrap();
        Ctx {
            templates: PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../kit/standard/templates")),
            spaces_runner: "macos".into(),
            roots: vec![],
            git_env: vec![
                ("GIT_CONFIG_GLOBAL".into(), cfg.to_string_lossy().into_owned()),
                ("GIT_CONFIG_NOSYSTEM".into(), "1".into()),
                ("HOME".into(), home.to_string_lossy().into_owned()),
            ],
        }
    }

    fn repo(ctx: &Ctx, root: &Path, files: &[(&str, &str)]) -> PathBuf {
        let r = root.join("repo");
        fs::create_dir_all(&r).unwrap();
        for (rel, text) in files {
            let p = r.join(rel);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, text).unwrap();
        }
        for args in [vec!["init", "-q", "-b", "main"], vec!["add", "-A"], vec!["commit", "-q", "-m", "init"]] {
            assert_eq!(ctx.git_ran(&r, &args).code, 0, "{args:?}");
        }
        r
    }

    fn col(out: &[String], name: &str) -> String {
        let head: Vec<&str> = out[0].split_whitespace().collect();
        let i = head.iter().position(|c| *c == name).unwrap();
        out[1].split_whitespace().nth(i).unwrap().to_string()
    }

    #[test]
    fn adopt_scaffolds_and_never_overwrites() {
        let root = tempdir("std-adopt");
        fs::create_dir_all(root.join("home")).unwrap();
        let ctx = test_ctx(&root.join("home"));
        let r = repo(
            &ctx,
            &root,
            &[
                ("ui/package.json", r#"{"scripts":{"typecheck":"true","test":"true"}}"#),
                ("ui/bun.lock", ""),
                ("run.sh", "#!/bin/sh\necho hi\n"),
                ("AGENTS.md", "# mine\n"),
            ],
        );
        let rs = r.to_string_lossy().into_owned();
        let (mut out, mut err) = (vec![], vec![]);
        assert_eq!(cmd_adopt(&ctx, std::slice::from_ref(&rs), &mut out, &mut err), 0, "{err:?}");
        let check = fs::read_to_string(r.join("scripts/check.sh")).unwrap();
        assert!(util2::is_executable(&r.join("scripts/check.sh")));
        assert!(check.contains("bun run --cwd ui typecheck") && check.contains("shellcheck"), "{check}");
        assert_eq!(fs::read_to_string(r.join("AGENTS.md")).unwrap(), "# mine\n");
        assert_eq!(ctx.git(&r, &["config", "core.hooksPath"]), ".githooks");
        assert!(fs::read_to_string(r.join(".gitignore")).unwrap().lines().any(|l| l == ".worktrees/"));
        let ci = fs::read_to_string(r.join(".workflows/check.yml")).unwrap();
        assert!(ci.contains("bun install --frozen-lockfile") && ci.contains("runs-on: macos"));
        assert!(!r.join(".github/workflows/check.yml").exists() && !r.join(".github/dependabot.yml").exists());
        assert!(fs::read_to_string(r.join("scripts/gate")).unwrap().contains("\nLANGS = ['js', 'shell']  # None = detect"));
        let args: Vec<String> = [rs.as_str(), "--forge", "github", "--only", "ci,dependabot"].map(String::from).to_vec();
        assert_eq!(cmd_adopt(&ctx, &args, &mut vec![], &mut vec![]), 0);
        let dep = fs::read_to_string(r.join(".github/dependabot.yml")).unwrap();
        assert!(dep.contains("ecosystem: bun") && dep.contains("github-actions"));
        assert!(fs::read_to_string(r.join(".github/workflows/check.yml")).unwrap().contains("setup-bun"));
        fs::write(r.join(".editorconfig"), "custom\n").unwrap();
        let mut out = vec![];
        cmd_adopt(&ctx, &[rs.clone(), "--dry-run".into()], &mut out, &mut vec![]);
        assert!(out[0].ends_with("(dry run; forge spaces, default branch main, CI runner macos)"), "{out:?}");
        assert!(out[1].contains("  keep    .editorconfig (exists)"));
        cmd_adopt(&ctx, std::slice::from_ref(&rs), &mut vec![], &mut vec![]);
        assert_eq!(fs::read_to_string(r.join(".editorconfig")).unwrap(), "custom\n");
        assert_eq!(fs::read_to_string(r.join(".gitignore")).unwrap().matches("standard (devkit)").count(), 1);
        // audit: the gate is there, nothing keeps a gen:run block fresh.
        ctx.git_ran(&r, &["add", "-A"]);
        assert_eq!(ctx.git_ran(&r, &["commit", "-q", "--no-verify", "-m", "adopt"]).code, 0);
        let mut out = vec![];
        assert_eq!(cmd_audit(&ctx, std::slice::from_ref(&rs), &mut out), 0);
        assert_eq!((col(&out, "gate"), col(&out, "run-index"), col(&out, "hooks")), ("Y".into(), "-".into(), "Y".into()));
        fs::copy(ctx.templates.join("AGENTS.md"), r.join("AGENTS.md")).unwrap();
        let mut out = vec![];
        cmd_audit(&ctx, std::slice::from_ref(&rs), &mut out);
        assert_eq!(col(&out, "run-index"), "~");
        let mut toml = fs::read_to_string(r.join(".devkit.toml")).unwrap();
        toml.push_str("\n[[check]]\nname = \"commands\"\ninputs = [\"commands.toml\"]\nrun = \"scripts/gen-commands --check AGENTS.md\"\n");
        fs::write(r.join(".devkit.toml"), toml).unwrap();
        ctx.git_ran(&r, &["add", "-A"]);
        let mut out = vec![];
        cmd_audit(&ctx, &[rs], &mut out);
        assert_eq!(col(&out, "run-index"), "Y");
        assert_eq!(col(&out, "hooks"), "Y");
    }

    #[test]
    fn audit_flags_generated_files_without_a_driver() {
        let root = tempdir("std-audit");
        fs::create_dir_all(root.join("home")).unwrap();
        let ctx = test_ctx(&root.join("home"));
        let r = repo(
            &ctx,
            &root,
            &[
                ("Cargo.lock", "x\n"),
                ("site/index.html", "y\n"),
                (".devkit.toml", "[[derive]]\nname = \"s\"\ninputs = []\noutputs = [\"site/*\"]\nrun = \"b\"\n"),
            ],
        );
        let rs = r.to_string_lossy().into_owned();
        let mut out = vec![];
        cmd_audit(&ctx, std::slice::from_ref(&rs), &mut out);
        assert!(out[1].contains("-(2)"), "{out:?}");
        fs::write(r.join(".gitattributes"), "Cargo.lock merge=kit-regen\nsite/* merge=kit-regen\n").unwrap();
        let mut out = vec![];
        cmd_audit(&ctx, &[rs], &mut out);
        assert!(out[1].trim_end().ends_with('Y'), "{out:?}");
    }

    #[test]
    fn helpers() {
        assert!(fnmatchcase("site/a/b.html", "site/*"));
        assert!(fnmatchcase("a.lock", "[!b].lock"));
        assert!(!fnmatchcase("b.lock", "[!b].lock"));
        assert!(fnmatchcase("[x", "[x"));
        assert_eq!(count_uses("- uses: actions/checkout@v4\n- uses:./x\n- uses:actions/checkout\n- uses: foo/bar"), 2);
        assert_eq!(py_list(&["js", "shell"]), "['js', 'shell']");
        assert_eq!(package_dirs(&["a/b/package.json".into(), "package.json".into(), "z/package.json".into()]), ["", "z", "a/b"]);
    }
}
