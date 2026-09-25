//! The housekeeping sweep's git, on the host (docs/plans/remote-server.md,
//! the cut-over's follow-up: no SSH workspace command bypasses the server
//! but the SSH terminals). The app's broom drawer sweeps every anchored
//! repo; one on an SSH host is swept by that host's hut-server:
//!
//! - `housekeep_scan_repo { repo, exclude?, now? }` (a `git` read): the
//!   repo's leftovers, as the app's local sweep reports them. A Claude
//!   worktree (`.claude/worktrees/<name>`) not in `exclude` is a `wt` row
//!   with its dirty state and line counts, whether its branch is merged into
//!   HEAD, how far ahead it is and how many days since it last moved (from
//!   `now`, unix seconds); `hut/` and `claude/` branches no worktree holds
//!   are `br` rows. Safe is clean and merged. User branches never show.
//! - `housekeep_remove_leftover { kind, repo, path?, branch? }` (a `git`
//!   mutation): a worktree is re-checked and refused if dirty, removed
//!   without `--force`, pruned, and its branch deleted with `-d`; a branch
//!   row is deleted with `-d`, and only inside the agent namespaces.

mod support;

use std::path::Path;

use serde_json::{json, Value};

use support::*;

/// A repo with every kind of leftover: `claude/safe` (clean, merged),
/// `claude/dirty` (three untracked lines), `claude/ahead` (one commit
/// ahead), `claude/live` (a running agent's, excluded), the stranded
/// `hut/stranded` (merged), and the user's `feature`.
fn leftovers(home: &Home) -> std::path::PathBuf {
    let repo = std::fs::canonicalize(home.scratch("hk")).unwrap().join("repo");
    seed_repo(&repo);
    sh(
        &repo,
        "git commit -qam base && \
         for w in safe dirty ahead live; do git worktree add -q .claude/worktrees/$w -b claude/$w; done && \
         printf 'a\\nb\\nc\\n' > .claude/worktrees/dirty/new.txt && \
         (cd .claude/worktrees/ahead && echo more > more.txt && git add more.txt && git commit -qm ahead) && \
         git branch hut/stranded && git branch feature",
    );
    repo
}

fn row<'a>(rows: &'a [Value], kind: &str, branch: &str) -> &'a Value {
    rows.iter()
        .find(|r| r["kind"] == kind && r["branch"] == branch)
        .unwrap_or_else(|| panic!("no {kind} row for {branch}: {rows:#?}"))
}

fn branch_exists(repo: &Path, b: &str) -> bool {
    !sh(repo, &format!("git branch --list '{b}'")).trim().is_empty()
}

#[test]
fn a_scan_triages_the_repos_leftovers_on_the_host() {
    let home = Home::new();
    let repo = leftovers(&home);
    let mut client = Client::connect(&home, "ws");
    let repo_s = repo.to_string_lossy().into_owned();
    let live = repo.join(".claude/worktrees/live").to_string_lossy().into_owned();
    let now = 4_000_000_000u64;

    let rows = client.ok("housekeep_scan_repo", json!({ "repo": repo_s, "exclude": [live], "now": now }));
    let rows = rows.as_array().expect("rows").clone();

    let safe = row(&rows, "wt", "claude/safe");
    assert_eq!(safe["name"], "safe");
    assert_eq!(safe["path"], repo.join(".claude/worktrees/safe").to_string_lossy().as_ref());
    assert_eq!(safe["repo"], repo_s.as_str());
    assert_eq!((safe["dirty"].clone(), safe["merged"].clone(), safe["safe"].clone()), (json!(false), json!(true), json!(true)));
    assert!(safe["ageDays"].as_u64().unwrap() > 1000, "age from `now`: {safe}");

    let dirty = row(&rows, "wt", "claude/dirty");
    assert_eq!((dirty["dirty"].clone(), dirty["added"].clone(), dirty["safe"].clone()), (json!(true), json!(3), json!(false)));

    let ahead = row(&rows, "wt", "claude/ahead");
    assert_eq!((ahead["merged"].clone(), ahead["ahead"].clone(), ahead["safe"].clone()), (json!(false), json!(1), json!(false)));

    let stranded = row(&rows, "br", "hut/stranded");
    assert_eq!((stranded["merged"].clone(), stranded["safe"].clone()), (json!(true), json!(true)));

    assert!(rows.iter().all(|r| r["branch"] != "claude/live"), "an excluded worktree is not a leftover: {rows:#?}");
    assert!(rows.iter().all(|r| r["branch"] != "feature" && r["branch"] != "main"), "user branches listed: {rows:#?}");
    assert_eq!(rows.len(), 4, "{rows:#?}");

    let err = client.err("housekeep_scan_repo", json!({ "repo": home.scratch("not-a-repo").to_string_lossy() }));
    assert!(!format!("{err:?}").is_empty());
}

#[test]
fn removal_refuses_dirty_trees_and_user_branches() {
    let home = Home::new();
    let repo = leftovers(&home);
    let mut client = Client::connect(&home, "ws");
    let repo_s = repo.to_string_lossy().into_owned();
    let wt = |name: &str| repo.join(".claude/worktrees").join(name);

    let dirty = json!({ "kind": "wt", "repo": repo_s, "path": wt("dirty").to_string_lossy(), "branch": "claude/dirty" });
    let err = client.err("housekeep_remove_leftover", dirty);
    assert!(format!("{err:?}").contains("refusing"), "{err:?}");
    assert!(wt("dirty").join("new.txt").exists(), "a dirty worktree was touched");

    let safe = json!({ "kind": "wt", "repo": repo_s, "path": wt("safe").to_string_lossy(), "branch": "claude/safe" });
    let removed = client.ok("housekeep_remove_leftover", safe);
    assert_eq!(removed, json!({ "removed": wt("safe").to_string_lossy(), "branchDeleted": true }));
    assert!(!wt("safe").exists());
    assert!(!branch_exists(&repo, "claude/safe"));

    // An unmerged branch survives its worktree: `-d`, never `-D`.
    let ahead = json!({ "kind": "wt", "repo": repo_s, "path": wt("ahead").to_string_lossy(), "branch": "claude/ahead" });
    assert_eq!(client.ok("housekeep_remove_leftover", ahead)["branchDeleted"], false);
    assert!(branch_exists(&repo, "claude/ahead"));

    let user = json!({ "kind": "br", "repo": repo_s, "branch": "feature" });
    let err = client.err("housekeep_remove_leftover", user);
    assert!(format!("{err:?}").contains("non-agent branch"), "{err:?}");
    assert!(branch_exists(&repo, "feature"));

    let stranded = json!({ "kind": "br", "repo": repo_s, "branch": "hut/stranded" });
    assert_eq!(client.ok("housekeep_remove_leftover", stranded), json!({ "removed": "hut/stranded", "branchDeleted": true }));
    assert!(!branch_exists(&repo, "hut/stranded"));
}
