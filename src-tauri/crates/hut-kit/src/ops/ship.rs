//! What `kit release` and `kit deploy` share: the version, the release step,
//! the [[device]] deploys. A helper, not a command (release.rs and deploy.rs
//! are the commands).
//!
//! Python: kit/bin/ship.py. kit itself (`kit push`, `kit spaces ...`) runs as
//! a subprocess, `$KIT_BIN` when set (the tests' fake), else this binary.

use std::path::{Path, PathBuf};
use std::process::Command;

use crate::Outcome;
use crate::core::{hosts, pyrepr as py_repr};
use crate::core::config::{load_manifest, load_toml};
use crate::core::integration::integration;
use crate::core::notify::notify;
use crate::core::pyjson::{loads, Py};
use crate::core::jj;
use crate::core::repo::{detached_at, on_branch, rev, root_of, toplevel};
use crate::core::run::{git, git_out};
use crate::core::jobs::Job;
use crate::core::sys::{code_of, eprintln as err, kit_command, run_capture, sh, TempDir, text};
use crate::help::ArgError;

/// `kit release -h` / `kit deploy -h`.
pub const HELP: &str = include_str!("help/ship.txt");
const OK: &str = "✓";
const BAD: &str = "✗";

/// The swap script deploy runs on the device (replace the app, relaunch it).
fn swap_script() -> &'static str {
    include_str!("ship_swap.sh")
}

pub fn say(msg: &str) {
    crate::core::sys::println(&format!("kit: {msg}"));
}

pub fn last_line(t: &str) -> String {
    t.lines()
        .map(str::trim)
        .rfind(|l| !l.is_empty())
        .map(|l| l.chars().take(160).collect())
        .unwrap_or_default()
}

/// shlex.quote.
pub fn shquote(s: &str) -> String {
    if s.is_empty() {
        return "''".into();
    }
    if s.chars()
        .all(|c| c.is_ascii_alphanumeric() || "_@%+=:,./-".contains(c))
    {
        return s.to_string();
    }
    format!("'{}'", s.replace('\'', "'\"'\"'"))
}

fn json_repr(v: &Py) -> String {
    match v {
        Py::Str(s) => py_repr(s),
        other => other.py_str(),
    }
}

// ---------- the version ----------

fn dig(data: &Py, path: &str) -> Option<Py> {
    let mut d = data;
    for k in path.split('.') {
        d = d.get(k)?;
    }
    matches!(
        d,
        Py::Str(_) | Py::Int(_) | Py::Float(_) | Py::Bool(_)
    )
    .then(|| d.clone())
}

fn read_file_key(top: &Path, spec: &str) -> Result<Option<String>, String> {
    let (rel, path) = spec.split_once(':').unwrap_or((spec, ""));
    let p = top.join(rel);
    if !p.is_file() {
        return Ok(None);
    }
    let data = if rel.ends_with(".toml") {
        load_toml(&p)?.unwrap_or(Py::Null)
    } else if rel.ends_with(".json") {
        loads(&std::fs::read_to_string(&p).map_err(|e| e.to_string())?)?
    } else {
        return Err(format!(
            "version = {}: FILE:key needs a .toml or .json file",
            py_repr(spec)
        ));
    };
    Ok(dig(&data, path).map(|v| v.py_str()))
}

fn read_value(top: &Path, cfg: &Py, name: &str) -> Result<Option<String>, String> {
    for v in cfg.at("value").arr() {
        if v.at("name").as_str() == Some(name) {
            let src = v.at("source");
            let re = regex::Regex::new(&src.at("pattern").py_str()).map_err(|e| e.to_string())?;
            let file = top.join(src.at("file").py_str());
            let t = std::fs::read_to_string(&file).map_err(|e| e.to_string())?;
            return Ok(re
                .captures(&t)
                .and_then(|c| c.get(1))
                .map(|m| m.as_str().to_string()));
        }
    }
    Ok(None)
}

fn nonempty(s: String) -> Option<String> {
    (!s.is_empty()).then_some(s)
}

/// The version being released, from spec or the usual places; Err is ValueError's text.
pub fn read_version(top: &Path, cfg: &Py, spec: Option<&str>) -> Result<Option<String>, String> {
    if let Some(spec) = spec.filter(|s| !s.is_empty()) {
        if let Some(cmd) = spec.strip_prefix("sh:") {
            let mut c = Command::new("/bin/sh");
            c.arg("-c").arg(cmd).current_dir(top);
            return Ok(match run_capture(c, None, None) {
                Ok(Some(o)) if o.status.success() => nonempty(text(&o.stdout).trim().to_string()),
                _ => None,
            });
        }
        if spec.contains(':') {
            return read_file_key(top, spec);
        }
        if cfg
            .at("value")
            .arr()
            .iter()
            .any(|v| v.at("name").as_str() == Some(spec))
        {
            return read_value(top, cfg, spec);
        }
        let p = top.join(spec);
        if p.is_file() {
            return Ok(nonempty(read_text(&p).trim().to_string()));
        }
        return Err(format!(
            "version = {}: not FILE:key, a [[value]], a file or sh:COMMAND",
            py_repr(spec)
        ));
    }
    for s in [
        "Cargo.toml:workspace.package.version",
        "Cargo.toml:package.version",
        "package.json:version",
    ] {
        if let Some(v) = read_file_key(top, s)?.filter(|v| !v.is_empty()) {
            return Ok(Some(v));
        }
    }
    if let Some(v) = read_value(top, cfg, "version")?.filter(|v| !v.is_empty()) {
        return Ok(Some(v));
    }
    let p = top.join("VERSION");
    Ok(if p.is_file() {
        nonempty(read_text(&p).trim().to_string())
    } else {
        None
    })
}

fn read_text(p: &Path) -> String {
    let b = std::fs::read(p).unwrap_or_default();
    String::from_utf8_lossy(&b)
        .replace("\r\n", "\n")
        .replace('\r', "\n")
}

// ---------- what to run ----------

/// [release] filled in with defaults, autodetected without one.
#[derive(Debug, Clone)]
pub enum Release {
    Skill(PathBuf),
    Step {
        run: String,
        version: Option<String>,
        spaces: bool,
        devices: Vec<Py>,
        tag: String,
        /// `[release] tag_run` (default true): a run on the tag is expected; false passes
        /// release-check --no-tag-run (the release run builds everything).
        tag_run: bool,
        wait: Py,
        source: String,
    },
}

pub fn release_config(top: &Path, cfg: &Py) -> Result<Option<Release>, String> {
    let spaces_default = top.join(".workflows").join("release.yml").is_file();
    let (rel, source) = match cfg.get("release") {
        Some(r) => (r.clone(), ".devkit.toml [release]".to_string()),
        None => {
            let skill = top
                .join(".claude")
                .join("skills")
                .join("release")
                .join("SKILL.md");
            if skill.is_file() {
                return Ok(Some(Release::Skill(skill)));
            }
            let spaces_sh = top.join("scripts").join("spaces.sh");
            if top.join("scripts").join("release.sh").is_file() {
                (
                    Py::obj().with("run", "scripts/release.sh {version}"),
                    "found scripts/release.sh".to_string(),
                )
            } else if spaces_sh.is_file()
                && regex::Regex::new(r"(?m)^\s*release\)")
                    .unwrap()
                    .is_match(&read_text(&spaces_sh))
            {
                (
                    Py::obj().with("run", "scripts/spaces.sh release"),
                    "found scripts/spaces.sh release".to_string(),
                )
            } else {
                return Ok(None);
            }
        }
    };
    if !rel.at("run").truthy() {
        return Err("[release] needs run = \"<the repo's release command>\"".into());
    }
    Ok(Some(Release::Step {
        run: rel.at("run").py_str(),
        version: rel
            .get("version")
            .filter(|v| !v.is_null())
            .map(Py::py_str),
        spaces: rel.get("spaces").map_or(spaces_default, Py::truthy),
        devices: rel.at("devices").arr().to_vec(),
        tag: rel.get("tag").map_or("v{version}".into(), Py::py_str),
        tag_run: rel.get("tag_run").is_none_or(Py::truthy),
        wait: rel.at("wait").clone(),
        source,
    }))
}

/// Release-looking scripts, as hints when nothing is configured.
pub fn candidates(top: &Path) -> Vec<String> {
    let mut found = std::collections::BTreeSet::new();
    fn visible(p: &Path) -> bool {
        !p.file_name()
            .is_some_and(|n| n.to_string_lossy().starts_with('.'))
    }
    fn walk(top: &Path, dir: &Path, depth: usize, found: &mut std::collections::BTreeSet<String>) {
        let Ok(rd) = std::fs::read_dir(dir) else {
            return;
        };
        for e in rd.flatten() {
            let p = e.path();
            if !visible(&p) {
                continue;
            }
            let n = p.file_name().unwrap().to_string_lossy().into_owned();
            if n.contains("release") && n.ends_with(".sh") {
                found.insert(p.strip_prefix(top).unwrap().to_string_lossy().into_owned());
            }
            if depth < 2 && p.is_dir() {
                walk(top, &p, depth + 1, found);
            }
        }
    }
    walk(top, top, 0, &mut found);
    found
        .into_iter()
        .filter(|f| !f.starts_with(".worktrees") && !f.starts_with("node_modules"))
        .collect()
}

pub fn fill(cmd: &str, version: Option<&str>) -> String {
    cmd.replace(
        "{version}",
        &version
            .filter(|v| !v.is_empty())
            .map(shquote)
            .unwrap_or_default(),
    )
    .trim_end()
    .to_string()
}

// ---------- devices ----------

/// [[device]] by name (later ones replace earlier, keeping the first's place).
pub fn devices(cfg: &Py) -> Py {
    let mut out = Py::obj();
    for d in cfg.at("device").arr() {
        if d.at("name").truthy() {
            out.set(&d.at("name").py_str(), d.clone());
        }
    }
    out
}

fn kind_of(d: &Py) -> Py {
    if d.at("kind").truthy() {
        d.at("kind").clone()
    } else if d.at("run").truthy() {
        Py::from("run")
    } else {
        Py::Null
    }
}

fn find_app(top: &Path, d: &Py) -> Option<PathBuf> {
    let app = d.at("app").py_str();
    let pattern = if Path::new(&app).is_absolute() {
        app.clone()
    } else {
        top.join(&app).to_string_lossy().into_owned()
    };
    if pattern.contains(['*', '?', '[']) {
        let opts = glob::MatchOptions {
            require_literal_leading_dot: true,
            ..Default::default()
        };
        let mut hits: Vec<(std::time::SystemTime, PathBuf)> = glob::glob_with(&pattern, opts)
            .ok()?
            .flatten()
            .filter_map(|p| Some((std::fs::metadata(&p).ok()?.modified().ok()?, p)))
            .collect();
        hits.sort_by_key(|h| h.0);
        return hits.pop().map(|h| h.1);
    }
    Path::new(&pattern)
        .exists()
        .then(|| PathBuf::from(&pattern))
}

fn mac_dest(d: &Py) -> String {
    if d.at("dest").truthy() {
        return d.at("dest").py_str();
    }
    let app = d.get("app").map_or("App.app".to_string(), Py::py_str);
    let name = Path::new(&app)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    format!("/Applications/{name}")
}

fn relaunch(d: &Py) -> bool {
    d.get("relaunch").is_none_or(Py::truthy)
}

pub fn describe(d: &Py) -> String {
    let k = kind_of(d);
    let pre = if d.at("build").truthy() {
        format!("{}; then ", d.at("build").py_str())
    } else {
        String::new()
    };
    match k.as_str() {
        Some("run") => pre + &d.at("run").py_str(),
        Some("mac-app") => format!(
            "{pre}copy {} to {}:{}{}",
            d.at("app").py_str(),
            d.get("host").map_or("local".to_string(), Py::py_str),
            mac_dest(d),
            if relaunch(d) { " and reopen it" } else { "" }
        ),
        Some("ios" | "tvos") => format!(
            "{pre}devicectl install {} on {}{}",
            d.at("app").py_str(),
            json_repr(d.at("device")),
            if d.at("bundle_id").truthy() {
                format!(", launch {}", d.at("bundle_id").py_str())
            } else {
                String::new()
            }
        ),
        _ => format!("unknown kind {}", json_repr(&k)),
    }
}

fn capture(argv: &[String]) -> (i32, String, String) {
    let mut c = Command::new(&argv[0]);
    c.args(&argv[1..]);
    match run_capture(c, None, None) {
        Ok(Some(o)) => (code_of(o.status), text(&o.stdout), text(&o.stderr)),
        Ok(None) => (1, String::new(), String::new()),
        Err(e) => (127, String::new(), e.to_string()),
    }
}

fn deploy_mac_app(top: &Path, d: &Py) -> (bool, String) {
    let Some(app) = find_app(top, d) else {
        return (
            false,
            format!(
                "no app at {} (build it, or set build =)",
                d.at("app").py_str()
            ),
        );
    };
    let dest = mac_dest(d);
    let rl = if relaunch(d) { "1" } else { "0" };
    let host = d.get("host").map_or("local".to_string(), Py::py_str);
    let swap = swap_script().to_string();
    let all = hosts::load_hosts(None).unwrap_or_default();
    let (rc, stdout, stderr, where_) = if hosts::is_local(&host, &all) {
        let (rc, o, e) = capture(&[
            "/bin/sh".into(),
            "-c".into(),
            swap,
            "kit-deploy".into(),
            app.to_string_lossy().into_owned(),
            dest.clone(),
            rl.into(),
        ]);
        (rc, o, e, "local".to_string())
    } else {
        let (tgt, entry) = match hosts::resolve(&host, &all) {
            (Some(t), Some(h), _) => (t, h),
            (_, _, msg) => return (false, msg),
        };
        let where_ = format!("{} {tgt}", entry.name);
        let Ok(tmp) = TempDir::new("kit-deploy-") else {
            return (false, "no temporary directory".into());
        };
        let z = tmp.0.join("app.zip");
        let (rc, _, e) = capture(&[
            "ditto".into(),
            "-c".into(),
            "-k".into(),
            "--keepParent".into(),
            app.to_string_lossy().into_owned(),
            z.to_string_lossy().into_owned(),
        ]);
        if rc != 0 {
            let w = last_line(&e);
            return (
                false,
                format!(
                    "ditto -c: {}",
                    if w.is_empty() { rc.to_string() } else { w }
                ),
            );
        }
        let remote = format!("/tmp/kit-deploy-{}.zip", uuid12());
        let mut argv: Vec<String> = vec!["scp".into(), "-q".into()];
        argv.extend(hosts::SSH_OPTS.iter().map(|s| s.to_string()));
        if entry.port != 22 {
            argv.extend(["-P".to_string(), entry.port.to_string()]);
        }
        argv.extend([z.to_string_lossy().into_owned(), format!("{tgt}:{remote}")]);
        let (rc, _, e) = capture(&argv);
        if rc != 0 {
            let w = last_line(&e);
            return (
                false,
                format!(
                    "scp to {tgt}: {}",
                    if w.is_empty() { rc.to_string() } else { w }
                ),
            );
        }
        drop(tmp);
        let remote_cmd = ["/bin/sh", "-c", &swap, "kit-deploy", &remote, &dest, rl]
            .iter()
            .map(|a| shquote(a))
            .collect::<Vec<_>>()
            .join(" ");
        let (rc, o, e) = capture(&hosts::ssh_argv(Some(entry), &tgt, &[remote_cmd]));
        (rc, o, e, where_)
    };
    for line in stdout.lines() {
        if !line.trim().is_empty() {
            crate::core::sys::println(&format!("    {}", line.trim()));
        }
    }
    if rc != 0 {
        let w = last_line(&stderr);
        return (
            false,
            format!(
                "swap on {where_}: {}",
                if w.is_empty() {
                    format!("exit {rc}")
                } else {
                    w
                }
            ),
        );
    }
    (true, format!("{where_}:{dest}"))
}

/// uuid4().hex[:12]: 12 random hex digits.
fn uuid12() -> String {
    let mut b = [0u8; 6];
    if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
        let _ = std::io::Read::read_exact(&mut f, &mut b);
    }
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn deploy_device_app(top: &Path, d: &Py) -> (bool, String) {
    let Some(app) = find_app(top, d) else {
        return (
            false,
            format!(
                "no app at {} (build it, or set build =)",
                d.at("app").py_str()
            ),
        );
    };
    if !d.at("device").truthy() {
        return (false, "no device = (a devicectl name or identifier)".into());
    }
    let dev = d.at("device").py_str();
    let (rc, o, e) = capture(&[
        "xcrun".into(),
        "devicectl".into(),
        "device".into(),
        "install".into(),
        "app".into(),
        "--device".into(),
        dev.clone(),
        app.to_string_lossy().into_owned(),
    ]);
    if rc != 0 {
        let mut why = last_line(&e);
        if why.is_empty() {
            why = last_line(&o);
        }
        if why.is_empty() {
            why = format!("exit {rc}");
        }
        return (
            false,
            format!(
                "install on {}: {why} (paired devices: xcrun devicectl list devices)",
                py_repr(&dev)
            ),
        );
    }
    if d.at("bundle_id").truthy() && d.get("launch").is_none_or(Py::truthy) {
        let (rc, _, e) = capture(&[
            "xcrun".into(),
            "devicectl".into(),
            "device".into(),
            "process".into(),
            "launch".into(),
            "--device".into(),
            dev.clone(),
            "--terminate-existing".into(),
            d.at("bundle_id").py_str(),
        ]);
        if rc != 0 {
            let w = last_line(&e);
            return (
                false,
                format!(
                    "installed, but launch failed: {}",
                    if w.is_empty() { rc.to_string() } else { w }
                ),
            );
        }
    }
    (true, dev)
}

/// (ok, detail) for one [[device]].
pub fn deploy_one(top: &Path, d: &Py) -> (bool, String) {
    let k = kind_of(d);
    let ks = k.as_str().unwrap_or("");
    if !["run", "mac-app", "ios", "tvos"].contains(&ks) || !matches!(k, Py::Str(_)) {
        return (
            false,
            format!("unknown kind {} (run, mac-app, ios, tvos)", json_repr(&k)),
        );
    }
    if d.at("build").truthy() {
        let rc = sh(&d.at("build").py_str(), top, &[]);
        if rc != 0 {
            return (false, format!("build exit {rc}"));
        }
    }
    match ks {
        "run" => {
            let rc = sh(&d.at("run").py_str(), top, &[]);
            (
                rc == 0,
                if rc != 0 {
                    format!("exit {rc}")
                } else {
                    String::new()
                },
            )
        }
        "mac-app" => deploy_mac_app(top, d),
        _ => deploy_device_app(top, d),
    }
}

pub type Step = (String, bool, String);

pub fn deploy_all(top: &Path, cfg: &Py, names: &[Py], results: &mut Vec<Step>) {
    let known = devices(cfg);
    for n in names {
        let name = n.py_str();
        let Some(d) = known.get(&name).filter(|_| matches!(n, Py::Str(_))) else {
            results.push((
                name.clone(),
                false,
                format!("no [[device]] named {} in .devkit.toml", json_repr(n)),
            ));
            say(&format!("deploy {name} {BAD} (no such [[device]])"));
            continue;
        };
        say(&format!("deploy {name}: {}", describe(d)));
        let (ok, detail) = deploy_one(top, d);
        say(&format!(
            "deploy {name} {}{}",
            if ok { OK } else { BAD },
            if detail.is_empty() {
                String::new()
            } else {
                format!(" ({detail})")
            }
        ));
        results.push((name, ok, detail));
    }
}

pub fn summary(results: &[Step]) -> String {
    results
        .iter()
        .map(|(n, ok, why)| {
            format!(
                "{n} {}{}",
                if *ok { OK } else { BAD },
                if *ok || why.is_empty() {
                    String::new()
                } else {
                    format!(" ({why})")
                }
            )
        })
        .collect::<Vec<_>>()
        .join(" ")
}

// ---------- commands ----------

/// (flags set, --version, positionals).
type Parsed = (Vec<String>, Option<String>, Vec<String>);

const RELEASE_USAGE: &str = "kit release [-h] [--dry-run] [--no-devices] [--version VERSION]";
const DEPLOY_USAGE: &str = "kit deploy [-h] [--dry-run] [targets ...]";

/// argparse for `kit deploy` / `kit release` (unique abbreviations too): (flags set, --version,
/// positionals); Err is argparse's message.
fn parse(
    prog: &str,
    argv: &[String],
    flags: &[&str],
    with_version: bool,
    positionals: bool,
) -> Result<Parsed, ArgError> {
    let usage = if with_version { RELEASE_USAGE } else { DEPLOY_USAGE };
    let mut known: Vec<&str> = flags.to_vec();
    if with_version {
        known.push("--version");
    }
    let (mut set, mut version, mut pos) = (Vec::new(), None, Vec::new());
    let mut extra: Vec<String> = Vec::new();
    let mut chunks = 0;
    let mut last_pos = false;
    let mut i = 0;
    while i < argv.len() {
        let t = &argv[i];
        if t.starts_with('-') && t != "-" {
            last_pos = false;
            let (name, inline) = match t.split_once('=') {
                Some((n, v)) if n.starts_with("--") => (n, Some(v.to_string())),
                _ => (t.as_str(), None),
            };
            let name = match known.iter().filter(|o| name.starts_with("--") && o.starts_with(name)).collect::<Vec<_>>().as_slice() {
                _ if known.contains(&name) => name,
                [one] => **one,
                _ => "",
            };
            if flags.contains(&name) {
                if let Some(v) = inline {
                    return Err(ArgError::new(prog, usage, format!("argument {name}: ignored explicit argument '{v}'")));
                }
                set.push(name.to_string());
            } else if with_version && name == "--version" {
                version = Some(match inline {
                    Some(v) => v,
                    None => match argv.get(i + 1) {
                        Some(v) if !v.starts_with('-') || v == "-" => {
                            i += 1;
                            v.clone()
                        }
                        _ => return Err(ArgError::new(prog, usage, "argument --version: expected one argument")),
                    },
                });
            } else {
                extra.push(t.clone());
            }
        } else if !positionals || (chunks == 1 && !last_pos) {
            // nargs="*" takes one run of positionals; anything else is unrecognized
            extra.push(t.clone());
        } else {
            if !last_pos {
                chunks += 1;
            }
            last_pos = true;
            pos.push(t.clone());
        }
        i += 1;
    }
    if !extra.is_empty() {
        return Err(ArgError::unrecognized(prog, usage, &extra));
    }
    Ok((set, version, pos))
}

pub fn cmd_deploy(argv: &[String]) -> Outcome {
    let (flags, _, targets) = match parse("kit deploy", argv, &["--dry-run"], false, true) {
        Ok(p) => p,
        Err(e) => return e.report(),
    };
    let cwd = std::env::current_dir().unwrap_or_default();
    let Some(top) = toplevel(&cwd) else {
        err("kit deploy: not in a git checkout");
        return Outcome::Exit(2);
    };
    let cfg = match load_manifest(&top) {
        Ok(c) => c.unwrap_or_else(Py::obj),
        Err(e) => {
            err(&format!("kit deploy: {e}"));
            return Outcome::Exit(1);
        }
    };
    let known = devices(&cfg);
    let rel_devices = cfg.at("release").at("devices");
    let names: Vec<Py> = if !targets.is_empty() {
        targets.iter().map(Py::from).collect()
    } else if rel_devices.truthy() {
        rel_devices.arr().to_vec()
    } else {
        match &known {
            Py::Obj(kv) => kv.iter().map(|(k, _)| Py::from(k.as_str())).collect(),
            _ => Vec::new(),
        }
    };
    if names.is_empty() {
        err("kit deploy: no [[device]] in .devkit.toml (see `kit deploy --help`)");
        return Outcome::Exit(2);
    }
    if flags.iter().any(|f| f == "--dry-run") {
        for n in &names {
            let d = known.get(&n.py_str()).filter(|_| matches!(n, Py::Str(_)));
            crate::core::sys::println(&format!(
                "deploy {}: {}",
                n.py_str(),
                d.map_or("no such [[device]]".to_string(), describe)
            ));
        }
        return Outcome::Exit(0);
    }
    let mut results = Vec::new();
    deploy_all(&top, &cfg, &names, &mut results);
    let line = format!("deployed: {}", summary(&results));
    crate::core::sys::println(&line);
    let bad = results.iter().any(|r| !r.1);
    notify(
        &format!("kit deploy{}", if bad { " failed" } else { "" }),
        &line,
    );
    Outcome::Exit(if bad { 1 } else { 0 })
}

fn refuse(msg: &str) -> Outcome {
    err(&format!("kit release: {msg}"));
    Outcome::Exit(1)
}

fn kit_status(args: &[&str], cwd: &Path, quiet: bool) -> i32 {
    let mut c = kit_command(args);
    c.current_dir(cwd);
    if quiet {
        return match run_capture(c, None, None) {
            Ok(Some(o)) => code_of(o.status),
            _ => 127,
        };
    }
    match c.status() {
        Ok(s) => code_of(s),
        Err(_) => 127,
    }
}

/// Why the main checkout at `root` isn't on the integration branch `want`, if it isn't. On it:
/// git's HEAD attached to `want`, or, jj-colocated, detached at `want`'s commit (jj's working
/// copy a change on top of it: [`on_branch`]).
fn off_integration(root: &Path, want: &str) -> Option<String> {
    if on_branch(root, want) {
        return None;
    }
    if jj::is_adopted(root) {
        if let Some(at) = detached_at(root) {
            let tip = rev(root, &format!("refs/heads/{want}"));
            return Some(format!(
                "{}'s jj working copy is on top of {}, not of the integration branch {want} ({}); releases are cut from {want}: `kit merge` your work into it, then `jj new {want}` there",
                root.display(),
                &at[..at.len().min(12)],
                tip.map_or_else(|| "no such branch".to_string(), |t| format!("at {}", &t[..t.len().min(12)]))
            ));
        }
    }
    let branch = git(root, &["rev-parse", "--abbrev-ref", "HEAD"]);
    Some(format!(
        "{} is on {}, not the integration branch {want}; releases are cut from {want} (`kit merge` your work into it first)",
        root.display(),
        branch.unwrap_or_else(|| "None".into())
    ))
}

/// Why the main checkout's tree isn't clean, if it isn't (`git status --porcelain`: in a jj
/// checkout that compares the files with `@-`, so an empty `@` is clean and edits in `@` aren't).
fn unclean(root: &Path, want: &str) -> Option<String> {
    let dirty = git(root, &["status", "--porcelain"]).filter(|d| !d.is_empty())?;
    Some(if jj::is_adopted(root) {
        format!(
            "the tree isn't clean: jj's working-copy change (@) in {} isn't empty, and a release is cut from {want} itself; land those edits with `kit merge` (or set them aside with `jj new {want}`) first:\n{dirty}",
            root.display()
        )
    } else {
        format!("the tree isn't clean; commit (or `kit merge`) first:\n{dirty}")
    })
}

pub fn cmd_release(argv: &[String]) -> Outcome {
    let (flags, version, _) = match parse("kit release", argv, &["--dry-run", "--no-devices"], true, false) {
        Ok(p) => p,
        Err(e) => return e.report(),
    };
    let cwd = std::env::current_dir().unwrap_or_default();
    let Some(top) = toplevel(&cwd) else {
        return refuse("not in a git checkout");
    };
    let root = match root_of(&top) {
        Some(r) => r,
        None => return refuse("not in a git checkout"),
    };
    let canon = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    if canon(&top) != canon(&root) {
        return refuse(&format!(
            "run it from the main checkout ({}), not a worktree: land this work with `kit merge` first, then `cd {} && kit release`",
            root.display(),
            root.display()
        ));
    }
    let want = integration(&root);
    if let Some(why) = off_integration(&root, &want) {
        return refuse(&why);
    }
    let cfg = match load_manifest(&root) {
        Ok(c) => c.unwrap_or_else(Py::obj),
        Err(e) => return refuse(&e),
    };
    let rel = match release_config(&root, &cfg) {
        Ok(r) => r,
        Err(e) => return refuse(&e),
    };
    let Some(rel) = rel else {
        let c = candidates(&root);
        let hint = if c.is_empty() {
            "none".to_string()
        } else {
            c.join("; ")
        };
        return refuse(&format!(
            "no release step: add [release] run = \"<command>\" to .devkit.toml (release-looking scripts here: {hint})"
        ));
    };
    let (run_cmd, version_spec, spaces, rel_devices, tag_t, tag_run, wait, source) = match rel {
        Release::Skill(p) => {
            crate::core::sys::println(&format!(
                "kit release: this repo releases with a skill; follow {}",
                p.display()
            ));
            return Outcome::Exit(2);
        }
        Release::Step {
            run,
            version,
            spaces,
            devices,
            tag,
            tag_run,
            wait,
            source,
        } => (run, version, spaces, devices, tag, tag_run, wait, source),
    };
    if let Some(why) = unclean(&root, &want) {
        return refuse(&why);
    }
    let mut version = version.filter(|v| !v.is_empty());
    let run = fill(&run_cmd, version.as_deref());
    let devs: Vec<Py> = if flags.iter().any(|f| f == "--no-devices") {
        Vec::new()
    } else {
        rel_devices
    };
    if flags.iter().any(|f| f == "--dry-run") {
        let known = devices(&cfg);
        let o = crate::core::sys::println;
        o(&format!(
            "kit release plan ({source}, {} on {want}):",
            root.display()
        ));
        o(&format!("  1. kit push ({want} to origin)"));
        o(&format!(
            "  2. {run}{}",
            version
                .as_ref()
                .map_or(String::new(), |v| format!("   [KIT_RELEASE_VERSION={v}]"))
        ));
        let now = match &version {
            Some(v) => v.clone(),
            None => match read_version(&root, &cfg, version_spec.as_deref()) {
                Ok(v) => v.unwrap_or_default(),
                Err(e) => format!("? ({e})"),
            },
        };
        let shown = if now.is_empty() { "?".to_string() } else { now };
        o(&format!(
            "  3. version: {shown}{}; push {want} and tag {} if only local",
            if version.is_some() {
                ""
            } else {
                " (read again after step 2)"
            },
            tag_t.replace("{version}", &shown)
        ));
        let mut n = 4;
        if spaces {
            let tag_arg = if tag_t == "v{version}" {
                String::new()
            } else {
                format!(" --tag {}", tag_t.replace("{version}", "V"))
            };
            let no_run = if tag_run { "" } else { " --no-tag-run" };
            o(&format!(
                "  {n}. kit spaces release-check V{tag_arg}{no_run}, then kit spaces latest V{tag_arg}"
            ));
            n += 1;
        }
        for d in &devs {
            let dd = known.get(&d.py_str()).filter(|_| matches!(d, Py::Str(_)));
            o(&format!(
                "  {n}. deploy {}: {}",
                d.py_str(),
                dd.map_or("no such [[device]]".to_string(), describe)
            ));
            n += 1;
        }
        return Outcome::Exit(0);
    }

    let mut steps: Vec<Step> = Vec::new();
    let job = std::cell::Cell::new(Some(Job::start(&root, "release", &crate::core::repo::name_of(&root), "kit push")));
    let at = |step: &str| {
        if let Some(mut j) = job.take() {
            j.step(step);
            job.set(Some(j));
        }
    };
    let finish = |steps: &[Step], released: bool, version: &str| -> Outcome {
        let line = if released {
            let s = summary(steps);
            format!(
                "released {version}: {}",
                if s.is_empty() { "done".into() } else { s }
            )
        } else {
            format!("release failed: {}", summary(steps))
        };
        crate::core::sys::println(&line);
        let bad = steps.iter().any(|s| !s.1);
        if let Some(j) = job.take() {
            j.finish(!bad, &line);
        }
        notify(
            &format!("kit release{}", if bad { " failed" } else { "" }),
            &line,
        );
        Outcome::Exit(if bad { 1 } else { 0 })
    };
    let vshow = |v: &Option<String>| v.clone().unwrap_or_else(|| "None".into());

    say(&format!(
        "release from {} on {want} ({source})",
        root.display()
    ));
    let rc = kit_status(&["push"], &root, false);
    say(&format!("push {}", if rc == 0 { OK } else { BAD }));
    if rc != 0 {
        steps.push(("push".into(), false, format!("kit push exit {rc}")));
        return finish(&steps, false, &vshow(&version));
    }

    say(&format!("run: {run}"));
    at("the repo's release step");
    let env: Vec<(&str, &str)> = version
        .as_deref()
        .map(|v| vec![("KIT_RELEASE_VERSION", v)])
        .unwrap_or_default();
    let rc = sh(&run, &root, &env);
    say(&format!(
        "run {}{}",
        if rc == 0 { OK } else { BAD },
        if rc != 0 {
            format!(" (exit {rc})")
        } else {
            String::new()
        }
    ));
    if rc != 0 {
        steps.push(("run".into(), false, format!("exit {rc}")));
        return finish(&steps, false, &vshow(&version));
    }

    if version.is_none() {
        match read_version(&root, &cfg, version_spec.as_deref()) {
            Ok(v) => version = v,
            Err(e) => {
                steps.push(("version".into(), false, e));
                return finish(&steps, false, &vshow(&version));
            }
        }
    }
    let version = match version {
        Some(v) => v,
        None => {
            if spaces {
                steps.push((
                    "version".into(),
                    false,
                    "unknown: set [release] version or pass --version".into(),
                ));
                return finish(&steps, false, "None");
            }
            "?".to_string()
        }
    };
    say(&format!("version {version}"));
    at(&format!("{version}: kit push"));

    // What the release step made but left local (a release commit, a tag) reaches origin.
    let rc = kit_status(&["push"], &root, true);
    if rc != 0 {
        steps.push((
            "push".into(),
            false,
            format!("kit push exit {rc} after the release step"),
        ));
        return finish(&steps, false, &version);
    }
    if version != "?" {
        let tag = tag_t.replace("{version}", &version);
        if git(
            &root,
            &["rev-parse", "-q", "--verify", &format!("refs/tags/{tag}")],
        )
        .is_some_and(|s| !s.is_empty())
        {
            let remote = git(
                &root,
                &["ls-remote", "--tags", "origin", &format!("refs/tags/{tag}")],
            );
            if remote.as_deref() == Some("") {
                let r = git_out(
                    &root,
                    &["push", "origin", &format!("refs/tags/{tag}")],
                    &[],
                    None,
                );
                let ok = r.as_ref().is_some_and(|r| r.status.success());
                say(&format!("tag {tag} pushed {}", if ok { OK } else { BAD }));
                if !ok {
                    steps.push((
                        "tag".into(),
                        false,
                        last_line(&r.map(|r| text(&r.stderr)).unwrap_or_default()),
                    ));
                    return finish(&steps, false, &version);
                }
            }
        }
    }

    let mut green = true;
    if spaces {
        let wait_args: Vec<String> = if wait.truthy() {
            vec!["--wait".into(), wait.py_str()]
        } else {
            Vec::new()
        };
        let tag_args: Vec<String> = if tag_t == "v{version}" {
            Vec::new()
        } else {
            vec!["--tag".into(), tag_t.replace("{version}", &version)]
        };
        say(&format!(
            "waiting for the Spaces release {version} (kit spaces release-check)"
        ));
        at(&format!("{version}: waiting for Spaces"));
        let mut a: Vec<&str> = vec!["spaces", "release-check", &version];
        a.extend(wait_args.iter().map(String::as_str));
        a.extend(tag_args.iter().map(String::as_str));
        if !tag_run {
            a.push("--no-tag-run");
        }
        let rc = kit_status(&a, &root, false);
        steps.push(("spaces".into(), rc == 0, format!("release-check exit {rc}")));
        say(&format!("spaces {}", if rc == 0 { OK } else { BAD }));
        green = rc == 0;
        if green {
            let mut a: Vec<&str> = vec!["spaces", "latest", &version];
            a.extend(tag_args.iter().map(String::as_str));
            let rc = kit_status(&a, &root, false);
            steps.push(("latest".into(), rc == 0, format!("exit {rc}")));
            say(&format!("latest {}", if rc == 0 { OK } else { BAD }));
        }
    }
    if !devs.is_empty() {
        if green {
            at(&format!("{version}: deploying to {} devices", devs.len()));
            deploy_all(&root, &cfg, &devs, &mut steps);
        } else {
            steps.extend(
                devs.iter()
                    .map(|d| (d.py_str(), false, "skipped: release not green".to_string())),
            );
        }
    }
    finish(&steps, true, &version)
}

/// ship.py:main for `kit release` and `kit deploy`.
pub fn main(cmd: &str, rest: &[String]) -> Outcome {
    if rest
        .first()
        .is_some_and(|x| ["-h", "--help", "help"].contains(&x.as_str()))
    {
        crate::core::sys::println(HELP);
        return Outcome::Exit(0);
    }
    match cmd {
        "release" => cmd_release(rest),
        _ => cmd_deploy(rest),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp() -> TempDir {
        TempDir::new("kit-ship-test-").unwrap()
    }

    fn write(p: &Path, s: &str) {
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, s).unwrap();
    }

    #[test]
    fn release_script_then_spaces_script() {
        let t = tmp();
        let top = &t.0;
        assert!(release_config(top, &Py::obj()).unwrap().is_none());
        write(
            &top.join("scripts/spaces.sh"),
            "case \"$1\" in\n  release) x ;;\nesac\n",
        );
        let Some(Release::Step { run, spaces, .. }) = release_config(top, &Py::obj()).unwrap()
        else {
            panic!()
        };
        assert_eq!((run.as_str(), spaces), ("scripts/spaces.sh release", false));
        write(&top.join(".workflows/release.yml"), "on: push\n");
        let Some(Release::Step { spaces, .. }) = release_config(top, &Py::obj()).unwrap() else {
            panic!()
        };
        assert!(spaces);
        write(&top.join("scripts/release.sh"), "");
        let Some(Release::Step { run, .. }) = release_config(top, &Py::obj()).unwrap() else {
            panic!()
        };
        assert_eq!(run, "scripts/release.sh {version}");
        write(&top.join(".claude/skills/release/SKILL.md"), "# release\n");
        assert!(matches!(
            release_config(top, &Py::obj()).unwrap(),
            Some(Release::Skill(_))
        ));
        let bad = Py::obj().with("release", Py::obj());
        assert!(release_config(top, &bad)
            .unwrap_err()
            .contains("needs run ="));
    }

    #[test]
    fn version_forms() {
        let t = tmp();
        let top = &t.0;
        write(
            &top.join("Cargo.toml"),
            "[workspace.package]\nversion = \"1.0.0\"\n",
        );
        write(&top.join("package.json"), "{\"version\": \"2.0.0\"}");
        write(&top.join("src/VERSION"), "3.0.0\n");
        write(&top.join("conf.txt"), "APP_VERSION=\"4.0.0\"\n");
        let cfg = crate::core::pyjson::loads(
            r#"{"value": [{"name": "app", "source": {"file": "conf.txt", "pattern": "APP_VERSION=\"([^\"]+)\""}}]}"#,
        )
        .unwrap();
        let rv = |spec: Option<&str>| read_version(top, &cfg, spec);
        assert_eq!(rv(None).unwrap().as_deref(), Some("1.0.0"));
        assert_eq!(
            rv(Some("package.json:version")).unwrap().as_deref(),
            Some("2.0.0")
        );
        assert_eq!(rv(Some("src/VERSION")).unwrap().as_deref(), Some("3.0.0"));
        assert_eq!(rv(Some("app")).unwrap().as_deref(), Some("4.0.0"));
        assert_eq!(rv(Some("sh:echo 5.0.0")).unwrap().as_deref(), Some("5.0.0"));
        std::fs::remove_file(top.join("Cargo.toml")).unwrap();
        assert_eq!(rv(None).unwrap().as_deref(), Some("2.0.0"));
        assert!(rv(Some("nonsense")).is_err());
        assert!(rv(Some("x.txt:a")).is_ok()); // no such file: None, not an error
        write(&top.join("x.txt"), "");
        assert!(rv(Some("x.txt:a"))
            .unwrap_err()
            .contains("needs a .toml or .json file"));
    }

    #[test]
    fn helpers() {
        assert_eq!(shquote("1.2.3"), "1.2.3");
        assert_eq!(shquote("a b'c"), "'a b'\"'\"'c'");
        assert_eq!(shquote(""), "''");
        assert_eq!(fill("x {version} ", Some("1 2")), "x '1 2'");
        assert_eq!(fill("x {version}", None), "x");
        assert_eq!(last_line("a\n\n  b  \n\n"), "b");
        let d = crate::core::pyjson::loads(r#"{"name": "i", "kind": "ios", "app": "A.app", "device": "iPhone", "bundle_id": "x.y", "build": "make"}"#).unwrap();
        assert_eq!(
            describe(&d),
            "make; then devicectl install A.app on 'iPhone', launch x.y"
        );
        let m = crate::core::pyjson::loads(
            r#"{"name": "b", "kind": "mac-app", "app": "build/Bear Beta.app", "relaunch": false}"#,
        )
        .unwrap();
        assert_eq!(
            describe(&m),
            "copy build/Bear Beta.app to local:/Applications/Bear Beta.app"
        );
        assert_eq!(describe(&Py::obj()), "unknown kind None");
        assert!(swap_script().starts_with("set -e\n") && swap_script().ends_with("fi\n"));
        assert_eq!(
            summary(&[
                ("a".into(), true, "x".into()),
                ("b".into(), false, "why".into())
            ]),
            "a ✓ b ✗ (why)"
        );
    }

    /// Plain git: a release needs HEAD on main, so a detached HEAD refuses, as before.
    #[test]
    fn release_from_git_needs_head_on_main() {
        use crate::core::repo::testrepo;
        let (_t, root) = testrepo::repo("kit-ship-git-");
        assert_eq!(off_integration(&root, "main"), None);
        assert_eq!(unclean(&root, "main"), None);
        let why = off_integration(&root, "dev").unwrap();
        assert_eq!(why, format!("{} is on main, not the integration branch dev; releases are cut from dev (`kit merge` your work into it first)", root.display()));
        testrepo::git(&root, &["checkout", "-q", "--detach", "main"]);
        assert!(off_integration(&root, "main").unwrap().contains(" is on HEAD, not the integration branch main"));
        testrepo::git(&root, &["checkout", "-q", "main"]);
        std::fs::write(root.join("f"), "edited\n").unwrap();
        assert_eq!(unclean(&root, "main").unwrap(), "the tree isn't clean; commit (or `kit merge`) first:\nM f");
    }

    /// jj-colocated (by jj, and simulated): the working copy on top of main releases (HEAD detached
    /// at main, @ empty); edits in @ refuse as unclean; @ on top of anything else refuses by name.
    #[test]
    fn release_from_jj_takes_the_working_copy_on_main() {
        use crate::core::repo::testrepo;
        for real in [true, false] {
            let (_t, root) = testrepo::repo("kit-ship-jj-");
            if testrepo::colocate(&root, real) != real {
                continue; // no jj installed: the simulated pass covers it
            }
            assert_eq!(off_integration(&root, "main"), None, "real jj: {real}");
            assert_eq!(unclean(&root, "main"), None, "an empty @ is clean (real jj: {real})");
            std::fs::write(root.join("f"), "edited\n").unwrap();
            let why = unclean(&root, "main").unwrap();
            assert!(why.starts_with("the tree isn't clean: jj's working-copy change (@) in "), "{why}");
            assert!(why.ends_with("\nM f"), "{why}");
            assert_eq!(off_integration(&root, "main"), None, "edits don't move @ off main (real jj: {real})");
            std::fs::write(root.join("f"), "a\n").unwrap();
            testrepo::move_past_main(&root, real);
            let at = testrepo::git(&root, &["rev-parse", "HEAD"]);
            let main = testrepo::git(&root, &["rev-parse", "main"]);
            assert_eq!(
                off_integration(&root, "main").unwrap(),
                format!(
                    "{}'s jj working copy is on top of {}, not of the integration branch main (at {}); releases are cut from main: `kit merge` your work into it, then `jj new main` there",
                    root.display(),
                    &at[..12],
                    &main[..12]
                ),
                "real jj: {real}"
            );
        }
    }

    #[test]
    fn argparse_shapes() {
        let v = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let deploy = |a: &[&str]| parse("kit deploy", &v(a), &["--dry-run"], false, true);
        let release = |a: &[&str]| parse("kit release", &v(a), &["--dry-run", "--no-devices"], true, false);
        assert_eq!(deploy(&["a", "--dry-run", "b"]).unwrap_err().msg, "unrecognized arguments: b");
        assert_eq!(deploy(&["--dry-run", "a", "b"]).unwrap().2, v(&["a", "b"]));
        assert_eq!(release(&["--version=2", "--no-devices"]).unwrap().1.as_deref(), Some("2"));
        assert_eq!(release(&["--dry"]).unwrap().0, v(&["--dry-run"]));
        assert_eq!(release(&["x", "y"]).unwrap_err().msg, "unrecognized arguments: x y");
        assert_eq!(release(&["--bogus"]).unwrap_err().msg, "unrecognized arguments: --bogus");
        assert_eq!(release(&["--version"]).unwrap_err().msg, "argument --version: expected one argument");
    }
}
