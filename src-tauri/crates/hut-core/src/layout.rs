// A project's terminal layout, kept on the host (docs/hut-server-next.html
// §6 "Mac and iPad on one daemon", phase 5 "host layout"): its tabs, each a
// split tree whose leaves are holder panes (the holder id is the pane's
// identity) or agents, with a revision that every change bumps by one. Any
// client's change is an op the daemon applies in order and pushes to every
// client as `layout.changed{project, rev, ops}`; a client that was away asks
// `layout.get{project, since_rev}` and gets the ops it missed, or the whole
// document when they are no longer kept. Request names and the cap's row are
// hut-proto's (`layout.rs`, `caps.rs`); the document and its ops are here,
// so the app (which links this crate) applies an event exactly as the host
// did.
//
// The document mirrors what the app saves today (ui/src/splitTree.js and
// terminals.js's `termSplits`): per workspace, a list of tabs, each a binary
// tree of splits with a direction ("row" side by side, "col" stacked) and the
// first child's share, plus the tab's rename (tabLabel.js, `{mode, text}`).
// A project is the workspace's root path on the host, as the app keys it.
// JSON: `{"v": 1, "project", "rev", "tabs": [{"id", "label"?, "root"}],
// "next_tab"}`, a node being `{"pane": id}`, `{"agent": id}` or
// `{"split": {"dir", "ratio", "a", "b"}}`. `v` is the schema: a document of
// a newer schema is never rewritten by an older build, only refused.
//
// Ops are addressed by ids, never by position in the request, so two
// clients' edits made against the same revision both apply, in the order
// the host takes them. What a request leaves open (a new tab's id, where it
// goes) the host decides, and the op it logs and pushes says what it
// decided: replaying the logged ops on the previous document gives the same
// document, on any client.
//
// Storage ([`Store`]): one file per project, `<dir>/<name>-<hash>.json`,
// holding the document and its last [`LOG_LEN`] ops. The dir sits beside the
// holders dir (hut-server's `HoldersDir::layouts_dir`), which belongs to no
// daemon version: two app versions run two daemons that share the holders,
// and so share the layout too. A change takes the project's `.lock` (flock),
// re-reads the file under it, applies the op and replaces the file through a
// temp name, so two daemons' changes serialize and neither loses the
// other's; a read needs no lock, since the file is only ever replaced whole.

use std::collections::VecDeque;
use std::fs::{File, OpenOptions};
use std::io::Write as _;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::CoreError;

/// The document schema this build reads and writes.
pub const SCHEMA: u32 = 1;

/// How many ops a project's file keeps for `layout.get{since_rev}`; a
/// client further behind gets the whole document.
pub const LOG_LEN: usize = 256;

/// The least share a split leaves either side, as the app clamps a drag.
pub const MIN_RATIO: f64 = 0.05;

/// The longest leaf, tab or label text accepted.
const MAX_ID_LEN: usize = 256;

/// The longest project path accepted.
const MAX_PROJECT_LEN: usize = 4096;

/// One project's layout.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Layout {
    /// The schema ([`SCHEMA`]).
    pub v: u32,
    pub project: String,
    /// Bumped by one for every applied op; 0 for a project never changed.
    pub rev: u64,
    pub tabs: Vec<Tab>,
    /// The number in the next tab id the host mints (`t<n>`).
    #[serde(default)]
    pub next_tab: u64,
}

/// A tab: its split tree and its rename.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Tab {
    pub id: String,
    /// The tab's rename (ui/src/tabLabel.js); none shows the automatic title.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<Label>,
    pub root: Node,
}

/// A tab's rename: `mode` is how `text` is worn ("name" replaces the
/// title, "prefix" goes before it).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Label {
    pub mode: String,
    pub text: String,
}

/// A node of a tab's split tree.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Node {
    /// A shell, by its holder's pane id.
    Pane(String),
    /// An agent, by its id (`ag_…`, its dir in `~/.term-hut/agents`).
    Agent(String),
    Split(Box<Split>),
}

/// Two nodes side by side (`Row`: `a` left) or stacked (`Col`: `a` on top),
/// `a` taking `ratio` of the room.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Split {
    pub dir: Dir,
    pub ratio: f64,
    pub a: Node,
    pub b: Node,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Dir {
    #[default]
    Row,
    Col,
}

/// A change to a layout; the request `layout.<op>` carries its fields
/// beside `project`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Op {
    Split(SplitOp),
    Close(CloseOp),
    Move(MoveOp),
    Rename(RenameOp),
    Resize(ResizeOp),
}

/// Add `leaf` (a pane or an agent not yet in the layout). With a `target`
/// leaf, split it in `dir`: the target keeps the near side (left, top) at
/// `ratio`, the new leaf takes the far side, as ⌘D does. Without one, open
/// `leaf` in a new tab at `index` (the end if none), with id `tab` (minted
/// if none). Logged with `tab` (the tab it landed in) and, for a new tab,
/// `index`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SplitOp {
    pub leaf: Node,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(default)]
    pub dir: Dir,
    #[serde(default = "half")]
    pub ratio: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index: Option<usize>,
}

/// Remove `leaf` (its sibling takes its parent's place; a tab left empty
/// goes), or a whole `tab`. Logged with the tab it acted on.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CloseOp {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub leaf: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab: Option<String>,
}

/// Move a `tab` to `index` in the strip; or take `leaf` out of its tree and
/// split `target` with it (`dir`, `ratio` as for a split); or, without a
/// target, put `leaf` in a new tab `to_tab` (minted if none) at `index`.
/// Logged with the `index` and `to_tab` the host chose.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MoveOp {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub leaf: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(default)]
    pub dir: Dir,
    #[serde(default = "half")]
    pub ratio: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_tab: Option<String>,
}

/// Rename `tab`; no label, or an empty text, is the automatic title again.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RenameOp {
    pub tab: String,
    #[serde(default)]
    pub label: Option<Label>,
}

/// Set the share of the split at `path` in `tab`'s tree: `a`/`b` steps from
/// the root, `""` the root itself (splitTree.js's divider paths).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResizeOp {
    pub tab: String,
    #[serde(default)]
    pub path: String,
    pub ratio: f64,
}

fn half() -> f64 {
    0.5
}

/// An applied op and the revision it made.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Change {
    pub rev: u64,
    #[serde(flatten)]
    pub op: Op,
}

/// `layout.changed`, and a mutation's reply: the project's ops from
/// `rev - ops.len() + 1` to `rev`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Changed {
    pub project: String,
    pub rev: u64,
    pub ops: Vec<Change>,
}

/// `layout.get`'s reply: the document, or (for a `since_rev` the log still
/// covers) the ops after it, oldest first.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Got {
    pub rev: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub doc: Option<Layout>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ops: Option<Vec<Change>>,
}

fn invalid(why: impl Into<String>) -> CoreError {
    CoreError::Invalid(why.into())
}

fn check_id(what: &str, id: &str) -> Result<(), CoreError> {
    if id.is_empty() || id.len() > MAX_ID_LEN || id.chars().any(char::is_control) {
        return Err(invalid(format!("bad {what} id: {id:?}")));
    }
    Ok(())
}

fn check_project(project: &str) -> Result<(), CoreError> {
    if project.is_empty() || project.len() > MAX_PROJECT_LEN || project.chars().any(char::is_control) {
        return Err(invalid(format!("bad project: {project:?}")));
    }
    Ok(())
}

fn check_ratio(ratio: f64) -> Result<f64, CoreError> {
    if !ratio.is_finite() {
        return Err(invalid(format!("bad ratio: {ratio}")));
    }
    Ok(ratio.clamp(MIN_RATIO, 1.0 - MIN_RATIO))
}

impl Node {
    /// The pane or agent id of a leaf; `None` for a split.
    pub fn leaf_id(&self) -> Option<&str> {
        match self {
            Node::Pane(id) | Node::Agent(id) => Some(id),
            Node::Split(_) => None,
        }
    }

    /// Leaf ids in layout order (left to right, top to bottom).
    pub fn leaves(&self) -> Vec<&str> {
        let mut out = Vec::new();
        self.collect(&mut out);
        out
    }

    fn collect<'a>(&'a self, out: &mut Vec<&'a str>) {
        match self {
            Node::Split(s) => {
                s.a.collect(out);
                s.b.collect(out);
            }
            leaf => out.extend(leaf.leaf_id()),
        }
    }

    fn contains(&self, id: &str) -> bool {
        match self {
            Node::Split(s) => s.a.contains(id) || s.b.contains(id),
            leaf => leaf.leaf_id() == Some(id),
        }
    }

    /// Split the leaf `target` (which is in this tree) with `new` on the far side.
    fn split_at(&mut self, target: &str, dir: Dir, ratio: f64, new: Node) {
        match self {
            Node::Split(s) => {
                if s.a.contains(target) {
                    s.a.split_at(target, dir, ratio, new)
                } else {
                    s.b.split_at(target, dir, ratio, new)
                }
            }
            leaf => {
                let old = std::mem::replace(leaf, Node::Pane(String::new()));
                *leaf = Node::Split(Box::new(Split { dir, ratio, a: old, b: new }));
            }
        }
    }

    /// This tree without the leaf `id` (which is in it): its sibling takes
    /// the parent's place. `None` when the tree was that leaf alone.
    fn without(self, id: &str) -> Option<Node> {
        match self {
            Node::Split(s) => {
                let Split { dir, ratio, a, b } = *s;
                if a.contains(id) {
                    Some(match a.without(id) {
                        Some(a) => Node::Split(Box::new(Split { dir, ratio, a, b })),
                        None => b,
                    })
                } else {
                    Some(match b.without(id) {
                        Some(b) => Node::Split(Box::new(Split { dir, ratio, a, b })),
                        None => a,
                    })
                }
            }
            _ => None,
        }
    }

    /// The split at `path` (`a`/`b` steps).
    fn split_mut(&mut self, path: &str) -> Option<&mut Split> {
        let mut node = self;
        for step in path.chars() {
            let Node::Split(s) = node else { return None };
            node = match step {
                'a' => &mut s.a,
                'b' => &mut s.b,
                _ => return None,
            };
        }
        match node {
            Node::Split(s) => Some(s),
            _ => None,
        }
    }
}

impl Layout {
    /// A project nobody has laid out yet: no tabs, revision 0.
    pub fn empty(project: &str) -> Layout {
        Layout { v: SCHEMA, project: project.to_string(), rev: 0, tabs: Vec::new(), next_tab: 1 }
    }

    /// Every leaf id, tab by tab.
    pub fn leaves(&self) -> Vec<&str> {
        self.tabs.iter().flat_map(|t| t.root.leaves()).collect()
    }

    /// The tab `id`.
    pub fn tab(&self, id: &str) -> Option<&Tab> {
        self.tabs.iter().find(|t| t.id == id)
    }

    fn tab_index(&self, id: &str) -> Result<usize, CoreError> {
        self.tabs.iter().position(|t| t.id == id).ok_or_else(|| invalid(format!("no tab {id} in the layout")))
    }

    /// The index of the tab holding leaf `id`.
    fn tab_of(&self, id: &str) -> Result<usize, CoreError> {
        self.tabs.iter().position(|t| t.root.contains(id)).ok_or_else(|| invalid(format!("no {id} in the layout")))
    }

    /// Apply `op`, bumping the revision; the op as logged (with what the
    /// host chose filled in). A refused op leaves the layout as it was.
    pub fn apply(&mut self, op: Op) -> Result<Change, CoreError> {
        let mut next = self.clone();
        let op = next.run(op)?;
        next.rev += 1;
        *self = next;
        Ok(Change { rev: self.rev, op })
    }

    fn mint_tab(&mut self, asked: Option<String>) -> Result<String, CoreError> {
        if let Some(id) = asked {
            check_id("tab", &id)?;
            if self.tab(&id).is_some() {
                return Err(invalid(format!("tab {id} is already in the layout")));
            }
            return Ok(id);
        }
        loop {
            let id = format!("t{}", self.next_tab.max(1));
            self.next_tab = self.next_tab.max(1).saturating_add(1);
            if self.tab(&id).is_none() {
                return Ok(id);
            }
        }
    }

    /// Put `root` in a new tab; its id and index.
    fn open_tab(&mut self, id: Option<String>, index: Option<usize>, root: Node) -> Result<(String, usize), CoreError> {
        let id = self.mint_tab(id)?;
        // A replayed op names the tab the host minted; counting it keeps the
        // next minted id the same on every copy.
        if let Some(n) = id.strip_prefix('t').and_then(|n| n.parse::<u64>().ok()) {
            self.next_tab = self.next_tab.max(n.saturating_add(1));
        }
        let index = index.unwrap_or(self.tabs.len()).min(self.tabs.len());
        self.tabs.insert(index, Tab { id: id.clone(), label: None, root });
        Ok((id, index))
    }

    /// Take leaf `id` out of tab `t`, dropping the tab if that empties it.
    fn take_leaf(&mut self, t: usize, id: &str) -> Node {
        let tab = &mut self.tabs[t];
        let root = std::mem::replace(&mut tab.root, Node::Pane(String::new()));
        let leaf = find_leaf(&root, id).cloned().expect("the leaf is in its tab");
        match root.without(id) {
            Some(rest) => tab.root = rest,
            None => {
                self.tabs.remove(t);
            }
        }
        leaf
    }

    fn run(&mut self, op: Op) -> Result<Op, CoreError> {
        match op {
            Op::Split(mut s) => {
                let Some(id) = s.leaf.leaf_id() else {
                    return Err(invalid("a split adds a pane or an agent, not a split"));
                };
                check_id("leaf", id)?;
                if self.tab_of(id).is_ok() {
                    return Err(invalid(format!("{id} is already in the layout")));
                }
                s.ratio = check_ratio(s.ratio)?;
                match &s.target {
                    None => {
                        let (tab, index) = self.open_tab(s.tab.take(), s.index, s.leaf.clone())?;
                        s.tab = Some(tab);
                        s.index = Some(index);
                    }
                    Some(target) => {
                        let t = self.tab_of(target)?;
                        if s.tab.as_ref().is_some_and(|tab| *tab != self.tabs[t].id) {
                            return Err(invalid(format!("{target} is not in tab {}", s.tab.unwrap_or_default())));
                        }
                        self.tabs[t].root.split_at(target, s.dir, s.ratio, s.leaf.clone());
                        s.tab = Some(self.tabs[t].id.clone());
                        s.index = None;
                    }
                }
                Ok(Op::Split(s))
            }
            Op::Close(mut c) => {
                match (&c.leaf, &c.tab) {
                    (Some(leaf), tab) => {
                        let t = self.tab_of(leaf)?;
                        if tab.as_ref().is_some_and(|tab| *tab != self.tabs[t].id) {
                            return Err(invalid(format!("{leaf} is not in tab {}", tab.clone().unwrap_or_default())));
                        }
                        c.tab = Some(self.tabs[t].id.clone());
                        let leaf = leaf.clone();
                        self.take_leaf(t, &leaf);
                    }
                    (None, Some(tab)) => {
                        let t = self.tab_index(tab)?;
                        self.tabs.remove(t);
                    }
                    (None, None) => return Err(invalid("a close names a leaf or a tab")),
                }
                Ok(Op::Close(c))
            }
            Op::Move(mut m) => {
                m.ratio = check_ratio(m.ratio)?;
                match (m.leaf.clone(), m.target.clone()) {
                    (None, _) => {
                        let (Some(tab), Some(index)) = (&m.tab, m.index) else {
                            return Err(invalid("a move names a leaf, or a tab and an index"));
                        };
                        let from = self.tab_index(tab)?;
                        let to = index.min(self.tabs.len() - 1);
                        let moved = self.tabs.remove(from);
                        self.tabs.insert(to, moved);
                        m.index = Some(to);
                    }
                    (Some(leaf), Some(target)) => {
                        if leaf == target {
                            return Err(invalid(format!("{leaf} can't be split with itself")));
                        }
                        let from = self.tab_of(&leaf)?;
                        self.tab_of(&target)?;
                        let node = self.take_leaf(from, &leaf);
                        let to = self.tab_of(&target)?;
                        self.tabs[to].root.split_at(&target, m.dir, m.ratio, node);
                        m.tab = Some(self.tabs[to].id.clone());
                        m.index = None;
                        m.to_tab = None;
                    }
                    (Some(leaf), None) => {
                        let from = self.tab_of(&leaf)?;
                        let node = self.take_leaf(from, &leaf);
                        let (tab, index) = self.open_tab(m.to_tab.take(), m.index, node)?;
                        m.to_tab = Some(tab);
                        m.index = Some(index);
                        m.tab = None;
                    }
                }
                Ok(Op::Move(m))
            }
            Op::Rename(mut r) => {
                let t = self.tab_index(&r.tab)?;
                r.label = r.label.filter(|l| !l.text.is_empty());
                if let Some(l) = &r.label {
                    check_id("label mode", &l.mode)?;
                    if l.text.len() > MAX_ID_LEN {
                        return Err(invalid("label too long"));
                    }
                }
                self.tabs[t].label = r.label.clone();
                Ok(Op::Rename(r))
            }
            Op::Resize(mut r) => {
                let t = self.tab_index(&r.tab)?;
                r.ratio = check_ratio(r.ratio)?;
                let Some(split) = self.tabs[t].root.split_mut(&r.path) else {
                    return Err(invalid(format!("no split at {:?} in tab {}", r.path, r.tab)));
                };
                split.ratio = r.ratio;
                Ok(Op::Resize(r))
            }
        }
    }
}

fn find_leaf<'a>(node: &'a Node, id: &str) -> Option<&'a Node> {
    match node {
        Node::Split(s) => find_leaf(&s.a, id).or_else(|| find_leaf(&s.b, id)),
        leaf => (leaf.leaf_id() == Some(id)).then_some(leaf),
    }
}

/// A project's file: the document and its recent ops.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Saved {
    doc: Layout,
    #[serde(default)]
    log: VecDeque<Change>,
}

/// The layouts of one host account, one file per project under a dir.
#[derive(Debug, Clone)]
pub struct Store {
    dir: PathBuf,
}

impl Store {
    pub fn new(dir: impl Into<PathBuf>) -> Store {
        Store { dir: dir.into() }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// The file holding `project`'s layout: a readable part of its last
    /// component, then a hash of the whole path.
    pub fn file(&self, project: &str) -> PathBuf {
        let tail = project.trim_end_matches('/').rsplit('/').next().unwrap_or("");
        let tail: String =
            tail.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')).take(24).collect();
        let tail = tail.trim_start_matches('.');
        let hash: String = Sha256::digest(project.as_bytes()).iter().take(8).map(|b| format!("{b:02x}")).collect();
        self.dir.join(format!("{tail}-{hash}.json"))
    }

    fn read(&self, project: &str) -> Result<Saved, CoreError> {
        check_project(project)?;
        let path = self.file(project);
        let text = match std::fs::read(&path) {
            Ok(t) => t,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Ok(Saved { doc: Layout::empty(project), log: VecDeque::new() })
            }
            Err(e) => return Err(CoreError::Io(format!("{}: {e}", path.display()))),
        };
        // The schema first, so a newer build's document is refused for what
        // it is rather than as a parse error.
        #[derive(Deserialize)]
        struct Head {
            doc: HeadDoc,
        }
        #[derive(Deserialize)]
        struct HeadDoc {
            v: u32,
        }
        let bad = |e: serde_json::Error| CoreError::Io(format!("{}: unreadable layout: {e}", path.display()));
        let head: Head = serde_json::from_slice(&text).map_err(bad)?;
        if head.doc.v > SCHEMA {
            return Err(CoreError::Refused(format!(
                "the layout of {project} is schema v{}, newer than this build's v{SCHEMA}",
                head.doc.v
            )));
        }
        let saved: Saved = serde_json::from_slice(&text).map_err(bad)?;
        if saved.doc.project != project {
            return Err(CoreError::Io(format!("{} holds the layout of {}", path.display(), saved.doc.project)));
        }
        Ok(saved)
    }

    /// `project`'s layout as it is now.
    pub fn load(&self, project: &str) -> Result<Layout, CoreError> {
        Ok(self.read(project)?.doc)
    }

    /// `layout.get`: the ops after `since_rev` if the log still has them
    /// all, else the document.
    pub fn get(&self, project: &str, since_rev: Option<u64>) -> Result<Got, CoreError> {
        let saved = self.read(project)?;
        let rev = saved.doc.rev;
        if let Some(since) = since_rev.filter(|s| *s <= rev) {
            let oldest = saved.log.front().map_or(rev + 1, |c| c.rev);
            if since + 1 >= oldest || since == rev {
                let ops = saved.log.into_iter().filter(|c| c.rev > since).collect();
                return Ok(Got { rev, doc: None, ops: Some(ops) });
            }
        }
        Ok(Got { rev, doc: Some(saved.doc), ops: None })
    }

    /// Apply `op` to `project`'s layout under its lock and save it; the
    /// change as logged.
    pub fn apply(&self, project: &str, op: Op) -> Result<Change, CoreError> {
        check_project(project)?;
        let io = |e: std::io::Error| CoreError::Io(format!("{}: {e}", self.dir.display()));
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&self.dir).map_err(io)?;
        let path = self.file(project);
        let _lock = lock(&path.with_extension("lock")).map_err(io)?;
        let mut saved = self.read(project)?;
        let change = saved.doc.apply(op)?;
        saved.log.push_back(change.clone());
        while saved.log.len() > LOG_LEN {
            saved.log.pop_front();
        }
        let bytes = serde_json::to_vec(&saved).map_err(|e| CoreError::Io(e.to_string()))?;
        write_atomic(&path, &bytes).map_err(io)?;
        Ok(change)
    }
}

/// An exclusive flock on `path`, held until the file is dropped.
fn lock(path: &Path) -> std::io::Result<File> {
    let file = OpenOptions::new().read(true).write(true).create(true).truncate(false).mode(0o600).open(path)?;
    loop {
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX) } == 0 {
            return Ok(file);
        }
        let e = std::io::Error::last_os_error();
        if e.kind() != std::io::ErrorKind::Interrupted {
            return Err(e);
        }
    }
}

/// Replace `path` with `bytes` through a temp name beside it.
fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension(format!("tmp-{}", std::process::id()));
    let mut f = OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&tmp)?;
    f.write_all(bytes)?;
    f.sync_all()?;
    std::fs::rename(&tmp, path).inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn op(v: serde_json::Value) -> Op {
        serde_json::from_value(v).expect("an op")
    }

    fn pane(id: &str) -> Node {
        Node::Pane(id.into())
    }

    /// p1 alone in t1, then p2 to its right.
    fn two_panes() -> Layout {
        let mut l = Layout::empty("/w");
        l.apply(op(json!({"op": "split", "leaf": {"pane": "p1"}}))).unwrap();
        l.apply(op(json!({"op": "split", "leaf": {"pane": "p2"}, "target": "p1"}))).unwrap();
        l
    }

    fn temp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!(
            "hut-layout-{}-{name}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn the_schema_reads_as_the_issue_draws_it() {
        let l = two_panes();
        let v = serde_json::to_value(&l).unwrap();
        assert_eq!(
            v,
            json!({"v": 1, "project": "/w", "rev": 2, "next_tab": 2, "tabs": [{"id": "t1", "root": {"split": {
                "dir": "row", "ratio": 0.5, "a": {"pane": "p1"}, "b": {"pane": "p2"}}}}]})
        );
        assert_eq!(serde_json::from_value::<Layout>(v).unwrap(), l);
        let agent: Node = serde_json::from_value(json!({"agent": "ag_m1kv"})).unwrap();
        assert_eq!(agent, Node::Agent("ag_m1kv".into()));
    }

    #[test]
    fn a_split_without_a_target_opens_a_tab_and_logs_what_the_host_chose() {
        let mut l = Layout::empty("/w");
        let c = l.apply(op(json!({"op": "split", "leaf": {"pane": "p1"}}))).unwrap();
        assert_eq!(c.rev, 1);
        assert_eq!(
            serde_json::to_value(&c).unwrap(),
            json!({"rev": 1, "op": "split", "leaf": {"pane": "p1"}, "dir": "row", "ratio": 0.5, "tab": "t1", "index": 0})
        );
        let c = l.apply(op(json!({"op": "split", "leaf": {"agent": "ag_1"}, "index": 0, "tab": "agents"}))).unwrap();
        assert_eq!(c.rev, 2);
        assert_eq!(l.tabs.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(), ["agents", "t1"]);
        assert_eq!(l.leaves(), ["ag_1", "p1"]);
    }

    #[test]
    fn a_split_puts_the_new_leaf_on_the_far_side_and_clamps_the_ratio() {
        let mut l = two_panes();
        let c = l.apply(op(json!({"op": "split", "leaf": {"pane": "p3"}, "target": "p2", "dir": "col", "ratio": 2.0})));
        let c = c.unwrap();
        assert_eq!(c.rev, 3);
        let Op::Split(s) = &c.op else { panic!() };
        assert_eq!((s.tab.as_deref(), s.ratio), (Some("t1"), 1.0 - MIN_RATIO));
        let Node::Split(root) = &l.tabs[0].root else { panic!() };
        assert_eq!(root.a, pane("p1"));
        let Node::Split(right) = &root.b else { panic!() };
        assert_eq!((right.dir, &right.a, &right.b), (Dir::Col, &pane("p2"), &pane("p3")));
        assert_eq!(l.leaves(), ["p1", "p2", "p3"]);
    }

    #[test]
    fn refused_ops_change_nothing_and_bump_no_revision() {
        let mut l = two_panes();
        let before = l.clone();
        for bad in [
            json!({"op": "split", "leaf": {"pane": "p1"}}),
            json!({"op": "split", "leaf": {"pane": "p9"}, "target": "nope"}),
            json!({"op": "split", "leaf": {"pane": ""}}),
            json!({"op": "split", "leaf": {"split": {"dir": "row", "ratio": 0.5, "a": {"pane": "x"}, "b": {"pane": "y"}}}}),
            json!({"op": "split", "leaf": {"pane": "p9"}, "tab": "t1"}),
            json!({"op": "close", "leaf": "p9"}),
            json!({"op": "close"}),
            json!({"op": "move", "leaf": "p1", "target": "p1"}),
            json!({"op": "rename", "tab": "t9", "label": {"mode": "name", "text": "x"}}),
            json!({"op": "resize", "tab": "t1", "path": "a", "ratio": 0.3}),
        ] {
            assert!(l.apply(op(bad.clone())).is_err(), "{bad}");
            assert_eq!(l, before, "{bad}");
        }
    }

    #[test]
    fn close_lifts_the_sibling_and_drops_an_emptied_tab() {
        let mut l = two_panes();
        l.apply(op(json!({"op": "split", "leaf": {"pane": "p3"}, "target": "p1", "dir": "col"}))).unwrap();
        let c = l.apply(op(json!({"op": "close", "leaf": "p3"}))).unwrap();
        assert_eq!(c.op, Op::Close(CloseOp { leaf: Some("p3".into()), tab: Some("t1".into()) }));
        assert_eq!(l.tabs[0].root, two_panes().tabs[0].root);
        l.apply(op(json!({"op": "close", "leaf": "p1"}))).unwrap();
        assert_eq!(l.tabs[0].root, pane("p2"));
        l.apply(op(json!({"op": "close", "leaf": "p2"}))).unwrap();
        assert!(l.tabs.is_empty());
        assert_eq!(l.rev, 6);

        let mut l = two_panes();
        l.apply(op(json!({"op": "close", "tab": "t1"}))).unwrap();
        assert!(l.tabs.is_empty());
    }

    #[test]
    fn move_reorders_tabs_and_carries_leaves_between_trees() {
        let mut l = two_panes();
        l.apply(op(json!({"op": "split", "leaf": {"agent": "ag_1"}}))).unwrap();
        // A tab to the front.
        l.apply(op(json!({"op": "move", "tab": "t2", "index": 0}))).unwrap();
        assert_eq!(l.tabs.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(), ["t2", "t1"]);
        // The agent beside p2: its own tab goes.
        let c = l.apply(op(json!({"op": "move", "leaf": "ag_1", "target": "p2", "dir": "col"}))).unwrap();
        let Op::Move(m) = &c.op else { panic!() };
        assert_eq!(m.tab.as_deref(), Some("t1"));
        assert_eq!(l.tabs.len(), 1);
        assert_eq!(l.leaves(), ["p1", "p2", "ag_1"]);
        assert_eq!(find_leaf(&l.tabs[0].root, "ag_1"), Some(&Node::Agent("ag_1".into())));
        // p1 out into a new tab at the front.
        let c = l.apply(op(json!({"op": "move", "leaf": "p1", "index": 0}))).unwrap();
        let Op::Move(m) = &c.op else { panic!() };
        assert_eq!((m.to_tab.as_deref(), m.index), (Some("t3"), Some(0)));
        assert_eq!(l.tabs.iter().map(|t| t.root.leaves()).collect::<Vec<_>>(), [vec!["p1"], vec!["p2", "ag_1"]]);
    }

    #[test]
    fn rename_and_resize() {
        let mut l = two_panes();
        l.apply(op(json!({"op": "rename", "tab": "t1", "label": {"mode": "prefix", "text": "prod"}}))).unwrap();
        assert_eq!(l.tabs[0].label, Some(Label { mode: "prefix".into(), text: "prod".into() }));
        l.apply(op(json!({"op": "rename", "tab": "t1", "label": {"mode": "name", "text": ""}}))).unwrap();
        assert_eq!(l.tabs[0].label, None);
        l.apply(op(json!({"op": "resize", "tab": "t1", "path": "", "ratio": 0.25}))).unwrap();
        let Node::Split(s) = &l.tabs[0].root else { panic!() };
        assert_eq!(s.ratio, 0.25);
        assert_eq!(l.rev, 5);
    }

    #[test]
    fn replaying_the_logged_ops_rebuilds_the_same_document() {
        let mut host = Layout::empty("/w");
        let mut log = Vec::new();
        for o in [
            json!({"op": "split", "leaf": {"pane": "p1"}}),
            json!({"op": "split", "leaf": {"pane": "p2"}, "target": "p1"}),
            json!({"op": "split", "leaf": {"agent": "ag_1"}, "index": 0}),
            json!({"op": "move", "leaf": "p2", "index": 1}),
            json!({"op": "move", "tab": "t3", "index": 9}),
            json!({"op": "split", "leaf": {"pane": "p4"}, "target": "p1", "dir": "col"}),
            json!({"op": "resize", "tab": "t1", "path": "", "ratio": 0.3}),
            json!({"op": "rename", "tab": "t3", "label": {"mode": "name", "text": "logs"}}),
            json!({"op": "close", "leaf": "p1"}),
        ] {
            log.push(host.apply(op(o)).unwrap_or_else(|e| panic!("{e}")));
        }
        let mut client = Layout::empty("/w");
        for c in &log {
            let wire: Change = serde_json::from_value(serde_json::to_value(c).unwrap()).unwrap();
            assert_eq!(client.apply(wire.op).unwrap(), *c);
        }
        assert_eq!(client, host);
    }

    #[test]
    fn the_store_persists_and_answers_since_rev_from_its_log() {
        let dir = temp("store");
        let store = Store::new(dir.join("layouts"));
        assert_eq!(store.load("/w").unwrap(), Layout::empty("/w"));
        let c1 = store.apply("/w", op(json!({"op": "split", "leaf": {"pane": "p1"}}))).unwrap();
        let c2 = store.apply("/w", op(json!({"op": "split", "leaf": {"pane": "p2"}, "target": "p1"}))).unwrap();
        assert_eq!((c1.rev, c2.rev), (1, 2));
        // Another store on the same dir (another daemon, a restart) sees it.
        let again = Store::new(dir.join("layouts"));
        assert_eq!(again.load("/w").unwrap(), two_panes());
        assert_eq!(again.get("/w", Some(1)).unwrap(), Got { rev: 2, doc: None, ops: Some(vec![c2.clone()]) });
        assert_eq!(again.get("/w", Some(2)).unwrap(), Got { rev: 2, doc: None, ops: Some(vec![]) });
        assert_eq!(again.get("/w", Some(0)).unwrap().ops, Some(vec![c1, c2]));
        assert_eq!(again.get("/w", None).unwrap().doc, Some(two_panes()));
        // Ahead of the host (it lost its file): the document.
        assert!(again.get("/w", Some(7)).unwrap().doc.is_some());
        // Projects don't share a file.
        assert_ne!(store.file("/a/w"), store.file("/b/w"));
        assert_eq!(store.load("/other").unwrap().rev, 0);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_client_too_far_behind_the_log_gets_the_document() {
        let dir = temp("log");
        let store = Store::new(&dir);
        store.apply("/w", op(json!({"op": "split", "leaf": {"pane": "p1"}}))).unwrap();
        for i in 0..LOG_LEN as u64 + 4 {
            store.apply("/w", op(json!({"op": "rename", "tab": "t1", "label": {"mode": "name", "text": format!("n{i}")}}))).unwrap();
        }
        let rev = store.load("/w").unwrap().rev;
        assert!(store.get("/w", Some(1)).unwrap().doc.is_some(), "rev 2 is out of the log");
        let ops = store.get("/w", Some(rev - LOG_LEN as u64)).unwrap().ops.expect("covered");
        assert_eq!(ops.len(), LOG_LEN);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_newer_schema_is_refused_not_rewritten() {
        let dir = temp("schema");
        let store = Store::new(&dir);
        let newer = json!({"doc": {"v": 2, "project": "/w", "rev": 9, "tabs": [], "shiny": true}, "log": []});
        std::fs::write(store.file("/w"), newer.to_string()).unwrap();
        assert!(matches!(store.get("/w", None), Err(CoreError::Refused(_))));
        assert!(store.apply("/w", op(json!({"op": "split", "leaf": {"pane": "p1"}}))).is_err());
        assert_eq!(std::fs::read_to_string(store.file("/w")).unwrap(), newer.to_string());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn concurrent_changes_through_two_stores_serialize() {
        let dir = temp("race");
        let threads: Vec<_> = (0..4)
            .map(|n| {
                let store = Store::new(&dir);
                std::thread::spawn(move || {
                    (0..25)
                        .map(|i| store.apply("/w", op(json!({"op": "split", "leaf": {"pane": format!("p{n}-{i}")}}))).unwrap().rev)
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        let mut revs: Vec<u64> = threads.into_iter().flat_map(|t| t.join().unwrap()).collect();
        revs.sort();
        assert_eq!(revs, (1..=100).collect::<Vec<_>>(), "every change got its own revision");
        let l = Store::new(&dir).load("/w").unwrap();
        assert_eq!((l.rev, l.tabs.len()), (100, 100));
        let _ = std::fs::remove_dir_all(dir);
    }
}
