//! (not dispatched): what install writes for Claude and around it: kit's hook table and how a
//! kit command is recognised, the CLAUDE.md block, the skills and workflows links, jj's conf.d
//! file, and where the installed binary lives. A helper of install and uninstall, not a command.
//!
//! Python: kit/bin/kit:HOOKS, KIT_COMMAND, kit_hook_command, kit_statusline_command,
//! strip_kit_hooks, link, managed_block, link_skills, link_workflows, jj_config.
//!
//! The hooks, the status line, `~/.local/bin/kit`, the merge drivers, jj's merge tools and the
//! reap schedule all run the Rust binary, copied to `~/.local/libexec/kit/kit` ([`installed_bin`]):
//! `'<home>/.local/libexec/kit/kit' hook guard`. A `python-kit` link beside it names the Python
//! kit the binary falls back to for what isn't ported (crate::shim).

use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use regex::Regex;

use crate::core::jj;
use crate::core::pyjson::{self, Py};
use crate::core::run::git;
use crate::core::state::config_home;

use super::install::Record;

/// One kit hook: event, kit hook name, extra hook fields, matcher.
pub type Hook = (&'static str, &'static str, &'static [(&'static str, HookField)], Option<&'static str>);

/// kit's hooks (kit:HOOKS).
pub const HOOKS: [Hook; 9] = [
    ("PreToolUse", "guard", &[("timeout", HookField::Int(30))], Some("Bash|EnterWorktree|Write|Edit|MultiEdit|NotebookEdit")),
    ("WorktreeCreate", "worktree-create", &[], None),
    ("WorktreeRemove", "worktree-remove", &[], None),
    ("Stop", "stop", &[("timeout", HookField::Int(120))], None),
    ("SubagentStop", "subagent-stop", &[("timeout", HookField::Int(120))], None),
    ("PostToolUse", "post-tool", &[("async", HookField::Bool(true)), ("timeout", HookField::Int(300))], Some("Edit|Write|MultiEdit|NotebookEdit|Bash")),
    ("SessionStart", "context", &[("timeout", HookField::Int(5))], None),
    ("UserPromptSubmit", "prompt", &[("timeout", HookField::Int(5))], None),
    ("SessionEnd", "session-end", &[("timeout", HookField::Int(5))], None),
];

/// A hook entry's extra field value.
#[derive(Debug, Clone, Copy)]
pub enum HookField {
    Int(i64),
    Bool(bool),
}

impl From<HookField> for Py {
    fn from(f: HookField) -> Py {
        match f {
            HookField::Int(n) => Py::Int(n),
            HookField::Bool(b) => Py::Bool(b),
        }
    }
}

/// The ops profile's deny list (kit:DENY).
pub const DENY: [&str; 4] = [
    "Bash(git push --force *)",
    "Bash(git push -f *)",
    "Bash(git push --no-verify *)",
    "Bash(git commit --no-verify *)",
];
/// The ops profile's tools on PATH (kit:TOOLS), linked from kit/bin.
pub const TOOLS: [&str; 3] = ["repo-standard", "spaces-migrate", "spacer-runner"];
pub const BEGIN: &str = "<!-- devkit:begin -->";
pub const END: &str = "<!-- devkit:end -->";

// kit's own hook and statusline commands, wherever kit lived when it wrote them: the Python kit's
// `'<python>' '<path>/bin/kit' hook <name>` (python optional) and this binary's
// `'<home>/.local/libexec/kit/kit' hook <name>`, quoted or not.
const KIT_PATH: &str = r"/(?:bin/kit|libexec/kit/kit)";
static KIT_COMMAND: LazyLock<Regex> = LazyLock::new(|| {
    let kit = format!(r#"(?:'[^']*{KIT_PATH}'|"[^"]*{KIT_PATH}"|[^\s'"]*{KIT_PATH})"#);
    let py = r#"(?:'[^']*'|"[^"]*"|[^\s'"]+)"#;
    Regex::new(&format!(r"^\s*(?:{py}\s+)?{kit}\s+(?:hook\s+([\w-]+)|(statusline))\s*$")).unwrap()
});

/// True for a kit hook command from any kit checkout or install. `legacy`: a path whose every
/// hook command is kit's (the current checkout, so its pre-`kit hook` scripts go too).
pub fn kit_hook_command(cmd: &str, legacy: Option<&str>) -> bool {
    if let Some(m) = KIT_COMMAND.captures(cmd) {
        return m.get(1).is_some();
    }
    legacy.is_some_and(|l| !l.is_empty() && cmd.contains(l) && !cmd.trim_end().ends_with("statusline"))
}

/// True for kit's status line command, from any kit checkout or install.
pub fn kit_statusline_command(cmd: &str, legacy: Option<&str>) -> bool {
    if let Some(m) = KIT_COMMAND.captures(cmd) {
        return m.get(2).is_some();
    }
    legacy.is_some_and(|l| !l.is_empty() && cmd.contains(l) && cmd.trim_end().ends_with("statusline"))
}

fn command_of(h: &Py) -> String {
    h.get("command").and_then(Py::as_str).unwrap_or("").to_string()
}

/// One event's entries without kit's hook commands; an entry left with none is dropped.
pub fn strip_kit_hooks(entries: &Py, legacy: Option<&str>) -> Py {
    let Py::List(entries) = entries else { return entries.clone() };
    let mut out = Vec::new();
    for e in entries {
        let hs: Vec<Py> = match e.get("hooks") {
            Some(Py::List(hs)) => hs.clone(),
            _ => Vec::new(),
        };
        let keep: Vec<Py> = hs.iter().filter(|h| !kit_hook_command(&command_of(h), legacy)).cloned().collect();
        if keep.len() == hs.len() {
            out.push(e.clone());
        } else if !keep.is_empty() {
            let mut e = e.clone();
            e.set("hooks", Py::List(keep));
            out.push(e);
        }
    }
    Py::List(out)
}

/// A path as one shell word: `'<path>'` (the Python kit's spelling), a `'` inside closed and reopened.
pub fn sh_word(p: &Path) -> String {
    format!("'{}'", p.to_string_lossy().replace('\'', "'\"'\"'"))
}

/// The Python kit's checkout (`kit/`): where the skills, workflows, CLAUDE.md and tools are.
pub fn kit_root() -> Result<PathBuf, String> {
    let py = crate::shim::kit_py()?;
    let py = std::fs::canonicalize(&py).unwrap_or(py);
    py.parent().and_then(Path::parent).map(Path::to_path_buf).ok_or_else(|| format!("{}: no kit checkout", py.display()))
}

/// Where install puts the binary: `~/.local/libexec/kit/kit`. Everything install writes runs it.
pub fn installed_bin(home: &Path) -> PathBuf {
    home.join(".local").join("libexec").join("kit").join("kit")
}

/// dest → src. An earlier link is replaced; a real file is the user's and wins, or with
/// `aside_real` is moved to `<name>.pre-devkit` (put back by uninstall).
pub fn link(rec: &mut Record, dest: &Path, src: &Path, aside_real: bool) -> std::io::Result<()> {
    let mut aside = None;
    if dest.is_symlink() {
        std::fs::remove_file(dest)?;
    } else if dest.exists() {
        if !aside_real {
            return Ok(());
        }
        let a = dest.with_file_name(format!("{}.pre-devkit", crate::core::repo::name_of(dest)));
        std::fs::rename(dest, &a)?;
        aside = Some(a);
    }
    std::os::unix::fs::symlink(src, dest)?;
    rec.push(
        "links",
        crate::pyobj! {
            "path" => dest.to_string_lossy().as_ref(),
            "target" => src.to_string_lossy().as_ref(),
            "aside" => aside.map(|a| a.to_string_lossy().into_owned()),
        },
    );
    Ok(())
}

/// Keeps `body` between devkit markers in `path` (the global CLAUDE.md); text outside them is the user's.
pub fn managed_block(path: &Path, body: &str) -> std::io::Result<()> {
    let text = if path.is_file() { std::fs::read_to_string(path)? } else { String::new() };
    std::fs::create_dir_all(path.parent().unwrap_or(Path::new(".")))?;
    std::fs::write(path, with_block(&text, body))
}

/// `text` with kit's block set to `body` (replaced in place, else appended).
pub fn with_block(text: &str, body: &str) -> String {
    let block = format!("{BEGIN}\n{}\n{END}", body.trim());
    match (text.find(BEGIN), text.find(END)) {
        (Some(i), Some(j)) if j > i => format!("{}{block}{}", &text[..i], &text[j + END.len()..]),
        _ => format!("{}\n\n{block}\n", text.trim_end()).trim_start().to_string(),
    }
}

/// `text` without kit's block, or None when it has none: (the rest, stripped; empty means the
/// file goes).
pub fn without_block(text: &str, begin: &str, end: &str) -> Option<String> {
    let i = text.find(begin)?;
    let j = text.find(end)?;
    if j <= i {
        return None;
    }
    let rest = format!("{}\n\n{}", text[..i].trim_end_matches('\n'), text[j + end.len()..].trim_start_matches('\n'));
    Some(rest.trim().to_string())
}

fn sorted_glob(pattern: &str) -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = glob::glob(pattern).map(|g| g.flatten().collect()).unwrap_or_default();
    v.sort();
    v
}

/// Links each of kit's Claude skills (claude/skills/<name>) into ~/.claude/skills; a skill of the
/// user's own by that name wins.
pub fn link_skills(home: &Path, kit: &Path, rec: &mut Record) -> std::io::Result<()> {
    let skills = home.join(".claude").join("skills");
    std::fs::create_dir_all(&skills)?;
    let pat = format!("{}/*/SKILL.md", glob::Pattern::escape(&kit.join("claude").join("skills").to_string_lossy()));
    for src in sorted_glob(&pat) {
        let dir = src.parent().unwrap_or(Path::new("."));
        link(rec, &skills.join(dir.file_name().unwrap_or_default()), dir, false)?;
    }
    Ok(())
}

/// Links kit's Claude Code workflows (claude/workflows/<name>.js) into ~/.claude/workflows; a
/// workflow of the user's own by that name wins.
pub fn link_workflows(home: &Path, kit: &Path, rec: &mut Record) -> std::io::Result<()> {
    let dest = home.join(".claude").join("workflows");
    std::fs::create_dir_all(&dest)?;
    let pat = format!("{}/*.js", glob::Pattern::escape(&kit.join("claude").join("workflows").to_string_lossy()));
    for src in sorted_glob(&pat) {
        link(rec, &dest.join(src.file_name().unwrap_or_default()), &src, false)?;
    }
    Ok(())
}

/// The text of ~/.config/jj/conf.d/devkit.toml: kit's merge drivers as jj merge tools run by
/// `kit_argv`, stale workspaces updated by themselves (`stale`: this jj has the option), and for
/// agents (CLAUDECODE set) no pager, colour or editor and git-style conflict markers.
pub fn jj_config_text(kit_argv: &[String], stale: bool) -> String {
    let mut lines: Vec<String> =
        vec!["# Written by devkit's `kit install` on every run: change bin/kit (jj_config), not this file.".into(), String::new()];
    for (name, value) in jj::tool_config(kit_argv) {
        let (section, key) = name.rsplit_once('.').unwrap_or(("", &name));
        if key == "program" {
            lines.push(format!("[{section}]"));
            lines.push(format!("{key} = {value}"));
        } else {
            lines.push(format!("{key} = {value}"));
            lines.push(String::new());
        }
    }
    if stale {
        lines.extend(["[snapshot]", "auto-update-stale = true", ""].map(String::from));
    }
    lines.push("[[--scope]]".into());
    lines.push(format!("--when.environments = {}", pyjson::dumps(&Py::from(vec!["CLAUDECODE"]))));
    lines.extend(
        ["[--scope.ui]", "paginate = \"never\"", "color = \"never\"", "editor = \"false\"", "conflict-marker-style = \"git\"", ""]
            .map(String::from),
    );
    lines.join("\n")
}

/// Writes jj's conf.d/devkit.toml (rewritten on every install) and, when jj has no identity, sets
/// git's (recorded in `rec`'s jj_config). The path, or None when jj isn't installed.
pub fn jj_config(home: &Path, kit_argv: &[String], rec: &mut Record) -> std::io::Result<Option<PathBuf>> {
    if jj::binary().is_none() {
        return Ok(None);
    }
    let path = config_home().join("jj").join("conf.d").join("devkit.toml");
    let stale = jj::out(home, &["config", "list", "--include-defaults", "snapshot.auto-update-stale"], false)
        .is_some_and(|s| !s.trim().is_empty());
    std::fs::create_dir_all(path.parent().unwrap_or(Path::new(".")))?;
    std::fs::write(&path, jj_config_text(kit_argv, stale))?;
    for key in ["user.name", "user.email"] {
        let have = jj::out(home, &["config", "get", key], false).unwrap_or_default();
        let value = git(home, &["config", "--global", key]).unwrap_or_default();
        if have.trim().is_empty()
            && !value.is_empty()
            && jj::run(home, &["config", "set", "--user", key, &value], false, &[]).ok()
        {
            rec.push("jj_config", crate::pyobj! { "key" => key, "value" => value.as_str() });
        }
    }
    Ok(Some(path))
}

#[cfg(test)]
mod tests {
    use super::*;

    const OLD: [(&str, bool); 8] = [
        ("'/usr/bin/python3' '/Users/x/code/devkit/bin/kit' hook stop", true),
        ("/opt/homebrew/bin/python3 /Users/x/code/devkit/bin/kit hook guard", true),
        ("\"/py 3/python\" \"/a b/kit/bin/kit\" hook post-tool", true),
        ("/home/x/devkit/bin/kit hook context", true),
        ("echo mine", false),
        ("'/py' '/x/bin/kitty' hook stop", false),
        ("'/py' '/x/bin/kit' statusline", false),
        ("'/py' '/x/bin/kit' hook stop; rm -rf /", false),
    ];

    #[test]
    fn recognises_kit_hooks_from_any_checkout() {
        for (cmd, want) in OLD {
            assert_eq!(kit_hook_command(cmd, None), want, "{cmd}");
        }
        assert!(kit_statusline_command("'/py' '/old/devkit/bin/kit' statusline", None));
        assert!(kit_statusline_command("/py /old/devkit/bin/kit statusline", None));
        assert!(!kit_statusline_command("my-line", None));
        assert!(!kit_statusline_command("'/py' '/old/bin/kit' hook stop", None));
    }

    #[test]
    fn recognises_the_installed_binary() {
        let bin = installed_bin(Path::new("/Users/x"));
        let cmd = format!("{} hook guard", sh_word(&bin));
        assert_eq!(cmd, "'/Users/x/.local/libexec/kit/kit' hook guard");
        assert!(kit_hook_command(&cmd, None));
        assert!(kit_hook_command("/home/y/.local/libexec/kit/kit hook stop", None));
        assert!(kit_statusline_command(&format!("{} statusline", sh_word(&bin)), None));
        assert!(!kit_hook_command("'/x/libexec/kit/kitty' hook stop", None));
        assert!(!kit_hook_command("'/x/libexec/kit/kit' hook stop && evil", None));
    }

    #[test]
    fn legacy_paths_catch_old_scripts() {
        assert!(kit_hook_command("\"/a/kit/hooks/worktree-create.sh\"", Some("/a/kit")));
        assert!(!kit_hook_command("\"/a/kit/hooks/worktree-create.sh\"", Some("/b/kit")));
        assert!(kit_statusline_command("/a/kit/old statusline", Some("/a/kit")));
    }

    #[test]
    fn strips_only_kits_hooks() {
        let entries = pyjson::loads(
            r#"[{"hooks": [{"type": "command", "command": "'/p' '/o/bin/kit' hook stop"}]},
                {"hooks": [{"type": "command", "command": "echo mine"}]},
                {"matcher": "Bash", "hooks": [{"type": "command", "command": "/o/bin/kit hook guard"},
                                              {"type": "command", "command": "my-guard"}]}]"#,
        )
        .unwrap();
        let out = strip_kit_hooks(&entries, None);
        assert_eq!(
            pyjson::dumps(&out),
            r#"[{"hooks": [{"type": "command", "command": "echo mine"}]}, {"matcher": "Bash", "hooks": [{"type": "command", "command": "my-guard"}]}]"#
        );
    }

    #[test]
    fn managed_block_keeps_the_users_text() {
        let once = with_block("# mine\n", "rules\n");
        assert_eq!(once, "# mine\n\n<!-- devkit:begin -->\nrules\n<!-- devkit:end -->\n");
        assert_eq!(with_block(&once, "new"), "# mine\n\n<!-- devkit:begin -->\nnew\n<!-- devkit:end -->\n");
        assert_eq!(with_block("", "x"), "<!-- devkit:begin -->\nx\n<!-- devkit:end -->\n");
        assert_eq!(without_block(&once, BEGIN, END).as_deref(), Some("# mine"));
        assert_eq!(without_block(&with_block("", "x"), BEGIN, END).as_deref(), Some(""));
        assert_eq!(without_block("# mine\n", BEGIN, END), None);
    }

    #[test]
    fn jj_config_names_the_binary() {
        let text = jj_config_text(&["/h/.local/libexec/kit/kit".into()], true);
        assert!(text.starts_with("# Written by devkit's `kit install`"));
        assert!(text.contains("[merge-tools.kit-union-sorted]\nprogram = \"/h/.local/libexec/kit/kit\"\nmerge-args = [\"merge-driver\", \"jj-union-sorted\", \"$base\", \"$left\", \"$right\", \"$output\", \"$path\"]\n\n"));
        assert!(text.contains("[snapshot]\nauto-update-stale = true\n"));
        assert!(text.ends_with("[[--scope]]\n--when.environments = [\"CLAUDECODE\"]\n[--scope.ui]\npaginate = \"never\"\ncolor = \"never\"\neditor = \"false\"\nconflict-marker-style = \"git\"\n"));
        assert!(!jj_config_text(&["k".into()], false).contains("[snapshot]"));
    }

    #[test]
    fn links_replace_links_and_keep_or_move_real_files() {
        let tmp = std::env::temp_dir().join(format!("kit-link-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        let src = tmp.join("src");
        std::fs::write(&src, "kit").unwrap();
        let mut rec = Record::blank();
        let mine = tmp.join("mine");
        std::fs::write(&mine, "user").unwrap();
        link(&mut rec, &mine, &src, false).unwrap();
        assert!(!mine.is_symlink());
        link(&mut rec, &mine, &src, true).unwrap();
        assert!(mine.is_symlink());
        assert_eq!(std::fs::read_to_string(tmp.join("mine.pre-devkit")).unwrap(), "user");
        link(&mut rec, &mine, &src, true).unwrap(); // a link again: replaced, nothing moved aside
        let links = rec.0.get("links").unwrap();
        let Py::List(l) = links else { panic!() };
        assert_eq!(l.len(), 2);
        assert_eq!(l[1].get("aside"), Some(&Py::Null));
        std::fs::remove_dir_all(&tmp).unwrap();
    }
}
