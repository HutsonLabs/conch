//! kit/tests/test_hygiene.py's guard cases (they call hygiene.guard in-process, so under KIT_BIN
//! they still test the Python): the same inputs, against the Rust guard.

use std::process::Command;
use std::sync::{Mutex, MutexGuard};

use super::json::Value;
use super::*;

/// Guard tests set HOME (hygiene.toml, ~/.claude) and git's config for the process: one at a time.
pub(crate) static ENV_LOCK: Mutex<()> = Mutex::new(());

pub(crate) fn env_lock() -> MutexGuard<'static, ()> {
    ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

struct Case {
    tmp: String,
    home: String,
    root: String,
    saved: Vec<(&'static str, Option<std::ffi::OsString>)>,
    _lock: MutexGuard<'static, ()>,
}

const ENV: &[&str] = &["HOME", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "CLAUDE_JOB_DIR"];

impl Drop for Case {
    fn drop(&mut self) {
        for (k, v) in self.saved.drain(..) {
            match v {
                Some(v) => std::env::set_var(k, v),
                None => std::env::remove_var(k),
            }
        }
        let _ = std::fs::remove_dir_all(&self.tmp);
    }
}

impl Case {
    fn new() -> Case {
        let lock = env_lock();
        static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let n = N.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let tmp = std::env::temp_dir().join(format!("kit-guard-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(tmp.join("home")).unwrap();
        let tmp = py::realpath(&tmp.to_string_lossy());
        let home = format!("{tmp}/home");
        let gitcfg = format!("{home}/.gitconfig");
        std::fs::write(
            &gitcfg,
            "[user]\n\tname = kit test\n\temail = kit@test.invalid\n[init]\n\tdefaultBranch = main\n[advice]\n\tdetachedHead = false\n",
        )
        .unwrap();
        let saved = ENV.iter().map(|k| (*k, std::env::var_os(k))).collect();
        std::env::set_var("HOME", &home);
        std::env::set_var("XDG_CONFIG_HOME", format!("{home}/.config"));
        std::env::set_var("GIT_CONFIG_GLOBAL", &gitcfg);
        std::env::set_var("GIT_CONFIG_NOSYSTEM", "1");
        std::env::remove_var("CLAUDE_JOB_DIR");
        let mut c = Case { tmp, home, root: String::new(), saved, _lock: lock };
        c.root = c.repo("repo");
        c
    }

    fn git(&self, cwd: &str, args: &[&str]) -> String {
        let o = Command::new("git").arg("-C").arg(cwd).args(args).output().unwrap();
        assert!(o.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
        String::from_utf8_lossy(&o.stdout).trim().to_string()
    }

    fn write(&self, path: &str, text: &str) {
        std::fs::create_dir_all(py::dirname(path)).unwrap();
        std::fs::write(path, text).unwrap();
    }

    fn repo(&self, name: &str) -> String {
        let root = format!("{}/{name}", self.tmp);
        std::fs::create_dir_all(&root).unwrap();
        self.git(&root, &["init", "-q", "-b", "main"]);
        self.write(&format!("{root}/README"), "hello\n");
        self.git(&root, &["add", "-A"]);
        self.git(&root, &["commit", "-q", "-m", "initial"]);
        root
    }

    fn worktree(&self, root: &str, name: &str) -> String {
        let path = format!("{root}/.worktrees/{name}");
        self.git(root, &["worktree", "add", "-q", "-b", &format!("worktree-{name}"), &path, "main"]);
        path
    }

    fn commit(&self, cwd: &str, rel: &str, text: &str) {
        self.write(&format!("{cwd}/{rel}"), text);
        self.git(cwd, &["add", rel]);
        self.git(cwd, &["commit", "-q", "-m", &format!("edit {rel}")]);
    }

    fn config(&self, text: &str) {
        self.write(&format!("{}/.config/devkit/hygiene.toml", self.home), text);
    }

    fn run(&self, data: Value, ps: &str, free: f64) -> Option<Value> {
        let ctx = Ctx { ps_out: Some(ps.into()), free: Some(free), no_reap: true };
        guard(&data, &ctx).unwrap()
    }

    fn input(&self, tool: &str, cmd: Option<&str>, cwd: Option<&str>, agent: Option<&str>) -> Value {
        let mut tin = Vec::new();
        if let Some(c) = cmd {
            tin.push(("command".to_string(), Value::Str(c.into())));
        }
        let mut d = vec![
            ("tool_name".to_string(), Value::Str(tool.into())),
            ("tool_input".to_string(), Value::Obj(tin)),
            ("cwd".to_string(), Value::Str(cwd.unwrap_or(&self.root).into())),
        ];
        if let Some(a) = agent {
            d.push(("agent_id".into(), Value::Str(a.into())));
        }
        Value::Obj(d)
    }

    /// hygiene.guard on a Bash command (test_hygiene's decide()).
    fn decide_at(&self, cmd: &str, cwd: Option<&str>, agent: Option<&str>) -> Option<Value> {
        self.run(self.input("Bash", Some(cmd), cwd, agent), "", 500.0)
    }

    fn decide(&self, cmd: &str) -> Option<Value> {
        self.decide_at(cmd, None, None)
    }

    fn denied_at(&self, cmd: &str, cwd: Option<&str>, agent: Option<&str>) -> String {
        reason(&self.decide_at(cmd, cwd, agent))
    }

    fn denied(&self, cmd: &str) -> String {
        self.denied_at(cmd, None, None)
    }

    fn edit(&self, path: &str, tool: &str, cwd: Option<&str>) -> Option<Value> {
        let data = Value::Obj(vec![
            ("tool_name".into(), Value::Str(tool.into())),
            (
                "tool_input".into(),
                Value::Obj(vec![
                    ("file_path".into(), Value::Str(path.into())),
                    ("content".into(), Value::Str("x".into())),
                ]),
            ),
            ("cwd".into(), Value::Str(cwd.unwrap_or(&self.root).into())),
        ]);
        guard(&data, &Ctx { no_reap: true, ..Ctx::default() }).unwrap()
    }
}

/// The deny reason, or "" (allowed).
fn reason(d: &Option<Value>) -> String {
    let Some(d) = d else { return String::new() };
    let o = d.get("hookSpecificOutput").unwrap().unwrap();
    assert_eq!(o.get("permissionDecision").unwrap().unwrap().as_str(), Some("deny"));
    o.get("permissionDecisionReason").unwrap().unwrap().as_str().unwrap().to_string()
}

fn has(hay: &str, needle: &str, what: &str) {
    assert!(hay.contains(needle), "{what}: {needle:?} not in {hay:?}");
}

// ---------- CommandParsingTest ----------

fn cmds(text: &str) -> Vec<(String, Vec<String>)> {
    simple_commands(text, "/r", None)
}

fn c(dir: &str, argv: &[&str]) -> (String, Vec<String>) {
    (dir.to_string(), argv.iter().map(|s| s.to_string()).collect())
}

#[test]
fn peels_wrappers_cd_and_sh_c() {
    assert_eq!(
        cmds("cd sub && FOO=1 timeout 60 cargo test -p x; bash -c 'npm run build'"),
        [c("/r/sub", &["cargo", "test", "-p", "x"]), c("/r/sub", &["npm", "run", "build"])]
    );
}

#[test]
fn a_build_named_in_an_argument_is_not_a_build() {
    assert!(!cmds("git commit -m \"cargo test passes\"").iter().any(|(_, a)| HEAVY.is_match(&a.join(" "))));
}

#[test]
fn a_heredoc_body_is_data_not_commands() {
    let text = "cat > notes.md <<'EOF'\ncargo test --workspace\nbun run test\nEOF\nls";
    assert_eq!(cmds(text), [c("/r", &["cat", ">", "notes.md", "<<EOF"]), c("/r", &["ls"])]);
    let text = "python3 - <<-PY\n\tcargo build\n\tPY\ncargo test -p x";
    assert_eq!(cmds(text)[1..], [c("/r", &["cargo", "test", "-p", "x"])]);
}

#[test]
fn site_pattern() {
    for (line, want) in [
        ("bun run dev", true),
        ("npm start", true),
        ("vite", true),
        ("npx vite --port 3", true),
        ("vite build", false),
        ("bunx vite optimize", false),
        ("vitest", false),
        ("node scripts/serve.mjs --port 1", true),
        ("python3 -m http.server 8000", true),
        ("rails s", true),
        ("serve", true),
        ("server", false),
    ] {
        assert_eq!(is_site(line), want, "{line}");
    }
}

// ---------- BuildGateTest ----------

#[test]
fn low_disk_denies_builds_only() {
    let t = Case::new();
    has(&reason(&t.run(t.input("Bash", Some("cargo test"), None, None), "", 10.0)), "GB free", "cargo test");
    assert!(t.run(t.input("Bash", Some("ls -la"), None, None), "", 10.0).is_none());
    assert_eq!(
        reason(&t.run(t.input("Bash", Some("cargo test"), None, None), "", 10.4)),
        "Only 10 GB free; build/test commands need 40 GB on this machine. A cleanup (`kit reap --disk`) has started. \
         Wait a few minutes (`sleep 300`) and retry; if space doesn't come back, stop and tell the user. Don't delete \
         files outside this repo to make room."
    );
}

#[test]
fn too_many_running_builds() {
    let t = Case::new();
    t.config("max_heavy_builds = 2\n");
    let ps = "101 1 /usr/bin/cargo test\n102 101 rustc --crate-name x\n103 1 node /x/node_modules/vitest/vitest.mjs run\n";
    let r = reason(&t.run(t.input("Bash", Some("bun run test"), None, None), ps, 500.0));
    assert_eq!(
        r,
        "2 build/test runs are already going on this machine (limit 2): 101: /usr/bin/cargo test; 103: node \
         /x/node_modules/vitest/vitest.mjs run. Running more at once is what fills the disk. Wait for them \
         (`sleep 120`) and retry, or run a narrower test."
    );
    assert!(t.run(t.input("Bash", Some("bun run test"), None, None), "101 1 /usr/bin/cargo test\n", 500.0).is_none());
}

#[test]
fn only_the_build_process_counts_not_shells_or_commands_naming_it() {
    let ps = "201 1 /bin/zsh -c source ~/.claude/shell-snapshots/s.sh && eval 'until [ -s f ]; do sleep 30; done; cargo test'\n\
              202 1 grep -q cargo test log.txt\n\
              203 1 /usr/bin/xcodebuild -runFirstLaunch\n\
              204 1 /bin/zsh -c eval 'cargo test -p x'\n205 204 /Users/u/.cargo/bin/cargo test -p x\n";
    let pids: Vec<u32> = running_builds(Some(ps)).into_iter().map(|(p, _)| p).collect();
    assert_eq!(pids, [205]);
}

#[test]
fn default_limit_scales_with_cores() {
    let t = Case::new();
    let n = std::thread::available_parallelism().map(|n| n.get() as i64).unwrap_or(4);
    assert_eq!(Config::load().unwrap().max_heavy_builds().unwrap(), (n / 3).max(2));
    drop(t);
}

#[test]
fn watchers_and_language_servers_dont_count() {
    let t = Case::new();
    let ps = "101 1 cargo watch -x test\n102 1 cargo check --message-format=json\n";
    assert!(t.run(t.input("Bash", Some("cargo test"), None, None), ps, 500.0).is_none());
}

#[test]
fn limits_come_from_config() {
    let t = Case::new();
    t.config("build_min_free_gb = 5\n");
    assert!(t.run(t.input("Bash", Some("cargo test"), None, None), "", 10.0).is_none());
}

// ---------- GitGuardTest ----------

#[test]
fn git_worktrees_are_for_nobody() {
    let t = Case::new();
    for cmd in ["git worktree add ../elsewhere -b x", "git worktree add .worktrees/ok -b worktree-ok"] {
        assert_eq!(
            t.denied(cmd),
            "Don't add git worktrees: agents work in jj workspaces, which kit makes: use a subagent (Agent tool, \
             isolation: \"worktree\"); `kit merge` lands and removes it, `kit tidy` cleans up.",
            "{cmd}"
        );
    }
    assert!(t.decide("git worktree list").is_none());
}

#[test]
fn local_clone() {
    let t = Case::new();
    has(&t.denied(&format!("cd {} && git clone {} copy", t.tmp, t.root)), "worktree", "clone");
}

#[test]
fn branch_delete_with_work_nowhere_else() {
    let t = Case::new();
    let wt = t.worktree(&t.root, "w");
    t.commit(&wt, "f", "x");
    t.git(&t.root, &["worktree", "remove", &wt]);
    assert_eq!(
        t.denied("git branch -D worktree-w"),
        "Branch worktree-w has commits that are in neither main nor any remote. Land it (`kit merge worktree-w`) or \
         push it before deleting it; if it really is throwaway, tell the user and let them delete it."
    );
    t.git(&t.root, &["merge", "-q", "worktree-w"]);
    assert!(t.decide("git branch -D worktree-w").is_none());
}

#[test]
fn site_rules_are_off_by_default() {
    let t = Case::new();
    let wt = t.worktree(&t.root, "w");
    assert!(t.decide_at("bun run dev", Some(&wt), None).is_none());
}

#[test]
fn site_from_main() {
    let t = Case::new();
    t.config("site_from_main = true\n");
    let wt = t.worktree(&t.root, "w");
    assert_eq!(
        t.denied_at("bun run dev", Some(&wt), None),
        format!(
            "The local site runs only from the main checkout ({0}) on main, never from a worktree ({wt}). Land this \
             work (`kit merge`), then run it there: cd {0} && bun run dev",
            t.root
        )
    );
    assert!(t.decide("bun run dev").is_none());
}

#[test]
fn main_checkout_stays_on_main() {
    let t = Case::new();
    let wt = t.worktree(&t.root, "w");
    assert_eq!(
        t.denied("git switch -c feature"),
        format!(
            "The main checkout ({}) stays on main. Hand work that needs a branch to a subagent in its own \
             workspace (Agent tool, isolation: \"worktree\"); it lands it with `kit merge`.",
            t.root
        )
    );
    has(&t.denied_at("git switch -c feature", None, Some("a1")), "isolation", "agent");
    assert_eq!(
        t.denied("gh pr checkout 12"),
        format!(
            "Don't check out a PR in the main checkout. Stay in the main checkout ({0}) on main. Work that needs its \
             own files goes to a subagent in its own workspace (Agent tool, isolation: \"worktree\"); it commits \
             and lands it with `kit merge`. There, `jj git fetch`, then `jj new BRANCH@origin`.",
            t.root
        )
    );
    assert!(t.decide("git checkout -- README").is_none());
    assert!(t.decide("git switch main").is_none());
    assert!(t.decide_at("git switch -c feature", Some(&wt), None).is_none());
}

// ---------- JjGuardTest ----------

/// A jj-adopted repo as `jj git init --colocate` / `jj workspace add --colocate` lay it out.
fn jj_case() -> (Case, String, String) {
    let t = Case::new();
    std::fs::create_dir_all(format!("{}/.jj/repo", t.root)).unwrap();
    let ws = t.worktree(&t.root, "w");
    t.write(&format!("{ws}/.jj/repo"), "../../../.jj/repo");
    let old = t.worktree(&t.root, "old");
    (t, ws, old)
}

#[test]
fn jj_detection_is_by_the_nearest_checkout() {
    let (t, ws, old) = jj_case();
    assert_eq!(jj_workspace(&format!("{ws}/sub")), Some((ws.clone(), t.root.clone())));
    assert_eq!(jj_workspace(&t.root), Some((t.root.clone(), t.root.clone())));
    assert_eq!(jj_workspace(&old), None);
    assert_eq!(jj_workspace(&t.tmp), None);
}

#[test]
fn jj_git_writes_are_denied_with_the_jj_form() {
    let (t, ws, _) = jj_case();
    let cases = [
        ("git commit -m x", "jj describe -m"),
        ("git add -A", "nothing to stage"),
        ("git rm f", "plain `rm`"),
        ("git mv a b", "plain `mv`"),
        ("git restore f", "jj restore"),
        ("git checkout -- f", "jj restore"),
        ("git checkout main", "jj new REV"),
        ("git switch -c x", "jj new REV"),
        ("git reset --hard", "jj undo"),
        ("git rebase main", "jj rebase"),
        ("git merge x", "jj new A B"),
        ("git cherry-pick abc", "jj duplicate"),
        ("git revert abc", "jj revert"),
        ("git stash", "jj new"),
        ("git stash pop", "jj new"),
        ("git branch x", "jj bookmark"),
        ("git branch -D x", "jj bookmark"),
        ("git branch -m a b", "jj bookmark"),
        ("git am p.patch", "git apply"),
        ("git pull", "jj git fetch"),
        ("git push origin main", "kit push"),
        ("git clean -fd", "plain `rm`"),
        ("git update-ref refs/heads/main HEAD", "kit merge"),
        ("git worktree add .worktrees/x", "isolation"),
    ];
    for (cmd, want) in cases {
        has(&t.denied_at(cmd, Some(&ws), Some("a1")), want, cmd);
    }
    assert_eq!(
        t.denied("git commit -m x"),
        "repo is a jj repo: git only reads here (status, diff, log, show, blame, fetch). Instead of `git commit`: \
         describe your change with `jj describe -m MSG` (or `jj commit -m MSG` to describe it and start the next). \
         See the jj skill."
    );
    has(&t.denied_at(&format!("git -C {ws} commit -m x"), Some(&t.tmp), None), "jj repo", "-C");
    has(&t.denied_at("ls && FOO=1 git add . && echo ok", Some(&ws), Some("a1")), "jj repo", "chain");
    has(&t.denied_at("cd .worktrees/w && git commit -m x", None, Some("a1")), "jj repo", "cd");
}

#[test]
fn jj_git_reads_pass() {
    let (t, ws, _) = jj_case();
    for cmd in [
        "git status", "git diff main", "git log --oneline -5", "git show HEAD", "git blame README", "git rev-parse HEAD",
        "git ls-files", "git grep x", "git describe --always", "git merge-base main HEAD", "git cat-file -p HEAD",
        "git config --get user.name", "git worktree list", "git fetch", "git branch", "git branch -a",
        "git branch --show-current", "git branch --contains HEAD", "git stash list", "git symbolic-ref HEAD",
        "git status && git diff",
    ] {
        assert!(t.decide_at(cmd, Some(&ws), Some("a1")).is_none(), "{cmd}");
    }
}

#[test]
fn jj_old_git_worktrees_keep_the_git_rules() {
    let (t, _, old) = jj_case();
    assert!(t.decide_at("git add -A && git commit -m x", Some(&old), Some("a1")).is_none());
    assert!(t.decide_at("git switch -c feature", Some(&old), Some("a1")).is_none());
}

#[test]
fn jj_never_opens_an_editor() {
    let (t, ws, _) = jj_case();
    let cases = [
        ("jj describe", "-m"),
        ("jj desc -r @-", "-m"),
        ("jj commit", "-m"),
        ("jj ci", "-m"),
        ("jj commit -i -m x", "PATHS"),
        ("jj squash", "-u"),
        ("jj squash -i -u", "PATHS"),
        ("jj split", "PATHS"),
        ("jj split a.txt", "-m"),
        ("jj split -m x", "PATHS"),
        ("jj split -i -m x a", "PATHS"),
        ("jj restore -i", "PATHS"),
        ("jj absorb --interactive", "PATHS"),
        ("jj diffedit", "jj squash -u"),
        ("jj diffedit -r @- --tool vimdiff", "jj squash -u"),
        ("jj resolve", ":ours"),
        ("jj resolve --tool vimdiff", ":ours"),
        ("jj describe -m x --editor", "-m"),
        ("jj arrange", "jj rebase"),
        ("jj sparse edit", "sparse set"),
        ("jj config edit --user", "config set"),
    ];
    for (cmd, want) in cases {
        has(&t.denied_at(cmd, Some(&ws), Some("a1")), want, cmd);
    }
    assert_eq!(
        t.denied_at("jj describe", Some(&t.tmp), None),
        "`jj describe` without -m opens an editor. Use `jj describe -m \"what changed\"` (add a REV to describe \
         another change). Interactive jj commands hang an agent session; see the jj skill."
    );
}

#[test]
fn jj_non_interactive_passes() {
    let (t, ws, _) = jj_case();
    for cmd in [
        "jj describe -m 'what changed'", "jj describe --message=x", "jj desc -mx", "jj describe --stdin",
        "jj commit -m x", "jj commit -m x a.txt", "jj new", "jj new -m next", "jj squash -u", "jj squash -m x",
        "jj squash --from @ --into @- -u a.txt", "jj split -m x a.txt b/", "jj split -r @- -m x -- a.txt",
        "jj restore a.txt", "jj restore --from @-- a.txt", "jj absorb", "jj resolve --list",
        "jj resolve -l -r 'conflicts()'", "jj resolve --tool :ours f", "jj resolve --tool=:theirs f",
        "jj resolve --tool kit-merge", "jj log -r 'conflicts()'", "jj diff --git", "jj show @-", "jj evolog",
        "jj undo", "jj op log", "jj git fetch", "jj rebase -b @ -o 'trunk()'", "jj --no-pager log", "jj -R . status",
        "jj bookmark create feature -r @", "jj bookmark list", "jj edit @-", "jj new main", "jj workspace list",
        "jj abandon @", "jj git colocation status",
    ] {
        assert!(t.decide_at(cmd, Some(&ws), Some("a1")).is_none(), "{cmd}");
    }
}

#[test]
fn jj_kit_owns_main_pushes_workspaces_and_the_op_log() {
    let (t, ws, _) = jj_case();
    let cases = [
        ("jj git push", "kit push"),
        ("jj git push -b main", "kit push"),
        ("jj bookmark set main -r @", "kit merge"),
        ("jj b s main", "kit merge"),
        ("jj bookmark move main --to @", "kit merge"),
        ("jj bookmark delete main", "kit merge"),
        ("jj bookmark create 'glob:ma*'", "kit merge"),
        ("jj bookmark move --from @- --to @", "kit merge"),
        ("jj bookmark advance", "kit merge"),
        ("jj bookmark rename main old", "kit merge"),
        ("jj workspace add ../x", "isolation"),
        ("jj workspace add .worktrees/y", "isolation"),
        ("jj workspace forget w2", "kit tidy"),
        ("jj workspace forget", "kit tidy"),
        ("jj workspace remove w2", "kit tidy"),
        ("jj op restore abc123", "jj undo"),
        ("jj operation revert abc", "jj undo"),
        ("jj op abandon ..@-", "jj undo"),
        ("jj undo --allow-cross-workspace", "your own"),
        ("jj git colocation disable", "colocation"),
        ("jj describe -m x -r main --ignore-immutable", "immutable"),
    ];
    for (cmd, want) in cases {
        has(&t.denied_at(cmd, Some(&ws), Some("a1")), want, cmd);
    }
    assert_eq!(
        t.denied_at(&format!("jj -R {ws} bookmark set main"), Some(&t.tmp), None),
        "main moves only by `kit merge` (it rebases your changes onto it, resolves what it can and moves the \
         bookmark). Don't set, move or delete it yourself; name other bookmarks explicitly."
    );
    has(&t.denied_at("jj describe -m x && jj git push", Some(&ws), Some("a1")), "kit push", "chain");
}

#[test]
fn jj_epic_flow_protects_the_epic_and_main() {
    let (t, ws, _) = jj_case();
    t.write(&format!("{}/.devkit.toml", t.root), "flow = \"epic\"\n");
    t.git(&t.root, &["branch", "QF-1"]);
    t.git(&t.root, &["config", "devkit.mainPinned", "QF-1"]);
    assert_eq!(
        t.denied_at("jj bookmark set QF-1 -r @", Some(&ws), Some("a1")),
        "QF-1 / main moves only by `kit merge` (it rebases your changes onto it, resolves what it can and moves the \
         bookmark). Don't set, move or delete it yourself; name other bookmarks explicitly."
    );
    has(&t.denied_at("jj bookmark set main -r @", Some(&ws), Some("a1")), "kit merge", "main");
}

#[test]
fn jj_main_checkout_stays_on_main() {
    let (t, ws, _) = jj_case();
    for cmd in ["jj edit @-", "jj new feature", "jj new -r abc", "jj next", "jj prev --edit"] {
        has(&t.denied(cmd), "stays on main", cmd);
    }
    for cmd in ["jj new", "jj new main", "jj new 'trunk()'", "jj new --no-edit abc", "jj describe -m x"] {
        assert!(t.decide(cmd).is_none(), "{cmd}");
    }
    assert!(t.decide_at("jj edit @-", Some(&ws), Some("a1")).is_none());
}

#[test]
fn a_redirect_is_not_an_argument_of_the_command() {
    let (t, _, _) = jj_case();
    for cmd in ["jj new main 2>&1", "jj new main 2>&1 | tail -3", "jj new main > out.txt 2>&1", "jj new main &> out.txt", "jj new 2>/dev/null"] {
        assert!(t.decide(cmd).is_none(), "{cmd}");
    }
    for cmd in ["jj new feature 2>&1", "jj edit @- 2>/dev/null | cat"] {
        has(&t.denied(cmd), "stays on main", cmd);
    }
}

// ---------- ParentStaysPutTest ----------

#[test]
fn a_session_enters_its_own_workspace_never_one_in_use() {
    let (t, ws, _) = jj_case();
    let enter = |arg: Option<(&str, &str)>, session: &str| {
        let mut tin = Vec::new();
        if let Some((k, v)) = arg {
            tin.push((k.to_string(), Value::Str(v.into())));
        }
        t.run(
            Value::Obj(vec![
                ("tool_name".into(), Value::Str("EnterWorktree".into())),
                ("tool_input".into(), Value::Obj(tin)),
                ("cwd".into(), Value::Str(t.root.clone())),
                ("session_id".into(), Value::Str(session.into())),
            ]),
            "",
            500.0,
        )
    };
    let name = ws.rsplit('/').next().unwrap();
    assert!(enter(None, "me").is_none(), "a new one");
    assert!(enter(Some(("name", "mine")), "me").is_none(), "a new one by name");
    assert!(enter(Some(("path", &ws)), "me").is_none(), "nobody is working there");
    crate::core::state::set_activity(std::path::Path::new(&ws), "working", Some("other")).unwrap();
    for arg in [("path", ws.as_str()), ("name", name)] {
        has(&reason(&enter(Some(arg), "me")), "Another agent is working in", arg.0);
    }
    assert!(enter(Some(("path", &ws)), "other").is_none(), "its own");
    assert!(enter(Some(("name", "mine")), "me").is_none());
    crate::core::state::set_activity(std::path::Path::new(&ws), "idle", Some("other")).unwrap();
    assert!(enter(Some(("path", &ws)), "me").is_none(), "that session has stopped");
    // A repo that doesn't use jj yet is adopted by the hook that makes the workspace.
    let g = t.repo("gitonly");
    assert!(t.run(t.input("EnterWorktree", None, Some(&g), None), "", 500.0).is_none());
    has(&t.denied(&format!("cd {ws} && ls")), "Don't cd into the workspace", "jj cd");
}

#[test]
fn parent_cant_cd_into_a_worktree() {
    let t = Case::new();
    let wt = t.worktree(&t.root, "x");
    has(&t.denied("cd .worktrees/x && ls"), "git -C", "cd");
    assert!(t.denied("cd .worktrees/x && ls").starts_with(&format!(
        "Don't cd into the workspace {wt}; the main session stays put. Inspect it with `git -C {wt} ...` or absolute \
         paths. Stay in the main checkout ({}) on main.",
        t.root
    )));
    has(&t.denied(&format!("bash -c 'cd {wt}' ")), "git -C", "bash -c");
    assert!(t.decide_at("cd .worktrees/x && ls", None, Some("a1")).is_none());
    assert!(t.decide("git -C .worktrees/x log").is_none());
    assert!(t.decide(&format!("cd {} && ls", t.root)).is_none());
}

#[test]
fn a_session_started_in_a_worktree_moves_within_it() {
    let t = Case::new();
    let wt = t.worktree(&t.root, "x");
    std::fs::create_dir(format!("{wt}/sub")).unwrap();
    assert!(t.decide_at("cd sub && ls", Some(&wt), None).is_none());
    assert!(t.decide_at(&format!("cd {}", t.root), Some(&wt), None).is_none());
}

#[test]
fn hook_prints_the_decision_or_the_rewrite() {
    let t = Case::new();
    let ctx = Ctx { ps_out: Some(String::new()), free: Some(500.0), no_reap: true };
    let run = |text: String| hook(&json::loads(&text).unwrap(), &ctx).unwrap().map(|v| json::dumps(&v));
    let out = run(format!(r#"{{"tool_input": {{"command": "git worktree add /tmp/x"}}, "cwd": "{}"}}"#, t.root)).unwrap();
    assert!(out.starts_with(r#"{"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": "Don't add git worktrees"#));
    assert_eq!(run(format!(r#"{{"tool_input": {{"command": "ls"}}, "cwd": "{}"}}"#, t.root)), None);
    // test_rewrite.GuardHookRewriteTest: the rewrite, and a deny wins over it
    let out = run(format!(r#"{{"tool_name": "Bash", "cwd": "{0}", "tool_input": {{"command": "cd {0} && git status"}}}}"#, t.root)).unwrap();
    assert_eq!(
        out,
        format!(
            r#"{{"hookSpecificOutput": {{"hookEventName": "PreToolUse", "updatedInput": {{"command": "git status"}}, "additionalContext": "kit guard dropped a leading `cd {}`: Bash already runs there. Start commands without it; a compound command can be refused by worktree isolation."}}}}"#,
            t.root
        )
    );
    let out = run(format!(r#"{{"tool_name": "Bash", "cwd": "{0}", "tool_input": {{"command": "cd {0}; git worktree add /tmp/x"}}}}"#, t.root)).unwrap();
    assert!(out.contains("\"permissionDecision\": \"deny\""));
    // hygiene raises on a non-dict tool_input; the hook reports it and allows
    assert!(hook(&json::loads(r#"{"tool_input": "x"}"#).unwrap(), &ctx).is_err());
}

// ---------- WritesStayInTheRepoTest ----------

#[test]
fn edit_tools() {
    let t = Case::new();
    for tool in ["Write", "Edit", "MultiEdit"] {
        has(&reason(&t.edit("/tmp/notes.md", tool, None)), "/tmp/notes.md is outside", tool);
    }
    let r = reason(&t.edit("/tmp/notes.md", "Write", None));
    let tmp = py::realpath("/tmp");
    assert_eq!(
        r,
        format!(
            "Keep files in the repo: {tmp}/notes.md is outside {0}. Put scratch files, logs and temp output in \
             {0}/.scratch/ (gitignored), not /tmp or $TMPDIR (a $CLAUDE_JOB_DIR under ~/.claude is fine); \
             `mktemp -p {0}/.scratch`. Other \
             allowed places: ~/.claude, ~/.config/devkit, and outside_ok in ~/.config/devkit/hygiene.toml.",
            t.root
        )
    );
    assert!(t.edit(&format!("{}/notes.md", t.root), "Write", None).is_none());
    assert!(t.edit("notes.md", "Write", None).is_none());
    assert!(t.edit(&format!("{}/.claude/CLAUDE.md", t.home), "Write", None).is_none());
    assert!(t.edit(&format!("{}/.config/devkit/hosts.toml", t.home), "Write", None).is_none());
    let wt = t.worktree(&t.root, "x");
    assert!(t.edit(&format!("{wt}/f.py"), "Write", None).is_none());
    assert!(t.edit(&format!("{}/f.py", t.root), "Write", Some(&wt)).is_none());
    let nb = Value::Obj(vec![
        ("tool_name".into(), Value::Str("NotebookEdit".into())),
        ("tool_input".into(), Value::Obj(vec![("notebook_path".into(), Value::Str("/tmp/n.ipynb".into()))])),
        ("cwd".into(), Value::Str(t.root.clone())),
    ]);
    has(&reason(&guard(&nb, &Ctx::default()).unwrap()), "is outside", "notebook");
}

#[test]
fn claude_job_dir_resolves_from_the_environment() {
    let t = Case::new();
    let job = format!("{}/.claude/jobs/j1", t.home);
    std::fs::create_dir_all(&job).unwrap();
    std::env::set_var("CLAUDE_JOB_DIR", &job);
    // Under ~/.claude, both spellings, for Bash and the edit tools.
    assert!(t.decide("echo x > $CLAUDE_JOB_DIR/tmp/a").is_none());
    assert!(t.decide("echo x > ${CLAUDE_JOB_DIR}/tmp/a").is_none());
    assert!(t.edit("$CLAUDE_JOB_DIR/tmp/a", "Write", None).is_none());
    // $TMPDIR and /tmp stay outside whatever the job dir is.
    has(&t.denied("echo x > $TMPDIR/a"), ".scratch", "TMPDIR");
    has(&reason(&t.edit("$TMPDIR/a", "Write", None)), "$TMPDIR/a is outside", "TMPDIR edit");
    // A job dir outside the allowed places is denied at its resolved path.
    std::env::set_var("CLAUDE_JOB_DIR", "/tmp/x");
    let tmp = py::realpath("/tmp");
    has(&t.denied("echo x > $CLAUDE_JOB_DIR/tmp/a"), &format!("{tmp}/x/tmp/a is outside"), "job dir in /tmp");
    // Unset (or empty) stays outside, as before.
    std::env::set_var("CLAUDE_JOB_DIR", "");
    has(&t.denied("echo x > $CLAUDE_JOB_DIR/tmp/a"), ".scratch", "empty job dir");
    std::env::remove_var("CLAUDE_JOB_DIR");
    has(&t.denied("echo x > ${CLAUDE_JOB_DIR}/tmp/a"), ".scratch", "unset job dir");
    has(&reason(&t.edit("$CLAUDE_JOB_DIR/tmp/a", "Write", None)), "is outside", "unset edit");
}

#[test]
fn outside_git_is_unrestricted() {
    let t = Case::new();
    let plain = format!("{}/plain", t.tmp);
    std::fs::create_dir(&plain).unwrap();
    assert!(t.edit("/tmp/x", "Write", Some(&plain)).is_none());
    assert!(t.decide_at("echo hi > /tmp/x", Some(&plain), None).is_none());
}

#[test]
fn bash_writes() {
    let t = Case::new();
    for cmd in [
        "echo hi > /tmp/out.txt", "make 2>>/var/tmp/err.log", "cmd &> /tmp/all.log", "ls | tee -a /tmp/t.txt",
        "cp a.txt b.txt /tmp/", "mv x /tmp/x", "mkdir -p /tmp/work", "touch ~/notes",
        "curl -sL -o /tmp/f https://x.invalid", "wget -O /tmp/f https://x.invalid", "mktemp -d", "mktemp -p /tmp",
        "echo x > \"$TMPDIR/a\"", "echo x > $CLAUDE_JOB_DIR/tmp/a", "cd /tmp && echo hi > out",
        "bash -c 'echo hi > /tmp/o'", "cat > /tmp/s.sh <<'EOF'\nx\nEOF",
    ] {
        has(&t.denied(cmd), ".scratch", cmd);
    }
    assert!(py::isfile(&format!("{}/.scratch/.gitignore", t.root)));
}

// ---------- /tmp paths go to .scratch/tmp (redirect.rs) ----------

/// What the hook prints for `tool`: (updated tool_input, the note), or Err(the deny reason).
fn moved(t: &Case, tool: &str, input: &[(&str, &str)]) -> Option<Result<(Value, String), String>> {
    let tin = input.iter().map(|(k, v)| (k.to_string(), Value::Str(v.to_string()))).collect();
    let data = Value::Obj(vec![
        ("tool_name".into(), Value::Str(tool.into())),
        ("tool_input".into(), Value::Obj(tin)),
        ("cwd".into(), Value::Str(t.root.clone())),
    ]);
    let ctx = Ctx { ps_out: Some(String::new()), free: Some(500.0), no_reap: true };
    let out = hook(&data, &ctx).unwrap()?;
    let o = out.get("hookSpecificOutput").unwrap().unwrap().clone();
    let field = |k: &str| o.get(k).unwrap().cloned();
    if let Some(r) = field("permissionDecisionReason") {
        return Some(Err(r.as_str().unwrap().to_string()));
    }
    Some(Ok((field("updatedInput").unwrap(), field("additionalContext").unwrap().as_str().unwrap().to_string())))
}

fn moved_cmd(t: &Case, cmd: &str) -> String {
    match moved(t, "Bash", &[("command", cmd)]) {
        Some(Ok((v, _))) => v.get("command").unwrap().unwrap().as_str().unwrap().to_string(),
        Some(Err(r)) => panic!("{cmd}: denied: {r}"),
        None => panic!("{cmd}: left alone"),
    }
}

/// A name nothing in the real /tmp has.
fn fresh(name: &str) -> String {
    format!("kit-test-{}-{name}", std::process::id())
}

#[test]
fn tmp_writes_move_to_scratch() {
    let t = Case::new();
    let s = format!("{}/.scratch/tmp", t.root);
    let (a, b) = (fresh("a"), fresh("b"));
    for (cmd, want) in [
        (format!("echo hi > /tmp/{a}"), format!("echo hi > {s}/{a}")),
        (format!("echo hi >/tmp/{a}"), format!("echo hi >{s}/{a}")),
        (format!("make 2>>/private/tmp/{a}"), format!("make 2>>{s}/{a}")),
        (format!("ls | tee -a \"/tmp/{a}\" | wc -l"), format!("ls | tee -a \"{s}/{a}\" | wc -l")),
        (format!("echo x > \"$TMPDIR/{a}\""), format!("echo x > \"{s}/{a}\"")),
        (format!("echo x > ${{TMPDIR}}/{a}"), format!("echo x > {s}/{a}")),
        ("cp README /tmp/".into(), format!("cp README {s}/")),
        (format!("curl -sL -o /tmp/{a} https://x.invalid"), format!("curl -sL -o {s}/{a} https://x.invalid")),
        // every mention moves together, so the command still agrees with itself
        (
            format!("rm -rf /tmp/{a} && mkdir -p /tmp/{a} && cd src; F=/tmp/{a}/log make --out=/tmp/{a}/o; cat /tmp/{a}/log"),
            format!("rm -rf {s}/{a} && mkdir -p {s}/{a} && cd src; F={s}/{a}/log make --out={s}/{a}/o; cat {s}/{a}/log"),
        ),
        (
            format!("cat > /tmp/{b}.sh <<'EOF'\necho hi\nEOF\nbash /tmp/{b}.sh"),
            format!("cat > {s}/{b}.sh <<'EOF'\necho hi\nEOF\nbash {s}/{b}.sh"),
        ),
        ("mktemp -d".into(), format!("mktemp -p {s} -d")),
        ("D=$(mktemp -d); ls \"$D\"".into(), format!("D=$(mktemp -p {s} -d); ls \"$D\"")),
        (format!("mktemp /tmp/{a}.XXXXXX"), format!("mktemp {s}/{a}.XXXXXX")),
    ] {
        assert_eq!(moved_cmd(&t, &cmd), want, "{cmd}");
    }
    assert!(py::isdir(&s) && py::isfile(&format!("{}/.scratch/.gitignore", t.root)));
    let Some(Ok((_, note))) = moved(&t, "Bash", &[("command", &format!("echo hi > /tmp/{a}"))]) else { panic!() };
    has(&note, &format!("{s}/"), "the note names the new place");
}

#[test]
fn other_rewrites_still_apply_to_a_moved_command() {
    let t = Case::new();
    let a = fresh("a");
    let Some(Ok((v, note))) = moved(&t, "Bash", &[("command", &format!("cd {} && ls > /tmp/{a}", t.root)), ("description", "d")])
    else {
        panic!()
    };
    assert_eq!(
        json::dumps(&v),
        format!(r#"{{"command": "ls > {}/.scratch/tmp/{a}", "description": "d"}}"#, t.root)
    );
    assert!(note.contains("dropped a leading") && note.contains(".scratch/tmp"), "{note}");
}

#[test]
fn edit_tools_move_too() {
    let t = Case::new();
    let a = fresh("n.md");
    let new = format!("{}/.scratch/tmp/{a}", t.root);
    let Some(Ok((v, note))) = moved(&t, "Write", &[("file_path", &format!("/tmp/{a}")), ("content", "/tmp/x")]) else { panic!() };
    assert_eq!(json::dumps(&v), format!(r#"{{"file_path": "{new}", "content": "/tmp/x"}}"#));
    has(&note, &new, "note");
    // Edit needs the file: only one that was moved before
    let edit = |t: &Case| moved(t, "Edit", &[("file_path", &format!("/tmp/{a}")), ("old_string", "a"), ("new_string", "b")]);
    assert!(edit(&t).unwrap().is_err());
    t.write(&new, "a");
    assert!(edit(&t).unwrap().is_ok());
    assert!(moved(&t, "Write", &[("file_path", "/tmp/../etc/x"), ("content", "")]).unwrap().is_err());
    assert!(moved(&t, "Write", &[("file_path", "/var/tmp/x"), ("content", "")]).unwrap().is_err());
}

#[test]
fn a_later_read_follows_the_moved_file() {
    let t = Case::new();
    let a = fresh("later");
    let cat = format!("python3 /tmp/{a}.py | head");
    assert!(moved(&t, "Bash", &[("command", &cat)]).is_none(), "nothing was moved yet");
    t.write(&format!("{}/.scratch/tmp/{a}.py", t.root), "x");
    assert_eq!(moved_cmd(&t, &cat), format!("python3 {}/.scratch/tmp/{a}.py | head", t.root));
}

#[test]
fn files_that_are_really_in_tmp_are_still_read_there() {
    let t = Case::new();
    let real = format!("/tmp/{}", fresh("real"));
    std::fs::write(&real, "x").unwrap();
    let a = fresh("a");
    let got = moved_cmd(&t, &format!("cp {real} /tmp/{a}"));
    // written over in /tmp: the command may need what is there, so it stays denied
    let over = moved(&t, "Bash", &[("command", &format!("sort {real} -o x > {real}"))]);
    std::fs::remove_file(&real).unwrap();
    assert_eq!(got, format!("cp {real} {}/.scratch/tmp/{a}", t.root));
    assert!(over.unwrap().is_err());
}

#[test]
fn what_cannot_be_moved_whole_is_denied_as_before() {
    let t = Case::new();
    let a = fresh("a");
    for cmd in [
        format!("cat > /tmp/{a}.sh <<'EOF'\necho hi > /tmp/{a}.out\nEOF"), // the script's own paths
        format!("ssh host 'cat /tmp/{a}' > /tmp/{a}"),                      // another machine's /tmp
        format!("kit ssh dev cat /tmp/{a} > /tmp/{a}"),
        format!("docker run -v /tmp/{a}:/x y > /tmp/{a}"),
        format!("python3 -c \"open('/tmp/{a}')\" > /tmp/{a}"),
        format!("echo '$TMPDIR/x' > /tmp/{a}"),
        format!("cd /tmp && echo hi > {a}"),
        format!("bash -c 'echo hi > /tmp/{a}'"),
        format!("echo x > /tmp/../{a}"),
        format!("echo x > /tmp/{a}; echo y > ~/{a}"), // another place outside the repo
    ] {
        let r = moved(&t, "Bash", &[("command", &cmd)]);
        has(&r.unwrap_or_else(|| panic!("{cmd}: allowed")).expect_err(&cmd), ".scratch", &cmd);
    }
}

#[test]
fn tmp_as_an_allowed_place_is_left_alone() {
    let t = Case::new();
    // the guard doesn't watch scp, and its /tmp may be the other machine's
    assert!(moved(&t, "Bash", &[("command", "scp host:/tmp/kit-a /tmp/kit-a")]).is_none());
    t.config("outside_ok = [\"/tmp\"]\n");
    assert!(moved(&t, "Bash", &[("command", "echo x > /tmp/a")]).is_none());
    assert!(moved(&t, "Write", &[("file_path", "/tmp/a"), ("content", "")]).is_none());
}

#[test]
fn explain_agrees_with_the_hook_about_tmp() {
    let t = Case::new();
    let ctx = Ctx { ps_out: Some(String::new()), free: Some(500.0), no_reap: true };
    let say = |cmd: String| json::dumps(&explain::explain(&t.input("Bash", Some(&cmd), None, None), &ctx).unwrap());
    let a = fresh("a");
    assert_eq!(say(format!("echo x > /tmp/{a}")), r#"{"verdict": "allow"}"#);
    has(&say(format!("echo x > /var/tmp/{a}")), "deny", "elsewhere");
    assert!(!py::isdir(&format!("{}/.scratch/tmp", t.root)), "explaining writes nothing");
}

#[test]
fn bash_reads_and_in_repo_writes_pass() {
    let t = Case::new();
    for cmd in [
        "echo hi > out.txt", "ls 2>&1 | head", "make 2>/dev/null", "cat /etc/hosts", "cp /etc/hosts .",
        "grep -n '>' /etc/hosts", "sed 's/a/>/' /etc/hosts", "mkdir -p .scratch/x", "mktemp -p .scratch",
        "git log --format='%h > %s' > log.txt", "echo x > $OUT", "cat > notes.md <<'EOF'\n> /tmp/x\nEOF",
        "echo hi > ~/.claude/x", "curl -O https://x.invalid",
    ] {
        assert!(t.decide(cmd).is_none(), "{cmd}");
    }
}

#[test]
fn a_quoted_text_over_several_lines_is_not_read_as_commands() {
    let t = Case::new();
    for cmd in [
        "tool commit -m \"kit: moves files\n\n- goes to <checkout>/web and\n  > /messages.json, `cp a b /web`\"",
        "tool commit -m 'first\nmkdir /web\nlast' && ls",
        "tool -m \"it's\n> /web\" -m 'x'",
    ] {
        assert!(t.decide(cmd).is_none(), "{cmd}");
    }
    // what follows the quote, a script in quotes and a comment's apostrophe still count
    for cmd in [
        "tool -m 'a\nb' > ~/out",
        "tool -m 'a\nb'\necho x > ~/out",
        "bash -c 'echo a\necho b > ~/out'",
        "# don't\necho x > ~/out",
        "ls # it's\necho x > ~/out\necho 'y'",
        "tool -m \"$(cat <<'EOF'\nit's > /web\nEOF\n)\"\necho x > ~/out",
    ] {
        has(&t.denied(cmd), "is outside", cmd);
    }
}

#[test]
fn outside_ok() {
    let t = Case::new();
    t.config("outside_ok = [\"/var/tmp\"]\n");
    assert!(t.decide("echo x > /var/tmp/a").is_none());
    assert!(t.decide("echo x > /tmp/a").is_some());
}

// ---------- test_epic GuardTest (through the hook there; here in-process) ----------

#[test]
fn epic_flow_commit_and_push_on_main() {
    let t = Case::new();
    t.write(&format!("{}/.devkit.toml", t.root), "flow = \"epic\"\n");
    assert_eq!(
        t.denied("git commit -m 'x'"),
        "Don't commit on main in repo: it moves only by pull request. Work goes on an epic's branch: `kit epic start \
         KEY` (an existing epic) or `kit epic start --new \"Summary\"`; then hand the work to a subagent in \
         its own workspace (Agent tool, isolation: \"worktree\"; it lands on the epic with `kit merge`)."
    );
    for cmd in ["git push origin main", "git push origin HEAD:refs/heads/main", "git push"] {
        has(&t.denied(cmd), "moves only by pull request", cmd);
    }
    assert!(t.decide("git push origin other").is_none());
    t.git(&t.root, &["branch", "QF-1"]);
    t.git(&t.root, &["config", "devkit.mainPinned", "QF-1"]);
    let wt = format!("{}/.worktrees/QF-1", t.root);
    t.git(&t.root, &["worktree", "add", "-q", &wt, "QF-1"]);
    assert!(t.decide_at("git commit -m 'no key'", Some(&wt), None).is_none(), "no tracker, no key");
    t.write(&format!("{}/.config/devkit/epics.toml", t.home), "[jira]\nsite = \"http://127.0.0.1:1\"\n");
    has(&t.denied_at("git commit -m 'no key'", Some(&wt), None), "Jira child issue", "no key");
    has(&t.denied_at("git commit -m 'QF-1: own key'", Some(&wt), None), "Jira child issue", "epic key");
    assert!(t.decide_at("git commit -m 'QF-100: keyed'", Some(&wt), None).is_none());
    has(&t.denied("git switch QF-1"), "stays on main", "switch");
}

// ---------- `--explain`, `--rules` ----------

fn explained(t: &Case, cmd: &str, cwd: &str) -> Value {
    let ctx = Ctx { ps_out: Some(String::new()), free: Some(500.0), no_reap: true };
    explain::explain(&t.input("Bash", Some(cmd), Some(cwd), Some("a1")), &ctx).unwrap()
}

fn field(v: &Value, key: &str) -> Option<String> {
    v.get(key).unwrap().and_then(Value::as_str).map(String::from)
}

#[test]
fn a_git_write_whose_message_closes_on_a_later_line_is_denied() {
    let (t, ws, old) = jj_case();
    let heredoc = "git add -A && git commit -m \"$(cat <<'EOF'\nfix: it's done\n\ngit push\nEOF\n)\"";
    has(&t.denied_at(heredoc, Some(&ws), Some("a1")), "nothing to stage", "the add, first");
    let alone = "cd /; cd - ; git commit -m \"$(cat <<'EOF'\nfix: x\nEOF\n)\"";
    assert_eq!(t.denied_at(alone, Some(&ws), Some("a1")), "", "a commit somewhere else");
    let lines = "git commit -m \"one\n\ntwo\" && echo ok\necho after";
    has(&t.denied_at(lines, Some(&ws), Some("a1")), "Instead of `git commit`: describe", "a message of lines");
    has(&t.denied_at("git commit -m \"$(cat <<'EOF'\nfix: x\nEOF\n)\"", Some(&ws), Some("a1")), "git commit", "a heredoc message");
    assert_eq!(t.denied_at(lines, Some(&old), Some("a1")), "", "a git worktree");
    // Text about git is no git.
    for ok in ["cat <<'E'\ngit commit -m \"x\nE", "git log --format=\"%h\n%s\"", "jj describe -m \"git\ncommit\""] {
        assert_eq!(t.denied_at(ok, Some(&ws), Some("a1")), "", "{ok}");
    }
}

#[test]
fn explain_says_what_the_hook_says() {
    let (t, ws, _) = jj_case();
    for cmd in [
        "git status", "git commit -m x", "git push", "jj describe", "jj git push", "jj st", "git branch -a", "ls",
        "git commit -m \"a\nb\"", "git -C /nowhere commit -m x", "echo 'git commit'", "echo x > /etc/x && git log",
    ] {
        let v = explained(&t, cmd, &ws);
        let hook = t.denied_at(cmd, Some(&ws), Some("a1"));
        assert_eq!(field(&v, "verdict").unwrap(), if hook.is_empty() { "allow" } else { "deny" }, "{cmd}");
        assert_eq!(field(&v, "reason").unwrap_or_default(), hook, "{cmd}");
    }
}

#[test]
fn explain_names_the_command_and_what_to_run() {
    let (t, ws, _) = jj_case();
    let v = explained(&t, "ls && FOO=1 git commit -am 'fix: it works'", &ws);
    assert_eq!(field(&v, "sub").as_deref(), Some("git commit"));
    assert_eq!(field(&v, "segment").as_deref(), Some("git commit -am 'fix: it works'"));
    assert!(field(&v, "advice").unwrap().starts_with("describe your change"));
    let jj = |cmd: &str| field(&explained(&t, cmd, &ws), "jj");
    for (cmd, want) in [
        ("git commit -am 'fix: it works'", "jj commit -m 'fix: it works'"),
        ("git commit -m one -m two", "jj commit -m 'one\n\ntwo'"),
        ("git commit -m x -- a.txt 'b c'", "jj commit -m x a.txt 'b c'"),
        ("git commit -m 'costs $5'", "jj commit -m 'costs $5'"),
        ("git push", "kit push"),
        ("git push -u origin main", "kit push"),
        ("jj git push", "kit push"),
        ("git pull --rebase", "jj git fetch && jj rebase -b @ -o 'trunk()'"),
        ("git stash", "jj new"),
        ("git checkout main", "jj new main"),
        ("git checkout -- f.txt", "jj restore f.txt"),
        ("git restore a b", "jj restore a b"),
        ("git branch x", "jj bookmark create x -r @"),
        ("git cherry-pick abc", "jj duplicate abc -B @"),
        ("git revert abc", "jj revert -r abc -B @"),
    ] {
        assert_eq!(jj(cmd).as_deref(), Some(want), "{cmd}");
    }
    // Not enough said, more than one way, or not the same thing: the advice stands alone.
    for cmd in [
        "git commit", "git commit --amend -m x", "git commit -m \"$MSG\"", "git commit -F msg", "git add .", "git reset --hard",
        "git push --force", "git push origin feature", "git push --tags", "git checkout -b x", "git switch -c x", "git stash pop",
        "git restore --staged a", "git restore '*.rs'", "git branch -D x", "git branch main", "git revert a b", "git commit -m \"a\nb\"",
        "cd sub && git commit -m x", "jj describe",
    ] {
        std::fs::create_dir_all(format!("{ws}/sub")).unwrap();
        let v = explained(&t, cmd, &ws);
        assert_eq!(field(&v, "verdict").as_deref(), Some("deny"), "{cmd}");
        assert_eq!(field(&v, "jj"), None, "{cmd}");
    }
    // The main checkout stays on main, so `jj new feature` is no way out there.
    assert_eq!(field(&explained(&t, "git checkout feature", &t.root), "jj"), None);
    assert_eq!(field(&explained(&t, "git commit -m x", &t.root), "jj").as_deref(), Some("jj commit -m x"));
}

#[test]
fn every_rule_listed_is_one_the_guard_keeps() {
    let (t, ws, _) = jj_case();
    let v = explain::rules();
    let Some(Value::Arr(rules)) = v.get("rules").unwrap() else { panic!("rules") };
    assert!(rules.len() > 20);
    for r in rules {
        let sub = field(r, "sub").unwrap();
        let got = t.denied_at(&format!("git {sub} x"), Some(&ws), Some("a1"));
        has(&got, &format!("Instead of `git {sub}`: "), &sub);
    }
    let Some(Value::Arr(reads)) = v.get("reads").unwrap() else { panic!("reads") };
    for r in reads {
        assert_eq!(t.denied_at(&format!("git {}", r.as_str().unwrap()), Some(&ws), Some("a1")), "");
    }
}
