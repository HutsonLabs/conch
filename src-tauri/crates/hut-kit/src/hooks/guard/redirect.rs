//! Writes to /tmp, moved into the checkout instead of denied: `/tmp/x`, `/private/tmp/x` and
//! `$TMPDIR/x` become `<checkout>/.scratch/tmp/x`, and a bare `mktemp` gets `-p` that directory.
//!
//! The whole command moves or none of it does: a command that names /tmp somewhere this can't
//! rewrite with certainty (another machine's or a container's /tmp, inside a quoted script or a
//! heredoc's body, a file that is really in /tmp and would be written over) is left as it is, and
//! the guard denies it as before. A later command that reads a moved file by its /tmp name follows
//! it. `.scratch/tmp` holds only moved files, so moving an `rm -rf /tmp/x` can't reach other
//! scratch files.

use std::sync::LazyLock;

use regex::Regex;

use super::json::Value;
use super::kit::{self, Config, R};
use super::{commands, open_quote, outside_repo, py, str_or_empty, tool_input, tool_name, unquote, write_targets, HEREDOC};
use super::EDIT_TOOLS;

/// The spellings of the temp directory, longest first.
const TMP: [&str; 4] = ["/private/tmp", "/tmp", "${TMPDIR}", "$TMPDIR"];

/// Commands whose arguments name paths on another machine or in a container.
const ELSEWHERE: &[&str] = &[
    "ssh", "scp", "sftp", "mosh", "docker", "podman", "container", "kubectl", "adb", "limactl", "orb", "wsl", "gcloud", "aws",
];

static MKTEMP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(^|[\s;&|(])mktemp(\s[^;&|()<>]*|\)|$)").unwrap());

/// A tool call with its /tmp paths moved.
pub struct Moved {
    pub data: Value,
    /// What the agent is told.
    pub note: String,
    /// `<checkout>/.scratch/tmp`.
    dir: String,
}

impl Moved {
    /// Creates the directory (and .scratch's .gitignore) the call now writes to.
    pub fn make_dir(&self) {
        super::scratch_dir(self.dir.trim_end_matches("/.scratch/tmp"));
        let _ = std::fs::create_dir_all(&self.dir);
    }
}

/// The call with its /tmp paths moved, or None: nothing to move, or not certain enough.
pub fn redirect(data: &Value) -> R<Option<Moved>> {
    let tool = tool_name(data)?;
    let edit = tool.is_some_and(|t| EDIT_TOOLS.contains(&t));
    if !edit && !matches!(tool, None | Some("Bash")) {
        return Ok(None);
    }
    let cwd = match str_or_empty(data, "cwd")? {
        "" => py::cwd(),
        d => d.to_string(),
    };
    let Value::Obj(mut fields) = tool_input(data)? else { return Ok(None) };
    let tin = Value::Obj(fields.clone());
    let key = match () {
        _ if !edit => "command",
        _ if str_or_empty(&tin, "file_path")?.is_empty() => "notebook_path",
        _ => "file_path",
    };
    let text = str_or_empty(&tin, key)?;
    if !(TMP.iter().any(|p| text.contains(p)) || (!edit && text.contains("mktemp"))) || !py::isdir(&cwd) {
        return Ok(None);
    }
    let Some(top) = kit::toplevel(&cwd) else { return Ok(None) };
    // Written into the command unquoted.
    if !top.chars().all(|c| c.is_alphanumeric() || "_@%+=:,./-".contains(c)) {
        return Ok(None);
    }
    let to = Place { dir: format!("{top}/.scratch/tmp"), repo: py::realpath(&kit::root_of(&top)?), cwd, cfg: Config::load()? };
    let new = if edit {
        let Some(new) = to.path(text)? else { return Ok(None) };
        if tool != Some("Write") && !py::exists(&new) {
            return Ok(None);
        }
        new
    } else {
        let Some(new) = to.command(text)? else { return Ok(None) };
        new
    };
    let note = if edit {
        format!("kit guard moved this file to {new}: scratch files stay in the repo. Use that path from now on.")
    } else {
        format!(
            "kit guard moved this command's temp paths to {0}/ (gitignored): scratch files stay in the repo, so /tmp/x is \
             {0}/x. Use that path from now on.",
            to.dir
        )
    };
    match fields.iter_mut().find(|(k, _)| k == key) {
        Some(slot) => slot.1 = Value::Str(new),
        None => return Ok(None),
    }
    let Value::Obj(mut all) = data.clone() else { return Ok(None) };
    match all.iter_mut().find(|(k, _)| k == "tool_input") {
        Some(slot) => slot.1 = Value::Obj(fields),
        None => return Ok(None),
    }
    Ok(Some(Moved { data: Value::Obj(all), note, dir: to.dir }))
}

/// `out` (the other rewrites' hook output, if any) with the move's note, and its input when `out`
/// changed nothing else.
pub fn output(moved: &Moved, out: Option<Value>) -> R<Value> {
    let rest = match &out {
        Some(o) => o.get("hookSpecificOutput")?.cloned(),
        None => None,
    };
    let (input, note) = match rest {
        Some(r) => {
            let more = r.get("additionalContext")?.and_then(Value::as_str).unwrap_or("").to_string();
            (r.get("updatedInput")?.cloned(), format!("{more} {}", moved.note))
        }
        None => (None, moved.note.clone()),
    };
    let input = match input {
        Some(i) => i,
        None => tool_input(&moved.data)?,
    };
    Ok(Value::Obj(vec![(
        "hookSpecificOutput".into(),
        Value::Obj(vec![
            ("hookEventName".into(), Value::Str("PreToolUse".into())),
            ("updatedInput".into(), input),
            ("additionalContext".into(), Value::Str(note)),
        ]),
    )]))
}

/// The temp prefix `s` starts with, when a path goes on (or ends) after it.
fn tmp_prefix(s: &str) -> Option<&'static str> {
    TMP.into_iter().find(|p| s.strip_prefix(p).is_some_and(|r| !r.starts_with(|c: char| c.is_alphanumeric() || "_-.".contains(c))))
}

struct Place {
    dir: String,
    repo: String,
    cwd: String,
    cfg: Config,
}

impl Place {
    /// `path` under .scratch/tmp, or None when it isn't a temp path, or is an allowed one.
    fn path(&self, path: &str) -> R<Option<String>> {
        let Some(p) = tmp_prefix(path) else { return Ok(None) };
        let rest = &path[p.len()..];
        // Judged by the part before a variable, which outside_repo can't place.
        let head = path.split(['$', '`']).next().filter(|h| !h.is_empty()).unwrap_or(path);
        if rest.split('/').any(|c| c == "..") || outside_repo(head, &self.cwd, &self.repo, &self.cfg)?.is_none() {
            return Ok(None);
        }
        Ok(Some(format!("{}{rest}", self.dir)))
    }

    fn command(&self, cmd: &str) -> R<Option<String>> {
        let targets: Vec<String> =
            write_targets(cmd, &self.cwd).into_iter().map(|(_, t)| t).filter(|t| tmp_prefix(t).is_some()).collect();
        // A file already in /tmp that this writes over may be one it needs.
        for t in &targets {
            if let Some(new) = self.path(t)? {
                if py::isfile(t) && !py::exists(&new) {
                    return Ok(None);
                }
            }
        }
        let away = commands(cmd, &self.cwd, 0, None, ";&|()<>", true).iter().any(|(_, argv)| {
            ELSEWHERE.contains(&argv[0].as_str())
                || (argv[0] == "kit" && argv.get(1).is_some_and(|a| ["ssh", "deploy"].contains(&a.as_str())))
        });
        if away {
            return Ok(None);
        }
        let mut out = String::new();
        let mut ends: Vec<(bool, String)> = Vec::new();
        for line in cmd.split_inclusive('\n') {
            let bare = line.trim_end_matches(['\n', '\r']);
            if let Some((dash, end)) = ends.first() {
                if (if *dash { bare.trim_start_matches('\t') } else { bare }) == end {
                    ends.remove(0);
                } else if TMP.iter().any(|p| bare.contains(p)) {
                    return Ok(None);
                }
                out.push_str(line);
                continue;
            }
            ends = HEREDOC
                .captures_iter(bare)
                .map(|c| (&c[1] == "-", c.get(2).or(c.get(3)).or(c.get(4)).unwrap().as_str().to_string()))
                .collect();
            if open_quote(bare).is_some() {
                return Ok(None);
            }
            let Some(new) = self.line(bare, &targets)? else { return Ok(None) };
            out.push_str(&new);
            out.push_str(&line[bare.len()..]);
        }
        Ok((out != cmd).then_some(out))
    }

    /// One line with its temp paths moved; None when it names one that can't be.
    fn line(&self, line: &str, targets: &[String]) -> R<Option<String>> {
        let mut out = String::new();
        let mut at = 0;
        while at < line.len() {
            let rest = &line[at..];
            let Some(p) = tmp_prefix(rest) else {
                let c = rest.chars().next().unwrap();
                out.push(c);
                at += c.len_utf8();
                continue;
            };
            let before = &line[..at];
            let prev = before.chars().next_back();
            if prev.is_some_and(|c| c.is_alphanumeric() || "_-./~}".contains(c)) && p.starts_with('/') {
                out.push_str(p); // the tail of another path: src/tmp
                at += p.len();
                continue;
            }
            // Only a whole word, bare or in quotes of its own.
            let starts = |c: Option<char>| c.is_none_or(|c| c.is_whitespace() || "=;&|(<>".contains(c));
            let quote = open_quote(before);
            let whole = match quote {
                None => starts(prev),
                Some((q, c)) => q + 1 == at && starts(before[..q].chars().next_back()) && !(c == '\'' && p.contains('$')),
            };
            let end = match quote {
                Some((_, c)) => rest.find(c),
                None => Some(rest.find(|c: char| c.is_whitespace() || ";&|()<>'\"`\\".contains(c)).unwrap_or(rest.len())),
            };
            let Some(end) = end.filter(|_| whole) else { return Ok(None) };
            let word = &rest[..end];
            match self.word(p, word, targets)? {
                Some(w) => out.push_str(&w),
                None => return Ok(None),
            }
            at += end;
        }
        Ok(Some(
            MKTEMP
                .replace_all(&out, |c: &regex::Captures| {
                    let args = &c[2];
                    let placed = args.split_whitespace().any(|a| {
                        a == "-p" || a.starts_with("--tmpdir") || (!a.starts_with('-') && unquote(a).contains('/'))
                    });
                    if placed {
                        c[0].to_string()
                    } else {
                        format!("{}mktemp -p {}{args}", &c[1], self.dir)
                    }
                })
                .into_owned(),
        ))
    }

    /// What `word`, a path under the temp prefix `p`, becomes: moved, or itself when it names a
    /// file that is really there and only read. None: can't tell.
    fn word(&self, p: &str, word: &str, targets: &[String]) -> R<Option<String>> {
        let Some(new) = self.path(word)? else {
            // An allowed place stays as it is; `..` is denied as before.
            return Ok((!word.split('/').any(|c| c == "..")).then(|| word.to_string()));
        };
        if targets.iter().any(|t| t == word) {
            return Ok(Some(new));
        }
        // The part the shell won't change says whether it is there.
        let tail = &word[p.len()..];
        let known = match tail.find(['$', '`', '*', '?', '[', '{']) {
            Some(i) => &tail[..tail[..i].rfind('/').unwrap_or(0)],
            None => tail,
        };
        if known.trim_matches('/').is_empty() {
            return Ok(None);
        }
        let real = if p.starts_with('$') {
            match std::env::var("TMPDIR") {
                Ok(d) if !d.is_empty() => format!("{}{known}", d.trim_end_matches('/')),
                _ => format!("/tmp{known}"),
            }
        } else {
            format!("{p}{known}")
        };
        let ours = py::exists(&format!("{}{known}", self.dir));
        // In a command that writes no temp file, only a file moved earlier is somewhere else.
        let stays = !ours && (targets.is_empty() || py::exists(&real));
        Ok(Some(if stays { word.to_string() } else { new }))
    }
}
