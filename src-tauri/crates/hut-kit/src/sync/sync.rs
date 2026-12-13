//! `kit sync [--check] [--derive-only] [DIR]`: bring a checkout in line with its `.devkit.toml`
//! (or, with `--check`, report what is out of line): `[[value]]` pins, `[[copy]]`, `[[splice]]` and
//! `[[derive]]`.
//!
//! Python: kit/bin/kit `files`, `write_if_changed`, `do_values`, `do_copies`, `region`,
//! `do_splices`, `fingerprint`, `do_derives`, `sync`, `locked_sync`, and main's `sync` branch.
//!
//! Patterns are Python `re` patterns run with Rust's `regex`. A pattern the two may read
//! differently (one `regex` rejects, or a `$` outside multiline mode, which Python also matches
//! before a final newline) makes the command fall through to the Python kit before it does
//! anything ([`needs_python`]). Where the Python raised (a missing file, markers not found, a
//! manifest that doesn't parse), the CLI falls through too, so the traceback and exit code are
//! Python's own; nothing has been printed by then.

use std::fs::File;
use std::os::unix::fs::MetadataExt;
use std::path::Path;

use regex::Regex;
use sha1::{Digest, Sha1};

use crate::core::config::{load, match_globs, Manifest};
use crate::core::repo::{py_str, state_dir, toplevel, MANIFEST};
use crate::core::run::{git_check, shell};
use crate::Outcome;

/// Where the Python would have raised: its words (for callers that report it).
pub type Fail = String;

/// `Path.read_text()`: UTF-8 with universal newlines (`\r\n` and `\r` read as `\n`).
pub fn read_text(p: &Path) -> Result<String, Fail> {
    let bytes = std::fs::read(p).map_err(|e| format!("{}: {e}", py_str(p)))?;
    let s = String::from_utf8(bytes).map_err(|e| format!("{}: {e}", py_str(p)))?;
    Ok(if s.contains('\r') { s.replace("\r\n", "\n").replace('\r', "\n") } else { s })
}

/// A Python pattern as a Rust regex, or Err when the two might not agree on it.
fn pattern(p: &str) -> Result<Regex, Fail> {
    if p.contains('$') && !p.starts_with("(?m)") {
        return Err(format!("pattern {p:?}: `$` differs between Python's re and Rust's regex"));
    }
    Regex::new(p).map_err(|e| format!("pattern {p:?}: {e}"))
}

/// Whether the manifest's `[[value]]` patterns need Python's `re` (see the module docs).
pub fn needs_python(cfg: &Manifest) -> bool {
    cfg.value.iter().any(|v| {
        pattern(&v.source.pattern).is_err() || v.pins.iter().any(|p| pattern(&p.pattern).is_err())
    })
}

/// Tracked and untracked-but-not-ignored files (`git ls-files -co --exclude-standard`).
pub fn files(top: &Path) -> Result<Vec<String>, Fail> {
    let out = git_check(top, &["ls-files", "-co", "--exclude-standard", "-z"])?;
    Ok(out.split('\0').filter(|f| !f.is_empty()).map(str::to_string).collect())
}

fn write_if_changed(path: &Path, text: &str, check: bool, drift: &mut Vec<String>, label: String) -> Result<(), Fail> {
    let old = if path.exists() { Some(read_text(path)?) } else { None };
    if old.as_deref() == Some(text) {
        return Ok(());
    }
    drift.push(label);
    if !check {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", py_str(parent)))?;
        }
        std::fs::write(path, text).map_err(|e| format!("{}: {e}", py_str(path)))?;
    }
    Ok(())
}

/// Python's `s[i:j]` on a string with byte offsets that may be negative (counted from the end).
fn py_slice(s: &str, i: Option<isize>, j: Option<isize>) -> &str {
    let n = s.len() as isize;
    let fix = |x: isize| if x < 0 { (n + x).max(0) } else { x.min(n) } as usize;
    let (a, b) = (i.map_or(0, fix), j.map_or(n as usize, fix));
    if a >= b {
        ""
    } else {
        s.get(a..b).unwrap_or("")
    }
}

fn do_values(top: &Path, cfg: &Manifest, tracked: &[String], check: bool, drift: &mut Vec<String>) -> Result<(), Fail> {
    for v in &cfg.value {
        let src = &v.source;
        let re = pattern(&src.pattern)?;
        let text = read_text(&top.join(&src.file))?;
        let Some(m) = re.captures(&text) else {
            drift.push(format!("value {}: source pattern not found in {}", v.name, src.file));
            continue;
        };
        if re.captures_len() < 2 {
            return Err(format!("value {}: no such group", v.name));
        }
        let Some(val) = m.get(1).map(|g| g.as_str().to_string()) else {
            return Err(format!("value {}: group 1 did not match", v.name));
        };
        for pin in &v.pins {
            let targets = match (&pin.files, &pin.file) {
                (Some(globs), _) => match_globs(tracked, globs),
                (None, Some(f)) => vec![f.clone()],
                (None, None) => return Err(format!("value {}: a pin without file or files", v.name)),
            };
            let pre = pattern(&pin.pattern)?;
            if pre.captures_len() < 2 {
                return Err(format!("value {}: pin pattern has no group 1", v.name));
            }
            for f in targets {
                let p = top.join(&f);
                if !p.is_file() {
                    drift.push(format!("value {}: pin {f} missing", v.name));
                    continue;
                }
                let text = read_text(&p)?;
                let new = pre.replace_all(&text, |c: &regex::Captures| {
                    let g0 = c.get(0).expect("group 0");
                    let s0 = g0.start() as isize;
                    // Python: start(1)/end(1) are -1 when group 1 didn't take part.
                    let (s1, e1) = c.get(1).map_or((-1, -1), |g| (g.start() as isize, g.end() as isize));
                    let g = g0.as_str();
                    format!("{}{val}{}", py_slice(g, None, Some(s1 - s0)), py_slice(g, Some(e1 - s0), None))
                });
                if !pre.is_match(&text) && pin.required.unwrap_or(true) {
                    drift.push(format!("value {}: pin pattern not found in {f}", v.name));
                }
                write_if_changed(&p, &new, check, drift, format!("{f} ({} = {val})", v.name))?;
            }
        }
    }
    Ok(())
}

fn do_copies(top: &Path, cfg: &Manifest, check: bool, drift: &mut Vec<String>) -> Result<(), Fail> {
    for c in &cfg.copy {
        let text = read_text(&top.join(&c.from))?;
        write_if_changed(&top.join(&c.to), &text, check, drift, format!("{} (copy of {})", c.to, c.from))?;
    }
    Ok(())
}

/// Where `start` … `end` are in `text` (byte offsets of the start of each), else Python's
/// ValueError text.
pub fn region(text: &str, start: &str, end: &str, place: &str) -> Result<(usize, usize), Fail> {
    let i = text.find(start);
    let j = i.and_then(|i| text[i + start.len()..].find(end).map(|j| j + i + start.len()));
    match (i, j) {
        (Some(i), Some(j)) => Ok((i, j)),
        _ => Err(format!(
            "{place}: markers {} … {} not found",
            crate::core::pyrepr(start),
            crate::core::pyrepr(end)
        )),
    }
}

fn do_splices(top: &Path, cfg: &Manifest, check: bool, drift: &mut Vec<String>) -> Result<(), Fail> {
    for s in &cfg.splice {
        let src = read_text(&top.join(&s.from))?;
        let (i, j) = region(&src, &s.from_start, &s.from_end, &s.from)?;
        let body = &src[i..j + s.from_end.len()];
        let dst_path = top.join(&s.to);
        let dst = read_text(&dst_path)?;
        let (a, b) = region(&dst, &s.to_start, &s.to_end, &s.to)?;
        let a = a + s.to_start.len();
        // b >= a: the end marker is searched for after the start one.
        let new = format!("{}{body}{}", &dst[..a], &dst[b..]);
        write_if_changed(&dst_path, &new, check, drift, format!("{} (region from {})", s.to, s.from))?;
    }
    Ok(())
}

/// sha1 over each existing path's name, size and mtime (ns): whether inputs changed.
pub fn fingerprint(top: &Path, paths: &[String]) -> Result<String, Fail> {
    let mut h = Sha1::new();
    for p in paths {
        let st = match std::fs::metadata(top.join(p)) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(format!("{p}: {e}")),
        };
        let ns = st.mtime() as i128 * 1_000_000_000 + st.mtime_nsec() as i128;
        h.update(format!("{p}\0{}\0{ns}\0", st.size()).as_bytes());
    }
    Ok(h.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

/// The derive stamp's file name: `derive-` + the name with each run of non-word characters `_`.
pub fn stamp_name(name: &str) -> String {
    let re = Regex::new(r"\W+").expect("\\W+");
    format!("derive-{}", re.replace_all(name, "_"))
}

/// The last `n` characters of `s` (Python's `s[-n:]`).
fn last_chars(s: &str, n: usize) -> &str {
    let count = s.chars().count();
    if count <= n {
        return s;
    }
    let skip = s.char_indices().nth(count - n).map_or(0, |(i, _)| i);
    &s[skip..]
}

fn do_derives(top: &Path, cfg: &Manifest, paths: &[String], check: bool, drift: &mut Vec<String>) -> Result<Vec<String>, Fail> {
    let st = state_dir(top, false).ok_or_else(|| format!("{}: not a git checkout", py_str(top)))?;
    let mut failed = Vec::new();
    for d in &cfg.derive {
        let stamp = st.join(stamp_name(&d.name));
        let inputs = d.inputs.clone().unwrap_or_else(|| vec!["*".into()]);
        let fp = fingerprint(top, &match_globs(paths, &inputs))?;
        let cmd = if check {
            match d.check.as_deref().filter(|c| !c.is_empty()) {
                Some(c) => c.to_string(),
                None => continue,
            }
        } else {
            let fresh = std::fs::read_to_string(&stamp).is_ok_and(|s| s == fp)
                && d.outputs.list().iter().all(|o| top.join(o).exists());
            if fresh {
                continue;
            }
            d.run.clone()
        };
        let r = shell(&cmd, top).output();
        if !r.ok() {
            failed.push(d.name.clone());
            let both = format!("{}{}", r.stdout, r.stderr);
            drift.push(format!("derive {}: `{cmd}` failed\n{}", d.name, last_chars(&both, 2000)));
        } else if !check {
            std::fs::write(&stamp, &fp).map_err(|e| format!("{}: {e}", py_str(&stamp)))?;
        }
    }
    Ok(failed)
}

/// What was (or, with `check`, would be) out of line. No manifest: nothing.
pub fn sync(top: &Path, check: bool, derive_only: bool) -> Result<Vec<String>, Fail> {
    let Some(cfg) = load(top)? else { return Ok(Vec::new()) };
    sync_with(top, &cfg, check, derive_only)
}

fn sync_with(top: &Path, cfg: &Manifest, check: bool, derive_only: bool) -> Result<Vec<String>, Fail> {
    let paths = files(top)?;
    let mut drift = Vec::new();
    if !derive_only {
        do_values(top, cfg, &paths, check, &mut drift)?;
        do_copies(top, cfg, check, &mut drift)?;
        do_splices(top, cfg, check, &mut drift)?;
    }
    do_derives(top, cfg, &paths, check, &mut drift)?;
    Ok(drift)
}

/// [`sync`], coalesced: if a sync is running in this checkout, flag it to run again and leave.
pub fn locked_sync(top: &Path, check: bool, derive_only: bool) -> Result<Vec<String>, Fail> {
    let st = state_dir(top, false).ok_or_else(|| format!("{}: not a git checkout", py_str(top)))?;
    let again = st.join("sync.again");
    let lock = File::create(st.join("sync.lock")).map_err(|e| format!("sync.lock: {e}"))?;
    use std::os::fd::AsRawFd;
    // SAFETY: flock on a descriptor we own; released when `lock` closes.
    if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        let _ = File::create(&again);
        return Ok(Vec::new());
    }
    let mut drift = Vec::new();
    loop {
        let _ = std::fs::remove_file(&again);
        drift.extend(sync(top, check, derive_only)?);
        if !again.exists() {
            return Ok(drift);
        }
    }
}

/// [`locked_sync`] as a background helper does it (setup-worktree): a manifest whose patterns
/// need Python's `re` is synced by `kit sync TOP` instead, which falls through to the Python kit.
pub fn background_sync(top: &Path) {
    if load(top).ok().flatten().is_some_and(|m| needs_python(&m)) {
        crate::core::kit::run_quiet(&["sync", &top.to_string_lossy()], top);
    } else {
        let _ = locked_sync(top, false, false);
    }
}

pub fn run(_cmd: &str, rest: &[String]) -> Outcome {
    let check = rest.iter().any(|a| a == "--check");
    let derive_only = rest.iter().any(|a| a == "--derive-only");
    let args: Vec<&String> = rest.iter().filter(|a| !a.starts_with("--")).collect();
    let here = crate::core::repo::cwd();
    let Some(top) = toplevel(args.first().map_or(here.as_path(), |a| Path::new(a.as_str()))) else {
        eprintln!("kit: not in a git checkout");
        return Outcome::Exit(2);
    };
    let cfg = match load(&top) {
        Ok(Some(cfg)) => cfg,
        Ok(None) => {
            eprintln!("kit: no {MANIFEST} in {}", py_str(&top));
            return Outcome::Exit(2);
        }
        Err(_) => return Outcome::Unported, // tomllib's error, as Python prints it
    };
    if !derive_only && needs_python(&cfg) {
        return Outcome::Unported;
    }
    let drift = match sync_with(&top, &cfg, check, derive_only) {
        Ok(d) => d,
        // Python raised here (after the same writes, which are idempotent): let it say so.
        Err(_) => return Outcome::Unported,
    };
    let verb = if check { "out of line" } else { "updated" };
    for d in &drift {
        println!("{verb}: {d}");
    }
    if drift.is_empty() {
        println!("in line");
    }
    Outcome::Exit(if !drift.is_empty() && check { 1 } else { 0 })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::process::Command;

    fn repo(name: &str, files: &[(&str, &str)]) -> PathBuf {
        let d = std::env::temp_dir().join(format!("kit-sync-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let d = std::fs::canonicalize(&d).unwrap();
        Command::new("git").args(["init", "-q"]).current_dir(&d).output().unwrap();
        for (rel, text) in files {
            let p = d.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, text).unwrap();
        }
        d
    }

    #[test]
    fn value_pins_rewrite_group_one_only() {
        let top = repo(
            "values",
            &[
                ("VERSION", "1.2.3\n"),
                ("a.json", "{\"version\": \"0.0.0\", \"x\": 1}\n"),
                ("b.txt", "v=0.0.0\r\nother\r\n"),
                (
                    MANIFEST,
                    "[[value]]\nname = \"version\"\nsource = { file = \"VERSION\", pattern = '([0-9.]+)' }\n\
                     pins = [{ file = \"a.json\", pattern = '\"version\": \"([^\"]+)\"' }, { files = [\"*.txt\"], pattern = 'v=([0-9.]+)' }, { file = \"none\", pattern = 'x(y)' }]\n",
                ),
            ],
        );
        let drift = sync(&top, true, false).unwrap();
        assert_eq!(drift, vec!["a.json (version = 1.2.3)", "b.txt (version = 1.2.3)", "value version: pin none missing"]);
        assert_eq!(std::fs::read_to_string(top.join("a.json")).unwrap(), "{\"version\": \"0.0.0\", \"x\": 1}\n", "--check writes nothing");
        sync(&top, false, false).unwrap();
        assert_eq!(std::fs::read_to_string(top.join("a.json")).unwrap(), "{\"version\": \"1.2.3\", \"x\": 1}\n");
        // read_text's universal newlines: the rewrite has \n line ends, as Python's write_text leaves them.
        assert_eq!(std::fs::read_to_string(top.join("b.txt")).unwrap(), "v=1.2.3\nother\n");
        let _ = std::fs::remove_dir_all(&top);
    }

    #[test]
    fn missing_source_and_optional_pins() {
        let top = repo(
            "optional",
            &[
                ("VERSION", "none here\n"),
                ("p", "nothing\n"),
                (MANIFEST, "[[value]]\nname = \"v\"\nsource = { file = \"VERSION\", pattern = '([0-9]+)' }\npins = [{ file = \"p\", pattern = 'v(1)' }]\n"),
            ],
        );
        assert_eq!(sync(&top, true, false).unwrap(), vec!["value v: source pattern not found in VERSION"]);
        std::fs::write(top.join("VERSION"), "7\n").unwrap();
        assert_eq!(sync(&top, true, false).unwrap(), vec!["value v: pin pattern not found in p"]);
        std::fs::write(
            top.join(MANIFEST),
            "[[value]]\nname = \"v\"\nsource = { file = \"VERSION\", pattern = '([0-9]+)' }\npins = [{ file = \"p\", pattern = 'v(1)', required = false }]\n",
        )
        .unwrap();
        assert!(sync(&top, true, false).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&top);
    }

    #[test]
    fn splice_region_and_markers_not_found() {
        let src = "x\nconst ICONS = {\n  a: 1,\n};\ny\n";
        let (i, j) = region(src, "const ICONS = {", "\n};\n", "src").unwrap();
        assert_eq!(&src[i..j + 4], "const ICONS = {\n  a: 1,\n};\n");
        assert_eq!(region("abc", "<", ">", "f").unwrap_err(), "f: markers '<' … '>' not found");
    }

    #[test]
    fn derives_rerun_only_when_inputs_change() {
        let top = repo(
            "derive",
            &[
                ("src/a", "1\n"),
                (".gitignore", "out\n"),
                (MANIFEST, "[[derive]]\nname = \"out file\"\ninputs = [\"src/*\"]\noutputs = [\"out\"]\nrun = \"cat src/a >> out\"\ncheck = \"false\"\n"),
            ],
        );
        assert_eq!(sync(&top, false, true).unwrap(), Vec::<String>::new());
        sync(&top, false, true).unwrap();
        assert_eq!(std::fs::read_to_string(top.join("out")).unwrap(), "1\n", "stamp matched: not rerun");
        assert!(top.join(".git/devkit/derive-out_file").is_file());
        let drift = sync(&top, true, true).unwrap();
        assert_eq!(drift, vec!["derive out file: `false` failed\n"]);
        let _ = std::fs::remove_dir_all(&top);
    }

    #[test]
    fn python_only_patterns_are_detected() {
        let m = Manifest::parse("[[value]]\nname = \"v\"\nsource = { file = \"f\", pattern = 'v=(\\d+)$' }\n").unwrap();
        assert!(needs_python(&m));
        let m = Manifest::parse("[[value]]\nname = \"v\"\nsource = { file = \"f\", pattern = '(?m)^v=(\\d+)$' }\n").unwrap();
        assert!(!needs_python(&m));
        let m = Manifest::parse("[[value]]\nname = \"v\"\nsource = { file = \"f\", pattern = '(?<=a)(b)' }\n").unwrap();
        assert!(needs_python(&m));
    }

    #[test]
    fn helpers_match_python() {
        assert_eq!(stamp_name("site pages/v2"), "derive-site_pages_v2");
        assert_eq!(py_slice("abcdef", None, Some(-2)), "abcd");
        assert_eq!(py_slice("abcdef", Some(-2), None), "ef");
        assert_eq!(last_chars("héllo", 3), "llo");
        assert_eq!(last_chars("hé", 3), "hé");
    }
}
