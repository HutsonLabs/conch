//! `conch review` against a real jj repo and the built binary, with a
//! throwaway `$HOME`.

use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};

struct Repo {
    dir: PathBuf,
}

impl Drop for Repo {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn out(o: &Output) -> String {
    String::from_utf8_lossy(&o.stdout).trim().to_string()
}

impl Repo {
    /// `main`, then a commit changing lines 2 and 20 of src/f.txt, then `@`.
    fn new(name: &str) -> Option<Repo> {
        if !hut_core::vcs::jj_available() {
            eprintln!("jj not installed; skipped");
            return None;
        }
        let dir = std::env::temp_dir().join(format!("conch-review-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("home")).unwrap();
        std::fs::create_dir_all(dir.join("repo/src")).unwrap();
        let r = Repo { dir };
        r.jj(&["git", "init", "--colocate"]);
        r.write(&text());
        r.jj(&["commit", "-m", "base"]);
        r.jj(&["bookmark", "create", "main", "-r", "@-"]);
        r.jj(&["config", "set", "--repo", r#"revset-aliases."immutable_heads()""#, "main"]);
        r.write(&text().replace("l2\n", "two\n").replace("l20\n", "twenty\n"));
        r.jj(&["commit", "-m", "work"]);
        Some(r)
    }
    fn root(&self) -> PathBuf {
        self.dir.join("repo")
    }
    fn write(&self, t: &str) {
        std::fs::write(self.root().join("src/f.txt"), t).unwrap();
    }
    fn cmd(&self, program: &str, at: &Path, args: &[&str]) -> Output {
        Command::new(program)
            .current_dir(at)
            .env("HOME", self.dir.join("home"))
            .env_remove("XDG_CONFIG_HOME")
            .env("JJ_USER", "t")
            .env("JJ_EMAIL", "t@example.com")
            .args(args)
            .stdin(Stdio::null())
            .output()
            .unwrap()
    }
    fn jj(&self, args: &[&str]) -> String {
        let o = self.cmd("jj", &self.root(), args);
        assert!(o.status.success(), "jj {args:?}: {}", String::from_utf8_lossy(&o.stderr));
        out(&o)
    }
    fn review(&self, args: &[&str]) -> Output {
        let all: Vec<&str> = ["conch", "review"].iter().chain(args).copied().collect();
        self.cmd(env!("CARGO_BIN_EXE_conch-server"), &self.root().join("src"), &all)
    }
    fn ok(&self, args: &[&str]) -> String {
        let o = self.review(args);
        assert!(o.status.success(), "{args:?}: {}", String::from_utf8_lossy(&o.stderr));
        out(&o)
    }
    fn refused(&self, args: &[&str]) -> String {
        let o = self.review(args);
        assert!(!o.status.success(), "{args:?} passed: {}", out(&o));
        assert!(out(&o).is_empty());
        String::from_utf8_lossy(&o.stderr).into_owned()
    }
}

fn text() -> String {
    (1..=30).map(|n| format!("l{n}\n")).collect()
}

#[test]
fn an_agent_reads_notes_answers_and_marks() {
    let Some(r) = Repo::new("all") else { return };
    let status = r.ok(&["status", "-r", "@-"]);
    let id = status.lines().next().unwrap().strip_prefix("commit ").unwrap().to_string();
    assert_eq!(id, r.jj(&["log", "--no-graph", "-r", "@-", "-T", "commit_id"]));
    assert!(status.contains("0 of 1 files reviewed") && status.contains("M src/f.txt"), "{status}");
    // From the root or from here; the first word of the line is the note's id.
    let said = r.ok(&["note", "--file", "f.txt", "--line", "2", "-m", "why two?", "-r", "@-", "--commit", &id]);
    let note = said.split(' ').nth(1).unwrap().to_string();
    let notes = r.ok(&["notes", "-r", "@-"]);
    assert!(notes.contains(&format!("{note}  src/f.txt:2  open")) && notes.contains("> two") && notes.contains("why two?"), "{notes}");
    r.ok(&["resolve", &note, "-r", "@-"]);
    assert!(r.ok(&["notes", "-r", "@-"]).contains("No notes"));
    let all: serde_json::Value = serde_json::from_str(&r.ok(&["notes", "-r", "@-", "--all", "--json"])).unwrap();
    assert_eq!((all[0]["state"].as_str(), all[0]["resolvedBy"].as_str(), all[0]["author"].as_str()), (Some("resolved"), Some("agent"), Some("agent")));
    r.ok(&["mark", "--file", "src/f.txt", "--line", "20", "-r", "@-", "--commit", &id]);
    assert!(r.ok(&["status", "-r", "@-"]).contains("1/2"));
    r.ok(&["mark", "--file", "src/f.txt", "-r", "@-", "--commit", &id]);
    let v: serde_json::Value = serde_json::from_str(&r.ok(&["status", "-r", "@-", "--json"])).unwrap();
    assert_eq!((v["summary"]["reviewed"].as_u64(), v["files"][0]["units"][0]["mark"].as_str()), (Some(1), Some("agent")));
    r.ok(&["unmark", "-r", "@-"]);
    assert!(r.ok(&["status", "-r", "@-"]).contains("0 of 1"));
}

#[test]
fn a_moved_commit_or_a_bad_revision_exits_non_zero_and_writes_nothing() {
    let Some(r) = Repo::new("stale") else { return };
    let id = r.jj(&["log", "--no-graph", "-r", "@-", "-T", "commit_id"]);
    r.jj(&["describe", "@-", "-m", "reworded"]);
    for args in [
        vec!["mark", "--file", "src/f.txt", "-r", "@-", "--commit", &id],
        vec!["note", "--file", "src/f.txt", "--line", "2", "-m", "x", "-r", "@-", "--commit", &id],
    ] {
        assert!(r.refused(&args).contains("This commit changed"));
    }
    assert!(!r.dir.join("home/.conch/reviews").exists() || std::fs::read_dir(r.dir.join("home/.conch/reviews")).unwrap().flatten().all(|d| {
        std::fs::read_dir(d.path()).unwrap().flatten().all(|f| !f.file_name().to_string_lossy().ends_with(".json"))
    }));
    assert!(r.refused(&["status", "-r", "main"]).contains("can't be changed"));
    assert!(r.refused(&["status", "-r", "main::@"]).contains("name one"));
    assert!(r.refused(&["mark", "--file", "nope", "-r", "@-", "--commit", &id]).contains("isn't in this commit"));
    assert!(!r.review(&["mark", "--file", "src/f.txt"]).status.success(), "--commit is required");
}

/// `status` reads the files as they are; an edit after it doesn't undo the
/// id it printed until jj records it.
#[test]
fn the_working_copy_is_read_as_it_is_on_disk() {
    let Some(r) = Repo::new("wc") else { return };
    r.write(&text().replace("l9\n", "nine\n"));
    let status = r.ok(&["status"]);
    assert!(status.contains("0 of 1"), "{status}");
    let id = status.lines().next().unwrap()[7..].to_string();
    r.ok(&["mark", "--file", "src/f.txt", "--commit", &id]);
    r.jj(&["commit", "-m", "nine"]);
    assert!(r.ok(&["status", "-r", "@-"]).contains("1 of 1 files reviewed (1 by an agent)"));
}

/// Marks and notes made on the working copy stay with their edits when those
/// are committed in part, or added to another commit.
#[test]
fn a_note_on_the_working_copy_goes_where_its_line_goes() {
    use hut_core::changes::{act, list, Action};
    let Some(r) = Repo::new("follow") else { return };
    // hut_core here keeps reviews where the binary does. Std's own accesses to
    // the environment are locked, and the other tests name their HOME.
    std::env::set_var("HOME", r.dir.join("home"));
    let root = r.root();
    r.jj(&["bookmark", "create", "feat", "-r", "@-"]);
    r.jj(&["config", "set", "--repo", "user.name", "t"]);
    r.jj(&["config", "set", "--repo", "user.email", "t@example.com"]);
    std::fs::write(root.join("a.txt"), "a\n").unwrap();
    std::fs::write(root.join("b.txt"), "b\n").unwrap();
    let status = r.ok(&["status"]);
    let id = status.lines().next().unwrap().trim_start_matches("commit ").to_string();
    for f in ["a.txt", "b.txt"] {
        r.ok(&["note", "--file", f, "--line", "1", "-m", f, "--commit", &id]);
    }
    let on = |rev: &str| -> Vec<String> {
        r.ok(&["notes", "-r", rev]).lines().filter(|l| l.contains("  open")).map(|l| l.split_whitespace().nth(1).unwrap().to_string()).collect()
    };
    act(&root, &Action::Commit { message: "a".into(), files: vec!["a.txt".into()] }).unwrap();
    assert_eq!((on("@-"), on("@")), (vec!["a.txt:1".to_string()], vec!["b.txt:1".to_string()]));
    let into = list(&root).unwrap().stack[2].change.clone();
    act(&root, &Action::Amend { into: Some(into), files: vec![] }).unwrap();
    assert_eq!(on("@--"), ["b.txt:1"]);
}
