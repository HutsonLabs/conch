// The `layout` capability (docs/hut-server-next.html §6, phase 5 "host
// layout"; names in `hut_proto::layout`, the document and its ops in
// `hut_core::layout`): each project's terminal layout, kept on this host so
// every client of the daemon shows the same tabs and splits.
//
// The files live beside the holders dir (`HoldersDir::layouts_dir`), which
// belongs to no daemon version, so two app versions' daemons share them as
// they share the holders; `hut_core::layout::Store` serializes their
// changes with a lock on the project's file. Within this daemon, requests
// run on threads of their own, so a change and its `layout.changed` push
// happen under one mutex: every client gets the pushes in revision order.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use hut_core::layout::{Changed, Op, Store};
use hut_core::{CoreError, EventSink};
use hut_proto::layout as names;
use hut_proto::{Kind, Remedy, RemoteError, Stage};
use serde::Deserialize;
use serde_json::Value;

use crate::holders::HoldersDir;

/// The projects' layouts, pushing changes to the daemon's sink.
pub struct Layouts {
    holders: HoldersDir,
    sink: Arc<dyn EventSink>,
    /// Held across a change and its push.
    changing: Mutex<()>,
}

/// `layout.get`'s args.
#[derive(Deserialize)]
pub(crate) struct Get {
    project: String,
    #[serde(default)]
    since_rev: Option<u64>,
}

impl Layouts {
    pub fn new(holders: HoldersDir, sink: Arc<dyn EventSink>) -> Layouts {
        Layouts { holders, sink, changing: Mutex::new(()) }
    }

    /// The store, its dir made (and a fallback root vetted) first.
    fn store(&self) -> Result<Store, RemoteError> {
        let dir: PathBuf = self.holders.prepare_layouts().map_err(|e| {
            failed(CoreError::Io(format!("{}: {e}", self.holders.layouts_dir().display())))
        })?;
        Ok(Store::new(dir))
    }

    /// Run `layout.*` request `cmd` with its args.
    pub fn run(&self, cmd: &str, args: &Value) -> Result<Value, RemoteError> {
        if cmd == names::GET {
            let Get { project, since_rev } = parse(cmd, args.clone())?;
            return to_value(self.store()?.get(&project, since_rev).map_err(failed)?);
        }
        let op = match cmd {
            names::SPLIT | names::CLOSE | names::MOVE | names::RENAME | names::RESIZE => &cmd["layout.".len()..],
            _ => return Err(bug(format!("unknown command: {cmd}"))),
        };
        let project: String = parse(cmd, args.get("project").cloned().unwrap_or(Value::Null))?;
        let mut fields = args.clone();
        fields["op"] = Value::from(op);
        let op: Op = parse(cmd, fields)?;
        let store = self.store()?;
        let _changing = self.changing.lock().unwrap_or_else(|p| p.into_inner());
        let change = store.apply(&project, op).map_err(failed)?;
        let changed = to_value(Changed { project, rev: change.rev, ops: vec![change] })?;
        self.sink.emit(names::CHANGED, changed.clone());
        Ok(changed)
    }
}

fn parse<T: serde::de::DeserializeOwned>(cmd: &str, v: Value) -> Result<T, RemoteError> {
    serde_json::from_value(v).map_err(|e| bug(format!("{cmd}: bad args: {e}")))
}

fn to_value(v: impl serde::Serialize) -> Result<Value, RemoteError> {
    serde_json::to_value(v).map_err(|e| bug(format!("result doesn't serialize: {e}")))
}

/// A malformed request: the client's bug.
fn bug(detail: String) -> RemoteError {
    RemoteError::new(Stage::Command, Kind::Bug, Remedy::CopyDiagnostics).with_detail(detail)
}

/// An op the layout refused (a pane not in it, a newer schema) or a file
/// that couldn't be written: the user or a retry can fix it.
fn failed(e: CoreError) -> RemoteError {
    RemoteError::new(Stage::Command, Kind::Fixable, Remedy::Retry).with_detail(e.to_string())
}
