// agent_context: what an agent's Claude Code CLI will read, for the context
// card ("What this agent knows"), ported from src-tauri/src/agent_context.rs
// for conch-server (the app's copy still serves its local and SSH anchors;
// until it moves here a fix to one belongs in both).
//
// Memory, the CLAUDE.md chain, skills, hooks and MCP servers, as paths plus
// light metadata on this host: nothing is copied or interpreted beyond
// counting, and every row is a real file the editor can open. Everything
// derives from the host's `$HOME` and the agent's cwd.

use std::path::Path;

use serde_json::{json, Value};

use crate::CoreError;

/// File content; `None` when it doesn't exist. Missing files are ordinary
/// here (most repos have no CLAUDE.md), so only real failures are errors.
fn read(path: &str) -> Result<Option<String>, CoreError> {
    match std::fs::read_to_string(path) {
        Ok(t) => Ok(Some(t)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(CoreError::Io(format!("reading {path}: {e}"))),
    }
}

/// `path`'s subdirectory names, sorted; a missing or unreadable dir has
/// none ("can't list" and "nothing there" render the same).
fn subdirs(path: &str) -> Vec<String> {
    let Ok(rd) = std::fs::read_dir(path) else { return vec![] };
    let mut out: Vec<String> = rd
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
        .filter_map(|e| e.file_name().into_string().ok())
        .collect();
    out.sort();
    out
}

/// The CLI's per-project directory name under ~/.claude/projects: the cwd
/// with every non-alphanumeric character flattened to '-'.
fn project_dir_key(cwd: &str) -> String {
    cwd.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect()
}

/// MEMORY.md's top-level bullet count and the first entry's hook: its
/// markdown link text, else the text up to the first " — ".
fn memory_entries(text: &str) -> (u64, Option<String>) {
    let mut count = 0u64;
    let mut first: Option<String> = None;
    for line in text.lines() {
        let Some(rest) = line.strip_prefix("- ").or_else(|| line.strip_prefix("* ")) else { continue };
        count += 1;
        if first.is_none() {
            first = Some(entry_hook(rest));
        }
    }
    (count, first)
}

fn entry_hook(entry: &str) -> String {
    if let Some(link) = entry.strip_prefix('[') {
        if let Some(end) = link.find(']') {
            return link[..end].to_string();
        }
    }
    entry.split(" — ").next().unwrap_or(entry).trim().to_string()
}

/// `name` and `description` from a SKILL.md frontmatter block: a flat
/// `key: value` list, where a folded value (`>`, `|`, or empty) continues
/// over the more-indented lines after it, joined with spaces.
fn skill_frontmatter(text: &str) -> (Option<String>, Option<String>) {
    let mut lines = text.lines();
    if lines.next().map(str::trim) != Some("---") {
        return (None, None);
    }
    #[derive(PartialEq)]
    enum Cont {
        No,
        Name,
        Desc,
    }
    let mut name: Option<String> = None;
    let mut description: Option<String> = None;
    let mut continuing = Cont::No;
    for line in lines {
        if line.trim() == "---" {
            break;
        }
        if line.starts_with(' ') || line.starts_with('\t') {
            let slot = match continuing {
                Cont::Name => &mut name,
                Cont::Desc => &mut description,
                Cont::No => continue,
            };
            let cur = slot.get_or_insert_with(String::new);
            if !cur.is_empty() {
                cur.push(' ');
            }
            cur.push_str(line.trim());
            continue;
        }
        continuing = Cont::No;
        let Some((key, value)) = line.split_once(':') else { continue };
        let value = value.trim();
        let folded = value.is_empty() || matches!(value, ">" | "|" | ">-" | "|-");
        match key.trim() {
            "name" => {
                name = (!folded).then(|| value.to_string());
                continuing = if folded { Cont::Name } else { Cont::No };
            }
            "description" => {
                description = (!folded).then(|| value.to_string());
                continuing = if folded { Cont::Desc } else { Cont::No };
            }
            _ => {}
        }
    }
    (name, description)
}

/// Skill rows from `<root>/<skill>/SKILL.md`; the dir name stands in for a
/// missing `name`.
fn skills_in(root: &str, source: &str, out: &mut Vec<Value>) {
    for dir in subdirs(root) {
        let path = format!("{root}/{dir}/SKILL.md");
        let Ok(Some(text)) = read(&path) else { continue };
        let (name, description) = skill_frontmatter(&text);
        out.push(json!({
            "name": name.unwrap_or(dir),
            "description": description.unwrap_or_default(),
            "source": source,
            "path": path,
        }));
    }
}

/// Plugin skills: any `skills/` dir within `depth` levels of `root`
/// (marketplace and repo layouts nest differently; the cap keeps a deep
/// checkout from being walked whole).
fn plugin_skills(root: &str, depth: u32, out: &mut Vec<Value>) {
    if depth == 0 {
        return;
    }
    for dir in subdirs(root) {
        let p = format!("{root}/{dir}");
        if dir == "skills" {
            skills_in(&p, "plugin", out);
        } else {
            plugin_skills(&p, depth - 1, out);
        }
    }
}

/// Hook rows from one settings file: the event, its matchers, and the file.
fn hooks_in(file: &str, out: &mut Vec<Value>) {
    let Ok(Some(text)) = read(file) else { return };
    let Ok(root) = serde_json::from_str::<Value>(&text) else { return };
    let Some(hooks) = root.get("hooks").and_then(|h| h.as_object()) else { return };
    for (event, groups) in hooks {
        let matchers: Vec<&str> = groups
            .as_array()
            .map(|gs| gs.iter().filter_map(|g| g.get("matcher").and_then(|m| m.as_str())).collect())
            .unwrap_or_default();
        out.push(json!({ "event": event, "matcher": matchers.join(", "), "file": file }));
    }
}

/// MCP-server rows from one JSON file's `mcpServers` map.
fn mcp_in(file: &str, source: &str, out: &mut Vec<Value>) {
    let Ok(Some(text)) = read(file) else { return };
    let Ok(root) = serde_json::from_str::<Value>(&text) else { return };
    let Some(servers) = root.get("mcpServers").and_then(|s| s.as_object()) else { return };
    for name in servers.keys() {
        out.push(json!({ "name": name, "file": file, "source": source }));
    }
}

/// The card's payload for an agent in `cwd` on the host whose home is
/// `home`: `{ cwd, memory, claudeMd, skills, hooks, mcpServers }`.
pub fn agent_context(home: &Path, cwd: &str) -> Result<Value, CoreError> {
    let cwd = cwd.trim_end_matches('/');
    let home = home.to_string_lossy();
    let home = home.trim_end_matches('/');

    let memory_dir = format!("{home}/.claude/projects/{}/memory", project_dir_key(cwd));
    let memory_file = format!("{memory_dir}/MEMORY.md");
    let memory = match read(&memory_file)? {
        Some(text) => {
            let (entries, first) = memory_entries(&text);
            json!({ "dir": memory_dir, "file": memory_file, "entries": entries, "first": first })
        }
        None => json!({ "dir": memory_dir, "file": null, "entries": 0, "first": null }),
    };

    // Only files that exist are listed; the repo's path rides along anyway
    // so the card's empty state can create it.
    let mut claude_md = Vec::new();
    let user_md = format!("{home}/.claude/CLAUDE.md");
    let repo_md = format!("{cwd}/CLAUDE.md");
    for (path, scope) in [(&user_md, "user"), (&repo_md, "project")] {
        if let Some(text) = read(path)? {
            claude_md.push(json!({ "path": path, "scope": scope, "lines": text.lines().count() }));
        }
    }

    // In precedence order: project, user, plugin.
    let mut skills = Vec::new();
    skills_in(&format!("{cwd}/.claude/skills"), "project", &mut skills);
    skills_in(&format!("{home}/.claude/skills"), "user", &mut skills);
    plugin_skills(&format!("{home}/.claude/plugins"), 4, &mut skills);

    // Every settings file the CLI merges for this cwd, project first.
    let mut hooks = Vec::new();
    for file in [
        format!("{cwd}/.claude/settings.json"),
        format!("{cwd}/.claude/settings.local.json"),
        format!("{home}/.claude/settings.json"),
    ] {
        hooks_in(&file, &mut hooks);
    }

    let mut mcp = Vec::new();
    mcp_in(&format!("{cwd}/.mcp.json"), "project", &mut mcp);
    mcp_in(&format!("{home}/.claude.json"), "user", &mut mcp);

    Ok(json!({
        "cwd": cwd,
        "memory": memory,
        "claudeMd": { "files": claude_md, "repoPath": repo_md },
        "skills": skills,
        "hooks": hooks,
        "mcpServers": mcp,
    }))
}
