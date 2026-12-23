// The `mods` capability's messages: what the Claude Code mods in a pane
// (claude-mods/) report to Conch's own chrome, the Claude button and its
// card sidebar (ui/src/claudeModsBar.js), and a card's button on its way
// back. The host's half is conch-server's `mods` module: each mod holds a
// `conch mod link <mod>` child, which listens on a socket of its own beside
// the holders, and a viewer (the daemon for its clients, the app for its own
// machine's panes) connects to the sockets of the panes it watches.
//
// - `mods.watch{pane, client, shows, fresh, gone}`: `client` (one tab's
//   view of the pane) watches the pane's mods for `LEASE`; it says so again
//   every `RENEW`. `shows` is the mods whose card it draws: null while it
//   doesn't know (it only listens), empty for a client with no sidebar (a
//   phone). `fresh` asks for the current set again; `gone` ends the watch.
// - `mods.changed{pane, now, mods}`: the pane's whole set of reports, each
//   time it changes, `now` the host's clock (Unix ms).
// - `mods.act{pane, mod, action, target}`: a card's button, to that mod.
//   Answered once the mod's link has it.
//
// A Claude session `claude agents` runs is in no pane: Claude Code's own
// daemon hosts it, and a pane shows it while `claude agents` or `claude
// attach` has it open. Its mods' links are under its job's name instead of a
// pane's, `job:<id>` ([`job_pane`]), and a viewer whose pane shows that job
// (the page reads the id off the screen, ui/src/claudeJob.js) watches and
// acts on that name as it would the pane's. So a server or an app from
// before jobs needs nothing: one never hears the name, the other finds no
// link by it.
//
// A mod leaves the terminal only while a card stands in for it: [`shown`].
// Everything in a report comes from a program in a pane, so it is checked
// and cut down ([`clean_report`]) wherever it crosses from one process to
// another, and the page only ever draws it as text.

use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// Request names, as `caps::mods_requests` lists them.
pub const WATCH: &str = "mods.watch";
pub const ACT: &str = "mods.act";

/// Event names, as `caps::MODS_EVENTS` lists them.
pub const CHANGED: &str = "mods.changed";

/// How long a watch lasts unless said again, and how often it is: a client
/// that went away gives the terminal its bands back within `LEASE`.
pub const LEASE: Duration = Duration::from_secs(15);
pub const RENEW: Duration = Duration::from_secs(5);

/// The longest report, as JSON.
pub const MAX_REPORT: usize = 48 * 1024;
/// The most mods one pane's set holds.
pub const MAX_MODS: usize = 24;
/// What one report may hold: list items and keys, a string's characters, and
/// how deep it nests.
const MAX_ITEMS: usize = 256;
const MAX_TEXT: usize = 2000;
const MAX_DEPTH: usize = 6;

/// `mods.watch` args.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Watch {
    pub pane: String,
    pub client: String,
    #[serde(default)]
    pub shows: Option<Vec<String>>,
    #[serde(default)]
    pub fresh: bool,
    #[serde(default)]
    pub gone: bool,
}

/// `mods.act` args.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Act {
    pub pane: String,
    #[serde(rename = "mod")]
    pub module: String,
    pub action: String,
    #[serde(default)]
    pub target: Option<String>,
}

/// `mods.changed`'s payload. Each report is `{ id: <mod>, …its own fields }`
/// (ui/src/claudeModsModel.js lists them).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Changed {
    pub pane: String,
    pub now: u64,
    pub mods: Vec<Value>,
}

/// Whether `name` can be a mod's: a plugin name, short and plain.
pub fn is_name(name: &str) -> bool {
    (1..=64).contains(&name.len())
        && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && !name.starts_with('-')
}

/// What the links of background job `id` are watched as, in a message's
/// `pane`; None when `id` is no job's (Claude Code's are 8 hex digits). No
/// pane's id has a colon.
pub fn job_pane(id: &str) -> Option<String> {
    (id.len() == 8 && id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))).then(|| format!("job:{id}"))
}

/// Whether an action or its target can be sent on: short, one line, no
/// control characters.
pub fn is_word(text: &str, max: usize) -> bool {
    !text.is_empty() && text.chars().count() <= max && !text.chars().any(char::is_control)
}

/// Whether `act` may be sent to a mod.
pub fn act_ok(act: &Act) -> bool {
    is_name(&act.module) && is_word(&act.action, 32) && act.target.as_deref().is_none_or(|t| is_word(t, 200))
}

/// Mod `name`'s report as it may travel: an object under the name of the mod
/// that sent it (never another's), its strings free of control characters and
/// cut, its lists and nesting bounded. None when it is no object or still too
/// long.
pub fn clean_report(name: &str, report: &Value) -> Option<Value> {
    fn text(s: &str) -> String {
        s.chars().filter(|c| !c.is_control()).take(MAX_TEXT).collect()
    }
    fn clean(v: &Value, depth: usize) -> Value {
        match v {
            Value::String(s) => Value::String(text(s)),
            Value::Array(_) | Value::Object(_) if depth == 0 => Value::Null,
            Value::Array(list) => Value::Array(list.iter().take(MAX_ITEMS).map(|x| clean(x, depth - 1)).collect()),
            Value::Object(map) => {
                Value::Object(map.iter().take(MAX_ITEMS).map(|(k, x)| (text(k), clean(x, depth - 1))).collect())
            }
            other => other.clone(),
        }
    }
    if !is_name(name) || !report.is_object() {
        return None;
    }
    let mut out: Map<String, Value> = match clean(report, MAX_DEPTH) {
        Value::Object(m) => m,
        _ => return None,
    };
    out.insert("id".into(), Value::String(name.into()));
    let out = Value::Object(out);
    (out.to_string().len() <= MAX_REPORT).then_some(out)
}

/// What a pane's viewers together say about mod `name`: Some(false) if one
/// that knows what it draws has no card for it (its person sees only the
/// terminal), else Some(true) if one has, else None (nobody knows yet).
pub fn verdict<'a>(viewers: impl IntoIterator<Item = Option<&'a [String]>>, name: &str) -> Option<bool> {
    all(viewers.into_iter().map(|shows| shows.map(|s| s.iter().any(|m| m == name))))
}

/// [`verdict`] of what several viewers said each: one no is a no.
pub fn all(said: impl IntoIterator<Item = Option<bool>>) -> Option<bool> {
    said.into_iter().flatten().reduce(|a, b| a && b)
}

/// Whether a mod may leave the terminal: only when every viewer that knows
/// shows its card, and at least one does.
pub fn shown(said: impl IntoIterator<Item = Option<bool>>) -> bool {
    all(said) == Some(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_mod_leaves_the_terminal_only_while_every_viewer_that_knows_shows_it() {
        assert!(!shown([]));
        assert!(!shown([None]));
        assert!(shown([Some(true)]));
        assert!(shown([Some(true), None]));
        // A phone on the same pane sees only the terminal.
        assert!(!shown([Some(true), Some(false)]));
    }

    #[test]
    fn a_viewers_list_speaks_for_each_mod() {
        let desk = vec!["conch-a".to_string()];
        let phone: Vec<String> = vec![];
        assert_eq!(verdict([Some(desk.as_slice())], "conch-a"), Some(true));
        assert_eq!(verdict([Some(desk.as_slice())], "conch-new"), Some(false), "an app from before its card");
        assert_eq!(verdict([Some(desk.as_slice()), Some(phone.as_slice())], "conch-a"), Some(false));
        assert_eq!(verdict([None], "conch-a"), None);
    }

    #[test]
    fn a_report_is_its_own_mods_and_bounded() {
        let r = clean_report("conch-a", &json!({ "id": "conch-b", "t": "a\u{1b}[31m\nb", "l": vec![1; 1000] })).unwrap();
        assert_eq!(r["id"], "conch-a");
        assert_eq!(r["t"], "a[31mb");
        assert_eq!(r["l"].as_array().unwrap().len(), MAX_ITEMS);
        let mut deep = json!(1);
        for _ in 0..50 {
            deep = json!([deep]);
        }
        assert!(clean_report("conch-a", &json!({ "d": deep })).unwrap().to_string().len() < 60);
        assert_eq!(clean_report("conch-a", &json!({ "s": "x".repeat(9000) })).unwrap()["s"].as_str().unwrap().len(), MAX_TEXT);
        assert_eq!(clean_report("conch-a", &json!({ "l": vec!["x".repeat(2000); 200] })), None, "too long whole");
        assert_eq!(clean_report("conch-a", &json!([1])), None);
        for bad in ["", "A", "../x", "a b", "-a"] {
            assert_eq!(clean_report(bad, &json!({})), None, "{bad:?}");
        }
    }

    #[test]
    fn a_job_is_eight_hex_digits() {
        assert_eq!(job_pane("d7fe4c93").as_deref(), Some("job:d7fe4c93"));
        for bad in ["", "d7fe4c9", "d7fe4c931", "D7FE4C93", "d7fe4c9g", "../../ab", "d7fe4c9\n", "é7fe4c9"] {
            assert_eq!(job_pane(bad), None, "{bad:?}");
        }
    }

    /// conch-chat's deepest parts (claude-mods/plugins/conch-chat): a row's
    /// text and diff, a question's options. Any deeper would arrive as null.
    #[test]
    fn a_chats_rows_and_questions_arrive_whole() {
        let report = json!({
            "id": "conch-chat",
            "rows": [{ "n": 0, "rev": 1, "who": "claude", "parts": [{ "k": "tool", "t": ["a\u{2028}b"], "d": ["-x", "+\u{e009}y"] }] }],
            "ask": { "id": "q", "qs": [{ "q": ["Which?"], "opts": [{ "l": "bun", "d": "" }] }] },
            "commands": [["context", "Show usage"]],
            "whole": { "n": 0, "p": 0, "t": ["all"] },
        });
        assert_eq!(clean_report("conch-chat", &report), Some(report));
    }

    #[test]
    fn an_action_is_one_short_word_for_one_mod() {
        let act = |action: &str, target: Option<&str>| {
            act_ok(&Act { pane: "p".into(), module: "conch-a".into(), action: action.into(), target: target.map(String::from) })
        };
        assert!(act("allow", None) && act("stop", Some("dev")));
        assert!(!act("", None) && !act("a\nb", None) && !act("stop", Some("\u{1b}")) && !act(&"x".repeat(33), None));
    }
}
