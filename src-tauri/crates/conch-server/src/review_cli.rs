// `conch review …`: the marks and notes on a commit (hut_core::review), for
// an agent in a shell. It works on the repo of the current directory, on this
// machine, and needs no daemon and no pane.
//
// What it writes is the agent's, always: it can't mark as you, or remove a
// mark of yours. A write takes the commit id `status` printed, and is refused
// when the commit has moved on since.

use std::path::Path;

use clap::{Subcommand, ValueEnum};
use hut_core::commit_diff::Commit;
use hut_core::review::{self, Edit, FileView, NoteState, NoteView, Owner, Review, Side, Units};
use hut_core::CoreError;

#[derive(Clone, Copy, ValueEnum)]
pub enum SideArg {
    Old,
    New,
}

#[derive(Subcommand)]
pub enum ReviewVerb {
    /// The commit id read, its files, and which are reviewed.
    Status {
        /// The commit to read (a jj revision): one, still open to change.
        #[arg(short = 'r', long = "rev", default_value = "@", value_name = "REV")]
        rev: String,
        /// The whole review as JSON: files, hunks with their lines, notes.
        #[arg(long)]
        json: bool,
    },
    /// The notes that aren't resolved: id, file:line, state and text.
    Notes {
        #[arg(short = 'r', long = "rev", default_value = "@", value_name = "REV")]
        rev: String,
        #[arg(long)]
        json: bool,
        /// Resolved ones too.
        #[arg(long)]
        all: bool,
    },
    /// Resolve a note, once what it asks is done.
    Resolve {
        /// The note's id, as `notes` prints it.
        note: String,
        #[arg(short = 'r', long = "rev", default_value = "@", value_name = "REV")]
        rev: String,
    },
    /// Write a note on a line the commit changes, or one beside it.
    Note {
        #[arg(long)]
        file: String,
        #[arg(long)]
        line: usize,
        /// Whose line number: the file before the commit, or after it.
        #[arg(long, value_enum, default_value = "new")]
        side: SideArg,
        #[arg(short = 'm', long = "message", value_name = "TEXT")]
        message: String,
        #[arg(short = 'r', long = "rev", default_value = "@", value_name = "REV")]
        rev: String,
        /// The commit id `status` printed.
        #[arg(long, value_name = "ID")]
        commit: String,
    },
    /// Mark a file, or the hunk at a line, as reviewed by an agent. For
    /// mechanical edits only (a rename's call sites, generated files): what
    /// needs judgment is left for the person.
    Mark {
        #[arg(long)]
        file: String,
        /// Only the hunk holding this line of the new file.
        #[arg(long)]
        line: Option<usize>,
        #[arg(short = 'r', long = "rev", default_value = "@", value_name = "REV")]
        rev: String,
        /// The commit id `status` printed.
        #[arg(long, value_name = "ID")]
        commit: String,
    },
    /// Take back an agent's marks: a file's, or all of them.
    Unmark {
        #[arg(long)]
        file: Option<String>,
        #[arg(short = 'r', long = "rev", default_value = "@", value_name = "REV")]
        rev: String,
    },
}

/// Run `verb` in the repo `cwd` is in; what to print.
pub fn run(cwd: &Path, verb: ReviewVerb) -> Result<Option<String>, CoreError> {
    match verb {
        ReviewVerb::Status { rev, json } => {
            let r = read(cwd, &rev)?;
            Ok(Some(if json { to_json(&r)? } else { status_text(&r) }))
        }
        ReviewVerb::Notes { rev, json, all } => {
            let r = read(cwd, &rev)?;
            let notes: Vec<&NoteView> = r.notes.iter().filter(|n| all || n.state != NoteState::Resolved).collect();
            Ok(Some(if json { to_json(&notes)? } else { notes_text(&r, &notes) }))
        }
        ReviewVerb::Resolve { note, rev } => {
            edit(cwd, &rev, |_, _| Ok(Edit::Resolve { id: note }))?;
            Ok(Some("Resolved".into()))
        }
        ReviewVerb::Note { file, line, side, message, rev, commit } => {
            let side = match side {
                SideArg::Old => Side::Old,
                SideArg::New => Side::New,
            };
            let r = edit(cwd, &rev, |r, root| {
                Ok(Edit::Note { commit, path: path_in(r, root, cwd, &file)?, side, line, body: message })
            })?;
            Ok(r.notes.last().map(|n| format!("Noted {} on {}:{}", n.id, n.path, n.line)))
        }
        ReviewVerb::Mark { file, line, rev, commit } => {
            let mut said = String::new();
            edit(cwd, &rev, |r, root| {
                let path = path_in(r, root, cwd, &file)?;
                let units = match line {
                    None => None,
                    Some(n) => Some(vec![unit_at(r, &path, n)?]),
                };
                said = match line {
                    None => format!("Marked {path}"),
                    Some(n) => format!("Marked the hunk at {path}:{n}"),
                };
                Ok(Edit::Mark { commit, files: vec![Units { path, units }] })
            })?;
            Ok(Some(said))
        }
        ReviewVerb::Unmark { file, rev } => {
            edit(cwd, &rev, |r, root| {
                let files = match file {
                    Some(f) => vec![Units { path: path_in(r, root, cwd, &f)?, units: None }],
                    None => r.files.iter().map(|f| Units { path: f.path.clone(), units: None }).collect(),
                };
                if files.is_empty() {
                    return Err(CoreError::Refused("this commit changes no files".into()));
                }
                Ok(Edit::Unmark { commit: r.commit.clone(), files })
            })?;
            Ok(Some("Unmarked".into()))
        }
    }
}

/// The review of `rev`. The working copy is read as its files are now, as
/// any jj command would read it.
fn read(cwd: &Path, rev: &str) -> Result<Review, CoreError> {
    let c: Commit = review::resolve_rev(cwd, rev)?;
    if c.current {
        review::edit(cwd, &c.change, &Edit::Refresh, Owner::Agent)
    } else {
        review::view(cwd, &c.change)
    }
}

/// Write one edit, made from the review as jj last recorded it: a write
/// doesn't record edits, so the id `status` printed still names it.
fn edit(cwd: &Path, rev: &str, make: impl FnOnce(&Review, &Path) -> Result<Edit, CoreError>) -> Result<Review, CoreError> {
    let c = review::resolve_rev(cwd, rev)?;
    let r = review::view(cwd, &c.change)?;
    let root = hut_core::vcs::workspace_root(cwd).unwrap_or_else(|| cwd.to_path_buf());
    let e = make(&r, &root)?;
    let after = review::edit(cwd, &c.change, &e, Owner::Agent)?;
    if let Some(p) = &after.problem {
        eprintln!("conch: {p}");
    }
    Ok(after)
}

/// `file` as the commit names it: from the repo's root, else from `cwd`.
fn path_in(r: &Review, root: &Path, cwd: &Path, file: &str) -> Result<String, CoreError> {
    let has = |p: &str| r.files.iter().any(|f| f.path == p);
    if has(file) {
        return Ok(file.to_string());
    }
    let here = cwd.join(file);
    let rel = here.strip_prefix(root).ok().map(|p| p.to_string_lossy().into_owned());
    match rel.filter(|p| has(p)) {
        Some(p) => Ok(p),
        None => Err(CoreError::Refused(format!("{file} isn't in this commit"))),
    }
}

fn unit_at(r: &Review, path: &str, line: usize) -> Result<usize, CoreError> {
    let f = r.files.iter().find(|f| f.path == path);
    f.and_then(|f| f.units.iter().position(|u| u.unit.side(false).any(|(n, _)| n == line)))
        .ok_or_else(|| CoreError::Refused(format!("line {line} of {path} isn't in a hunk of this commit")))
}

fn to_json(v: &impl serde::Serialize) -> Result<String, CoreError> {
    serde_json::to_string(v).map_err(|e| CoreError::Io(e.to_string()))
}

fn title(r: &Review) -> &str {
    r.description.lines().next().filter(|l| !l.is_empty()).unwrap_or("(no message)")
}

fn status_text(r: &Review) -> String {
    let s = &r.summary;
    let mut out = vec![format!("commit {}", r.commit), format!("       {}", title(r))];
    out.extend(r.problem.iter().cloned());
    let by = if s.by_agent > 0 { format!(" ({} by an agent)", s.by_agent) } else { String::new() };
    out.push(format!("{} of {} files reviewed{by}, {} notes to work through", s.reviewed, s.total, s.notes));
    out.extend(r.files.iter().map(|f| format!("  {:<8} {} {}", state(f), f.status, f.path)));
    out.join("\n")
}

fn state(f: &FileView) -> String {
    let done = f.units.iter().filter(|u| u.mark.is_some()).count();
    match (f.changed, f.reviewed, done) {
        (true, ..) => "changed".into(),
        (_, true, _) => "reviewed".into(),
        (_, _, 0) => "-".into(),
        (_, _, n) => format!("{n}/{}", f.units.len()),
    }
}

fn notes_text(r: &Review, notes: &[&NoteView]) -> String {
    let mut out = vec![format!("commit {}", r.commit)];
    out.extend(r.problem.iter().cloned());
    if notes.is_empty() {
        out.push("No notes to work through".into());
    }
    for n in notes {
        let state = match n.state {
            NoteState::Open => "open",
            NoteState::Outdated => "outdated: the line or what is around it changed since",
            NoteState::Lost => "lost: the commit no longer changes this file",
            NoteState::Resolved => "resolved",
        };
        let side = if n.side == Side::Old { " (before the commit)" } else { "" };
        out.push(format!("\n{}  {}:{}{side}  {state}", n.id, n.path, n.line));
        out.push(format!("  > {}", n.text));
        out.extend(n.body.lines().map(|l| format!("  {l}")));
    }
    out.join("\n")
}
