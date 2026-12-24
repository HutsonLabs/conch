//! `kit install` / `kit uninstall` end to end, through the binary, in a throwaway HOME (git's
//! global config, XDG, cargo and jj config all inside it; no scheduler unless a fake launchctl is
//! on PATH). kit/tests/test_install.py runs the same commands from Python; the launchd domain
//! fallbacks (a fake launchctl) are only here.

use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use serde_json::Value;

const INSTEADOF: &str = "url.ssh://git@repos.hutson.cloud:2222/.insteadOf";
const OLD_INSTEADOF: &str = "url.ssh://git@spaces.hutson.cloud:2222/.insteadOf";

struct Home {
    dir: PathBuf,
    home: PathBuf,
    path: String,
}

impl Home {
    fn new(name: &str) -> Home {
        let dir = std::env::temp_dir().join(format!("kit-install-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let home = dir.join("home");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(home.join(".gitconfig"), "[user]\n\tname = kit test\n\temail = kit@test.invalid\n").unwrap();
        let path = std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".into());
        Home { dir: std::fs::canonicalize(&dir).unwrap(), home: std::fs::canonicalize(&home).unwrap(), path }
    }

    fn cmd(&self, program: impl AsRef<std::ffi::OsStr>) -> Command {
        let mut c = Command::new(program);
        let h = &self.home;
        c.env_clear()
            .env("PATH", &self.path)
            .env("HOME", h)
            .env("GIT_CONFIG_GLOBAL", h.join(".gitconfig"))
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("KIT_NO_NOTIFY", "1")
            .env("KIT_NO_SCHEDULE", "1")
            .env("XDG_CONFIG_HOME", h.join(".config"))
            .env("CARGO_HOME", h.join(".cargo"))
            .env("JJ_CONFIG", h.join(".config/jj/config.toml"))
            .env("KIT_JJ", "")
            .env("TMPDIR", &self.dir)
            .current_dir(&self.dir);
        c
    }

    fn kit(&self, args: &[&str]) -> Output {
        self.cmd(env!("CARGO_BIN_EXE_kit")).args(args).output().unwrap()
    }

    fn kit_ok(&self, args: &[&str]) -> String {
        let o = self.kit(args);
        assert!(o.status.success(), "kit {args:?}: {}{}", String::from_utf8_lossy(&o.stdout), String::from_utf8_lossy(&o.stderr));
        String::from_utf8_lossy(&o.stdout).into_owned()
    }

    fn settings(&self) -> Value {
        serde_json::from_str(&std::fs::read_to_string(self.home.join(".claude/settings.json")).unwrap()).unwrap()
    }

    fn record(&self) -> Option<Value> {
        std::fs::read_to_string(self.home.join(".config/devkit/installed.json")).ok().map(|t| serde_json::from_str(&t).unwrap())
    }

    fn gcfg(&self, key: &str) -> Option<String> {
        let o = self.cmd("git").args(["config", "--global", "--get", key]).output().unwrap();
        o.status.success().then(|| String::from_utf8_lossy(&o.stdout).trim().to_string())
    }

    fn set_gcfg(&self, key: &str, value: &str) {
        assert!(self.cmd("git").args(["config", "--global", key, value]).status().unwrap().success());
    }

    fn hook_commands(&self) -> Vec<String> {
        let s = self.settings();
        let mut out = Vec::new();
        for entries in s["hooks"].as_object().into_iter().flat_map(|o| o.values()) {
            for e in entries.as_array().unwrap() {
                for h in e["hooks"].as_array().unwrap() {
                    out.push(h["command"].as_str().unwrap().to_string());
                }
            }
        }
        out
    }

    fn bin(&self) -> PathBuf {
        self.home.join(".local/libexec/kit/kit")
    }

    fn kit_hooks(&self) -> Vec<String> {
        let bin = self.bin().to_string_lossy().into_owned();
        self.hook_commands().into_iter().filter(|c| c.contains(&bin) || c.contains("/bin/kit")).collect()
    }
}

impl Drop for Home {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn exists(p: &Path) -> bool {
    p.exists() || p.is_symlink()
}

#[test]
fn generic_installs_only_the_generic_set_and_points_at_the_binary() {
    let h = Home::new("generic");
    let out = h.kit_ok(&["install", "--profile", "generic"]);
    assert!(out.starts_with("kit: profile generic: hooks in "), "{out}");
    let bin = h.bin();
    assert!(bin.is_file());
    let q = format!("'{}'", bin.display());
    let hooks = h.kit_hooks();
    assert_eq!(hooks.len(), 10, "{hooks:?}");
    assert!(hooks.contains(&format!("{q} hook guard")), "{hooks:?}");
    let s = h.settings();
    assert_eq!(s["statusLine"]["command"], format!("{q} statusline"));
    assert!(s.get("attribution").is_none());
    assert!(s.get("permissions").is_none());
    assert!(!h.home.join(".claude/CLAUDE.md").exists());
    assert_eq!(std::fs::read_to_string(h.home.join(".local/bin/kit")).unwrap(), format!("#!/bin/sh\n# written by devkit install.sh; rerun it to change\nexec {q} \"$@\"\n"));
    for skill in ["jj", "trace-comments"] {
        assert!(h.home.join(".claude/skills").join(skill).is_symlink());
    }
    assert!(!exists(&h.home.join(".claude/workflows/land-issues.js")));
    for tool in ["repo-standard", "spaces-migrate", "spacer-runner"] {
        assert!(!exists(&h.home.join(".local/bin").join(tool)));
    }
    assert!(h.home.join(".local/libexec/kit/kit-dir").is_symlink());
    assert!(!h.home.join(".local/libexec/kit/python-kit").exists());
    assert_eq!(h.gcfg(INSTEADOF), None);
    assert_eq!(h.gcfg("fetch.prune"), None);
    assert!(!h.home.join(".cargo/config.toml").exists());
    assert!(std::fs::read_to_string(h.home.join(".config/git/ignore")).unwrap().lines().any(|l| l == ".worktrees/"));
    assert_eq!(h.gcfg("merge.kit-union-sorted.driver"), Some(format!("{q} merge-driver union-sorted %O %A %B %P")));
    let rec = h.record().unwrap();
    assert_eq!(rec["profiles"], serde_json::json!(["generic"]));
    let g = &rec["items"]["generic"];
    assert_eq!(g["hooks"].as_array().unwrap().len(), 10);
    assert_eq!(g["statusline"], s["statusLine"]["command"]);
    let files: Vec<&str> = g["files"].as_array().unwrap().iter().map(|f| f["path"].as_str().unwrap()).collect();
    assert!(files.contains(&h.home.join(".local/bin/kit").to_str().unwrap()));
    assert!(files.contains(&bin.to_str().unwrap()));
    let prev: Vec<(&str, &Value)> = g["git_config"].as_array().unwrap().iter().map(|c| (c["key"].as_str().unwrap(), &c["previous"])).collect();
    assert_eq!(prev.len(), 4);
    assert!(prev.iter().all(|(_, p)| p.is_null()));
    assert_eq!(
        g["lines"],
        serde_json::json!([{"path": h.home.join(".config/git/ignore").to_str().unwrap(), "line": ".worktrees/", "created": true}])
    );
}

#[test]
fn ops_adds_its_set_reinstall_keeps_the_value_from_before_kit_and_uninstall_restores_it() {
    let h = Home::new("ops");
    h.set_gcfg("fetch.prune", "false");
    h.kit_ok(&["install", "--profile", "generic"]);
    h.kit_ok(&["install", "--profile", "ops"]);
    h.kit_ok(&["install"]);
    let s = h.settings();
    assert_eq!(s["attribution"], serde_json::json!({"commit": "", "pr": ""}));
    assert_eq!(s["permissions"]["deny"].as_array().unwrap().iter().filter(|d| *d == "Bash(git push --force *)").count(), 1);
    assert!(std::fs::read_to_string(h.home.join(".claude/CLAUDE.md")).unwrap().contains("<!-- devkit:begin -->"));
    for tool in ["repo-standard", "spaces-migrate", "spacer-runner"] {
        assert!(h.home.join(".local/bin").join(tool).is_symlink());
    }
    assert_eq!(h.gcfg(INSTEADOF).as_deref(), Some("https://repos.hutson.cloud/"));
    assert_eq!(h.gcfg("fetch.prune").as_deref(), Some("true"));
    assert!(std::fs::read_to_string(h.home.join(".cargo/config.toml")).unwrap().contains("git-fetch-with-cli = true"));
    let rec = h.record().unwrap();
    assert_eq!(rec["profiles"], serde_json::json!(["generic", "ops"]));
    let ops: Vec<(String, Value)> = rec["items"]["ops"]["git_config"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| (c["key"].as_str().unwrap().to_string(), c["previous"].clone()))
        .collect();
    assert_eq!(ops, vec![(INSTEADOF.to_string(), Value::Null), ("fetch.prune".to_string(), Value::from("false"))]);
    assert_eq!(h.kit_hooks().len(), 10); // still one of each
    let out = h.kit_ok(&["uninstall"]);
    assert!(out.contains("kit: profile ops uninstalled") && out.contains("kit: profile generic uninstalled"), "{out}");
    assert_eq!(h.gcfg("fetch.prune").as_deref(), Some("false"));
    assert_eq!(h.gcfg(INSTEADOF), None);
}

#[test]
fn uninstall_restores_the_users_own_settings_and_is_idempotent() {
    let h = Home::new("restore");
    let mine = r#"{"hooks": {"Stop": [{"hooks": [{"type": "command", "command": "echo mine"}]}]}, "env": {"X": "1"}, "permissions": {"deny": ["Bash(rm -rf /)"]}, "includeCoAuthoredBy": true}"#;
    std::fs::create_dir_all(h.home.join(".claude")).unwrap();
    std::fs::write(h.home.join(".claude/settings.json"), mine).unwrap();
    std::fs::write(h.home.join(".claude/CLAUDE.md"), "# mine\n").unwrap();
    std::fs::create_dir_all(h.home.join(".config/git")).unwrap();
    std::fs::write(h.home.join(".config/git/ignore"), "*.log\n").unwrap();
    h.kit_ok(&["install", "--profile", "ops"]);
    h.kit_ok(&["uninstall"]);
    assert_eq!(h.settings(), serde_json::from_str::<Value>(mine).unwrap());
    assert_eq!(std::fs::read_to_string(h.home.join(".claude/CLAUDE.md")).unwrap(), "# mine\n");
    assert_eq!(std::fs::read_to_string(h.home.join(".config/git/ignore")).unwrap(), "*.log\n");
    for p in [".local/bin/kit", ".local/libexec/kit", ".claude/skills/jj", ".claude/workflows/land-issues.js", ".local/bin/spacer-runner", ".cargo/config.toml"] {
        assert!(!exists(&h.home.join(p)), "{p}");
    }
    assert_eq!(h.gcfg("merge.kit-regen.driver"), None);
    assert!(h.record().is_none());
    assert_eq!(h.kit_ok(&["uninstall"]), "kit: nothing to uninstall\n");
    assert_eq!(h.kit_ok(&["uninstall", "--profile", "ops"]), "kit: nothing to uninstall for profile ops\n");
}

#[test]
fn uninstall_leaves_what_the_user_changed_since() {
    let h = Home::new("changed");
    h.kit_ok(&["install", "--profile", "ops"]);
    let mut s = h.settings();
    s["statusLine"] = serde_json::json!({"type": "command", "command": "my-line"});
    s["attribution"] = serde_json::json!({"commit": "by me", "pr": ""});
    std::fs::write(h.home.join(".claude/settings.json"), s.to_string()).unwrap();
    h.set_gcfg("fetch.prune", "false");
    let skill = h.home.join(".claude/skills/jj");
    std::fs::remove_file(&skill).unwrap();
    std::fs::create_dir_all(&skill).unwrap();
    std::fs::write(skill.join("SKILL.md"), "my own jj skill\n").unwrap();
    let wrapper = h.home.join(".local/bin/kit");
    let w = std::fs::read_to_string(&wrapper).unwrap();
    std::fs::write(&wrapper, w + "# my edit\n").unwrap();
    let out = h.kit_ok(&["uninstall"]);
    let s = h.settings();
    assert_eq!(s["statusLine"]["command"], "my-line");
    assert_eq!(s["attribution"], serde_json::json!({"commit": "by me", "pr": ""}));
    assert!(h.kit_hooks().is_empty());
    assert_eq!(h.gcfg("fetch.prune").as_deref(), Some("false"));
    assert_eq!(std::fs::read_to_string(skill.join("SKILL.md")).unwrap(), "my own jj skill\n");
    assert!(wrapper.exists());
    assert!(out.contains("kit: kept git config fetch.prune: changed since install, kept"), "{out}");
    assert!(out.contains(&format!("kit: kept {}: changed since install, kept", wrapper.display())), "{out}");
}

#[test]
fn ops_alone_keeps_generic_and_generic_takes_ops_with_it() {
    let h = Home::new("profiles");
    h.kit_ok(&["install", "--profile", "ops"]);
    h.kit_ok(&["uninstall", "--profile", "ops"]);
    assert_eq!(h.record().unwrap()["profiles"], serde_json::json!(["generic"]));
    assert_eq!(h.kit_hooks().len(), 10);
    assert!(h.bin().is_file());
    assert!(h.settings().get("attribution").is_none());
    assert!(!h.home.join(".claude/CLAUDE.md").exists());
    assert!(!exists(&h.home.join(".local/bin/spacer-runner")));
    h.kit_ok(&["install", "--profile", "ops"]);
    h.kit_ok(&["uninstall", "--profile", "generic"]);
    assert!(h.record().is_none());
    assert!(h.settings().get("hooks").is_none());
}

#[test]
fn a_real_tool_moved_aside_comes_back() {
    let h = Home::new("aside");
    let mine = h.home.join(".local/bin/spacer-runner");
    std::fs::create_dir_all(mine.parent().unwrap()).unwrap();
    std::fs::write(&mine, "#!/bin/sh\necho mine\n").unwrap();
    h.kit_ok(&["install", "--profile", "ops"]);
    assert!(mine.is_symlink());
    h.kit_ok(&["uninstall"]);
    assert_eq!(std::fs::read_to_string(&mine).unwrap(), "#!/bin/sh\necho mine\n");
    assert!(!exists(&h.home.join(".local/bin/spacer-runner.pre-devkit")));
}

#[test]
fn hooks_from_the_python_kit_or_a_moved_kit_are_replaced() {
    let h = Home::new("moved");
    let old = "/Users/x/code/devkit/bin/kit";
    std::fs::create_dir_all(h.home.join(".claude")).unwrap();
    let seed = serde_json::json!({"hooks": {
        "Stop": [{"hooks": [{"type": "command", "command": format!("'/usr/bin/python3' '{old}' hook stop")}]},
                 {"hooks": [{"type": "command", "command": "echo mine"}]}],
        "PreToolUse": [{"matcher": "Bash", "hooks": [
            {"type": "command", "command": format!("/opt/homebrew/bin/python3 {old} hook guard")},
            {"type": "command", "command": "my-guard"}]}]},
        "statusLine": {"type": "command", "command": format!("'/usr/bin/python3' '{old}' statusline")}});
    std::fs::write(h.home.join(".claude/settings.json"), seed.to_string()).unwrap();
    h.kit_ok(&["install", "--profile", "generic"]);
    let cmds = h.hook_commands();
    assert!(!cmds.iter().any(|c| c.contains(old)), "{cmds:?}");
    assert!(cmds.contains(&"echo mine".to_string()) && cmds.contains(&"my-guard".to_string()));
    assert_eq!(h.kit_hooks().len(), 10);
    assert!(h.settings()["statusLine"]["command"].as_str().unwrap().contains(".local/libexec/kit/kit"));
    h.kit_ok(&["install", "--profile", "generic"]); // again: replaced, not added
    assert_eq!(h.kit_hooks().len(), 10);
    h.kit_ok(&["uninstall"]);
    let mut cmds = h.hook_commands();
    cmds.sort();
    assert_eq!(cmds, vec!["echo mine", "my-guard"]);
    assert!(h.settings().get("statusLine").is_none());
}

#[test]
fn rejects_an_unknown_profile() {
    let h = Home::new("bogus");
    for args in [&["install", "--profile", "bogus"][..], &["uninstall", "--profile", "bogus"], &["install", "--profile"], &["install", "-x"]] {
        let o = h.kit(args);
        assert_eq!(o.status.code(), Some(2), "{args:?}");
    }
    let o = h.kit(&["install", "--profile", "bogus"]);
    assert_eq!(String::from_utf8_lossy(&o.stderr), "kit install: --profile is one of generic, ops\n");
    let o = h.kit(&["install", "--profile"]);
    assert_eq!(String::from_utf8_lossy(&o.stderr), "kit install: unknown or incomplete option '--profile'\n");
}

#[cfg(target_os = "macos")]
#[test]
fn launchd_schedule_names_the_binary_and_is_unloaded() {
    let h = Home::new("launchd");
    let fake = h.dir.join("fakebin/launchctl");
    std::fs::create_dir_all(fake.parent().unwrap()).unwrap();
    std::fs::write(
        &fake,
        "#!/bin/sh\necho \"$*\" >> \"$HOME/launchctl.log\"\nst=\"$HOME/launchd\"; mkdir -p \"$st\"\n\
         case \"$1\" in\n  print) exit 0 ;;\n  bootout) f=\"$st/$(echo \"$2\" | tr / _)\"; [ -f \"$f\" ] && { rm \"$f\"; exit 0; }; exit 3 ;;\n\
         bootstrap) label=$(basename \"$3\" .plist); touch \"$st/$(echo \"$2/$label\" | tr / _)\"; exit 0 ;;\nesac\n",
    )
    .unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
    let path = format!("{}:{}", fake.parent().unwrap().display(), h.path);
    let run = |args: &[&str]| {
        let o = h.cmd(env!("CARGO_BIN_EXE_kit")).env_remove("KIT_NO_SCHEDULE").env("PATH", &path).args(args).output().unwrap();
        assert!(o.status.success());
        String::from_utf8_lossy(&o.stdout).into_owned()
    };
    let out = run(&["install", "--profile", "generic"]);
    assert!(out.contains("kit: reap scheduled: launchd gui/"), "{out}");
    let sch = h.record().unwrap()["items"]["generic"]["schedule"].clone();
    assert_eq!(sch["kind"], "launchd");
    let plist = std::fs::read_to_string(sch["plist"].as_str().unwrap()).unwrap();
    assert!(plist.contains(&format!("<string>{}</string><string>reap</string>", h.bin().display())), "{plist}");
    let loaded = || std::fs::read_dir(h.home.join("launchd")).map(|d| d.count()).unwrap_or(0);
    assert_eq!(loaded(), 1);
    // without schedule permission (KIT_NO_SCHEDULE) the schedule is left, and said so
    let out = h.kit_ok(&["uninstall", "--profile", "ops"]);
    assert_eq!(out, "kit: nothing to uninstall for profile ops\n");
    let o = h.kit(&["install", "--profile", "generic"]);
    assert!(o.status.success());
    let out = h.kit_ok(&["uninstall"]);
    assert!(out.contains("KIT_NO_SCHEDULE"), "{out}");
    assert_eq!(loaded(), 1);
    // with it, unloaded and the plist gone
    run(&["install", "--profile", "generic"]);
    let out = run(&["uninstall"]);
    assert!(out.contains("kit: reap schedule removed (launchd)"), "{out}");
    assert_eq!(loaded(), 0);
    assert!(!Path::new(sch["plist"].as_str().unwrap()).exists());
}

/// A launchctl on PATH as the real one behaves: `gui`: an Aqua session exists (gui/<uid> prints);
/// `gui_bootstrap`: bootstrap into gui/<uid> works (else 125, as over SSH or in a Background
/// session). user/<uid> takes only Background-session agents and gui/<uid> only Aqua ones (5
/// otherwise). Loaded jobs are files in $HOME/launchd/.
#[cfg(target_os = "macos")]
fn fake_launchctl(h: &Home, gui: bool, gui_bootstrap: bool) -> String {
    let fake = h.dir.join("fakebin/launchctl");
    std::fs::create_dir_all(fake.parent().unwrap()).unwrap();
    std::fs::write(
        &fake,
        format!(
            r#"#!/bin/sh
echo "$*" >> "$HOME/launchctl.log"
st="$HOME/launchd"; mkdir -p "$st"
gui={}; guiboot={}
nogui() {{ echo "Bootstrap failed: 125: Domain does not support specified action" >&2; exit 125; }}
case "$1" in
  print)
    case "$2" in
      gui/*/*|user/*/*) f="$st/$(echo "$2" | tr / _)"; [ -f "$f" ] && {{ echo "state = running"; exit 0; }}; exit 113 ;;
      gui/*) [ $gui = 1 ] && exit 0; echo "Could not find domain" >&2; exit 113 ;;
      *) exit 0 ;;
    esac ;;
  bootout) f="$st/$(echo "$2" | tr / _)"; [ -f "$f" ] && {{ rm "$f"; exit 0; }}; exit 3 ;;
  bootstrap)
    case "$2" in
      gui/*) [ $gui = 1 ] && [ $guiboot = 1 ] || nogui
             grep -q "<string>Background</string>" "$3" && {{ echo "Bootstrap failed: 5: Input/output error" >&2; exit 5; }} ;;
      user/*) grep -q "LimitLoadToSessionType</key><string>Background" "$3" || {{ echo "Bootstrap failed: 5: Input/output error" >&2; exit 5; }} ;;
    esac
    label=$(basename "$3" .plist); touch "$st/$(echo "$2/$label" | tr / _)"; exit 0 ;;
esac
"#,
            gui as u8, gui_bootstrap as u8
        ),
    )
    .unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
    format!("{}:{}", fake.parent().unwrap().display(), h.path)
}

/// `kit install --profile generic` with scheduling on and this PATH: its stdout.
#[cfg(target_os = "macos")]
fn install_scheduled(h: &Home, path: &str) -> String {
    let o = h.cmd(env!("CARGO_BIN_EXE_kit")).env_remove("KIT_NO_SCHEDULE").env("PATH", path).args(["install", "--profile", "generic"]).output().unwrap();
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    String::from_utf8_lossy(&o.stdout).into_owned()
}

/// The jobs the fake launchd has loaded, as `domain/uid/label`.
#[cfg(target_os = "macos")]
fn launchd_loaded(h: &Home) -> Vec<String> {
    let mut v: Vec<String> = std::fs::read_dir(h.home.join("launchd"))
        .map(|d| d.flatten().map(|e| e.file_name().to_string_lossy().replace('_', "/")).collect())
        .unwrap_or_default();
    v.sort();
    v
}

#[cfg(target_os = "macos")]
fn plist(h: &Home) -> String {
    std::fs::read_to_string(h.home.join("Library/LaunchAgents/com.hutsonlabs.devkit.reap.plist")).unwrap()
}

#[cfg(target_os = "macos")]
const BACKGROUND: &str = "<key>LimitLoadToSessionType</key><string>Background</string>";

#[cfg(target_os = "macos")]
fn uid() -> u32 {
    // SAFETY: getuid has no preconditions.
    unsafe { libc::getuid() }
}

#[cfg(target_os = "macos")]
#[test]
fn launchd_loads_into_gui_when_there_is_a_session() {
    let h = Home::new("launchd-gui");
    let path = fake_launchctl(&h, true, true);
    let out = install_scheduled(&h, &path);
    let job = format!("gui/{}/com.hutsonlabs.devkit.reap", uid());
    assert!(out.contains(&format!("launchd {job} (every 10 min)")), "{out}");
    assert_eq!(launchd_loaded(&h), [job]);
    let calls = std::fs::read_to_string(h.home.join("launchctl.log")).unwrap();
    assert!(calls.lines().any(|l| l == format!("bootout user/{}/com.hutsonlabs.devkit.reap", uid())), "{calls}");
    assert!(!plist(&h).contains("LimitLoadToSessionType"));
}

#[cfg(target_os = "macos")]
#[test]
fn launchd_falls_back_to_the_user_domain_without_a_gui_session() {
    let h = Home::new("launchd-nogui");
    let path = fake_launchctl(&h, false, true);
    let out = install_scheduled(&h, &path);
    let job = format!("user/{}/com.hutsonlabs.devkit.reap", uid());
    assert!(out.contains(&format!("launchd {job} (every 10 min)")), "{out}");
    assert!(!out.contains("failed"), "{out}");
    assert_eq!(launchd_loaded(&h), [job]);
    let calls = std::fs::read_to_string(h.home.join("launchctl.log")).unwrap();
    assert!(!calls.lines().any(|l| l.starts_with("bootstrap gui/")), "{calls}");
    let p = plist(&h);
    assert_eq!(p.matches(BACKGROUND).count(), 1);
    assert!(p.contains("<string>reap</string>"));
}

#[cfg(target_os = "macos")]
#[test]
fn launchd_falls_back_when_gui_bootstrap_fails_with_125() {
    let h = Home::new("launchd-125");
    let path = fake_launchctl(&h, true, false);
    let out = install_scheduled(&h, &path);
    let job = format!("user/{}/com.hutsonlabs.devkit.reap", uid());
    assert!(out.contains(&format!("launchd {job} (every 10 min)")), "{out}");
    assert_eq!(launchd_loaded(&h), [job]);
    assert_eq!(plist(&h).matches(BACKGROUND).count(), 1);
}

#[cfg(target_os = "macos")]
#[test]
fn launchd_reinstall_moves_the_job_out_of_the_other_domain() {
    let h = Home::new("launchd-move");
    install_scheduled(&h, &fake_launchctl(&h, false, true));
    assert_eq!(launchd_loaded(&h), [format!("user/{}/com.hutsonlabs.devkit.reap", uid())]);
    install_scheduled(&h, &fake_launchctl(&h, true, true));
    assert_eq!(launchd_loaded(&h), [format!("gui/{}/com.hutsonlabs.devkit.reap", uid())]);
    assert!(!plist(&h).contains("LimitLoadToSessionType"));
}

#[test]
fn everything_recorded_is_inside_the_home() {
    let h = Home::new("isolation");
    h.kit_ok(&["install", "--profile", "ops"]);
    let rec = h.record().unwrap();
    let mut paths = Vec::new();
    for item in rec["items"].as_object().unwrap().values() {
        paths.push(item["settings_file"].as_str().unwrap().to_string());
        for k in ["files", "links", "blocks", "lines", "appends"] {
            paths.extend(item[k].as_array().unwrap().iter().map(|x| x["path"].as_str().unwrap().to_string()));
        }
        assert!(item["schedule"].is_null());
    }
    assert!(paths.len() > 5);
    for p in paths {
        assert!(Path::new(&p).starts_with(&h.home), "{p}");
    }
}

#[test]
fn jj_identity_set_by_kit_is_unset_by_uninstall() {
    let Some(jj) = ["/opt/homebrew/bin/jj", "/usr/local/bin/jj", "/usr/bin/jj"].into_iter().find(|p| Path::new(p).is_file()) else {
        return; // no jj here
    };
    let h = Home::new("jj");
    let o = h.cmd(env!("CARGO_BIN_EXE_kit")).env("KIT_JJ", jj).args(["install", "--profile", "generic"]).output().unwrap();
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    let conf = h.home.join(".config/jj/conf.d/devkit.toml");
    let text = std::fs::read_to_string(&conf).unwrap();
    assert!(text.contains(&format!("program = \"{}\"", h.bin().display())), "{text}");
    let g = &h.record().unwrap()["items"]["generic"];
    assert!(g["files"].as_array().unwrap().iter().any(|f| f["path"].as_str().unwrap().ends_with("conf.d/devkit.toml")));
    let keys: Vec<&str> = g["jj_config"].as_array().unwrap().iter().map(|c| c["key"].as_str().unwrap()).collect();
    assert_eq!(keys, vec!["user.name", "user.email"]);
    let o = h.cmd(env!("CARGO_BIN_EXE_kit")).env("KIT_JJ", jj).arg("uninstall").output().unwrap();
    assert!(String::from_utf8_lossy(&o.stdout).contains("kit: jj config user.name unset"));
    let name = h.cmd(jj).args(["config", "get", "user.name"]).output().unwrap();
    assert_ne!(String::from_utf8_lossy(&name.stdout).trim(), "kit test");
    assert!(!conf.exists());
}

#[test]
fn ops_reinstall_takes_back_the_rewrite_for_spaces_old_name_only_while_it_is_kits() {
    let h = Home::new("old-spaces");
    h.kit_ok(&["install", "--profile", "ops"]);
    // an install from before the move: the old rewrite set and recorded, with nothing before it
    let f = h.home.join(".config/devkit/installed.json");
    let mut rec = h.record().unwrap();
    rec["items"]["ops"]["git_config"]
        .as_array_mut()
        .unwrap()
        .insert(0, serde_json::json!({"key": OLD_INSTEADOF, "value": "https://spaces.hutson.cloud/", "previous": null}));
    std::fs::write(&f, serde_json::to_string(&rec).unwrap()).unwrap();
    h.set_gcfg(OLD_INSTEADOF, "https://spaces.hutson.cloud/");
    let out = h.kit_ok(&["install", "--profile", "ops"]);
    assert!(out.contains("Spaces' old name, taken back"), "{out}");
    assert_eq!(h.gcfg(OLD_INSTEADOF), None);
    assert_eq!(h.gcfg(INSTEADOF).as_deref(), Some("https://repos.hutson.cloud/"));
    let keys: Vec<String> = h.record().unwrap()["items"]["ops"]["git_config"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["key"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(keys, vec![INSTEADOF.to_string(), "fetch.prune".to_string()]);
    // one kit didn't record (set by hand) is left alone
    h.set_gcfg(OLD_INSTEADOF, "https://spaces.hutson.cloud/");
    h.kit_ok(&["install", "--profile", "ops"]);
    assert_eq!(h.gcfg(OLD_INSTEADOF).as_deref(), Some("https://spaces.hutson.cloud/"));
}

// ---------- without a checkout, and refresh (what Conch runs) ----------

impl Home {
    /// kit as a packaged Conch has it: no source checkout to be found.
    fn shipped(&self, args: &[&str]) -> Output {
        self.cmd(env!("CARGO_BIN_EXE_kit")).env("KIT_DIR", "embedded").args(args).output().unwrap()
    }

    fn shipped_ok(&self, args: &[&str]) -> String {
        let o = self.shipped(args);
        assert!(o.status.success(), "kit {args:?}: {}{}", String::from_utf8_lossy(&o.stdout), String::from_utf8_lossy(&o.stderr));
        String::from_utf8_lossy(&o.stdout).into_owned()
    }

    fn data(&self) -> PathBuf {
        self.home.join(".local/libexec/kit/data")
    }

    /// Makes the installed kit one that says it is `version`.
    fn pretend(&self, version: &str) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::remove_file(self.bin()).unwrap();
        std::fs::write(self.bin(), format!("#!/bin/sh\necho 'kit {version}'\n")).unwrap();
        std::fs::set_permissions(self.bin(), std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    fn installed_version(&self) -> String {
        String::from_utf8_lossy(&self.cmd(self.bin()).arg("--version").output().unwrap().stdout).trim().to_string()
    }
}

#[test]
fn installs_without_a_checkout_and_uninstall_takes_it_all() {
    use std::os::unix::fs::PermissionsExt;
    for profile in ["generic", "ops"] {
        let h = Home::new(&format!("shipped-{profile}"));
        h.shipped_ok(&["install", "--profile", profile]);
        let skill = h.home.join(".claude/skills/jj/SKILL.md");
        assert!(std::fs::read_to_string(&skill).unwrap().contains("jj"));
        assert!(std::fs::canonicalize(&skill).unwrap().starts_with(h.data()), "the skill is the installed copy's");
        // The installed kit finds its files with nothing set, dotfiles and modes included.
        assert!(h.data().join("standard/templates/.githooks/pre-commit").is_file());
        let mode = std::fs::metadata(h.data().join("bin/repo-standard")).unwrap().permissions().mode();
        assert_eq!(mode & 0o111, 0o111);
        assert!(!h.data().join("tests").exists());
        let repo = h.dir.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        assert!(h.cmd("git").args(["init", "-q"]).current_dir(&repo).status().unwrap().success());
        let o = h.cmd(h.bin()).args(["repo-standard", "adopt", "."]).current_dir(&repo).output().unwrap();
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        assert!(std::fs::read_to_string(repo.join("scripts/check.sh")).unwrap().len() > 1000);
        h.shipped_ok(&["uninstall"]);
        assert!(!exists(&h.data()) && !exists(&h.home.join(".claude/skills/jj")) && h.record().is_none());
    }
}

#[test]
fn the_embedded_files_are_the_checkouts() {
    let h = Home::new("embedded");
    h.shipped_ok(&["install", "--profile", "generic"]);
    let kit = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../kit");
    for f in ["install.sh", "README.md", "claude/CLAUDE.md", "claude/skills/jj/SKILL.md", "trace/server.ts", "standard/templates/.devkit.toml"] {
        assert_eq!(std::fs::read(h.data().join(f)).unwrap(), std::fs::read(kit.join(f)).unwrap(), "{f}");
    }
}

#[test]
fn refresh_does_nothing_where_kit_is_not_installed() {
    let h = Home::new("refresh-none");
    assert_eq!(h.shipped_ok(&["install", "--refresh"]), "");
    assert!(!h.home.join(".claude").exists() && !h.home.join(".local").exists() && h.record().is_none());
}

#[test]
fn refresh_updates_an_older_install_in_its_own_profile() {
    for (profile, want) in [("generic", vec!["generic"]), ("ops", vec!["generic", "ops"])] {
        let h = Home::new(&format!("refresh-{profile}"));
        h.shipped_ok(&["install", "--profile", profile]);
        let hooks = h.kit_hooks().len();
        let now = h.installed_version();
        h.pretend("260101.1.1");
        std::fs::write(h.data().join("claude/skills/jj/SKILL.md"), "old").unwrap();
        let out = h.shipped_ok(&["install", "--refresh"]);
        assert!(out.contains("260101.1.1"), "says what it replaced: {out}");
        assert_eq!(h.installed_version(), now);
        assert_eq!(h.kit_hooks().len(), hooks);
        assert_eq!(h.record().unwrap()["profiles"], serde_json::json!(want));
        assert_ne!(std::fs::read_to_string(h.home.join(".claude/skills/jj/SKILL.md")).unwrap(), "old");
        // The same version again: nothing to do, nothing written.
        let before = std::fs::read(h.home.join(".config/devkit/installed.json")).unwrap();
        assert_eq!(h.shipped_ok(&["install", "--refresh"]), "");
        assert_eq!(std::fs::read(h.home.join(".config/devkit/installed.json")).unwrap(), before);
    }
}

#[test]
fn refresh_never_goes_back() {
    let h = Home::new("refresh-newer");
    h.shipped_ok(&["install", "--profile", "generic"]);
    h.pretend("999999.0.0");
    assert_eq!(h.shipped_ok(&["install", "--refresh"]), "");
    assert_eq!(h.installed_version(), "kit 999999.0.0");
}

#[test]
fn refresh_keeps_a_checkout_the_install_reads() {
    let h = Home::new("refresh-checkout");
    h.kit_ok(&["install", "--profile", "generic"]); // from this checkout
    let kit = std::fs::canonicalize(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../kit")).unwrap();
    h.pretend("260101.1.1");
    h.shipped_ok(&["install", "--refresh"]);
    assert_eq!(std::fs::canonicalize(h.home.join(".local/libexec/kit/kit-dir")).unwrap(), kit);
    assert!(!h.data().exists());
}
