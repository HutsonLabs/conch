//! C4.1: conch-server serves the fs, search and git capabilities
//! (docs/plans/remote-server.md, Phase 4 and "Capabilities").
//!
//! A `Request { cmd, args }` carries a `web/dispatch.rs` command name and the
//! same JSON args object the app's dispatch takes (minus `conn`, which only
//! routes). The daemon answers with a `Response` holding the JSON result, or
//! an `Error` whose `remote_error` is a `RemoteError` at stage `Command`. It
//! runs every command through hut-core, so for the commands hut-core already
//! has, the result must be exactly hut-core's own result on the same tree.
//!
//! Everything is driven through a real `conch-server run` over its Unix
//! sockets (tests/support), against the conformance suite's seeded repo
//! (docker/sshd-test/seed-repo.sh) in an isolated temp `$HOME`.
//!
//! What is pinned:
//! - every command `hut_proto::caps` routes to `fs`, `search` or `git` is
//!   served (table-driven: a routed command with no case here fails the
//!   table, so a new command can't slip through untested);
//! - results equal hut-core's direct results;
//! - saves are conflict-checked (plan §3), truncate, and are on disk before
//!   the reply, >1 MB included (the legacy SSH arm got both wrong);
//! - 20 requests in flight are all answered (no `MaxSessions`-style limit,
//!   another legacy SSH defect);
//! - a handler panic fails only its own request: the daemon, the commands
//!   before and after it, and its watches carry on;
//! - `fs_copy_in` copies what the client sent, never a path on this host:
//!   the dropped file or folder is on the client's machine, so the request
//!   carries its contents (below);
//! - since Phase 6 every capability is served: the Hello advertises all
//!   six, and no routed command is refused as unserved or left without a
//!   handler (the per-cap behavior is pinned in watch.rs, lsp.rs and
//!   agents.rs);
//! - no terminal is served: the `pty` capability, which only paired
//!   devices' terminals used, went with them (coordinator decision
//!   2026-09-26). An SSH workspace's terminals keep their own SSH channel,
//!   as Zed's do, so `pty_*` is an unknown command here;
//! - T4.2: a tree expanded three levels deep costs at most one request per
//!   level (fs_list takes a `depth`, answered with `hut_core::fs::list_tree`).

mod support;

use std::path::{Path, PathBuf};
use std::process::Child;
use std::sync::Once;
use std::time::Duration;

use hut_core::fs::{self, Sort};
use hut_core::{git, search};
use hut_proto::caps::{command_caps, Cap, Route};
use hut_proto::envelope::{ErrorPayload, Payload};
use hut_proto::{Kind, RemoteError, Stage};
use serde_json::{json, Value};

use support::*;

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

/// Point this process's `$HOME` and git config at an empty dir before any
/// direct hut-core call, so the user's global gitignore and git config can't
/// make the direct results differ from the daemon's (whose `$HOME` is its
/// own empty temp home). The daemons inherit the git settings.
fn isolate() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        let home = std::env::temp_dir().join(format!("hut-server-handlers-home-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(home.join(".config")).unwrap();
        std::env::set_var("HOME", &home);
        std::env::set_var("XDG_CONFIG_HOME", home.join(".config"));
        std::env::set_var("GIT_CONFIG_NOSYSTEM", "1");
    });
}

/// A running daemon with a connected, handshaken client.
struct Server {
    home: Home,
    paths: RunPaths,
    daemon: Child,
    link: Link,
    s: Session,
}

impl Server {
    fn start() -> Self {
        Self::start_in(Home::new())
    }

    fn start_in(home: Home) -> Self {
        isolate();
        let paths = home.run_paths("s");
        let daemon = home.spawn_run(&paths);
        let mut link = connect(&paths);
        let mut s = Session::new();
        handshake(&mut link, &mut s);
        Self { home, paths, daemon, link, s }
    }

    fn call(&mut self, cmd: &str, args: Value) -> Result<Value, ErrorPayload> {
        call(&mut self.link, &mut self.s, cmd, args)
    }

    fn ok(&mut self, cmd: &str, args: Value) -> Value {
        let shown = args.to_string();
        self.call(cmd, args).unwrap_or_else(|e| panic!("{cmd} {shown} failed: {e:?}"))
    }

    fn err(&mut self, cmd: &str, args: Value) -> ErrorPayload {
        let shown = args.to_string();
        match self.call(cmd, args) {
            Ok(v) => panic!("{cmd} {shown} succeeded ({v}) but should have failed"),
            Err(e) => e,
        }
    }

    /// A fresh canonical directory (macOS's /tmp is a link to /private/tmp)
    /// in this home's temp tree.
    fn dir(&self, name: &str) -> PathBuf {
        std::fs::canonicalize(self.home.scratch(name)).unwrap()
    }

    /// The seeded conformance repo in a fresh directory, with a repo-local
    /// git identity (the daemon's `$HOME` has no global one), a `feature`
    /// branch, and a bare `origin` it tracks, so fetch/pull/push have
    /// somewhere to go.
    fn repo(&self, name: &str) -> PathBuf {
        let repo = self.dir(name).join("repo");
        seed_repo(&repo);
        sh(
            &repo,
            "git config user.name t && git config user.email t@hut.test \
             && git branch feature \
             && git init -q --bare ../origin.git && git remote add origin ../origin.git \
             && git push -q -u origin main",
        );
        repo
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.daemon.kill();
        let _ = self.daemon.wait();
    }
}

/// The structured error an `Error` reply carries.
fn remote(e: &ErrorPayload) -> RemoteError {
    e.remote().unwrap_or_else(|| panic!("the Error reply carries a RemoteError: {e:?}"))
}

fn p(path: &Path) -> String {
    path.to_str().unwrap().to_string()
}

/// A listing reply without the caller's `token`: the token is the client's
/// stale-listing bookkeeping, not part of the listing.
/// Base64, as `{"$bin": …}` frames bytes on the wire.
fn b64(bytes: &[u8]) -> String {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn untokened(mut v: Value) -> Value {
    if let Some(o) = v.as_object_mut() {
        o.remove("token");
    }
    v
}

/// A hut-core result as the JSON the server should send.
macro_rules! to_json {
    ($v:expr) => {
        serde_json::to_value($v).unwrap()
    };
}

// ---------------------------------------------------------------------------
// Every fs / search / git command is served
// ---------------------------------------------------------------------------

type Args = Box<dyn Fn(&Path) -> Value>;
type Check = Box<dyn Fn(&Path, &Value)>;

/// One routed command: a setup script run in a fresh seeded repo, the args
/// (built from the repo path), and a check of the host afterwards.
struct Case {
    cmd: &'static str,
    setup: &'static str,
    args: Args,
    check: Check,
    /// Runs only where jj is installed (its setup makes a jj repo).
    jj: bool,
    /// Runs in a [`LEGACY_WORKTREE`]: a write a plain git repo refuses.
    legacy: bool,
}

fn case(cmd: &'static str, args: impl Fn(&Path) -> Value + 'static) -> Case {
    Case { cmd, setup: "", args: Box::new(args), check: Box::new(|_, _| {}), jj: false, legacy: false }
}

/// Whether this host has a jj the server will use.
fn jj_installed() -> bool {
    hut_core::vcs::jj_available()
}

impl Case {
    fn legacy(mut self) -> Case {
        self.legacy = true;
        self
    }

    fn needs_jj(mut self) -> Self {
        self.jj = true;
        self
    }

    fn setup(mut self, script: &'static str) -> Self {
        self.setup = script;
        self
    }

    fn check(mut self, f: impl Fn(&Path, &Value) + 'static) -> Self {
        self.check = Box::new(f);
        self
    }
}

fn git_out(repo: &Path, args: &str) -> String {
    sh(repo, &format!("git {args}"))
}

/// A jj workspace `.worktrees/w` on main, made as kit and term.hut make one.
const JJ_WORKSPACE: &str = "printf '/.worktrees/\\n' >> .git/info/exclude \
    && jj git init --colocate >/dev/null 2>&1 && mkdir -p .worktrees \
    && jj workspace add --colocate -r main --name w .worktrees/w >/dev/null 2>&1";

/// Turn the repo at the cwd into a git worktree, with no `.jj` of its own, of a repo that uses jj
/// (`../host`): the one kind of checkout git may still write in (`vcs::Access::Legacy`).
const LEGACY_WORKTREE: &str = r#"mkdir ../host ../host/.jj && sha=$(git rev-parse HEAD) && mv .git ../host/.git \
    && w=../host/.git/worktrees/wt && mkdir -p $w && mv ../host/.git/index $w/index && mv ../host/.git/HEAD $w/HEAD \
    && echo $sha > ../host/.git/HEAD && echo ../.. > $w/commondir && echo "$PWD/.git" > $w/gitdir \
    && echo "gitdir: $(cd $w && pwd)" > .git"#;

/// [`JJ_WORKSPACE`] with one described change in it.
const JJ_WORKSPACE_WITH_WORK: &str = "printf '/.worktrees/\\n' >> .git/info/exclude \
    && jj git init --colocate >/dev/null 2>&1 && mkdir -p .worktrees \
    && jj workspace add --colocate -r main --name w .worktrees/w >/dev/null 2>&1 \
    && cd .worktrees/w && echo w > w.txt && jj commit -m 'w: a file' >/dev/null 2>&1";

/// Two described changes above `main`, and an empty `@`.
const JJ_STACK: &str = "git stash -q -u && jj git init --colocate >/dev/null 2>&1 \
    && echo one > 1.txt && jj commit -m first >/dev/null 2>&1 && echo two > 2.txt && jj commit -m second >/dev/null 2>&1";

/// The change id of `rev`.
fn change(r: &Path, rev: &str) -> String {
    sh(r, &format!("jj --ignore-working-copy log -r {rev} --no-graph -T change_id")).trim().to_string()
}

/// The commit id of `rev`.
fn commit(r: &Path, rev: &str) -> String {
    sh(r, &format!("jj --ignore-working-copy log -r '{rev}' --no-graph -T commit_id")).trim().to_string()
}

/// A case for every command the cap table routes to fs, search or git.
/// Each succeeds on the seeded repo; mutations are checked on the host.
fn cases() -> Vec<Case> {
    vec![
        // ---- fs
        case("fs_list", |r| json!({ "path": p(r) }))
            .check(|_, v| assert!(v["entries"].as_array().is_some_and(|e| !e.is_empty()), "{v}")),
        case("fs_read_text", |r| json!({ "path": p(&r.join("README.md")) }))
            .check(|_, v| assert_eq!(v, &json!("# fixture repo\nlocal edit\n"))),
        case("fs_read_bytes", |r| json!({ "path": p(&r.join("data.bin")) })),
        case("fs_read_head", |r| json!({ "path": p(&r.join("README.md")), "max": 4 })),
        case("fs_write_text", |r| {
            let base = fs::hash_file(&r.join("alpha.txt")).unwrap();
            json!({ "path": p(&r.join("alpha.txt")), "contents": "saved\n", "baseHash": base })
        })
        .check(|r, _| assert_eq!(std::fs::read_to_string(r.join("alpha.txt")).unwrap(), "saved\n")),
        // The save above recorded alpha.txt's before and after in the
        // daemon's own ~/.term-hut/history.
        case("history_list", |r| json!({ "path": p(&r.join("alpha.txt")) }))
            .check(|_, v| assert!(v["entries"].is_array() && v["cap"].as_u64().is_some(), "{v}")),
        // Runs before history_read, which reads back the version it
        // announces (the restore itself is recorded by the save that follows).
        case("history_record", |r| json!({ "path": p(&r.join("alpha.txt")), "contents": "restored\n", "from": 1 }))
            .check(|_, v| assert_eq!(v["hash"], fs::content_hash(b"restored\n"), "{v}")),
        case("history_read", |_| json!({ "hash": fs::content_hash(b"restored\n") }))
            .check(|_, v| assert_eq!(v, &json!("restored\n"))),
        case("fs_create", |r| json!({ "path": p(&r.join("made.txt")), "isDir": false }))
            .check(|r, _| assert!(r.join("made.txt").is_file())),
        case("fs_rename", |r| {
            json!({ "from": p(&r.join("alpha.txt")), "to": p(&r.join("moved.txt")), "overwrite": false, "keepBoth": false })
        })
        .check(|r, _| assert!(r.join("moved.txt").is_file() && !r.join("alpha.txt").exists())),
        case("fs_trash", |r| json!({ "path": p(&r.join("new.txt")) }))
            .check(|r, _| assert!(!r.join("new.txt").exists())),
        // The dropped file lives on the client: its bytes arrive in the
        // request (see "fs_copy_in" below), never as a path on this host.
        case("fs_copy_in", |r| {
            json!({
                "destDir": p(r), "name": "dropped.txt", "overwrite": false, "keepBoth": false,
                "entries": [{ "path": "", "$bin": b64(b"dropped\n") }],
            })
        })
        .check(|r, v| {
            assert_eq!(std::fs::read_to_string(r.join("dropped.txt")).unwrap(), "dropped\n");
            assert_eq!(v, &json!({ "path": p(&r.join("dropped.txt")) }));
        }),
        case("ssh_realpath", |r| json!({ "path": p(&r.join("src/../README.md")) }))
            .check(|r, v| assert_eq!(v, &json!(p(&r.join("README.md"))))),
        // ---- search
        case("content_search", |r| {
            json!({ "root": p(r), "query": "needle", "isRegex": false, "caseSensitive": false, "wholeWord": false })
        })
        .check(|_, v| assert!(v["matches"].as_array().is_some_and(|m| !m.is_empty()), "{v}")),
        case("fs_search", |r| json!({ "root": p(r), "query": "main" }))
            .check(|_, v| assert!(v.as_array().is_some_and(|a| a.contains(&json!("src/main.rs"))), "{v}")),
        // ---- git: reads
        case("git_status", |r| json!({ "path": p(r) }))
            .check(|_, v| assert_eq!(v["branch"], json!("main"))),
        case("git_diff_stat", |r| json!({ "path": p(r) })),
        case("git_file_diff", |r| json!({ "path": p(r), "file": "README.md", "staged": false }))
            .check(|_, v| assert!(v.as_str().is_some_and(|d| d.contains("+local edit")), "{v}")),
        case("git_review_base", |r| json!({ "path": p(r) })).check(|_, v| {
            let readme = v["files"].as_array().and_then(|f| f.iter().find(|f| f["path"] == "README.md"));
            assert_eq!(readme.map(|f| &f["head"]), Some(&json!(null)), "the listing sends no HEAD text: {v}");
            assert!(readme.is_some_and(|f| f["mtime"].is_u64()), "{v}");
        }),
        case("git_review_base", |r| json!({ "path": p(r), "heads": ["README.md"] })).check(|_, v| {
            let files = v["files"].as_array().expect("files");
            assert_eq!(files.len(), 1, "{v}");
            assert_eq!(files[0]["head"], json!("# fixture repo\n"), "{v}");
        }),
        case("git_gutter_diff", |r| json!({ "path": p(r), "file": "README.md" }))
            .check(|_, v| assert!(v.as_str().is_some_and(|d| d.contains("+local edit")), "{v}")),
        case("git_blame_line", |r| json!({ "path": p(r), "file": "alpha.txt", "line": 1 })),
        case("git_log", |r| json!({ "path": p(r), "limit": 10, "skip": 0 }))
            .check(|_, v| assert_eq!(v.as_array().map(Vec::len), Some(1), "{v}")),
        case("git_show", |r| json!({ "path": p(r), "hash": git_out(r, "rev-parse HEAD").trim() })),
        case("git_branches", |r| json!({ "path": p(r) })),
        case("git_stash_list", |r| json!({ "path": p(r) })).setup("git stash -q"),
        case("git_submodule_status", |r| json!({ "path": p(r) })),
        case("git_check_lfs", |r| json!({ "path": p(r), "file": "alpha.txt" }))
            .check(|_, v| assert_eq!(v, &json!(false))),
        case("list_worktrees", |r| json!({ "repoPath": p(r) })),
        // ---- git: mutations
        case("git_stage", |r| json!({ "path": p(r), "file": "new.txt" })).legacy()
            .check(|r, _| assert!(git_out(r, "diff --cached --name-only").contains("new.txt"))),
        case("git_unstage", |r| json!({ "path": p(r), "file": "staged.txt" })).legacy()
            .check(|r, _| assert!(!git_out(r, "diff --cached --name-only").contains("staged.txt"))),
        case("git_stage_hunk", |r| json!({ "path": p(r), "patch": git_out(r, "diff -- README.md") })).legacy()
            .check(|r, _| assert!(git_out(r, "diff --cached --name-only").contains("README.md"))),
        case("git_unstage_hunk", |r| json!({ "path": p(r), "patch": git_out(r, "diff --cached -- staged.txt") })).legacy()
            .check(|r, _| assert!(!git_out(r, "diff --cached --name-only").contains("staged.txt"))),
        case("git_discard", |r| json!({ "path": p(r), "file": "README.md" })).legacy()
            .check(|r, _| assert_eq!(std::fs::read_to_string(r.join("README.md")).unwrap(), "# fixture repo\n")),
        case("git_commit", |r| json!({ "path": p(r), "message": "from the server", "amend": false })).legacy()
            .check(|r, _| assert_eq!(git_out(r, "log -1 --format=%s").trim(), "from the server")),
        case("git_revert", |r| json!({ "path": p(r), "hash": git_out(r, "rev-parse HEAD").trim() })).legacy()
            .setup("git stash -q && printf 'r\\n' > r.txt && git add r.txt && git commit -qm r")
            .check(|r, _| assert!(!r.join("r.txt").exists())),
        case("git_undo", |r| json!({ "path": p(r) }))
            // A step taken through Conch, as hut_core::branches records it.
            .setup(
                "jj git init --colocate >/dev/null 2>&1 && B=$(jj op log --no-graph -n 1 -T id) && \
                 jj describe -m undo-me >/dev/null 2>&1 && A=$(jj op log --no-graph -n 1 -T id) && \
                 mkdir -p .git/conch && printf '%s\\t%s\\tReworded\\n' $A $B > .git/conch/undo",
            )
            .needs_jj()
            .check(|r, _| assert!(!sh(r, "jj --ignore-working-copy log -r @ --no-graph -T description").contains("undo-me"))),
        case("jj_changes", |r| json!({ "path": p(r) })).setup(JJ_STACK).needs_jj().check(|_, v| {
            let subjects: Vec<_> = v["stack"].as_array().unwrap().iter().map(|c| c["description"].clone()).collect();
            assert_eq!(subjects, [json!(""), json!("second"), json!("first")], "{v}");
            assert_eq!(v["stack"][1]["files"], json!([{ "status": "A", "path": "2.txt" }]), "{v}");
            assert!(v["ops"].as_array().is_some_and(|o| !o.is_empty()), "{v}");
        }),
        case("jj_change_diff", |r| json!({ "path": p(r), "change": change(r, "@-"), "file": "2.txt" }))
            .setup(JJ_STACK)
            .needs_jj()
            .check(|_, v| assert!(v.as_str().is_some_and(|d| d.contains("+two")), "{v}")),
        case("jj_change", |r| {
            json!({ "path": p(r), "action": { "op": "squash", "change": change(r, "@-"), "message": "both" } })
        })
        .setup(JJ_STACK)
        .needs_jj()
        .check(|r, _| assert_eq!(sh(r, "jj --ignore-working-copy log -r @- --no-graph -T description").trim(), "both")),
        case("jj_review", |r| json!({ "path": p(r), "change": change(r, "@-") })).setup(JJ_STACK).needs_jj().check(|r, v| {
            assert_eq!(v["commit"].as_str(), Some(commit(r, "@-").as_str()), "{v}");
            assert_eq!((v["files"][0]["path"].as_str(), v["files"][0]["units"][0]["lines"][0].as_str()), (Some("2.txt"), Some("+two")), "{v}");
        }),
        case("jj_review_edit", |r| {
            let edit = json!({ "op": "mark", "commit": commit(r, "@-"), "files": [{ "path": "2.txt" }] });
            json!({ "path": p(r), "change": change(r, "@-"), "edit": edit })
        })
        .setup(JJ_STACK)
        .needs_jj()
        .check(|_, v| {
            assert_eq!(v["summary"], json!({ "reviewed": 1, "total": 1, "byAgent": 0, "notes": 0 }), "{v}");
            assert_eq!(v["files"][0]["units"][0]["mark"], "you", "{v}");
        }),
        case("jj_versions", |r| json!({ "path": p(r), "change": change(r, "@-"), "limit": null })).setup(JJ_STACK).needs_jj().check(|r, v| {
            assert_eq!(v["versions"][0]["commit"].as_str(), Some(commit(r, "@-").as_str()), "{v}");
            assert_eq!(v["more"], false, "{v}");
        }),
        case("jj_compare", |r| {
            let from = commit(r, "@-");
            sh(r, "jj describe -m again @- >/dev/null 2>&1");
            json!({ "path": p(r), "change": change(r, "@-"), "from": from, "to": null, "restore": true })
        })
        .setup(JJ_STACK)
        .needs_jj()
        .check(|r, v| {
            assert_eq!((&v["message"], &v["files"], &v["to"]), (&json!(true), &json!([]), &json!(commit(r, "@-"))), "{v}");
            assert_eq!(v["restore"]["ok"], false, "its files are the same: {v}");
        }),
        case("jj_conflicts", |r| {
            // `second` edits what `first` wrote, and `first` goes.
            sh(r, "jj edit @- >/dev/null 2>&1; echo edited > 1.txt; jj new >/dev/null 2>&1; jj abandon @-- >/dev/null 2>&1");
            json!({ "path": p(r), "change": change(r, "@-") })
        })
        .setup(JJ_STACK)
        .needs_jj()
        .check(|_, v| {
            assert_eq!((&v["files"][0]["path"], &v["files"][0]["kind"]), (&json!("1.txt"), &json!("sides")), "{v}");
            assert_eq!(v["files"][0]["deletes"], 0, "{v}");
        }),
        case("jj_twins", |r| json!({ "path": p(r), "change": change(r, "@-") })).setup(JJ_STACK).needs_jj().check(|r, v| {
            assert_eq!(v["versions"].as_array().map(Vec::len), Some(1), "{v}");
            assert_eq!((&v["versions"][0]["commit"], &v["versions"][0]["here"]), (&json!(commit(r, "@-")), &json!(true)), "{v}");
        }),
        case("jj_go_back_plan", |r| {
            let op = sh(r, "jj --ignore-working-copy op log --no-graph -n 1 -T id");
            sh(r, "jj describe -m again @- >/dev/null 2>&1");
            json!({ "path": p(r), "op": op.trim() })
        })
        .setup(JJ_STACK)
        .needs_jj()
        .check(|_, v| {
            assert_eq!((v["undone"].as_array().map(Vec::len), &v["disk"], &v["why"]), (Some(1), &json!([]), &json!(null)), "{v}");
        }),
        case("jj_land_info", |r| json!({ "path": p(&r.join(".worktrees/w")) }))
            .setup(JJ_WORKSPACE)
            .needs_jj()
            .check(|_, v| assert_eq!((v["workspace"].as_str(), v["target"].as_str()), (Some("w"), Some("main")), "{v}")),
        case("jj_land_target_set", |r| json!({ "path": p(&r.join(".worktrees/w")), "target": "feature" }))
            .setup(JJ_WORKSPACE)
            .needs_jj()
            .check(|r, v| {
                assert_eq!(v["target"], "feature", "{v}");
                let f = std::fs::read_to_string(r.join(".git/worktrees/w/devkit/land-target")).unwrap();
                assert_eq!(f, "feature\n");
            }),
        case("jj_land", |r| json!({ "path": p(&r.join(".worktrees/w")), "auto": false, "onto": null }))
            .setup(JJ_WORKSPACE_WITH_WORK)
            .needs_jj()
            .check(|r, v| {
                assert_eq!(v["outcome"], "landed", "{v}");
                assert_eq!(git_out(r, "show main:w.txt").trim(), "w");
            }),
        case("git_reset", |r| json!({ "path": p(r), "hash": git_out(r, "rev-parse HEAD~1").trim(), "mode": "soft" })).legacy()
            .setup("git commit -qm second")
            .check(|r, _| assert_eq!(git_out(r, "rev-list --count HEAD").trim(), "1")),
        case("git_checkout", |r| json!({ "path": p(r), "branch": "feature" })).legacy()
            .check(|r, _| assert_eq!(git_out(r, "rev-parse --abbrev-ref HEAD").trim(), "feature")),
        case("git_branch_create", |r| json!({ "path": p(r), "name": "made", "checkout": false })).legacy()
            .check(|r, _| assert!(git_out(r, "branch --list made").contains("made"))),
        case("git_branch_delete", |r| json!({ "path": p(r), "name": "feature", "force": false })).legacy()
            .check(|r, _| assert!(git_out(r, "branch --list feature").trim().is_empty())),
        case("git_branch_rename", |r| json!({ "path": p(r), "from": "feature", "to": "renamed" })).legacy()
            .check(|r, _| assert!(git_out(r, "branch --list renamed").contains("renamed"))),
        case("git_stash_push", |r| json!({ "path": p(r), "message": "parked", "includeUntracked": false })).legacy()
            .check(|r, _| assert!(git_out(r, "stash list").contains("parked"))),
        case("git_stash_apply", |r| json!({ "path": p(r), "index": 0, "pop": true })).legacy()
            .setup("git stash -q")
            .check(|r, _| assert!(git_out(r, "stash list").trim().is_empty())),
        case("git_stash_drop", |r| json!({ "path": p(r), "index": 0 })).legacy()
            .setup("git stash -q")
            .check(|r, _| assert!(git_out(r, "stash list").trim().is_empty())),
        case("git_fetch", |r| json!({ "path": p(r) })),
        case("git_pull", |r| json!({ "path": p(r) })).legacy(),
        case("git_push", |r| json!({ "path": p(r) })).legacy()
            .setup("git commit -qm pushed")
            .check(|r, _| {
                assert_eq!(git_out(r, "rev-parse HEAD"), git_out(&r.join("../origin.git"), "rev-parse main"))
            }),
        case("git_status_watch", |r| json!({ "root": p(r) })),
        case("git_status_unwatch", |r| json!({ "root": p(r) })),
        case("git_status_poke", |r| json!({ "root": p(r) })),
        case("create_worktree", |r| json!({ "repoPath": p(r), "name": "made here" }))
            .needs_jj()
            .check(|r, _| assert!(git_out(r, "worktree list --porcelain").contains("/.claude/worktrees/"))),
        case("remove_worktree", |r| {
            json!({ "repoPath": p(r), "worktreePath": p(&r.join(".claude/worktrees/gone")), "force": false })
        })
        .setup("git worktree add -q .claude/worktrees/gone -b hut/gone")
        .check(|r, _| assert!(!r.join(".claude/worktrees/gone").exists())),
        case("watch_worktrees", |r| json!({ "anchorId": "a1", "repoPath": p(r) })),
    ]
}

/// Commands the cap table routes to a capability conch-server serves now.
fn served_now() -> Vec<&'static str> {
    command_caps()
        .iter()
        .filter(|c| matches!(c.route, Route::Cap(Cap::Fs | Cap::Search | Cap::Git)))
        .map(|c| c.name)
        .collect()
}

#[test]
fn the_case_table_covers_exactly_the_fs_search_and_git_commands() {
    let mut routed = served_now();
    let mut covered: Vec<&str> = cases().iter().map(|c| c.cmd).collect();
    routed.sort_unstable();
    covered.sort_unstable();
    // A command may have a case per shape of its arguments.
    covered.dedup();
    assert_eq!(covered, routed, "add a case for each new fs/search/git command (and drop cases for removed ones)");
}

#[test]
fn every_fs_search_and_git_command_is_served() {
    let mut server = Server::start();
    let mut failed = Vec::new();
    for (n, c) in cases().into_iter().enumerate() {
        if c.jj && !jj_installed() {
            eprintln!("{}: jj not installed; skipped", c.cmd);
            continue;
        }
        let repo = server.repo(&format!("c{n}"));
        if c.legacy {
            sh(&repo, LEGACY_WORKTREE);
        }
        if !c.setup.is_empty() {
            sh(&repo, c.setup);
        }
        let args = (c.args)(&repo);
        match server.call(c.cmd, args.clone()) {
            Ok(v) => {
                let checked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| (c.check)(&repo, &v)));
                if checked.is_err() {
                    failed.push(format!("{}: answered {v} but the host check failed", c.cmd));
                }
            }
            Err(e) => failed.push(format!("{} {args}: {e:?}", c.cmd)),
        }
    }
    ping_ok(&mut server.link, &mut server.s);
    assert!(failed.is_empty(), "{} of {} commands not served:\n{}", failed.len(), served_now().len(), failed.join("\n"));
}

/// A plain git repo is read-only: every write is refused, saying why, and
/// changes nothing.
#[test]
fn a_plain_git_repo_refuses_every_write() {
    let mut server = Server::start();
    let repo = server.repo("plain");
    sh(&repo, "git commit -qm second");
    let state = |r: &Path| (git_out(r, "status --porcelain"), git_out(r, "for-each-ref"), git_out(r, "symbolic-ref HEAD"));
    let before = state(&repo);
    for c in cases().into_iter().filter(|c| c.legacy) {
        let args = (c.args)(&repo);
        let e = server.call(c.cmd, args).expect_err(c.cmd);
        assert!(format!("{e:?}").contains("only reads plain git repos"), "{}: {e:?}", c.cmd);
    }
    assert_eq!(state(&repo), before);
}

#[test]
fn hello_advertises_every_cap() {
    isolate();
    let home = Home::new();
    let p = home.run_paths("s");
    let mut daemon = home.spawn_run(&p);
    let mut link = connect(&p);
    let mut s = Session::new();
    let hello = handshake(&mut link, &mut s);
    let _ = daemon.kill();
    let _ = daemon.wait();
    let mut caps = hello.caps.clone();
    caps.sort();
    // `jj` rides along only where the daemon's host has jj 0.48+ on PATH:
    // this machine's business, not the build's.
    caps.retain(|c| c != "jj");
    assert_eq!(caps, ["agents", "fs", "git", "layout", "lsp", "mods", "search", "term", "watch"], "{:?}", hello.caps);
}

// ---------------------------------------------------------------------------
// Results are hut-core's
// ---------------------------------------------------------------------------

#[test]
fn fs_list_is_hut_cores_listing() {
    let mut server = Server::start();
    let repo = server.repo("l");
    for dir in [repo.clone(), repo.join("src"), repo.join(".config")] {
        for include_ignored in [true, false] {
            for sort in ["name", "mtime", "type"] {
                let got = server.ok("fs_list", json!({ "path": p(&dir), "includeIgnored": include_ignored, "sort": sort }));
                let want = fs::list(&dir, include_ignored, Sort::parse(Some(sort))).unwrap();
                assert_eq!(untokened(got), to_json!(want), "{} ignored={include_ignored} sort={sort}", dir.display());
            }
        }
    }
    // The app's defaults: ignored entries included (flagged), name order.
    let got = server.ok("fs_list", json!({ "path": p(&repo) }));
    assert_eq!(untokened(got), to_json!(fs::list(&repo, true, Sort::Name).unwrap()));
}

#[test]
fn reads_are_hut_cores() {
    let mut server = Server::start();
    let repo = server.repo("r");
    for name in ["README.md", "utf8.txt", "empty.txt", "café.txt", "notes with spaces.txt", "link-to-readme"] {
        let path = repo.join(name);
        let got = server.ok("fs_read_text", json!({ "path": p(&path) }));
        assert_eq!(got, json!(fs::read_text(&path).unwrap()), "{name}");
    }
}

#[test]
fn content_search_is_hut_cores_without_following_symlinks() {
    let mut server = Server::start();
    let repo = server.repo("q");
    let queries = [
        ("needle", false, false, false),
        ("needle", false, true, false),
        ("needle", false, false, true),
        ("needle\\d+", true, false, false),
        ("NEEDLE", false, true, false),
        ("absent-from-every-file", false, false, false),
        ("", false, false, false),
    ];
    for (text, is_regex, case_sensitive, whole_word) in queries {
        let got = server.ok(
            "content_search",
            json!({ "root": p(&repo), "query": text, "isRegex": is_regex, "caseSensitive": case_sensitive, "wholeWord": whole_word }),
        );
        let q = search::Query { text: text.into(), is_regex, case_sensitive, whole_word };
        // The server takes hut-core's default walk, which skips symlinks
        // (link-to-src's hits must not come back twice).
        let want = search::content_search(&repo, &q, search::Options::default()).unwrap();
        assert_eq!(got, to_json!(want), "{text:?} regex={is_regex} case={case_sensitive} word={whole_word}");
    }
}

#[test]
fn git_status_is_hut_cores() {
    let mut server = Server::start();
    let repo = server.repo("g");
    assert_eq!(server.ok("git_status", json!({ "path": p(&repo) })), to_json!(git::status(&repo)));

    // A directory outside any repo: status reports git's error, not "clean".
    let bare = server.dir("not-a-repo");
    assert_eq!(server.ok("git_status", json!({ "path": p(&bare) })), to_json!(git::status(&bare)));
}

#[test]
fn realpath_resolves_on_the_server_host_with_its_home() {
    let mut server = Server::start();
    let home = std::fs::canonicalize(server.home.path()).unwrap();
    let want = |path: &str| json!(p(&fs::realpath(path, &home).unwrap()));
    assert_eq!(server.ok("ssh_realpath", json!({ "path": "" })), want(""), "empty is the server's $HOME");
    assert_eq!(server.ok("ssh_realpath", json!({ "path": "~" })), want("~"));
    let repo = server.repo("rp");
    let linked = p(&repo.join("link-to-src/../README.md"));
    assert_eq!(server.ok("ssh_realpath", json!({ "path": linked })), want(&linked));
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/// A failing command is an `Error` at stage `Command` whose text is exactly
/// hut-core's (the frontend keys on it: `exists:` offers replace/keep-both).
#[test]
fn a_command_failure_is_hut_cores_error_at_stage_command() {
    let mut server = Server::start();
    let repo = server.repo("e");

    let missing = repo.join("no-such-file.txt");
    let e = server.err("fs_read_text", json!({ "path": p(&missing) }));
    let want = fs::read_text(&missing).unwrap_err().to_string();
    assert_eq!(e.message, want);
    let r = remote(&e);
    assert_eq!(r.stage, Stage::Command);
    assert_eq!(r.detail, want);

    let e = server.err("fs_create", json!({ "path": p(&repo.join("alpha.txt")), "isDir": false }));
    assert!(e.message.starts_with("exists:"), "{:?}", e.message);
    assert_eq!(remote(&e).stage, Stage::Command);

    let e = server.err(
        "content_search",
        json!({ "root": p(&repo), "query": "(", "isRegex": true, "caseSensitive": false, "wholeWord": false }),
    );
    assert!(e.message.starts_with("bad pattern:"), "{:?}", e.message);
    assert_eq!(remote(&e).stage, Stage::Command);

    // The connection survives every failure.
    ping_ok(&mut server.link, &mut server.s);
}

/// Args that don't fit the command are the client's bug, not the host's.
#[test]
fn malformed_args_are_a_bug_at_stage_command() {
    let mut server = Server::start();
    for (cmd, args) in [
        ("fs_read_text", json!({})),
        ("fs_read_text", json!({ "path": 7 })),
        ("git_status", json!({ "root": "/" })),
        ("fs_write_text", json!({ "path": "/x" })),
    ] {
        let e = server.err(cmd, args.clone());
        let r = remote(&e);
        assert_eq!((r.stage, r.kind), (Stage::Command, Kind::Bug), "{cmd} {args}: {e:?}");
    }
    let raw = server.s.stamp(Payload::Request(hut_proto::envelope::Request { cmd: "fs_list".into(), args: b"not json".to_vec() }));
    server.link.send(&raw);
    let reply = server.link.expect("reply to unparseable args");
    assert!(server.s.accept(&reply));
    let e = reply_result("fs_list", reply).expect_err("unparseable args fail");
    assert_eq!((remote(&e).stage, remote(&e).kind), (Stage::Command, Kind::Bug));
    ping_ok(&mut server.link, &mut server.s);
}

/// Every command the cap table routes to a capability has a handler: with no args it may fail as a malformed request
/// (`Bug`), but never as an unserved capability or an unhandled command.
/// The daemon runs with a bare PATH and its own temp `$HOME`, so the
/// commands that need no args touch nothing real.
#[test]
fn every_routed_command_has_a_handler() {
    let mut home = Home::new();
    home.set_env("PATH", "/usr/bin:/bin");
    let mut server = Server::start_in(home);
    let routed: Vec<&str> = command_caps()
        .iter()
        .filter(|c| matches!(c.route, Route::Cap(_)))
        .map(|c| c.name)
        .collect();
    assert!(routed.len() > 70, "the table routes every cap's commands: {routed:?}");
    let mut unserved = Vec::new();
    for cmd in routed {
        if let Err(e) = server.call(cmd, json!({})) {
            let r = remote(&e);
            if r.kind == Kind::Unsupported || r.detail.contains("has no handler") || r.detail.contains("unknown command") {
                unserved.push(format!("{cmd}: {}", r.detail));
            }
        }
    }
    ping_ok(&mut server.link, &mut server.s);
    assert!(unserved.is_empty(), "{} routed commands are not served:\n{}", unserved.len(), unserved.join("\n"));
}

/// The companions of the routed commands that the cap table doesn't list
/// (they take no `conn`: they act on something a routed command created)
/// are served too.
#[test]
fn the_unrouted_companions_are_served() {
    let mut server = Server::start();
    for cmd in ["fs_unwatch", "fs_watch_files", "unwatch_worktrees", "lsp_install_cancel"] {
        if let Err(e) = server.call(cmd, json!({})) {
            let r = remote(&e);
            assert!(
                r.kind != Kind::Unsupported && !r.detail.contains("unknown command") && !r.detail.contains("has no handler"),
                "{cmd} is not served: {e:?}"
            );
        }
    }
    ping_ok(&mut server.link, &mut server.s);
}

/// conch-server serves no terminal: `pty_spawn` and its companions are
/// unknown commands (a `Bug` naming the command), refused before anything
/// runs, and the daemon carries on serving what it does serve. An SSH
/// workspace's terminals never reach it; they keep their own SSH channel.
#[test]
fn no_terminal_command_is_served() {
    let mut server = Server::start();
    let dir = p(&server.dir("t"));
    for (cmd, args) in [
        ("pty_spawn", json!({ "termId": "t1", "cwd": dir, "cols": 80, "rows": 24 })),
        ("pty_write", json!({ "termId": "t1", "data": "echo hi\n" })),
        ("pty_resize", json!({ "termId": "t1", "cols": 100, "rows": 30 })),
        ("pty_kill", json!({ "termId": "t1" })),
    ] {
        let e = server.call(cmd, args).expect_err(cmd);
        let r = remote(&e);
        assert_eq!(r.stage, Stage::Command, "{cmd}: {r:?}");
        assert_eq!(r.kind, Kind::Bug, "{cmd}: {r:?}");
        assert_eq!(r.detail, format!("unknown command: {cmd}"), "{cmd}");
    }
    assert!(conch_server::handlers::check("pty_spawn").is_err(), "the check refuses a terminal before it is queued");
    ping_ok(&mut server.link, &mut server.s);
    server.ok("fs_list", json!({ "path": dir }));
}

/// The `term` capability (#47) is served: each `term.*` request passes the
/// check (tests/term.rs drives them against real holders).
#[test]
fn term_is_served() {
    use hut_proto::caps::term_requests;
    assert!(conch_server::handlers::served_caps().contains(&"term".to_string()));
    for row in term_requests() {
        conch_server::handlers::check(row.name).unwrap_or_else(|e| panic!("{}: {e:?}", row.name));
    }
}

/// `jj` is advertised exactly when this host's jj probe has passed (jj
/// 0.48+ on PATH), and routes no command.
#[test]
fn jj_is_advertised_only_with_a_usable_jj() {
    // The probe's answer first: `served_caps` only reads it.
    let usable = hut_core::vcs::jj_available();
    let has = conch_server::handlers::served_caps().contains(&"jj".to_string());
    assert_eq!(has, usable);
    assert!(command_caps().iter().all(|c| c.route != Route::Cap(Cap::Jj)));
}

/// Agent control left the UI (owner decision 2026-09-26): nothing answers,
/// stops or deletes an agent, and nothing reads the CLI's session history or
/// a repo's changed files through the server any more, so those commands are
/// unknown here, refused before anything runs, like the terminals above.
#[test]
fn agent_control_and_session_history_are_not_served() {
    let mut server = Server::start();
    let dir = p(&server.dir("t"));
    for (cmd, args) in [
        ("agent_answer_permission", json!({ "agentId": "ag_x1", "decision": "allow" })),
        ("agent_stop", json!({ "agentId": "ag_x1" })),
        ("agent_forget", json!({ "agentId": "ag_x1" })),
        ("agents_stop_all", json!({ "agentIds": ["ag_x1"] })),
        ("agents_clear_all", json!({ "agentIds": ["ag_x1"] })),
        ("sessions_list", json!({})),
        ("sessions_clear", json!({})),
        ("session_delete", json!({ "id": "sess-a" })),
        ("session_transcript", json!({ "id": "sess-a" })),
        ("git_changed_files", json!({ "path": dir })),
    ] {
        let e = server.call(cmd, args).expect_err(cmd);
        let r = remote(&e);
        assert_eq!(r.stage, Stage::Command, "{cmd}: {r:?}");
        assert_eq!(r.kind, Kind::Bug, "{cmd}: {r:?}");
        assert_eq!(r.detail, format!("unknown command: {cmd}"), "{cmd}");
        assert!(conch_server::handlers::check(cmd).is_err(), "the check refuses {cmd} before it is queued");
    }
    ping_ok(&mut server.link, &mut server.s);
    server.ok("fs_list", json!({ "path": dir }));
}

// ---------------------------------------------------------------------------
// fs_copy_in: a drop from the client's machine
// ---------------------------------------------------------------------------
//
// A Finder drop onto a remote tree names a file or folder on the CLIENT. The
// app reads it there and sends its contents; the server lays them out under
// `destDir/<name>` with fs_rename's conflict rules (`exists:` unless
// `overwrite` or `keepBoth`) and answers `{ path }`, the destination used.
//
// The request: `{ destDir, name, overwrite, keepBoth, entries }`. `name` is
// the dropped item's own name (one path component). `entries` lists the
// item itself as `path: ""` and, for a folder, everything under it by
// relative `/`-separated path, parents before children; a folder is
// `{ path, dir: true }`, a file `{ path, "$bin": <base64 contents> }`. The
// whole drop lands or none of it does: a refused request leaves nothing at
// the destination.

/// A drop request for `entries` named `name` into `dest`.
fn drop_args(dest: &Path, name: &str, entries: Value) -> Value {
    json!({ "destDir": p(dest), "name": name, "overwrite": false, "keepBoth": false, "entries": entries })
}

#[test]
fn fs_copy_in_lays_out_a_dropped_folder() {
    let mut server = Server::start();
    let dest = server.dir("drop-dir");
    let got = server.ok(
        "fs_copy_in",
        drop_args(
            &dest,
            "photos",
            json!([
                { "path": "", "dir": true },
                { "path": "a.txt", "$bin": b64(b"alpha\n") },
                { "path": "nested", "dir": true },
                { "path": "nested/b.bin", "$bin": b64(&[0, 1, 2, 255]) },
                { "path": "empty", "dir": true },
            ]),
        ),
    );
    assert_eq!(got, json!({ "path": p(&dest.join("photos")) }));
    assert_eq!(std::fs::read_to_string(dest.join("photos/a.txt")).unwrap(), "alpha\n");
    assert_eq!(std::fs::read(dest.join("photos/nested/b.bin")).unwrap(), [0, 1, 2, 255]);
    assert!(dest.join("photos/empty").is_dir());
}

#[test]
fn fs_copy_in_follows_the_rename_conflict_rules() {
    let mut server = Server::start();
    let dest = server.dir("drop-conflict");
    std::fs::write(dest.join("note.txt"), "theirs\n").unwrap();
    let file = |text: &[u8]| json!([{ "path": "", "$bin": b64(text) }]);

    let e = server.err("fs_copy_in", drop_args(&dest, "note.txt", file(b"mine\n")));
    assert_eq!(e.message, r#"exists: "note.txt" already exists"#);
    assert_eq!(std::fs::read_to_string(dest.join("note.txt")).unwrap(), "theirs\n");

    let mut keep = drop_args(&dest, "note.txt", file(b"mine\n"));
    keep["keepBoth"] = json!(true);
    let kept = dest.join(fs::keep_both_name("note.txt", false, 2));
    assert_eq!(server.ok("fs_copy_in", keep), json!({ "path": p(&kept) }));
    assert_eq!(std::fs::read_to_string(&kept).unwrap(), "mine\n");

    let mut over = drop_args(&dest, "note.txt", file(b"mine\n"));
    over["overwrite"] = json!(true);
    assert_eq!(server.ok("fs_copy_in", over), json!({ "path": p(&dest.join("note.txt")) }));
    assert_eq!(std::fs::read_to_string(dest.join("note.txt")).unwrap(), "mine\n");
}

/// The old request shape named the source by path. On a remote host that
/// path is the client's, so reading it here would copy whatever this host
/// has there. It is refused, and nothing is copied.
#[test]
fn fs_copy_in_never_reads_a_source_path_on_the_server() {
    let mut server = Server::start();
    let dest = server.dir("drop-src");
    let here = server.dir("drop-src-origin").join("secret.txt");
    std::fs::write(&here, "this host's file\n").unwrap();
    let e = server.err(
        "fs_copy_in",
        json!({ "src": p(&here), "destDir": p(&dest), "overwrite": false, "keepBoth": false }),
    );
    assert_eq!(remote(&e).kind, Kind::Bug, "a request without entries is malformed: {e:?}");
    assert_eq!(std::fs::read_dir(&dest).unwrap().count(), 0, "nothing was copied");
}

/// Names and entry paths come from the client and must stay inside the
/// drop: no `..`, no absolute paths, no separators in `name`. A refused
/// drop leaves nothing behind, even when its bad entry comes last.
#[test]
fn fs_copy_in_refuses_paths_that_escape_the_drop() {
    let mut server = Server::start();
    let dest = server.dir("drop-escape").join("in");
    std::fs::create_dir_all(&dest).unwrap();
    let bad: Vec<(&str, Value)> = vec![
        ("..", json!([{ "path": "", "dir": true }])),
        ("a/b", json!([{ "path": "", "$bin": b64(b"x") }])),
        ("", json!([{ "path": "", "$bin": b64(b"x") }])),
        ("up", json!([{ "path": "", "dir": true }, { "path": "ok.txt", "$bin": b64(b"x") }, { "path": "../../escaped.txt", "$bin": b64(b"x") }])),
        ("abs", json!([{ "path": "", "dir": true }, { "path": p(&dest.parent().unwrap().join("escaped.txt")), "$bin": b64(b"x") }])),
        ("dots", json!([{ "path": "", "dir": true }, { "path": "a/../../escaped.txt", "$bin": b64(b"x") }])),
        // Children under a file, or a file with no contents, are malformed.
        ("file-parent", json!([{ "path": "", "$bin": b64(b"x") }, { "path": "child.txt", "$bin": b64(b"x") }])),
        ("no-bytes", json!([{ "path": "" }])),
        ("no-root", json!([{ "path": "orphan.txt", "$bin": b64(b"x") }])),
    ];
    for (name, entries) in bad {
        let e = server.err("fs_copy_in", drop_args(&dest, name, entries.clone()));
        assert_eq!(remote(&e).stage, Stage::Command, "{name} {entries}: {e:?}");
        assert_eq!(std::fs::read_dir(&dest).unwrap().count(), 0, "{name}: a refused drop left something behind");
        assert!(!dest.parent().unwrap().join("escaped.txt").exists(), "{name} escaped the drop");
        assert!(!dest.parent().unwrap().parent().unwrap().join("escaped.txt").exists(), "{name} escaped the drop");
    }
    ping_ok(&mut server.link, &mut server.s);
}

// A drop too large for one frame is staged first. Each piece of a file is
// `fs_copy_in { part: { upload, file, offset, "$bin" } }`, written at its
// byte offset into the upload's staging area under `<data>/drops/<upload>`
// (so a piece resent after a reconnect writes the same bytes again). The
// placing request then names `upload` and lists a staged file as
// `{ path, staged: <file> }`. Only indexes are sent, never paths, so a
// staged entry can't name a file on this host. The staging area is removed
// once the placing request is answered, placed or refused.

/// One piece of staged file `file` in upload `upload`.
fn part(upload: &str, file: u64, offset: u64, bytes: &[u8]) -> Value {
    json!({ "part": { "upload": upload, "file": file, "offset": offset, "$bin": b64(bytes) } })
}

/// The uploads being staged on `server`'s host.
fn staged_uploads(server: &Server) -> Vec<String> {
    match std::fs::read_dir(server.home.data_dir().join("drops")) {
        Ok(dir) => dir.map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect(),
        Err(_) => Vec::new(),
    }
}

#[test]
fn fs_copy_in_places_staged_files_written_piece_by_piece() {
    let mut server = Server::start();
    let dest = server.dir("drop-staged");
    assert_eq!(server.ok("fs_copy_in", part("u1", 0, 0, b"abc")), Value::Null);
    // A resent piece writes the same bytes at the same place.
    assert_eq!(server.ok("fs_copy_in", part("u1", 0, 0, b"abc")), Value::Null);
    assert_eq!(server.ok("fs_copy_in", part("u1", 0, 3, b"def")), Value::Null);
    assert_eq!(server.ok("fs_copy_in", part("u1", 1, 0, &[0, 1, 2, 255])), Value::Null);
    assert_eq!(staged_uploads(&server), ["u1"]);

    let mut args = drop_args(
        &dest,
        "big",
        json!([
            { "path": "", "dir": true },
            { "path": "a.txt", "staged": 0 },
            { "path": "small.txt", "$bin": b64(b"inline\n") },
            { "path": "b.bin", "staged": 1 },
        ]),
    );
    args["upload"] = json!("u1");
    assert_eq!(server.ok("fs_copy_in", args), json!({ "path": p(&dest.join("big")) }));
    assert_eq!(std::fs::read_to_string(dest.join("big/a.txt")).unwrap(), "abcdef");
    assert_eq!(std::fs::read_to_string(dest.join("big/small.txt")).unwrap(), "inline\n");
    assert_eq!(std::fs::read(dest.join("big/b.bin")).unwrap(), [0, 1, 2, 255]);
    assert!(staged_uploads(&server).is_empty(), "the staging area is gone once placed");
}

#[test]
fn a_refused_staged_drop_places_nothing_and_leaves_nothing_staged() {
    let mut server = Server::start();
    let dest = server.dir("drop-staged-refused");
    std::fs::write(dest.join("note.txt"), "theirs\n").unwrap();
    server.ok("fs_copy_in", part("u2", 0, 0, b"mine\n"));
    let mut args = drop_args(&dest, "note.txt", json!([{ "path": "", "staged": 0 }]));
    args["upload"] = json!("u2");
    let e = server.err("fs_copy_in", args);
    assert_eq!(e.message, r#"exists: "note.txt" already exists"#);
    assert_eq!(std::fs::read_to_string(dest.join("note.txt")).unwrap(), "theirs\n");
    assert!(staged_uploads(&server).is_empty(), "a refused drop's staging area is gone too");
}

/// Upload ids and staged entries come from the client: an id that isn't a
/// plain token, a staged entry that names a path or a file never uploaded,
/// or a staged entry without an upload is malformed, and nothing is placed.
#[test]
fn fs_copy_in_refuses_staging_that_could_reach_outside_its_upload() {
    let mut server = Server::start();
    let dest = server.dir("drop-staged-bad");
    let here = server.dir("drop-staged-origin").join("secret.txt");
    std::fs::write(&here, "this host's file\n").unwrap();

    for upload in ["../escape", "a/b", "", ".."] {
        let e = server.err("fs_copy_in", part(upload, 0, 0, b"x"));
        assert_eq!(remote(&e).kind, Kind::Bug, "upload {upload:?}: {e:?}");
    }
    assert!(!server.home.data_dir().join("escape").exists());

    server.ok("fs_copy_in", part("u3", 0, 0, b"x"));
    let bad: Vec<(Option<&str>, Value)> = vec![
        (Some("u3"), json!([{ "path": "", "staged": p(&here) }])),
        (Some("u3"), json!([{ "path": "", "staged": 7 }])),
        (Some("u3"), json!([{ "path": "", "staged": 0, "$bin": b64(b"x") }])),
        (None, json!([{ "path": "", "staged": 0 }])),
        (Some("../escape"), json!([{ "path": "", "staged": 0 }])),
    ];
    for (upload, entries) in bad {
        let mut args = drop_args(&dest, "out.txt", entries.clone());
        if let Some(u) = upload {
            args["upload"] = json!(u);
        }
        let e = server.err("fs_copy_in", args);
        assert_eq!(remote(&e).stage, Stage::Command, "{upload:?} {entries}: {e:?}");
        assert_eq!(std::fs::read_dir(&dest).unwrap().count(), 0, "{upload:?} {entries}: something was placed");
    }
    ping_ok(&mut server.link, &mut server.s);
}

/// An upload the client abandoned (the app quit mid-drop) doesn't stay on
/// the host forever: starting a new upload sweeps staging areas untouched
/// for a day.
#[test]
fn a_new_upload_sweeps_abandoned_ones() {
    let mut server = Server::start();
    server.ok("fs_copy_in", part("old", 0, 0, b"x"));
    server.ok("fs_copy_in", part("recent", 0, 0, b"x"));
    let drops = server.home.data_dir().join("drops");
    sh(&drops, "touch -t 202001010000 old old/* && touch -t 202001010000 old");
    server.ok("fs_copy_in", part("new", 0, 0, b"x"));
    let mut left = staged_uploads(&server);
    left.sort();
    assert_eq!(left, ["new", "recent"]);
}

/// A drop being staged can be private (a dropped `.env`, a key), and may
/// sit on the host for a day if abandoned: the staging dirs are 0700 and
/// the staged files 0600, whatever the umask, like the server's state dirs.
#[test]
fn staged_drops_are_private_to_the_user() {
    use std::os::unix::fs::PermissionsExt as _;
    let mut server = Server::start();
    // A drops dir left open by an older server is tightened too.
    let drops = server.home.data_dir().join("drops");
    std::fs::create_dir_all(&drops).unwrap();
    std::fs::set_permissions(&drops, std::fs::Permissions::from_mode(0o755)).unwrap();

    server.ok("fs_copy_in", part("secret", 0, 0, b"TOKEN=hunter2\n"));
    let mode = |p: &Path| std::fs::symlink_metadata(p).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&drops), 0o700, "drops/");
    assert_eq!(mode(&drops.join("secret")), 0o700, "drops/<upload>/");
    assert_eq!(mode(&drops.join("secret/0")), 0o600, "the staged file");
}

/// A `drops` dir that is a symlink is refused, never followed: the staged
/// bytes can't be steered somewhere else on the host.
#[test]
fn a_symlinked_drops_dir_is_refused() {
    let mut server = Server::start();
    let elsewhere = server.dir("drops-elsewhere");
    let data = server.home.data_dir();
    std::fs::create_dir_all(&data).unwrap();
    std::os::unix::fs::symlink(&elsewhere, data.join("drops")).unwrap();

    let e = server.err("fs_copy_in", part("u4", 0, 0, b"x"));
    assert_eq!(remote(&e).stage, Stage::Command, "{e:?}");
    assert_eq!(std::fs::read_dir(&elsewhere).unwrap().count(), 0, "nothing staged through the link");
}

// ---------------------------------------------------------------------------
// Saves (plan §3, "Saves are conflict-checked")
// ---------------------------------------------------------------------------

#[test]
fn a_save_with_a_stale_base_hash_is_refused_as_a_conflict() {
    let mut server = Server::start();
    let dir = server.dir("conflict");
    let file = dir.join("doc.txt");
    std::fs::write(&file, "loaded\n").unwrap();
    let loaded = fs::hash_file(&file).unwrap();

    // Someone else changes the file after the editor loaded it.
    std::fs::write(&file, "changed underneath\n").unwrap();
    let e = server.err("fs_write_text", json!({ "path": p(&file), "contents": "mine\n", "baseHash": loaded }));
    let r = remote(&e);
    assert_eq!((r.stage, r.kind), (Stage::Command, Kind::Fixable), "{e:?}");
    let current = fs::content_hash(b"changed underneath\n");
    assert!(e.message.starts_with("conflict:") && e.message.contains(&current), "{:?}", e.message);
    assert_eq!(r.detail, e.message);
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "changed underneath\n", "never overwritten");

    // With the current hash the save lands and returns the new base hash.
    let saved = server.ok("fs_write_text", json!({ "path": p(&file), "contents": "mine\n", "baseHash": current }));
    assert_eq!(saved, json!({ "hash": fs::content_hash(b"mine\n") }));
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "mine\n");

    // The hash from before our own save is stale now too.
    let e = server.err("fs_write_text", json!({ "path": p(&file), "contents": "again\n", "baseHash": current }));
    assert!(e.message.starts_with("conflict:"), "{:?}", e.message);
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "mine\n");
}

#[test]
fn a_save_truncates() {
    let mut server = Server::start();
    let file = server.dir("trunc").join("doc.txt");
    std::fs::write(&file, "a much longer original body\nwith two lines\n").unwrap();
    server.ok("fs_write_text", json!({ "path": p(&file), "contents": "short" }));
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "short");
}

/// The legacy SSH arm could stop a >1 MB save at ~1 MB and report success.
/// Here the reply means the whole file is on disk, and an immediate read
/// returns all of it.
#[test]
fn a_large_save_is_complete_before_the_reply() {
    let mut server = Server::start();
    let file = server.dir("big").join("big.txt");
    std::fs::write(&file, "old\n").unwrap();
    let body: String = (0..60_000).map(|i| format!("line {i:06} of a save well past one megabyte\n")).collect();
    assert!(body.len() > 2 * 1024 * 1024);

    server.ok("fs_write_text", json!({ "path": p(&file), "contents": body, "baseHash": fs::content_hash(b"old\n") }));
    let on_disk = std::fs::read(&file).unwrap();
    assert_eq!(on_disk.len(), body.len(), "all bytes on disk when the reply arrives");
    assert!(on_disk == body.as_bytes());
    let read = server.ok("fs_read_text", json!({ "path": p(&file) }));
    assert!(read.as_str() == Some(body.as_str()), "an immediate read returns the full save");
}

// ---------------------------------------------------------------------------
// Concurrency and faults
// ---------------------------------------------------------------------------

/// Legacy SSH opened a channel per command and hit sshd's MaxSessions past
/// 10. The server has one stream: 20 requests in flight are all answered,
/// each exactly once.
#[test]
fn twenty_requests_in_flight_are_all_answered() {
    let mut server = Server::start();
    let dir = server.dir("many");
    let mut sent = std::collections::HashMap::new();
    for i in 0..20 {
        let file = dir.join(format!("f{i}.txt"));
        std::fs::write(&file, format!("body {i}\n")).unwrap();
        let (cmd, args) = match i % 4 {
            0 => ("fs_list", json!({ "path": p(&dir) })),
            1 => ("content_search", json!({ "root": p(&dir), "query": "body", "isRegex": false, "caseSensitive": false, "wholeWord": false })),
            _ => ("fs_read_text", json!({ "path": p(&file) })),
        };
        let req = server.s.stamp(request_with(cmd, &args));
        server.link.send(&req);
        sent.insert(req.id, (i, cmd));
    }
    let mut answered = std::collections::HashSet::new();
    for _ in 0..20 {
        let reply = server.link.recv(Duration::from_secs(10)).unwrap_or_else(|| {
            panic!("only {} of 20 answered; side channel: {}", answered.len(), server.link.side_text())
        });
        assert!(server.s.accept(&reply));
        let to = reply.responding_to.expect("a reply");
        let (i, cmd) = *sent.get(&to).unwrap_or_else(|| panic!("reply to unknown request {to}"));
        assert!(answered.insert(to), "request {to} answered twice");
        let v = reply_result(cmd, reply).unwrap_or_else(|e| panic!("{cmd} #{i} failed: {e:?}"));
        if cmd == "fs_read_text" {
            assert_eq!(v, json!(format!("body {i}\n")));
        }
    }
    assert!(server.link.drain(Duration::from_millis(200)).is_empty(), "no extra replies");
}

/// #13: a panic inside a command's handler fails that request with an
/// `Error` reply (a `Bug` the user can copy), logged and streamed; the
/// daemon and everything it runs carry on, and the commands before and
/// after it are served normally. The log record must not read as the
/// daemon's own crash record (`thread '…' panicked at`), which the client
/// counts toward its crash-loop breaker. A panic on the main loop is still
/// fatal (pinned in daemon.rs).
#[test]
fn a_handler_panic_fails_only_its_request() {
    let mut home = Home::new();
    home.set_env("CONCH_SERVER_FAULT", "handler-panic@fs_list");
    let mut server = Server::start_in(home);
    let repo = server.repo("pan");
    let watched = server.dir("watched");
    server.ok("fs_watch", json!({ "path": p(&watched) }));

    assert_eq!(server.ok("fs_read_text", json!({ "path": p(&repo.join("alpha.txt")) })), json!("alpha\n"));
    assert_eq!(server.ok("git_status", json!({ "path": p(&repo) })), to_json!(git::status(&repo)));

    for round in 0..2 {
        let e = server.err("fs_list", json!({ "path": p(&repo) }));
        let r = remote(&e);
        assert_eq!((r.stage, r.kind), (Stage::Command, Kind::Bug), "round {round}: {e:?}");
        assert!(r.detail.contains("fs_list") && r.detail.contains("injected fault"), "round {round}: {:?}", r.detail);
        assert!(server.daemon.try_wait().unwrap().is_none(), "round {round}: the daemon survived");
        ping_ok(&mut server.link, &mut server.s);
    }
    assert!(
        server.link.wait_side_contains("a request handler panicked", WAIT),
        "the panic is streamed on the stderr socket; got {:?}",
        server.link.side_text()
    );
    let log = std::fs::read_to_string(&server.paths.log_file).unwrap();
    assert!(log.contains("handler-panic@fs_list"), "panic text in the log:\n{log}");
    let crash_record = log.lines().any(|l| l.contains(" ERROR thread '") && l.contains("' panicked at "));
    assert!(!crash_record, "a contained panic is not logged as a crash:\n{log}");

    // The daemon's other work carries on: the same session, the watch
    // started before the panic still live.
    assert_eq!(server.ok("fs_read_text", json!({ "path": p(&repo.join("alpha.txt")) })), json!("alpha\n"));
    server.ok(
        "content_search",
        json!({ "root": p(&repo), "query": "needle", "isRegex": false, "caseSensitive": false, "wholeWord": false }),
    );
    std::fs::write(watched.join("new.txt"), "x").unwrap();
    let event = (0..50).find_map(|_| {
        server.link.recv(Duration::from_millis(100)).filter(|env| matches!(env.payload, Some(Payload::Event(_))))
    });
    assert!(event.is_some(), "the watch started before the panic still pushes events");
}

// ---------------------------------------------------------------------------
// T4.2: one request per level
// ---------------------------------------------------------------------------

/// Expanding `root` three levels deep (root, its 4 directories, their 16)
/// is 21 listings. With `depth` the whole expansion is one request and one
/// reply frame, well inside the budget of one request per level, and each
/// nested listing is hut-core's.
#[test]
fn a_tree_three_levels_deep_takes_at_most_one_request_per_level() {
    let mut server = Server::start();
    let root = server.dir("tree");
    for d in 0..4 {
        for e in 0..4 {
            for f in 0..4 {
                let dir = root.join(format!("d{d}/e{e}/f{f}"));
                std::fs::create_dir_all(&dir).unwrap();
                std::fs::write(dir.join("leaf.txt"), "leaf\n").unwrap();
            }
        }
    }

    let before = server.s.replay.max_received();
    let req = server.s.stamp(request_with("fs_list", &json!({ "path": p(&root), "includeIgnored": true, "depth": 3 })));
    server.link.send(&req);
    let reply = server.link.expect("the tree");
    assert!(server.s.accept(&reply));
    assert_eq!(reply.responding_to, Some(req.id));
    let got = reply_result("fs_list", reply).unwrap_or_else(|e| panic!("fs_list depth 3 failed: {e:?}"));
    assert!(server.link.drain(Duration::from_millis(200)).is_empty(), "the tree comes in one reply frame");
    assert_eq!(server.s.replay.max_received(), before + 1);

    let requests = 1;
    let levels = 3;
    assert!(requests <= levels);
    let mut listings = 0;
    fn count(v: &Value, n: &mut usize) {
        *n += 1;
        if let Some(children) = v.get("children").and_then(Value::as_object) {
            for c in children.values() {
                count(c, n);
            }
        }
    }
    count(&got, &mut listings);
    assert_eq!(listings, 1 + 4 + 16, "root, level 2 and level 3 listed: {got}");
    assert_eq!(untokened(got), to_json!(fs::list_tree(&root, true, Sort::Name, 3).unwrap()));

    // Without `depth` fs_list is the plain listing, as before.
    let flat = server.ok("fs_list", json!({ "path": p(&root) }));
    assert!(flat.get("children").is_none(), "{flat}");
}

// ---------------------------------------------------------------------------
// Review follow-up: bounded replies, option injection, `~` and relative paths
// ---------------------------------------------------------------------------

/// A 12 MiB file (under hut-core's read cap) of control characters, whose
/// JSON-escaped text (`\u0001`, six bytes each) is past the 64 MiB frame
/// limit.
fn oversized_text(server: &Server) -> PathBuf {
    let file = server.dir("huge").join("controls.txt");
    std::fs::write(&file, vec![1u8; 12 * 1024 * 1024]).unwrap();
    file
}

/// A reply too large for one frame is an `Error` the user can act on, and
/// the connection carries on.
#[test]
fn a_reply_over_the_frame_limit_is_an_error_and_the_session_stays_usable() {
    let mut server = Server::start();
    let file = oversized_text(&server);
    let e = server.err("fs_read_text", json!({ "path": p(&file) }));
    let r = remote(&e);
    assert_eq!((r.stage, r.kind), (Stage::Command, Kind::Fixable), "{e:?}");
    assert!(r.detail.contains("too large"), "the detail says why: {:?}", r.detail);
    ping_ok(&mut server.link, &mut server.s);
    assert_eq!(server.ok("fs_read_text", json!({ "path": p(&server.repo("after").join("alpha.txt")) })), json!("alpha\n"));
}

/// An oversized reply that is still unacknowledged when the client
/// reconnects is replayed as its error, not as a frame that can never be
/// written (which would drop every reconnect in turn).
#[test]
fn an_oversized_reply_replayed_after_a_reconnect_does_not_loop() {
    let mut server = Server::start();
    let file = oversized_text(&server);
    let req = server.s.stamp(request_with("fs_read_text", &json!({ "path": p(&file) })));
    server.link.send(&req);
    // Give the handler time to finish while this connection is still up,
    // then reconnect without reading its reply.
    std::thread::sleep(Duration::from_secs(2));

    for round in 0..2 {
        server.link = connect(&server.paths);
        let flush = server.s.flush_request(req.id + 1 + round);
        server.link.send(&flush);
        let mut reply = None;
        let mut flushed = false;
        let deadline = std::time::Instant::now() + WAIT;
        while std::time::Instant::now() < deadline && !(flushed && reply.is_some()) {
            let Some(env) = server.link.recv(Duration::from_millis(50)) else { continue };
            if env.responding_to == Some(flush.id) {
                flushed = true;
            } else if env.responding_to == Some(req.id) {
                reply = Some(env);
            }
        }
        assert!(flushed, "round {round}: the flush is acknowledged; side channel: {}", server.link.side_text());
        if round == 0 {
            // Replayed on the first reconnect, then left unacknowledged
            // (not accepted) so the second reconnect replays it again.
            let reply = reply.expect("the unread reply is replayed");
            let e = reply_result("fs_read_text", reply).expect_err("an oversized reply is an error");
            assert_eq!(remote(&e).kind, Kind::Fixable, "{e:?}");
        }
    }
    ping_ok(&mut server.link, &mut server.s);
}

/// #19.4: an error whose detail echoes a huge input (here args that aren't
/// an object, quoted back in full) is cut to a few KB. Uncapped it went out
/// twice per frame, past the frame limit, so it could never be written:
/// the connection dropped, and every resync failed on it again.
#[test]
fn an_error_echoing_a_huge_input_is_capped_and_the_session_stays_usable() {
    let mut server = Server::start();
    let huge = "x".repeat(34 * 1024 * 1024);
    let req = server.s.stamp(Payload::Request(hut_proto::envelope::Request {
        cmd: "fs_read_text".into(),
        args: serde_json::to_vec(&huge).unwrap(),
    }));
    server.link.send(&req);
    let reply = server.link.recv(Duration::from_secs(20)).unwrap_or_else(|| {
        panic!("no reply to the oversized error; side channel: {}", server.link.side_text())
    });
    assert!(server.s.accept(&reply));
    assert_eq!(reply.responding_to, Some(req.id));
    let e = reply_result("fs_read_text", reply).expect_err("not an object");
    let r = remote(&e);
    assert!(r.detail.len() < 16 * 1024, "the detail is capped: {} bytes", r.detail.len());
    assert!(r.detail.starts_with("fs_read_text: args must be an object"), "{:?}", &r.detail[..80]);
    assert!(r.detail.ends_with("more bytes)"), "and says it was cut: {:?}", &r.detail[r.detail.len() - 80..]);
    ping_ok(&mut server.link, &mut server.s);
}

/// `fs_list`'s `depth` is bounded: a huge one can't walk a whole disk into
/// one reply.
#[test]
fn fs_list_depth_is_clamped() {
    let mut server = Server::start();
    let root = server.dir("deep");
    let mut dir = root.clone();
    for n in 0..12 {
        dir = dir.join(format!("l{n}"));
    }
    std::fs::create_dir_all(&dir).unwrap();
    let got = server.ok("fs_list", json!({ "path": p(&root), "depth": 50 }));
    fn levels(v: &Value) -> usize {
        1 + v.get("children").and_then(Value::as_object).map_or(0, |c| c.values().map(levels).max().unwrap_or(0))
    }
    let n = levels(&got);
    assert!((3..=8).contains(&n), "depth 50 lists between 3 and 8 levels, got {n}");
}

/// A branch or revision is never read as a git option: `git checkout -f`
/// would silently throw away the work tree's edits.
#[test]
fn branch_names_that_look_like_options_are_refused() {
    let mut server = Server::start();
    let repo = server.repo("inj");
    std::fs::write(repo.join("alpha.txt"), "unsaved work\n").unwrap();
    for branch in ["-f", "--detach", "--orphan=x"] {
        let e = server.err("git_checkout", json!({ "path": p(&repo), "branch": branch }));
        assert_eq!(remote(&e).stage, Stage::Command, "{branch}: {e:?}");
        assert_eq!(std::fs::read_to_string(repo.join("alpha.txt")).unwrap(), "unsaved work\n", "{branch}: edits survive");
        assert_eq!(git_out(&repo, "rev-parse --abbrev-ref HEAD").trim(), "main", "{branch}");
    }
    for checkout in [true, false] {
        let e = server.err("git_branch_create", json!({ "path": p(&repo), "name": "-f", "checkout": checkout }));
        assert_eq!(remote(&e).stage, Stage::Command, "{e:?}");
    }
    assert_eq!(std::fs::read_to_string(repo.join("alpha.txt")).unwrap(), "unsaved work\n");
    assert_eq!(git_out(&repo, "rev-parse --abbrev-ref HEAD").trim(), "main");
}

/// `~`, `~/…` and relative paths resolve against the daemon's `$HOME`, for
/// every command's paths, not only realpath and trash.
#[test]
fn tilde_and_relative_paths_resolve_against_the_servers_home() {
    let mut server = Server::start();
    let sub = server.home.path().join("proj");
    std::fs::create_dir_all(&sub).unwrap();
    std::fs::write(sub.join("note.txt"), "at home\n").unwrap();

    assert_eq!(server.ok("fs_read_text", json!({ "path": "~/proj/note.txt" })), json!("at home\n"));
    assert_eq!(server.ok("fs_read_text", json!({ "path": "proj/note.txt" })), json!("at home\n"));
    let listed = server.ok("fs_list", json!({ "path": "~/proj" }));
    assert_eq!(untokened(listed), to_json!(fs::list(&sub, true, Sort::Name).unwrap()));
    let home_list = server.ok("fs_list", json!({ "path": "~" }));
    assert!(home_list["entries"].as_array().unwrap().iter().any(|e| e["name"] == json!("proj")), "{home_list}");
    server.ok("fs_create", json!({ "path": "proj/made.txt", "isDir": false }));
    assert!(sub.join("made.txt").is_file());
}
