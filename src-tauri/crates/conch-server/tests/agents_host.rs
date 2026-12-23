//! T6.4, the rest of the `agents` capability (docs/plans/remote-server.md,
//! Phase 6): what the app asks of an agent's host besides launching and
//! listing agents (those are in agents.rs). Each command runs on the
//! daemon's host, with the daemon's `$HOME` and `$PATH`, and answers what the
//! app's arm for that host answers (src-tauri agent_context.rs, claude.rs):
//!
//! - `agent_context { cwd }`: the context card's paths and counts;
//! - `claude_trust_status { path }` / `claude_trust_grant { path }`: the
//!   CLI's workspace trust in `~/.claude.json`;
//! - `claude_skin_apply { source, accent }` / `claude_skin_enable { on }`:
//!   Claude Code in the app's theme (`~/.claude/themes/conch.json` and the
//!   `theme` setting), only where Claude Code is installed.
//!
//! Answering an agent's permission prompt and the CLI's session history
//! (`agent_answer_permission`, `sessions_*`, `session_*`) left with agent
//! control in the UI (owner decision 2026-09-26); handlers.rs pins that the
//! server no longer answers them.

mod support;

use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use support::*;

struct Fx {
    home: Home,
    client: Client,
}

impl Fx {
    fn new() -> Self {
        Self::with_env(&[])
    }

    /// With more of the daemon's environment set before it starts.
    fn with_env(env: &[(&str, &str)]) -> Self {
        let mut home = Home::new();
        home.set_env("PATH", "/usr/bin:/bin");
        for (k, v) in env {
            home.set_env(k, v);
        }
        let client = Client::connect(&home, "ws");
        Self { home, client }
    }

    fn home(&self) -> &Path {
        self.home.path()
    }

    fn home_str(&self) -> String {
        self.home().to_string_lossy().into_owned()
    }

    fn write(&self, rel: &str, body: &str) -> PathBuf {
        let p = self.home().join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(&p, body).unwrap();
        p
    }
}

// ---------------------------------------------------------------------------
// The context card
// ---------------------------------------------------------------------------

/// Memory, the CLAUDE.md chain, skills, hooks and MCP servers, as paths and
/// counts on the daemon's host.
#[test]
fn agent_context_enumerates_what_the_cli_reads() {
    let mut fx = Fx::new();
    let home = fx.home_str();
    let cwd = format!("{home}/proj");
    let key: String = cwd.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
    fx.write(".claude/CLAUDE.md", "a\nb\nc\n");
    fx.write(&format!(".claude/projects/{key}/memory/MEMORY.md"), "- [First](a.md) — hook\n- second\n");
    fx.write("proj/.claude/skills/s1/SKILL.md", "---\nname: skill-one\ndescription: does one thing\n---\nbody\n");
    fx.write("proj/.mcp.json", r#"{"mcpServers":{"m1":{}}}"#);
    fx.write(".claude/settings.json", r#"{"hooks":{"Stop":[{"matcher":"x","hooks":[]}]}}"#);

    let v = fx.client.ok("agent_context", json!({ "cwd": format!("{cwd}/") }));
    let memory_dir = format!("{home}/.claude/projects/{key}/memory");
    assert_eq!(
        v,
        json!({
            "cwd": cwd,
            "memory": { "dir": memory_dir, "file": format!("{memory_dir}/MEMORY.md"), "entries": 2, "first": "First" },
            "claudeMd": {
                "files": [{ "path": format!("{home}/.claude/CLAUDE.md"), "scope": "user", "lines": 3 }],
                "repoPath": format!("{cwd}/CLAUDE.md"),
            },
            "skills": [{
                "name": "skill-one", "description": "does one thing", "source": "project",
                "path": format!("{cwd}/.claude/skills/s1/SKILL.md"),
            }],
            "hooks": [{ "event": "Stop", "matcher": "x", "file": format!("{home}/.claude/settings.json") }],
            "mcpServers": [{ "name": "m1", "file": format!("{cwd}/.mcp.json"), "source": "project" }],
        })
    );
}

// ---------------------------------------------------------------------------
// Workspace trust
// ---------------------------------------------------------------------------

/// Status reads `~/.claude.json`; a grant sets the project's
/// `hasTrustDialogAccepted` and keeps every other key.
#[test]
fn trust_status_and_grant() {
    let mut fx = Fx::new();
    let status = |fx: &mut Fx| fx.client.ok("claude_trust_status", json!({ "path": "/w/proj/" }));
    assert_eq!(status(&mut fx), json!({ "trusted": false, "exists": false }));

    fx.write(".claude.json", r#"{"theme":"dark","projects":{"/other":{"x":1}}}"#);
    assert_eq!(status(&mut fx), json!({ "trusted": false, "exists": true }));
    assert_eq!(fx.client.ok("claude_trust_grant", json!({ "path": "/w/proj/" })), Value::Null);
    assert_eq!(status(&mut fx), json!({ "trusted": true, "exists": true }));
    let saved: Value = serde_json::from_str(&std::fs::read_to_string(fx.home().join(".claude.json")).unwrap()).unwrap();
    assert_eq!(
        saved,
        json!({ "theme": "dark", "projects": { "/other": { "x": 1 }, "/w/proj": { "hasTrustDialogAccepted": true } } })
    );
}

/// Failure path: a grant never rewrites a file it can't parse.
#[test]
fn trust_grant_refuses_an_unparseable_file() {
    let mut fx = Fx::new();
    fx.write(".claude.json", "{ not json");
    let e = fx.client.err("claude_trust_grant", json!({ "path": "/w" }));
    assert!(e.message.starts_with("refusing to modify ~/.claude.json: existing content is not valid JSON"), "{e:?}");
    assert_eq!(std::fs::read_to_string(fx.home().join(".claude.json")).unwrap(), "{ not json");
}

// ---------------------------------------------------------------------------
// The skin: Claude Code in the app's theme (hut_core::claude_skin)
// ---------------------------------------------------------------------------

fn dracula() -> Value {
    json!({
        "id": "gogh:dracula", "name": "Dracula", "variant": "dark", "author": "Dracula",
        "background": "#282a36", "foreground": "#f8f8f2", "cursor": "#f8f8f2",
        "ansi": ["#21222c", "#ff5555", "#50fa7b", "#f1fa8c", "#bd93f9", "#ff79c6", "#8be9fd", "#f8f8f2",
                 "#6272a4", "#ff6e6e", "#69ff94", "#ffffa5", "#d6acff", "#ff92df", "#a4ffff", "#ffffff"],
    })
}

/// With Claude Code installed on the host, the theme file lands in its
/// ~/.claude/themes and the `theme` setting is switched and put back,
/// the old value remembered in the host's ~/.term-hut.
#[test]
fn skin_is_written_and_switched_on_the_host() {
    // The claude a host's installer leaves in ~/.local/bin, written before
    // the daemon starts so its first probe finds it.
    let mut fx = Fx::with_env(&[("CLAUDE_CONFIG_DIR", "")]);
    let claude = fx.write(".local/bin/claude", "#!/bin/sh\n");
    std::fs::set_permissions(&claude, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    fx.write(".claude/settings.json", r#"{"theme":"light","model":"opus"}"#);

    let r = fx.client.ok("claude_skin_apply", json!({ "source": dracula(), "accent": "#bd93f9" }));
    assert_eq!(r["installed"], true);
    assert_eq!(r["changed"], true);
    let file: Value =
        serde_json::from_str(&std::fs::read_to_string(fx.home().join(".claude/themes/conch.json")).unwrap()).unwrap();
    assert_eq!(file["name"], "Conch — Dracula");
    assert_eq!(file["overrides"]["claude"], "#bd93f9");
    let r = fx.client.ok("claude_skin_apply", json!({ "source": dracula(), "accent": "#bd93f9" }));
    assert_eq!(r["changed"], false);

    let settings = |fx: &Fx| -> Value {
        serde_json::from_str(&std::fs::read_to_string(fx.home().join(".claude/settings.json")).unwrap()).unwrap()
    };
    assert_eq!(fx.client.ok("claude_skin_enable", json!({ "on": true })), json!({ "installed": true, "enabled": true }));
    assert_eq!(settings(&fx), json!({ "theme": "custom:conch", "model": "opus" }));
    assert!(fx.home().join(".term-hut/claude-skin.json").is_file());
    assert_eq!(fx.client.ok("claude_skin_enable", json!({ "on": false }))["enabled"], false);
    assert_eq!(settings(&fx), json!({ "theme": "light", "model": "opus" }));
}

/// Without Claude Code on the host, nothing of Claude's is touched.
#[test]
fn skin_leaves_a_host_without_claude_alone() {
    let mut fx = Fx::with_env(&[("CLAUDE_CONFIG_DIR", "")]);
    let r = fx.client.ok("claude_skin_apply", json!({ "source": dracula() }));
    assert_eq!(r["installed"], false);
    assert_eq!(r["theme"]["base"], "dark");
    assert_eq!(fx.client.ok("claude_skin_enable", json!({ "on": true }))["installed"], false);
    assert!(!fx.home().join(".claude").exists());
}
