//! hut-core agents (plan Phase 6, T6.4): the agent dir, spawn, the
//! listing, stop and forget, the fleet's dir snapshot, and the new-agent
//! dialog's launch, all against a temp `$HOME` with stub `claude` and `th`
//! binaries on the host's PATH.
//!
//! The expectations are the app's agents.rs / new_agent.rs / fleet.rs
//! (their unit tests, ported) and the conformance suite's
//! `new_agent_launch_*` cases, which the peer characterization ran with the
//! real `th agent run` and a stub `claude`. Here `th` is the sshd
//! fixture's stub (docker/sshd-test/stub-th.sh): it prints exactly what the
//! real one prints, and logs its argv.
//!
//! Every spawned agent is killed before its test ends.

mod support;

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use hut_core::agents::{self, DirSnapshot, Host, LaunchReport, LaunchRequest, SpawnParams};
use hut_core::CoreError;
use serde_json::{json, Value};

use support::{alive, eventually, repo_root, script, TempDir};

/// A temp home with a `bin/` holding the stubs, and the Host for it.
struct Fx {
    tmp: TempDir,
    host: Host,
}

impl Fx {
    fn new(tag: &str) -> Fx {
        let tmp = TempDir::new(&format!("agents-{tag}"));
        let bin = tmp.join("bin");
        // A claude stand-in that records how it was started (argv, cwd, the
        // env the spawn promises) and then blocks on the FIFO, like the CLI.
        script(
            &bin.join("claude"),
            "#!/bin/sh\n\
             printf '%s\\n' \"$@\" > \"$AGDIR/argv\"\n\
             pwd -P > \"$AGDIR/cwd\"\n\
             printf '%s\\n' \"todo=$CLAUDE_CODE_ENABLE_TODO_TOOLS\" \"extra=${HUT_EXTRA:-}\" > \"$AGDIR/env\"\n\
             exec /bin/cat\n",
        );
        std::fs::copy(repo_root().join("docker/sshd-test/stub-th.sh"), bin.join("th")).unwrap();
        script(&bin.join("th"), &std::fs::read_to_string(bin.join("th")).unwrap());
        let host = Host { home: tmp.path().to_path_buf(), path: format!("{}:/usr/bin:/bin", bin.display()) };
        Fx { tmp, host }
    }

    fn home(&self) -> &Path {
        self.tmp.path()
    }

    fn dir(&self, id: &str) -> PathBuf {
        self.home().join(".term-hut/agents").join(id)
    }

    fn params(&self, id: &str) -> SpawnParams {
        SpawnParams { agent_id: id.into(), cwd: "/".into(), ..Default::default() }
    }

    /// A hand-made agent dir: meta patches, a pid, an out.ndjson.
    fn fake_agent(&self, id: &str, meta: &[Value], pid: u32, out_mtime: u64) -> PathBuf {
        let d = self.dir(id);
        std::fs::create_dir_all(&d).unwrap();
        let lines: String = meta.iter().map(|m| format!("{m}\n")).collect();
        std::fs::write(d.join("meta.jsonl"), lines).unwrap();
        std::fs::write(d.join("pid"), format!("{pid}\n")).unwrap();
        std::fs::write(d.join("out.ndjson"), "{}\n").unwrap();
        set_mtime(&d.join("out.ndjson"), out_mtime);
        d
    }

    /// The stub th's log: one block per call.
    fn th_log(&self) -> String {
        std::fs::read_to_string(self.home().join(".term-hut/stub-th.log")).unwrap_or_default()
    }
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs()
}

fn set_mtime(path: &Path, secs: u64) {
    let c = std::ffi::CString::new(path.to_string_lossy().as_bytes()).unwrap();
    let tv = libc::timeval { tv_sec: secs as libc::time_t, tv_usec: 0 };
    assert_eq!(unsafe { libc::utimes(c.as_ptr(), [tv, tv].as_ptr()) }, 0);
}

fn kill(pid: u32) {
    unsafe { libc::kill(pid as i32, libc::SIGKILL) };
}

fn row<'a>(rows: &'a [Value], id: &str) -> &'a Value {
    rows.iter().find(|r| r["id"] == id).unwrap_or_else(|| panic!("no {id} in {rows:?}"))
}

/// `ps -o lstart=` for `pid`, as the liveness snippet records it.
fn lstart(pid: u32) -> String {
    let out = std::process::Command::new("/bin/sh")
        .args(["-c", &format!("LC_ALL=C TZ=UTC0 ps -o lstart= -p {pid} | sed 's/^ *//;s/ *$//'")])
        .output()
        .unwrap();
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

// --- ids and params -----------------------------------------------------------

/// Minted ids: `ag_` + base36, safe as a directory name, never repeating.
#[test]
fn minted_ids_are_agent_ids() {
    let a = agents::mint_agent_id();
    let b = agents::mint_agent_id();
    assert_ne!(a, b);
    for id in [&a, &b] {
        assert!(id.starts_with("ag_") && id.len() > 9 && id.len() <= 64, "{id}");
        assert!(id[3..].chars().all(|c| c.is_ascii_digit() || c.is_ascii_lowercase()), "{id}");
    }
}

/// Default params: a user spawn of the claude runtime, nothing else set.
#[test]
fn default_params_are_a_user_spawn() {
    let p = SpawnParams::default();
    assert_eq!(p.started_by, "user");
    assert_eq!(p.runtime, "claude");
    assert!(p.agent_id.is_empty() && p.claude_bin.is_empty() && p.env.is_empty() && !p.fork);
}

// --- spawn --------------------------------------------------------------------

/// A spawn builds the whole dir (FIFO `in`, out.ndjson, err.log, meta,
/// pid, fp), starts `claude` from the host's PATH detached in `cwd` with
/// the pinned argv and env, and returns the recorded pid. The agent
/// outlives the call.
#[test]
fn spawn_builds_the_dir_and_a_detached_agent() {
    let fx = Fx::new("spawn");
    let mut p = fx.params("ag_spawn1");
    p.label = Some("nightly triage".into());
    p.permission_mode = Some("acceptEdits".into());
    p.model = Some("opus".into());
    p.effort = Some("high".into());
    p.env = vec![("HUT_EXTRA".into(), "it's here".into())];
    p.cwd = fx.home().to_string_lossy().into_owned();
    let pid = agents::spawn(&fx.host, &p).unwrap();
    let d = fx.dir("ag_spawn1");

    use std::os::unix::fs::FileTypeExt;
    assert!(std::fs::metadata(d.join("in")).unwrap().file_type().is_fifo(), "in must be a FIFO");
    assert!(d.join("out.ndjson").exists() && d.join("err.log").exists());
    assert_eq!(std::fs::read_to_string(d.join("pid")).unwrap().trim(), pid.to_string());
    assert!(!std::fs::read_to_string(d.join("fp")).unwrap().trim().is_empty(), "no fingerprint");
    assert!(alive(pid), "the agent must outlive the spawn call");

    assert!(eventually(Duration::from_secs(5), || d.join("env").exists()), "claude never started");
    std::thread::sleep(Duration::from_millis(100));
    let argv = std::fs::read_to_string(d.join("argv")).unwrap();
    assert_eq!(
        argv.lines().collect::<Vec<_>>(),
        [
            "-p", "--input-format", "stream-json", "--output-format", "stream-json",
            "--include-partial-messages", "--verbose", "--forward-subagent-text",
            "--replay-user-messages", "--permission-mode", "acceptEdits", "--model", "opus",
            "--effort", "high", "--permission-prompt-tool", "stdio",
        ]
    );
    assert_eq!(std::fs::read_to_string(d.join("cwd")).unwrap().trim(), fx.home().to_string_lossy());
    assert_eq!(std::fs::read_to_string(d.join("env")).unwrap(), "todo=1\nextra=it's here\n");

    let meta: Value =
        serde_json::from_str(std::fs::read_to_string(d.join("meta.jsonl")).unwrap().lines().next().unwrap())
            .unwrap();
    assert_eq!(meta["agent_id"], "ag_spawn1");
    assert_eq!(meta["label"], "nightly triage");
    assert_eq!(meta["permission_mode"], "acceptEdits");
    assert_eq!(meta["model"], "opus");
    assert_eq!(meta["started_by"], "user");
    assert_eq!(meta["runtime"], "claude");
    assert!(meta["started_at"].as_u64().unwrap() > 0);
    kill(pid);
}

/// Resume and fork, and a cross-session policy, reach the argv.
#[test]
fn spawn_carries_resume_fork_and_the_inbound_policy() {
    let fx = Fx::new("resume");
    let mut p = fx.params("ag_resume1");
    p.resume = Some("sess-1".into());
    p.fork = true;
    p.cross_session_inbound = Some("hold".into());
    let pid = agents::spawn(&fx.host, &p).unwrap();
    let d = fx.dir("ag_resume1");
    assert!(eventually(Duration::from_secs(5), || d.join("env").exists()), "claude never started");
    let argv = std::fs::read_to_string(d.join("argv")).unwrap();
    let argv: Vec<&str> = argv.lines().collect();
    let pair = |k: &str, v: &str| argv.windows(2).any(|w| w[0] == k && w[1] == v);
    assert!(pair("--resume", "sess-1"), "{argv:?}");
    assert!(argv.contains(&"--fork-session"), "{argv:?}");
    assert!(pair("--settings", r#"{"crossSessionInbound":"hold"}"#), "{argv:?}");
    kill(pid);
}

/// An explicit `claude_bin` is used instead of PATH.
#[test]
fn spawn_uses_an_explicit_claude_bin() {
    let fx = Fx::new("bin");
    let alt = fx.tmp.join("alt/claude-alt");
    script(&alt, "#!/bin/sh\necho alt > \"$AGDIR/which\"\nexec /bin/cat\n");
    let mut p = fx.params("ag_bin1");
    p.claude_bin = alt.to_string_lossy().into_owned();
    let pid = agents::spawn(&fx.host, &p).unwrap();
    assert!(eventually(Duration::from_secs(5), || fx.dir("ag_bin1").join("which").exists()));
    assert!(!fx.dir("ag_bin1").join("argv").exists(), "PATH's claude ran instead");
    kill(pid);
}

/// Bad ids and bad policies are refused before any script runs: nothing
/// is created under the home.
#[test]
fn spawn_validates_before_anything_runs() {
    let fx = Fx::new("validate");
    let e = agents::spawn(&fx.host, &fx.params("no-prefix")).unwrap_err();
    assert_eq!(e.to_string(), "bad agent id: no-prefix");
    let e = agents::spawn(&fx.host, &fx.params("ag_../../x")).unwrap_err();
    assert_eq!(e.to_string(), "bad agent id: ag_../../x");
    let mut p = fx.params("ag_ok1");
    p.cross_session_inbound = Some("maybe".into());
    let e = agents::spawn(&fx.host, &p).unwrap_err();
    assert_eq!(e.to_string(), "bad crossSessionInbound value: maybe");
    assert!(!fx.home().join(".term-hut/agents").exists(), "a refused spawn touched the disk");
}

/// Env names become shell structure (`export NAME=…`), so anything that is
/// not a plain variable name is refused before any script runs.
#[test]
fn spawn_refuses_env_names_that_are_not_names() {
    let fx = Fx::new("envname");
    for bad in ["X=1;touch \"$HOME/pwned\";Y", "1ABC", "", "A-B", "A B"] {
        let mut p = fx.params("ag_env1");
        p.env = vec![("HUT_EXTRA".into(), "fine".into()), (bad.into(), "v".into())];
        let e = agents::spawn(&fx.host, &p).unwrap_err();
        assert_eq!(e.to_string(), format!("bad env name: {bad}"));
    }
    assert!(!fx.home().join("pwned").exists(), "an env name ran as shell");
    assert!(!fx.home().join(".term-hut/agents").exists(), "a refused spawn touched the disk");
}

/// No claude on the host's PATH: the script's own error, not a generic one.
#[test]
fn spawn_without_claude_says_so() {
    let fx = Fx::new("noclaude");
    let host = Host { home: fx.host.home.clone(), path: "/usr/bin:/bin".into() };
    let e = agents::spawn(&host, &fx.params("ag_noclaude1")).unwrap_err();
    assert_eq!(e.to_string(), "claude CLI not found on PATH");
}

// --- list, stop, forget --------------------------------------------------------

/// A home with no agents dir lists nothing.
#[test]
fn an_empty_home_lists_nothing() {
    let fx = Fx::new("empty");
    assert_eq!(agents::list(&fx.host).unwrap(), Vec::<Value>::new());
}

/// A spawned agent lists as live with its pid, size, stream mtime, and
/// meta merged last-wins, including the host patch the spawn script
/// appends. Stop kills it and keeps the dir; forget removes the dir.
#[test]
fn spawn_list_stop_forget() {
    let fx = Fx::new("lifecycle");
    let mut p = fx.params("ag_life1");
    p.label = Some("first".into());
    p.started_by = "cron".into();
    let pid = agents::spawn(&fx.host, &p).unwrap();
    // A later patch wins over the spawn-time line.
    use std::io::Write;
    std::fs::OpenOptions::new()
        .append(true)
        .open(fx.dir("ag_life1").join("meta.jsonl"))
        .unwrap()
        .write_all(b"{\"label\":\"renamed\"}\n")
        .unwrap();

    let rows = agents::list(&fx.host).unwrap();
    let r = row(&rows, "ag_life1");
    assert_eq!(r["live"], true, "{r}");
    assert_eq!(r["pid"], pid);
    assert_eq!(r["bytes"], 0);
    assert!(r["mtime"].as_u64().unwrap() > 0);
    assert_eq!(r["meta"]["label"], "renamed");
    assert_eq!(r["meta"]["started_by"], "cron");
    assert_eq!(r["meta"]["agent_id"], "ag_life1");
    let host = r["meta"]["host"].as_str().unwrap_or_default();
    assert!(!host.is_empty() && host.chars().all(|c| c.is_ascii_alphanumeric() || ".-_".contains(c)), "{r}");
    let mut keys: Vec<&String> = r.as_object().unwrap().keys().collect();
    keys.sort();
    assert_eq!(keys, ["bytes", "id", "live", "meta", "mtime", "pid"]);

    agents::stop(&fx.host, &["ag_life1".to_string()]).unwrap();
    assert!(eventually(Duration::from_secs(5), || !alive(pid)), "stop left the agent running");
    let rows = agents::list(&fx.host).unwrap();
    assert_eq!(row(&rows, "ag_life1")["live"], false);
    assert!(fx.dir("ag_life1").join("out.ndjson").exists(), "stop removed the dir");

    agents::forget(&fx.host, &["ag_life1".to_string()]).unwrap();
    assert!(!fx.dir("ag_life1").exists(), "forget kept the dir");
    assert_eq!(agents::list(&fx.host).unwrap(), Vec::<Value>::new());
}

/// Forget kills a live agent too.
#[test]
fn forget_kills_a_live_agent() {
    let fx = Fx::new("forget-live");
    let pid = agents::spawn(&fx.host, &fx.params("ag_fl1")).unwrap();
    agents::forget(&fx.host, &["ag_fl1".to_string()]).unwrap();
    assert!(eventually(Duration::from_secs(5), || !alive(pid)), "forget left the agent running");
    assert!(!fx.dir("ag_fl1").exists());
}

/// A bulk stop or forget checks every id before touching any agent.
#[test]
fn bulk_ops_check_every_id_first() {
    let fx = Fx::new("bulk");
    fx.fake_agent("ag_keep1", &[json!({ "label": "k" })], 0, now());
    let ids = ["ag_keep1".to_string(), "../../etc".to_string()];
    let e = agents::forget(&fx.host, &ids).unwrap_err();
    assert_eq!(e.to_string(), "bad agent id: ../../etc");
    let e = agents::stop(&fx.host, &ids).unwrap_err();
    assert_eq!(e.to_string(), "bad agent id: ../../etc");
    assert!(fx.dir("ag_keep1").exists(), "a refused bulk forget removed a valid agent");
    agents::stop(&fx.host, &[]).unwrap();
    agents::forget(&fx.host, &[]).unwrap();
}

/// The listing is newest stream first; dirs without meta.jsonl aren't
/// agents; dead agents idle for over 14 days are pruned, dir and all.
#[test]
fn list_orders_skips_and_prunes() {
    let fx = Fx::new("order");
    let n = now();
    fx.fake_agent("ag_old1", &[json!({ "label": "old" })], 0, n - 7200);
    fx.fake_agent("ag_new1", &[json!({ "label": "new" })], 0, n - 60);
    fx.fake_agent("ag_mid1", &[json!({ "label": "mid" })], 0, n - 3600);
    fx.fake_agent("ag_stale1", &[json!({ "label": "stale" })], 0, n - 15 * 24 * 3600);
    std::fs::create_dir_all(fx.dir("ag_nometa1")).unwrap();

    let rows = agents::list(&fx.host).unwrap();
    let ids: Vec<&str> = rows.iter().map(|r| r["id"].as_str().unwrap()).collect();
    assert_eq!(ids, ["ag_new1", "ag_mid1", "ag_old1"]);
    assert!(rows.iter().all(|r| r["live"] == false && r["pid"] == 0));
    assert_eq!(row(&rows, "ag_old1")["mtime"], n - 7200);
    assert!(!fx.dir("ag_stale1").exists(), "a 15-day-dead agent wasn't pruned");
    assert!(fx.dir("ag_nometa1").exists(), "a dir that isn't an agent was touched");
}

/// A recycled pid is not a live agent: the recorded start-time fingerprint
/// must match. A missing fingerprint on a live pid is adopted once.
#[test]
fn liveness_follows_the_fingerprint() {
    let fx = Fx::new("fp");
    let mut other = std::process::Command::new("/bin/sleep").arg("30").spawn().unwrap();
    let pid = other.id();
    let n = now();

    let d = fx.fake_agent("ag_recycled1", &[json!({})], pid, n);
    std::fs::write(d.join("fp"), "Thu Jan  1 00:00:00 1970").unwrap();
    let d2 = fx.fake_agent("ag_match1", &[json!({})], pid, n);
    std::fs::write(d2.join("fp"), lstart(pid)).unwrap();
    let d3 = fx.fake_agent("ag_adopt1", &[json!({})], pid, n);

    let rows = agents::list(&fx.host).unwrap();
    assert_eq!(row(&rows, "ag_recycled1")["live"], false, "a recycled pid read as live");
    assert_eq!(row(&rows, "ag_match1")["live"], true);
    assert_eq!(row(&rows, "ag_adopt1")["live"], true);
    assert_eq!(std::fs::read_to_string(d3.join("fp")).unwrap().trim(), lstart(pid), "not backfilled");

    other.kill().unwrap();
    other.wait().unwrap();
    let rows = agents::list(&fx.host).unwrap();
    assert!(rows.iter().all(|r| r["live"] == false), "{rows:?}");
}

// --- snapshot -----------------------------------------------------------------

/// The fleet's derivation inputs: the last 64 KiB of out.ndjson, the last
/// 8 KiB of err.log, the heartbeat and exit code when recorded.
#[test]
fn snapshot_reads_the_tails() {
    let fx = Fx::new("snap");
    let d = fx.fake_agent("ag_snap1", &[json!({})], 0, now());
    // 5000 lines of 15 bytes: bigger than the 64 KiB cap, so it's exercised.
    let out: String = (0..5000).map(|i| format!("{{\"n\":{i:08}}}\n")).collect();
    assert!(out.len() > 64 * 1024, "the fixture must exceed the cap");
    std::fs::write(d.join("out.ndjson"), &out).unwrap();
    let err: String = (0..1000).map(|i| format!("err {i:05}\n")).collect();
    assert!(err.len() > 8 * 1024, "the fixture must exceed the cap");
    std::fs::write(d.join("err.log"), &err).unwrap();
    std::fs::write(d.join("heartbeat"), "1700000000\n").unwrap();
    std::fs::write(d.join("exit_code"), "3\n").unwrap();

    let s = agents::snapshot(&fx.host, "ag_snap1").unwrap();
    assert_eq!(s.out_tail, out[out.len() - 64 * 1024..]);
    assert_eq!(s.err_tail, err[err.len() - 8 * 1024..]);
    assert_eq!((s.heartbeat, s.exit_code), (Some(1_700_000_000), Some(3)));
}

/// Small files come back whole; missing ones are empty; no dir is None.
#[test]
fn snapshot_of_a_fresh_or_missing_dir() {
    let fx = Fx::new("snap-fresh");
    let d = fx.fake_agent("ag_fresh1", &[json!({})], 0, now());
    std::fs::write(d.join("out.ndjson"), "{\"a\":1}\n").unwrap();
    assert_eq!(
        agents::snapshot(&fx.host, "ag_fresh1"),
        Some(DirSnapshot { out_tail: "{\"a\":1}\n".into(), ..Default::default() })
    );
    assert_eq!(agents::snapshot(&fx.host, "ag_none1"), None);
    assert_eq!(agents::snapshot(&fx.host, "../agents"), None);
}

// --- new_agent_launch -----------------------------------------------------------

const PROMPT: &str = "check the $HOME `tree` and don't \"stop\"\nsecond line";

/// The dialog's printed line, as ui/src/newAgent.js assembles it.
fn agent_command(cwd: &str, prompt_path: &str) -> String {
    format!(
        "th agent run --cwd {cwd} --label \"conformance run\" --permission-mode default \
         --effort low --prompt-file {prompt_path}"
    )
}

fn launch(command: &str, prompt: &str, prompt_path: &str, write_only: bool) -> LaunchRequest {
    LaunchRequest {
        command: command.into(),
        prompt: prompt.into(),
        prompt_path: prompt_path.into(),
        write_only,
    }
}

/// The request deserializes from the dispatch frame's camelCase args.
#[test]
fn launch_requests_read_the_wire_shape() {
    let r: LaunchRequest = serde_json::from_value(json!({
        "command": "th agent run", "prompt": "p", "promptPath": "~/.term-hut/prompts/x.md",
    }))
    .unwrap();
    assert_eq!((r.prompt_path.as_str(), r.write_only), ("~/.term-hut/prompts/x.md", false));
    let v = serde_json::to_value(LaunchReport { agent_id: Some("ag_1".into()), pid: Some(7), report: vec![] })
        .unwrap();
    assert_eq!(v, json!({ "agentId": "ag_1", "pid": 7, "report": [] }));
}

/// Write-only stages the prompt file and runs nothing.
#[test]
fn launch_write_only_stages_the_prompt() {
    let fx = Fx::new("launch-wo");
    let pp = "~/.term-hut/prompts/write-only.md";
    let r = agents::new_agent_launch(&fx.host, &launch(&agent_command("~", pp), PROMPT, pp, true)).unwrap();
    assert_eq!(r, LaunchReport { agent_id: None, pid: None, report: vec![format!("prompt written to {pp}")] });
    assert_eq!(
        std::fs::read_to_string(fx.home().join(".term-hut/prompts/write-only.md")).unwrap(),
        PROMPT
    );
    assert_eq!(fx.th_log(), "", "a write-only launch ran th");
}

/// Anything that isn't the dialog's own line, a prompt path outside the
/// prompts dir, or an empty prompt is refused before anything is written
/// or run.
#[test]
fn launch_refusals() {
    let fx = Fx::new("launch-refused");
    let pp = "~/.term-hut/prompts/refused.md";
    let good = agent_command("~", pp);
    for (command, path, prompt, why) in [
        ("th web stop".to_string(), pp, PROMPT, "not a `th agent run` command".to_string()),
        (format!("{good}; rm -rf ~"), pp, PROMPT, "refusing shell metacharacter ';' in command".to_string()),
        (
            "th agent run --cwd ~ --label \"$(id)\" --prompt-file ~/.term-hut/prompts/refused.md".to_string(),
            pp,
            PROMPT,
            "unescaped shell expansion in command".to_string(),
        ),
        (
            good.clone(),
            "~/elsewhere/x.md",
            PROMPT,
            "prompt path must be ~/.term-hut/prompts/<slug>.md, got ~/elsewhere/x.md".to_string(),
        ),
        (
            good.clone(),
            "~/.term-hut/prompts/UPPER.md",
            PROMPT,
            "prompt file name must be a [a-z0-9-] slug, got \"UPPER\"".to_string(),
        ),
        (good.clone(), pp, "  \n", "the prompt is empty — the agent would sit idle forever".to_string()),
    ] {
        let e = agents::new_agent_launch(&fx.host, &launch(&command, prompt, path, false)).unwrap_err();
        assert_eq!(e.to_string(), why, "{command}");
        assert!(matches!(e, CoreError::Refused(_)), "{command}: {e:?}");
    }
    assert!(!fx.home().join(".term-hut/prompts").exists(), "a refused launch wrote its prompt");
    assert_eq!(fx.th_log(), "", "a refused launch ran th");
}

/// When `th agent run` fails, its own error line is the reply. The prompt
/// file is written first, so it is there anyway.
#[test]
fn launch_reports_the_clis_error() {
    let fx = Fx::new("launch-cwd");
    let pp = "~/.term-hut/prompts/missing-cwd.md";
    let e = agents::new_agent_launch(&fx.host, &launch(&agent_command("~/no-such-dir", pp), PROMPT, pp, false))
        .unwrap_err();
    assert_eq!(
        e.to_string(),
        format!("hut: --cwd {}/no-such-dir: No such file or directory (os error 2)", fx.home().display())
    );
    assert_eq!(
        std::fs::read_to_string(fx.home().join(".term-hut/prompts/missing-cwd.md")).unwrap(),
        PROMPT
    );
}

/// A launch that spawns: the agent id and pid parsed from the CLI's report,
/// the report lines verbatim, and the printed line run verbatim (`~`
/// expanded on the host, the quoted label one argument, TERM set so the CLI
/// doesn't read the launch as cron's).
#[test]
fn launch_runs_the_printed_line() {
    let fx = Fx::new("launch-spawn");
    let pp = "~/.term-hut/prompts/spawned.md";
    let r = agents::new_agent_launch(&fx.host, &launch(&agent_command("~", pp), PROMPT, pp, false)).unwrap();
    let id = r.agent_id.clone().expect("agent id");
    let pid = r.pid.expect("pid");
    assert!(id.starts_with("stubagent") && pid > 0, "{r:?}");
    assert_eq!(
        r.report,
        [
            format!("{id} · spawned · pid {pid} · ~/.term-hut/agents/{id}/"),
            "✓ detached — attach from any device with ⌘⇧A".to_string(),
        ]
    );
    let home = fx.home().display().to_string();
    let prompt_file = format!("{home}/.term-hut/prompts/spawned.md");
    let log = fx.th_log();
    let call: Vec<&str> = log.lines().collect();
    assert_eq!(
        call[..call.len() - 1],
        [
            "--- call", "agent", "run", "--cwd", home.as_str(), "--label", "conformance run",
            "--permission-mode", "default", "--effort", "low", "--prompt-file",
            prompt_file.as_str(),
        ],
        "{log}"
    );
    let term = call.last().unwrap().strip_prefix("--- TERM=").expect("TERM line");
    assert!(!term.is_empty(), "TERM unset: the CLI would say \"started by cron\"");
    assert_eq!(
        std::fs::read_to_string(fx.home().join(".term-hut/prompts/spawned.md")).unwrap(),
        PROMPT
    );
}

/// Output without a spawn line is a failure: stderr when there is some,
/// "agent failed to start" otherwise.
#[test]
fn launch_without_a_spawn_line_fails() {
    let fx = Fx::new("launch-silent");
    let bin = fx.tmp.join("bin");
    script(&bin.join("th"), "#!/bin/sh\necho 'nothing to see'\n");
    let pp = "~/.term-hut/prompts/silent.md";
    let e = agents::new_agent_launch(&fx.host, &launch(&agent_command("~", pp), PROMPT, pp, false))
        .unwrap_err();
    assert_eq!(e.to_string(), "agent failed to start");
    script(&bin.join("th"), "#!/bin/sh\necho 'hut: it broke' >&2\nexit 1\n");
    let e = agents::new_agent_launch(&fx.host, &launch(&agent_command("~", pp), PROMPT, pp, false))
        .unwrap_err();
    assert_eq!(e.to_string(), "hut: it broke");
}
