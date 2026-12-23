// `th api list` / `th api describe` (#60): this daemon's methods, the cap
// table's (`hut_proto::api::methods`, served as `handlers::SERVED` says)
// behind the `ctl.sock` verbs. A daemon answers the list over `ctl.sock`
// (`api.list`), so `th` shows what the running daemon serves; with none
// running, `th` shows its own build's.
//
// The tests below keep every example honest against what reads it: the ctl
// examples parse into `ctl`'s arg types, the layout ones into
// `hut_core::layout`'s ops, `new_agent_launch`'s into its request, and every
// other example's keys are exactly the args its arm reads (the handler
// sources here, and the app's web dispatch for the rows the app runs).

use hut_proto::api::{self, Method, ON_CTL};
use hut_proto::caps::RequestClass;
use serde_json::Value;

use crate::ctl;
use crate::handlers::SERVED;

/// The `ctl.sock` verb that answers [`list`].
pub const LIST: &str = "api.list";

/// A ctl verb's example args.
fn ctl_example(name: &str) -> &'static str {
    match name {
        ctl::SPLIT => r#"{"pane": "hut_sh_a1b2", "dir": "row", "project": null, "cwd": null, "cmd": "cargo test"}"#,
        ctl::SEND => r#"{"pane": "hut_sh_a1b2", "text": "ls\r"}"#,
        ctl::READ => r#"{"pane": "hut_sh_a1b2", "scrollback": 0}"#,
        ctl::WAIT => r#"{"pane": "hut_sh_a1b2", "pattern": "^test result", "timeout_ms": 30000, "scrollback": 0}"#,
        ctl::STATUS => r#"{"pane": "hut_sh_a1b2", "state": "blocked", "kind": "permission", "title": "Claude", "msg": "Allow Bash: cargo test?"}"#,
        ctl::PANES => "{}",
        _ => "{}",
    }
}

/// The ctl verbs: a split, a send and a status change panes; a read, a wait
/// and the list look.
fn ctl_methods() -> Vec<Method> {
    use RequestClass::{Mutation, Read};
    [
        (ctl::SPLIT, Mutation),
        (ctl::SEND, Mutation),
        (ctl::READ, Read),
        (ctl::WAIT, Read),
        (ctl::STATUS, Mutation),
        (ctl::PANES, Read),
    ]
        .into_iter()
        .map(|(name, class)| {
            let example = serde_json::from_str(ctl_example(name)).unwrap_or(Value::Null);
            api::request(name, class, ON_CTL, true, example)
        })
        .collect()
}

/// Every method this build serves or knows: the ctl verbs, then the cap
/// table's.
pub fn methods() -> Vec<Method> {
    let mut out = ctl_methods();
    out.extend(api::methods(&SERVED));
    out
}

/// `api.list`'s reply: this build's version and [`methods`].
pub fn list() -> Value {
    serde_json::json!({ "version": env!("CARGO_PKG_VERSION"), "methods": methods() })
}

#[cfg(test)]
mod tests {
    use super::*;
    use hut_proto::api::{ON_APP, ON_SSH};
    use std::collections::BTreeSet;

    fn example(name: &str) -> Value {
        methods().into_iter().find(|m| m.name == name).unwrap_or_else(|| panic!("{name} not listed")).example
    }

    fn keys(v: &Value) -> BTreeSet<String> {
        v.as_object().unwrap().keys().cloned().collect()
    }

    #[test]
    fn api_ctl_examples_are_their_args() {
        serde_json::from_value::<ctl::SplitArgs>(example(ctl::SPLIT)).unwrap();
        serde_json::from_value::<ctl::SendArgs>(example(ctl::SEND)).unwrap();
        serde_json::from_value::<ctl::ReadArgs>(example(ctl::READ)).unwrap();
        serde_json::from_value::<ctl::WaitArgs>(example(ctl::WAIT)).unwrap();
        serde_json::from_value::<ctl::StatusArgs>(example(ctl::STATUS)).unwrap();
        serde_json::from_value::<ctl::PanesArgs>(example(ctl::PANES)).unwrap();
        // The keys are the arg structs' fields, every one shown.
        let src = include_str!("ctl.rs");
        for (name, ty) in [
            (ctl::SPLIT, "SplitArgs"),
            (ctl::SEND, "SendArgs"),
            (ctl::READ, "ReadArgs"),
            (ctl::WAIT, "WaitArgs"),
            (ctl::STATUS, "StatusArgs"),
        ] {
            let body = &src[src.find(&format!("struct {ty} {{")).unwrap()..];
            let body = &body[..body.find("\n}").unwrap()];
            let fields: BTreeSet<String> = body
                .lines()
                .filter_map(|l| l.trim().strip_prefix("pub(crate) ").or(Some(l.trim())))
                .filter_map(|l| l.split_once(':').map(|(f, _)| f.trim().to_string()))
                .filter(|f| !f.starts_with('#') && !f.contains(' '))
                .collect();
            assert_eq!(keys(&example(name)), fields, "{name}");
        }
    }

    #[test]
    fn api_layout_examples_are_their_ops() {
        use hut_core::layout::{Changed, Op};
        for name in hut_proto::caps::layout_requests().iter().map(|c| c.name).filter(|n| *n != hut_proto::layout::GET) {
            let mut v = example(name);
            assert!(v["project"].is_string(), "{name} names no project");
            v.as_object_mut().unwrap().remove("project");
            v["op"] = Value::from(&name["layout.".len()..]);
            let op: Op = serde_json::from_value(v.clone()).unwrap_or_else(|e| panic!("{name}: {e}"));
            let back = keys(&serde_json::to_value(op).unwrap());
            assert!(keys(&v).is_subset(&back), "{name} has a key its op drops: {v} vs {back:?}");
        }
        let get = example(hut_proto::layout::GET);
        serde_json::from_value::<crate::layout::Get>(get.clone()).unwrap();
        assert_eq!(keys(&get), BTreeSet::from(["project".into(), "since_rev".into()]));
        serde_json::from_value::<Changed>(example(hut_proto::layout::CHANGED)).unwrap();
    }

    #[test]
    fn api_new_agent_launch_example_is_its_request() {
        let v = example("new_agent_launch");
        serde_json::from_value::<hut_core::agents::LaunchRequest>(v.clone()).unwrap();
        assert_eq!(keys(&v), BTreeSet::from(["command", "prompt", "promptPath", "writeOnly"].map(String::from)));
    }

    /// The arm of `cmd` in `src`: from its `"cmd" =>` (or `"cmd" |`) line to
    /// the next arm or the end of its match.
    fn arm<'a>(src: &'a str, cmd: &str) -> Option<&'a str> {
        let lines: Vec<&str> = src.lines().collect();
        let quoted = format!("\"{cmd}\"");
        let is_arm = |l: &str| {
            let t = l.trim_start();
            (t.starts_with('"') && t.contains("=>") && t[..t.find("=>").unwrap()].trim_end().ends_with('"'))
                || t.starts_with("_ ")
                || t.starts_with("_ =>")
        };
        let start = lines.iter().position(|l| {
            let t = l.trim_start();
            is_arm(l) && t[..t.find("=>").unwrap_or(t.len())].split('|').any(|a| a.trim() == quoted)
        })?;
        let end = lines[start + 1..].iter().position(|l| is_arm(l) || l.starts_with('}')).map_or(lines.len(), |i| start + 1 + i);
        Some(&src[lines[..start].iter().map(|l| l.len() + 1).sum::<usize>()..lines[..end].iter().map(|l| l.len() + 1).sum::<usize>()])
    }

    /// The arg names `text` reads: `get("k")`, `path("k")`, `path_str("k")`,
    /// `arg(&a, "k")` and their turbofish forms.
    fn reads(text: &str) -> BTreeSet<String> {
        let re = regex::Regex::new(r#"\b(?:get|path|path_str|arg)(?:::<[^(]*>)?\((?:[^,()"]*, )?"([^"]+)"\)"#).unwrap();
        re.captures_iter(text).map(|c| c[1].to_string()).collect()
    }

    #[test]
    fn api_dispatch_examples_are_the_args_their_arms_read() {
        let handlers = include_str!("handlers.rs");
        let doc_fn = &handlers[handlers.find("fn document_request(").unwrap()..handlers.find("fn agent(").unwrap()];
        // The document's args; `line`/`character` only where an arm asks `at()`.
        let mut doc_base = reads(&doc_fn[..doc_fn.find("match cmd").unwrap()]);
        doc_base.retain(|k| k != "line" && k != "character");
        let app_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../src");
        let app: Vec<String> = ["web/dispatch.rs", "remote/session.rs"]
            .iter()
            .map(|f| std::fs::read_to_string(app_root.join(f)).unwrap_or_else(|e| panic!("{f}: {e}")))
            .collect();
        let mut checked = 0;
        for m in methods() {
            if m.on == ON_CTL || m.kind == "event" || m.name.contains('.') || m.name == "new_agent_launch" {
                continue;
            }
            let read = if m.on == ON_APP || m.on == ON_SSH {
                // The app's arm; `remote_state`/`remote_remedy` share one in
                // dispatch and are read apart in session.rs.
                let arms = app.iter().filter_map(|src| arm(src, &m.name));
                let mut r = arms.clone().map(reads).max_by_key(|r| r.len()).unwrap_or_default();
                // `remote_tailnet`'s arm hands its args to remote/tailnet.rs.
                if arms.into_iter().any(|t| t.contains("tailnet::command(")) {
                    let src = std::fs::read_to_string(app_root.join("remote/tailnet.rs")).unwrap();
                    let body = &src[src.find("fn command(").expect("tailnet::command")..];
                    r.extend(reads(&body[..body.find("\n}\n").unwrap_or(body.len())]));
                }
                r
            } else {
                let text = arm(handlers, &m.name).unwrap_or_else(|| panic!("no arm for {}", m.name));
                let mut r = reads(text);
                if doc_fn.contains(&format!("\"{}\"", m.name)) {
                    r.extend(doc_base.clone());
                }
                if text.contains("at()") {
                    r.extend(["line".into(), "character".into()]);
                }
                if text.contains("target()") {
                    r.extend(["root".into(), "cmd".into()]);
                }
                if text.contains("a.client()") {
                    r.insert("clientId".into());
                }
                if text.contains("copy_in(") {
                    // The placing request; `part` is the staging one's.
                    r.remove("part");
                    r.extend(["upload", "entries", "destDir", "name"].map(String::from));
                }
                if text.contains("on_conflict(a)") || text.contains("copy_in(") {
                    r.extend(["overwrite".into(), "keepBoth".into()]);
                }
                r
            };
            assert!(!read.is_empty() || keys(&m.example).is_empty(), "{}: no args read, example {}", m.name, m.example);
            assert_eq!(keys(&m.example), read, "{}'s example vs the args its arm reads", m.name);
            checked += 1;
        }
        assert!(checked > 90, "only {checked} dispatch rows checked");
    }
}
