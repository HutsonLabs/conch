// Context enumeration for the agent context card ("What this agent knows"):
// everything the anchored session's Claude Code CLI will read, surfaced as
// paths plus light metadata — memory, the CLAUDE.md chain, skills, hooks, and
// MCP servers. Nothing is copied and nothing is interpreted beyond counting:
// every row the card renders is the real file on the anchor's host, returned
// as a path for the editor pane to open (locally, or over SFTP for an SSH
// anchor). This module implements no memory of its own; it reads the CLI's
// files where the CLI keeps them.
//
// Routing follows the fs commands' shape (`conn: Option<SshConn>` — None runs
// local std::fs, Some routes over the pooled SSH connection), but instead of
// duplicating every walk twice the enumeration runs once over a minimal
// filesystem trait with a local and a remote impl. That keeps the two arms
// provably identical — the only thing the remote arm changes is where `$HOME`
// and the bytes come from — and lets the tests drive the exact production
// walk against fixture trees and against a recording mock (the routing-shape
// coverage for the SSH arm).

use serde_json::{json, Value};

use crate::ssh::{SshConn, SshManager};

// --- Filesystem seam ---------------------------------------------------------

/// The minimal view of the anchor host the enumeration needs. Paths are
/// absolute '/'-separated strings on that host — macOS locally, POSIX over
/// SSH — so plain string joins are correct on both arms.
trait ContextFs {
    /// The anchor host's home directory (the CLI's config root lives under it).
    fn home(&self) -> Result<String, String>;
    /// File content; Ok(None) when the path doesn't exist. Missing files are
    /// ordinary here (most repos have no CLAUDE.md, most projects no memory),
    /// so only real failures — permission, transport — surface as Err.
    fn read(&self, path: &str) -> Result<Option<String>, String>;
    /// Names of `path`'s subdirectories. A missing or unreadable dir is [] —
    /// for skills/plugins enumeration "can't list" and "nothing there" render
    /// the same.
    fn subdirs(&self, path: &str) -> Vec<String>;
}

/// Local arm: std::fs against this machine, `home` from $HOME.
struct LocalFs;

impl ContextFs for LocalFs {
    fn home(&self) -> Result<String, String> {
        std::env::var("HOME").map_err(|_| "HOME not set".to_string())
    }

    fn read(&self, path: &str) -> Result<Option<String>, String> {
        match std::fs::read_to_string(path) {
            Ok(t) => Ok(Some(t)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("reading {path}: {e}")),
        }
    }

    fn subdirs(&self, path: &str) -> Vec<String> {
        let Ok(rd) = std::fs::read_dir(path) else { return vec![] };
        let mut out: Vec<String> = rd
            .filter_map(|e| e.ok())
            .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
            .filter_map(|e| e.file_name().into_string().ok())
            .collect();
        out.sort();
        out
    }
}

/// Remote arm: the pooled SSH connection. Reads go through `cat` over exec
/// with an explicit exit-9 "no file" sentinel (the same convention
/// claude.rs::remote_read_claude_json uses) so a missing file is Ok(None)
/// and a genuine cat failure stays an Err — SFTP read errors can't make that
/// distinction. Listings ride the existing SFTP session; home is the SFTP
/// session's own starting directory.
struct RemoteFs<'a> {
    mgr: &'a SshManager,
    conn: &'a SshConn,
}

impl ContextFs for RemoteFs<'_> {
    fn home(&self) -> Result<String, String> {
        self.mgr.sftp_realpath(self.conn, "~")
    }

    fn read(&self, path: &str) -> Result<Option<String>, String> {
        let script =
            format!(r#"f={}; if [ -f "$f" ]; then cat "$f"; else exit 9; fi"#, crate::agents::q(path));
        let (out, err, code) = self.mgr.exec(self.conn, &script)?;
        match code {
            0 => Ok(Some(out)),
            9 => Ok(None),
            _ => Err(if err.trim().is_empty() {
                format!("reading remote {path} failed (exit {code})")
            } else {
                err.trim().to_string()
            }),
        }
    }

    fn subdirs(&self, path: &str) -> Vec<String> {
        let Ok(entries) = self.mgr.sftp_list(self.conn, path) else { return vec![] };
        let mut out: Vec<String> =
            entries.into_iter().filter(|e| e.is_dir).map(|e| e.name).collect();
        out.sort();
        out
    }
}

// --- Pure pieces -------------------------------------------------------------

/// The CLI's per-project directory name under ~/.claude/projects: the
/// absolute cwd with every non-alphanumeric character flattened to '-'
/// ("/Users/hutson/code/term.hut" → "-Users-hutson-code-term-hut").
fn project_dir_key(cwd: &str) -> String {
    cwd.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect()
}

/// Count MEMORY.md's top-level bullet entries and pull the first one's hook —
/// the short handle the card shows next to the count. An entry line is a
/// top-level `- ` (or `* `) bullet; the hook is the markdown link text when
/// the entry leads with `[title](file.md)`, else the text up to the first
/// " — " separator.
fn memory_entries(text: &str) -> (u64, Option<String>) {
    let mut count = 0u64;
    let mut first: Option<String> = None;
    for line in text.lines() {
        let Some(rest) = line.strip_prefix("- ").or_else(|| line.strip_prefix("* ")) else {
            continue;
        };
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

/// `name` / `description` from a SKILL.md YAML frontmatter block. Naive on
/// purpose — the CLI's own frontmatter is a flat `key: value` list — but a
/// folded/multi-line description (`>` / `|`, or a plain wrapped scalar)
/// continues over more-indented lines, which are joined with spaces.
fn skill_frontmatter(text: &str) -> (Option<String>, Option<String>) {
    let mut lines = text.lines();
    if lines.next().map(str::trim) != Some("---") {
        return (None, None);
    }
    // Which key (if any) an indented continuation line belongs to.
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
        // A `>` / `|` block scalar (or an empty value) means the content is on
        // the indented lines that follow.
        let folded =
            value.is_empty() || matches!(value, ">" | "|" | ">-" | "|-");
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

/// Skill rows from one `<root>/<skill>/SKILL.md` directory family. The dir
/// name is the fallback when the frontmatter has no `name`.
fn skills_in(fs: &dyn ContextFs, root: &str, source: &str, out: &mut Vec<Value>) {
    for dir in fs.subdirs(root) {
        let path = format!("{root}/{dir}/SKILL.md");
        let Ok(Some(text)) = fs.read(&path) else { continue };
        let (name, description) = skill_frontmatter(&text);
        out.push(json!({
            "name": name.unwrap_or(dir),
            "description": description.unwrap_or_default(),
            "source": source,
            "path": path,
        }));
    }
}

/// Plugin skills: any `skills/` directory within a few levels of
/// ~/.claude/plugins (marketplace and repo layouts nest differently, so this
/// walks rather than assuming one shape). Depth-capped — the plugins tree is
/// someone else's checkout and could be arbitrarily deep.
fn plugin_skills(fs: &dyn ContextFs, root: &str, depth: u32, out: &mut Vec<Value>) {
    if depth == 0 {
        return;
    }
    for dir in fs.subdirs(root) {
        let p = format!("{root}/{dir}");
        if dir == "skills" {
            skills_in(fs, &p, "plugin", out);
        } else {
            plugin_skills(fs, &p, depth - 1, out);
        }
    }
}

/// Hook rows from one settings file: event name + the matcher list + the
/// defining file (the path the card's ↵ opens). The hooks value is
/// `{ "<Event>": [ { matcher?, hooks: [...] }, ... ] }`.
fn hooks_in(fs: &dyn ContextFs, file: &str, out: &mut Vec<Value>) {
    let Ok(Some(text)) = fs.read(file) else { return };
    let Ok(root) = serde_json::from_str::<Value>(&text) else { return };
    let Some(hooks) = root.get("hooks").and_then(|h| h.as_object()) else { return };
    for (event, groups) in hooks {
        let matchers: Vec<&str> = groups
            .as_array()
            .map(|gs| gs.iter().filter_map(|g| g.get("matcher").and_then(|m| m.as_str())).collect())
            .unwrap_or_default();
        out.push(json!({
            "event": event,
            "matcher": matchers.join(", "),
            "file": file,
        }));
    }
}

/// MCP-server rows from one JSON file's `mcpServers` map (or the whole file
/// keyed at `pointer` — ~/.claude.json nests them at the top level).
fn mcp_in(fs: &dyn ContextFs, file: &str, source: &str, out: &mut Vec<Value>) {
    let Ok(Some(text)) = fs.read(file) else { return };
    let Ok(root) = serde_json::from_str::<Value>(&text) else { return };
    let Some(servers) = root.get("mcpServers").and_then(|s| s.as_object()) else { return };
    for name in servers.keys() {
        out.push(json!({ "name": name, "file": file, "source": source }));
    }
}

/// The whole card payload for one anchor. Everything derives from `fs.home()`
/// and `cwd` — no other roots — which is what makes the local and SSH arms
/// interchangeable.
fn enumerate(fs: &dyn ContextFs, cwd: &str) -> Result<Value, String> {
    let cwd = cwd.trim_end_matches('/');
    let home = fs.home()?;
    let home = home.trim_end_matches('/');

    // memory: ~/.claude/projects/<munged-cwd>/memory/MEMORY.md
    let memory_dir = format!("{home}/.claude/projects/{}/memory", project_dir_key(cwd));
    let memory_file = format!("{memory_dir}/MEMORY.md");
    let memory = match fs.read(&memory_file)? {
        Some(text) => {
            let (entries, first) = memory_entries(&text);
            json!({ "dir": memory_dir, "file": memory_file, "entries": entries, "first": first })
        }
        None => json!({ "dir": memory_dir, "file": null, "entries": 0, "first": null }),
    };

    // claude.md chain: the user file, then the repo's. Only files that exist
    // are listed; the repo target path rides along regardless so the card's
    // empty state can create it at the anchor.
    let mut claude_md = Vec::new();
    let user_md = format!("{home}/.claude/CLAUDE.md");
    let repo_md = format!("{cwd}/CLAUDE.md");
    for (path, scope) in [(&user_md, "user"), (&repo_md, "project")] {
        if let Some(text) = fs.read(path)? {
            claude_md.push(json!({ "path": path, "scope": scope, "lines": text.lines().count() }));
        }
    }

    // skills: project first (the card lists them in precedence order), then
    // user, then plugin.
    let mut skills = Vec::new();
    skills_in(fs, &format!("{cwd}/.claude/skills"), "project", &mut skills);
    skills_in(fs, &format!("{home}/.claude/skills"), "user", &mut skills);
    plugin_skills(fs, &format!("{home}/.claude/plugins"), 4, &mut skills);

    // hooks: every settings file the CLI merges for this cwd, project before
    // user so the defining-file column reads in precedence order.
    let mut hooks = Vec::new();
    for file in [
        format!("{cwd}/.claude/settings.json"),
        format!("{cwd}/.claude/settings.local.json"),
        format!("{home}/.claude/settings.json"),
    ] {
        hooks_in(fs, &file, &mut hooks);
    }

    // mcp servers: the repo's .mcp.json plus the user-level ~/.claude.json.
    let mut mcp = Vec::new();
    mcp_in(fs, &format!("{cwd}/.mcp.json"), "project", &mut mcp);
    mcp_in(fs, &format!("{home}/.claude.json"), "user", &mut mcp);

    Ok(json!({
        "cwd": cwd,
        "memory": memory,
        "claudeMd": { "files": claude_md, "repoPath": repo_md },
        "skills": skills,
        "hooks": hooks,
        "mcpServers": mcp,
    }))
}

/// Everything the anchored session's CLI will read, for the context card:
/// `{ cwd, memory, claudeMd, skills, hooks, mcpServers }`. All values are
/// paths + counts on the anchor host — `conn` null reads this machine, an SSH
/// conn reads the remote one over the pooled connection. The frontend opens
/// the returned paths in the editor pane; nothing is copied.
#[tauri::command(async)]
pub fn agent_context(
    ssh_mgr: tauri::State<'_, SshManager>,
    cwd: String,
    conn: Option<SshConn>,
) -> Result<Value, String> {
    match &conn {
        Some(c) => enumerate(&RemoteFs { mgr: &ssh_mgr, conn: c }, &cwd),
        None => enumerate(&LocalFs, &cwd),
    }
}

// The tests drive the exact production walk (`enumerate`) against fixture
// home/repo trees through the same trait the commands use, so the local and
// SSH arms are covered by construction: the remote impl differs only in where
// home() and the bytes come from, which the routing-shape tests pin.
#[cfg(test)]
mod tests {
    use super::*;

    /// LocalFs with the home dir pinned to a fixture tree instead of $HOME.
    struct FixtureFs {
        home: String,
    }
    impl ContextFs for FixtureFs {
        fn home(&self) -> Result<String, String> {
            Ok(self.home.clone())
        }
        fn read(&self, path: &str) -> Result<Option<String>, String> {
            LocalFs.read(path)
        }
        fn subdirs(&self, path: &str) -> Vec<String> {
            LocalFs.subdirs(path)
        }
    }

    fn tmp_dir(tag: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!(
            "hut-agent-context-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn write(root: &std::path::Path, rel: &str, content: &str) {
        let p = root.join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, content).unwrap();
    }

    // --- pure pieces ---

    #[test]
    fn project_dir_key_flattens_every_non_alphanumeric() {
        assert_eq!(
            project_dir_key("/Users/hutson/code/term.hut"),
            "-Users-hutson-code-term-hut"
        );
        assert_eq!(project_dir_key("/a/b_c d.e"), "-a-b-c-d-e");
    }

    #[test]
    fn memory_entries_count_top_level_bullets_and_hook_the_first() {
        let text = "# memory\n\n- [term.hut daemon topology](termhut-daemon-topology.md) — \
                    LaunchAgent daemon IS the app\n  - nested detail is not an entry\n- plain \
                    entry — with a tail\n";
        let (n, first) = memory_entries(text);
        assert_eq!(n, 2, "nested bullets must not count as entries");
        assert_eq!(first.as_deref(), Some("term.hut daemon topology"));

        // A plain (non-link) first entry hooks the text before the separator.
        let (n2, first2) = memory_entries("- plain entry — with a tail\n");
        assert_eq!(n2, 1);
        assert_eq!(first2.as_deref(), Some("plain entry"));

        assert_eq!(memory_entries("no bullets here\n"), (0, None));
    }

    #[test]
    fn skill_frontmatter_reads_flat_and_folded_scalars() {
        let flat = "---\nname: release\ndescription: cut a release\n---\nbody\n";
        assert_eq!(
            skill_frontmatter(flat),
            (Some("release".into()), Some("cut a release".into()))
        );

        let folded = "---\nname: dataviz\ndescription: >\n  chart form,\n  palette\n---\n";
        assert_eq!(
            skill_frontmatter(folded),
            (Some("dataviz".into()), Some("chart form, palette".into()))
        );

        // No frontmatter fence → nothing, so the dir-name fallback kicks in.
        assert_eq!(skill_frontmatter("# just a doc"), (None, None));
    }

    // --- fixture-tree enumeration (the local arm, end to end) ---

    /// A fully-populated home + repo pair: every section finds its files and
    /// returns paths inside the fixture trees, never copies of content.
    #[test]
    fn enumerate_reads_the_full_fixture_tree() {
        let home = tmp_dir("full-home");
        let repo = tmp_dir("full-repo");
        let cwd = repo.to_string_lossy().to_string();
        let h = home.to_string_lossy().to_string();

        let key = project_dir_key(&cwd);
        write(
            &home,
            &format!(".claude/projects/{key}/memory/MEMORY.md"),
            "- [daemon topology](t.md) — the daemon IS the app\n- [second](s.md) — more\n",
        );
        write(&home, ".claude/CLAUDE.md", "line1\nline2\nline3\n");
        write(&repo, "CLAUDE.md", "repo rules\n");
        write(
            &repo,
            ".claude/skills/release/SKILL.md",
            "---\nname: release\ndescription: cut a term.hut release\n---\n",
        );
        write(
            &home,
            ".claude/skills/dataviz/SKILL.md",
            "---\nname: dataviz\ndescription: chart form\n---\n",
        );
        write(
            &home,
            ".claude/plugins/cache/market/impeccable/skills/impeccable/SKILL.md",
            "---\nname: impeccable\ndescription: design review\n---\n",
        );
        write(
            &repo,
            ".claude/settings.json",
            r#"{ "hooks": { "PreToolUse": [ { "matcher": "impeccable", "hooks": [] } ] } }"#,
        );
        write(
            &home,
            ".claude/settings.json",
            r#"{ "hooks": { "Stop": [ { "hooks": [] } ] } }"#,
        );
        write(&repo, ".mcp.json", r#"{ "mcpServers": { "atlassian": {} } }"#);
        write(&home, ".claude.json", r#"{ "mcpServers": { "roam": {} } }"#);

        let v = enumerate(&FixtureFs { home: h.clone() }, &cwd).unwrap();

        assert_eq!(v["memory"]["dir"], json!(format!("{h}/.claude/projects/{key}/memory")));
        assert_eq!(
            v["memory"]["file"],
            json!(format!("{h}/.claude/projects/{key}/memory/MEMORY.md"))
        );
        assert_eq!(v["memory"]["entries"], json!(2));
        assert_eq!(v["memory"]["first"], json!("daemon topology"));

        let files = v["claudeMd"]["files"].as_array().unwrap();
        assert_eq!(files.len(), 2);
        assert_eq!(files[0]["scope"], json!("user"));
        assert_eq!(files[0]["path"], json!(format!("{h}/.claude/CLAUDE.md")));
        assert_eq!(files[0]["lines"], json!(3));
        assert_eq!(files[1]["scope"], json!("project"));
        assert_eq!(files[1]["lines"], json!(1));
        assert_eq!(v["claudeMd"]["repoPath"], json!(format!("{cwd}/CLAUDE.md")));

        let skills = v["skills"].as_array().unwrap();
        let by_name: Vec<(&str, &str)> = skills
            .iter()
            .map(|s| (s["name"].as_str().unwrap(), s["source"].as_str().unwrap()))
            .collect();
        assert_eq!(
            by_name,
            vec![("release", "project"), ("dataviz", "user"), ("impeccable", "plugin")],
            "skills list in project → user → plugin precedence order"
        );
        assert_eq!(
            skills[0]["path"],
            json!(format!("{cwd}/.claude/skills/release/SKILL.md")),
            "a skill row carries the SKILL.md path the card opens"
        );

        let hooks = v["hooks"].as_array().unwrap();
        assert_eq!(hooks.len(), 2);
        assert_eq!(hooks[0]["event"], json!("PreToolUse"));
        assert_eq!(hooks[0]["matcher"], json!("impeccable"));
        assert_eq!(hooks[0]["file"], json!(format!("{cwd}/.claude/settings.json")));
        assert_eq!(hooks[1]["event"], json!("Stop"));
        assert_eq!(hooks[1]["file"], json!(format!("{h}/.claude/settings.json")));

        let mcp = v["mcpServers"].as_array().unwrap();
        assert_eq!(mcp.len(), 2);
        assert_eq!(mcp[0]["name"], json!("atlassian"));
        assert_eq!(mcp[0]["source"], json!("project"));
        assert_eq!(mcp[0]["file"], json!(format!("{cwd}/.mcp.json")));
        assert_eq!(mcp[1]["name"], json!("roam"));
        assert_eq!(mcp[1]["source"], json!("user"));

        std::fs::remove_dir_all(&home).ok();
        std::fs::remove_dir_all(&repo).ok();
    }

    /// A bare anchor — empty home, empty repo — enumerates cleanly to the
    /// card's empty states rather than erroring: memory absent, no CLAUDE.md
    /// anywhere (but the repo create-target still present), nothing else.
    #[test]
    fn enumerate_of_a_bare_tree_yields_empty_sections_not_errors() {
        let home = tmp_dir("bare-home");
        let repo = tmp_dir("bare-repo");
        let cwd = repo.to_string_lossy().to_string();

        let v = enumerate(&FixtureFs { home: home.to_string_lossy().to_string() }, &cwd).unwrap();

        assert_eq!(v["memory"]["file"], json!(null));
        assert_eq!(v["memory"]["entries"], json!(0));
        assert_eq!(v["claudeMd"]["files"], json!([]));
        assert_eq!(
            v["claudeMd"]["repoPath"],
            json!(format!("{cwd}/CLAUDE.md")),
            "the empty state still needs the path ↵ would create"
        );
        assert_eq!(v["skills"], json!([]));
        assert_eq!(v["hooks"], json!([]));
        assert_eq!(v["mcpServers"], json!([]));

        std::fs::remove_dir_all(&home).ok();
        std::fs::remove_dir_all(&repo).ok();
    }

    /// A skill directory without frontmatter still lists (dir name, empty
    /// description) — third-party skills aren't always well-formed.
    #[test]
    fn a_frontmatterless_skill_falls_back_to_its_directory_name() {
        let home = tmp_dir("skill-home");
        let repo = tmp_dir("skill-repo");
        write(&repo, ".claude/skills/adhoc/SKILL.md", "just instructions, no fence\n");

        let v = enumerate(
            &FixtureFs { home: home.to_string_lossy().to_string() },
            &repo.to_string_lossy(),
        )
        .unwrap();
        assert_eq!(v["skills"][0]["name"], json!("adhoc"));
        assert_eq!(v["skills"][0]["description"], json!(""));

        std::fs::remove_dir_all(&home).ok();
        std::fs::remove_dir_all(&repo).ok();
    }

    /// Corrupt settings/.mcp.json files are skipped, not fatal: one broken
    /// JSON file must not blank the whole card.
    #[test]
    fn corrupt_json_files_are_skipped_not_fatal() {
        let home = tmp_dir("corrupt-home");
        let repo = tmp_dir("corrupt-repo");
        write(&repo, ".claude/settings.json", "{ not json");
        write(&repo, ".mcp.json", "also not json");
        write(
            &home,
            ".claude/settings.json",
            r#"{ "hooks": { "Stop": [] } }"#,
        );

        let v = enumerate(
            &FixtureFs { home: home.to_string_lossy().to_string() },
            &repo.to_string_lossy(),
        )
        .unwrap();
        assert_eq!(v["hooks"].as_array().unwrap().len(), 1, "the good file still lists");
        assert_eq!(v["mcpServers"], json!([]));

        std::fs::remove_dir_all(&home).ok();
        std::fs::remove_dir_all(&repo).ok();
    }

    // --- routing shape (the SSH arm) ---
    //
    // The remote impl swaps in a different home() and byte source; enumerate
    // itself must therefore derive every path it touches from fs.home() and
    // the cwd argument — never from this process's $HOME or local disk. A
    // recording mock with a foreign home proves exactly that, which is what
    // makes the SFTP/exec arm correct by construction.

    struct RecordingFs {
        home: String,
        reads: std::sync::Mutex<Vec<String>>,
        lists: std::sync::Mutex<Vec<String>>,
    }
    impl ContextFs for RecordingFs {
        fn home(&self) -> Result<String, String> {
            Ok(self.home.clone())
        }
        fn read(&self, path: &str) -> Result<Option<String>, String> {
            self.reads.lock().unwrap().push(path.to_string());
            Ok(None)
        }
        fn subdirs(&self, path: &str) -> Vec<String> {
            self.lists.lock().unwrap().push(path.to_string());
            vec![]
        }
    }

    #[test]
    fn every_path_touched_is_rooted_in_the_anchor_hosts_home_or_cwd() {
        let fs = RecordingFs {
            home: "/remote/home/dev".into(),
            reads: Default::default(),
            lists: Default::default(),
        };
        let v = enumerate(&fs, "/srv/repos/term.hut").unwrap();

        let reads = fs.reads.lock().unwrap();
        let lists = fs.lists.lock().unwrap();
        assert!(!reads.is_empty() && !lists.is_empty());
        for p in reads.iter().chain(lists.iter()) {
            assert!(
                p.starts_with("/remote/home/dev/") || p.starts_with("/srv/repos/term.hut/"),
                "enumerate touched a path outside the anchor host's home/cwd: {p} — the SSH \
                 arm would read the wrong machine"
            );
        }
        // And the returned paths point at that host too — the card must open
        // remote files for a remote anchor, never local ones.
        assert_eq!(
            v["memory"]["dir"],
            json!("/remote/home/dev/.claude/projects/-srv-repos-term-hut/memory")
        );
        assert_eq!(v["claudeMd"]["repoPath"], json!("/srv/repos/term.hut/CLAUDE.md"));
    }

    /// The trailing-slash spellings an anchor can arrive in ("/repo/", home
    /// "…/") must not double up separators in the derived paths.
    #[test]
    fn trailing_slashes_on_home_and_cwd_normalize_away() {
        let fs = RecordingFs {
            home: "/remote/home/dev/".into(),
            reads: Default::default(),
            lists: Default::default(),
        };
        let v = enumerate(&fs, "/srv/repo/").unwrap();
        assert_eq!(v["cwd"], json!("/srv/repo"));
        assert_eq!(v["claudeMd"]["repoPath"], json!("/srv/repo/CLAUDE.md"));
        for p in fs.reads.lock().unwrap().iter() {
            assert!(!p.contains("//"), "doubled separator in {p}");
        }
    }
}
