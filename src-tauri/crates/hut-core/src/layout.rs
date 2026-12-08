// A project's panel layout, kept on the host (docs/hut-server-next.html §6
// "Mac and iPad on one daemon", phase 5 "host layout"): a tree of panels,
// each a row of tabs whose leaves are holder panes (the holder id is the
// pane's identity) or agents, with a revision that every change bumps by
// one. Any client's change is an op the daemon applies in order and pushes
// to every client as `layout.changed{project, rev, ops}`; a client that was
// away asks `layout.get{project, since_rev}` and gets the ops it missed, or
// the whole document when they are no longer kept. Request names and the
// cap's row are hut-proto's (`layout.rs`, `caps.rs`); the document and its
// ops are here, so the app (which links this crate) applies an event
// exactly as the host did.
//
// The document mirrors the app's panels (ui/src/panels.js): the window's
// pane area is a binary tree of containers with a direction ("row" side by
// side, "col" stacked) and the first child's share, whose leaves are
// panels; a panel holds an ordered row of tabs, and a terminal tab is one
// shell (there are no splits inside a tab). A tab carries its rename
// (tabLabel.js, `{mode, text}`). Files are not here: they are each
// device's own, and the app lays them into these panels itself. Nor is
// which tab a panel shows, or which panel has the keyboard: the Mac and the
// iPad each look at what they choose. A project is the workspace's root
// path on the host, as the app keys it. JSON: `{"v": 2, "project", "rev",
// "root"?, "next_panel"}`, a node being `{"panel": {"id", "tabs"}}` or
// `{"split": {"dir", "ratio", "a", "b"}}` and a tab `{"pane": id}` or
// `{"agent": id}`, with `"label"` beside it when renamed. No root is a
// project with nothing open; a panel is never empty (the op that takes its
// last tab takes the panel, and its sibling takes the room).
//
// `v` is the schema: a document of a newer schema is never rewritten by an
// older build, only refused. Schema 1 (tabs, each a split tree of leaves,
// from when a terminal tab could be split) is read as schema 2: every leaf
// becomes a tab of one panel, in order, the old tab's rename on its first
// leaf ([`Layout::from_v1`]). The converted document is one revision past
// the old one and keeps no log, so a client that cached the old document
// gets the whole new one.
//
// Ops are addressed by ids (a leaf's, a panel's), never by position in the
// request, so two clients' edits made against the same revision both apply,
// in the order the host takes them. What a request leaves open (a new
// panel's id, where a tab goes) the host decides, and the op it logs and
// pushes says what it decided: replaying the logged ops on the previous
// document gives the same document, on any client. A divider is named by
// the panel just after it ([`ResizeOp`]), which stays true however the
// rest of the tree changes.
//
// Storage ([`Store`]): one file per project, `<dir>/<name>-<hash>.json`,
// holding the document and its last [`LOG_LEN`] ops. The dir sits beside the
// holders dir (hut-server's `HoldersDir::layouts_dir`), which belongs to no
// daemon version: two app versions run two daemons that share the holders,
// and so share the layout too. A change takes the project's `.lock` (flock),
// re-reads the file under it, applies the op and replaces the file through a
// temp name, so two daemons' changes serialize and neither loses the
// other's; a read needs no lock, since the file is only ever replaced whole.
// A daemon of schema 1 refuses a file this build has written (its `v` is
// newer), which its clients take as "no host layout" and keep their own.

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
pub const SCHEMA: u32 = 2;

/// How many ops a project's file keeps for `layout.get{since_rev}`; a
/// client further behind gets the whole document.
pub const LOG_LEN: usize = 256;

/// The least share a divider leaves either side, as the app clamps a drag.
pub const MIN_RATIO: f64 = 0.05;

/// The longest leaf, panel or label text accepted.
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
    /// The panel tree; none while nothing is open.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root: Option<Node>,
    /// The number in the next panel id the host mints (`p<n>`).
    #[serde(default)]
    pub next_panel: u64,
}

/// A node of the panel tree.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Node {
    Panel(Panel),
    Split(Box<Split>),
}

/// A panel: its id (`p<n>` when the host minted it) and its tabs, in the
/// order its tab row shows them. Never empty.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Panel {
    pub id: String,
    pub tabs: Vec<Tab>,
}

/// A tab: what it shows, and its rename.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Tab {
    #[serde(flatten)]
    pub leaf: Leaf,
    /// The tab's rename (ui/src/tabLabel.js); none shows the automatic title.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<Label>,
}

/// What a tab shows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Leaf {
    /// A shell, by its holder's pane id.
    Pane(String),
    /// An agent, by its id (`ag_…`, its dir in `~/.term-hut/agents`).
    Agent(String),
}

/// A tab's rename: `mode` is how `text` is worn ("name" replaces the
/// title, "prefix" goes before it).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Label {
    pub mode: String,
    pub text: String,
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
    Open(OpenOp),
    Close(CloseOp),
    Move(MoveOp),
    Rename(RenameOp),
    Resize(ResizeOp),
}

/// Add `leaf` (a pane or an agent not yet in the layout) as a tab. With
/// `beside`, in a new panel `panel` (minted if none) on the far side of the
/// panel `beside` in `dir` (right of it for "row", below for "col"),
/// `beside` keeping `ratio` of the room, as ⌘D / ⌘⇧D do. Without, in the
/// existing panel `panel` at `index` (the end if none); with no panel named,
/// the first one. In an empty layout the tab opens the first panel (`panel`,
/// minted if none). Logged with the `panel` it landed in and its `index`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OpenOp {
    pub leaf: Leaf,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub panel: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub beside: Option<String>,
    #[serde(default)]
    pub dir: Dir,
    #[serde(default = "half")]
    pub ratio: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index: Option<usize>,
}

/// Remove the tab `leaf` (a panel left empty goes, its sibling taking its
/// room), or a whole `panel` and its tabs. Logged with the panel it acted
/// on.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CloseOp {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub leaf: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub panel: Option<String>,
}

/// Take the tab `leaf` from its panel (which goes if that empties it) and
/// put it in the existing panel `panel` at `index` (the end if none; its own
/// panel reorders it), or, with `beside`, in a new panel `panel` (minted if
/// none) beside that one, as for an open. Logged with the `panel` and
/// `index` the host chose.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MoveOp {
    pub leaf: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub panel: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub beside: Option<String>,
    #[serde(default)]
    pub dir: Dir,
    #[serde(default = "half")]
    pub ratio: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index: Option<usize>,
}

/// Rename the tab `leaf`; no label, or an empty text, is the automatic
/// title again.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RenameOp {
    pub leaf: String,
    #[serde(default)]
    pub label: Option<Label>,
}

/// Set the share of the divider just before `panel` (left of it in a row,
/// above it in a column): the innermost split holding `panel` on its far
/// side. Every divider is just before exactly one panel, the first of its
/// far side, so the name survives edits elsewhere in the tree.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResizeOp {
    pub panel: String,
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

impl Leaf {
    /// The pane or agent id.
    pub fn id(&self) -> &str {
        match self {
            Leaf::Pane(id) | Leaf::Agent(id) => id,
        }
    }
}

impl Node {
    /// Panels in layout order (left to right, top to bottom).
    pub fn panels(&self) -> Vec<&Panel> {
        let mut out = Vec::new();
        self.collect(&mut out);
        out
    }

    fn collect<'a>(&'a self, out: &mut Vec<&'a Panel>) {
        match self {
            Node::Split(s) => {
                s.a.collect(out);
                s.b.collect(out);
            }
            Node::Panel(p) => out.push(p),
        }
    }

    fn has_panel(&self, id: &str) -> bool {
        match self {
            Node::Split(s) => s.a.has_panel(id) || s.b.has_panel(id),
            Node::Panel(p) => p.id == id,
        }
    }

    fn panel_mut(&mut self, id: &str) -> Option<&mut Panel> {
        match self {
            Node::Split(s) => {
                if s.a.has_panel(id) {
                    s.a.panel_mut(id)
                } else {
                    s.b.panel_mut(id)
                }
            }
            Node::Panel(p) => (p.id == id).then_some(p),
        }
    }

    /// The `a`/`b` steps from this node to the panel `id`.
    fn path_to(&self, id: &str) -> Option<String> {
        match self {
            Node::Panel(p) => (p.id == id).then(String::new),
            Node::Split(s) => {
                if let Some(rest) = s.a.path_to(id) {
                    Some(format!("a{rest}"))
                } else {
                    s.b.path_to(id).map(|rest| format!("b{rest}"))
                }
            }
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
            Node::Panel(_) => None,
        }
    }

    /// Put `new` beside the panel `id` (which is in this tree), on the far
    /// side in `dir`, the panel keeping `ratio`.
    fn split_panel(&mut self, id: &str, dir: Dir, ratio: f64, new: Node) {
        match self {
            Node::Split(s) => {
                if s.a.has_panel(id) {
                    s.a.split_panel(id, dir, ratio, new)
                } else {
                    s.b.split_panel(id, dir, ratio, new)
                }
            }
            Node::Panel(_) => {
                let old = std::mem::replace(self, Node::Panel(Panel { id: String::new(), tabs: Vec::new() }));
                *self = Node::Split(Box::new(Split { dir, ratio, a: old, b: new }));
            }
        }
    }

    /// This tree without the panel `id` (which is in it): its sibling takes
    /// the parent's place. `None` when the tree was that panel alone.
    fn without_panel(self, id: &str) -> Option<Node> {
        match self {
            Node::Split(s) => {
                let Split { dir, ratio, a, b } = *s;
                if a.has_panel(id) {
                    Some(match a.without_panel(id) {
                        Some(a) => Node::Split(Box::new(Split { dir, ratio, a, b })),
                        None => b,
                    })
                } else {
                    Some(match b.without_panel(id) {
                        Some(b) => Node::Split(Box::new(Split { dir, ratio, a, b })),
                        None => a,
                    })
                }
            }
            Node::Panel(_) => None,
        }
    }
}

impl Layout {
    /// A project nobody has laid out yet: nothing open, revision 0.
    pub fn empty(project: &str) -> Layout {
        Layout { v: SCHEMA, project: project.to_string(), rev: 0, root: None, next_panel: 1 }
    }

    /// Every panel, in layout order.
    pub fn panels(&self) -> Vec<&Panel> {
        self.root.as_ref().map(Node::panels).unwrap_or_default()
    }

    /// Every leaf id, panel by panel, tab by tab.
    pub fn leaves(&self) -> Vec<&str> {
        self.panels().into_iter().flat_map(|p| p.tabs.iter().map(|t| t.leaf.id())).collect()
    }

    /// The panel `id`.
    pub fn panel(&self, id: &str) -> Option<&Panel> {
        self.panels().into_iter().find(|p| p.id == id)
    }

    /// The id of the panel holding the tab `leaf`.
    pub fn panel_of(&self, leaf: &str) -> Option<&str> {
        self.panels().into_iter().find(|p| p.tabs.iter().any(|t| t.leaf.id() == leaf)).map(|p| p.id.as_str())
    }

    /// A schema 1 document (`{"tabs": [{"id", "label"?, "root"}]}`, each
    /// root a split tree of `{"pane"}` / `{"agent"}` leaves) as schema 2:
    /// every leaf a tab of one panel `p1`, tab by tab in layout order, the
    /// old tab's rename on its first leaf, one revision on. A node it can't
    /// read is skipped, never the document.
    pub fn from_v1(v1: &serde_json::Value) -> Layout {
        fn walk(n: &serde_json::Value, out: &mut Vec<Leaf>) {
            if let Some(s) = n.get("split") {
                walk(&s["a"], out);
                walk(&s["b"], out);
            } else if let Some(id) = n.get("pane").and_then(|v| v.as_str()) {
                out.push(Leaf::Pane(id.to_string()));
            } else if let Some(id) = n.get("agent").and_then(|v| v.as_str()) {
                out.push(Leaf::Agent(id.to_string()));
            }
        }
        let project = v1["project"].as_str().unwrap_or_default().to_string();
        let rev = v1["rev"].as_u64().unwrap_or(0) + 1;
        let mut tabs: Vec<Tab> = Vec::new();
        for t in v1["tabs"].as_array().into_iter().flatten() {
            let mut leaves = Vec::new();
            walk(&t["root"], &mut leaves);
            let label = serde_json::from_value::<Label>(t["label"].clone()).ok().filter(|l| !l.text.is_empty());
            let mut first = true;
            for leaf in leaves {
                if check_id("leaf", leaf.id()).is_err() || tabs.iter().any(|t| t.leaf.id() == leaf.id()) {
                    continue;
                }
                tabs.push(Tab { leaf, label: if first { label.clone() } else { None } });
                first = false;
            }
        }
        let root = (!tabs.is_empty()).then(|| Node::Panel(Panel { id: "p1".into(), tabs }));
        let next_panel = if root.is_some() { 2 } else { 1 };
        Layout { v: SCHEMA, project, rev, root, next_panel }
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

    /// The id for a new panel: `asked`, or the next `p<n>` not taken.
    fn mint_panel(&mut self, asked: Option<String>) -> Result<String, CoreError> {
        let id = match asked {
            Some(id) => {
                check_id("panel", &id)?;
                if self.panel(&id).is_some() {
                    return Err(invalid(format!("panel {id} is already in the layout")));
                }
                id
            }
            None => loop {
                let id = format!("p{}", self.next_panel.max(1));
                self.next_panel = self.next_panel.max(1).saturating_add(1);
                if self.panel(&id).is_none() {
                    break id;
                }
            },
        };
        // A replayed op names the panel the host minted; counting it keeps
        // the next minted id the same on every copy.
        if let Some(n) = id.strip_prefix('p').and_then(|n| n.parse::<u64>().ok()) {
            self.next_panel = self.next_panel.max(n.saturating_add(1));
        }
        Ok(id)
    }

    fn panel_mut(&mut self, id: &str) -> Result<&mut Panel, CoreError> {
        self.root.as_mut().and_then(|r| r.panel_mut(id)).ok_or_else(|| invalid(format!("no panel {id} in the layout")))
    }

    fn holder_of(&self, leaf: &str) -> Result<String, CoreError> {
        self.panel_of(leaf).map(str::to_string).ok_or_else(|| invalid(format!("no {leaf} in the layout")))
    }

    /// Take the tab `leaf` out of its panel, dropping the panel if that
    /// empties it; the tab and the panel it was in.
    fn take_tab(&mut self, leaf: &str) -> Result<(Tab, String), CoreError> {
        let from = self.holder_of(leaf)?;
        let panel = self.panel_mut(&from)?;
        let at = panel.tabs.iter().position(|t| t.leaf.id() == leaf).expect("the tab is in its panel");
        let tab = panel.tabs.remove(at);
        if panel.tabs.is_empty() {
            self.root = self.root.take().and_then(|r| r.without_panel(&from));
        }
        Ok((tab, from))
    }

    /// Put `tab` where an open or a move says: in a new panel beside
    /// `beside`, or in the existing panel `panel` (the first, or a new first
    /// one in an empty layout). The panel and the index it landed at.
    fn put_tab(
        &mut self,
        tab: Tab,
        panel: Option<String>,
        beside: Option<&str>,
        dir: Dir,
        ratio: f64,
        index: Option<usize>,
    ) -> Result<(String, usize), CoreError> {
        if let Some(beside) = beside {
            if self.panel(beside).is_none() {
                return Err(invalid(format!("no panel {beside} in the layout")));
            }
            let id = self.mint_panel(panel)?;
            let new = Node::Panel(Panel { id: id.clone(), tabs: vec![tab] });
            self.root.as_mut().expect("the layout has the panel").split_panel(beside, dir, ratio, new);
            return Ok((id, 0));
        }
        if self.root.is_none() {
            let id = self.mint_panel(panel)?;
            self.root = Some(Node::Panel(Panel { id: id.clone(), tabs: vec![tab] }));
            return Ok((id, 0));
        }
        let id = match panel {
            Some(id) => id,
            None => self.panels()[0].id.clone(),
        };
        let p = self.panel_mut(&id)?;
        let at = index.unwrap_or(p.tabs.len()).min(p.tabs.len());
        p.tabs.insert(at, tab);
        Ok((id, at))
    }

    fn run(&mut self, op: Op) -> Result<Op, CoreError> {
        match op {
            Op::Open(mut o) => {
                let id = o.leaf.id();
                check_id("leaf", id)?;
                if self.panel_of(id).is_some() {
                    return Err(invalid(format!("{id} is already in the layout")));
                }
                o.ratio = check_ratio(o.ratio)?;
                let tab = Tab { leaf: o.leaf.clone(), label: None };
                let (panel, index) = self.put_tab(tab, o.panel.take(), o.beside.as_deref(), o.dir, o.ratio, o.index)?;
                o.panel = Some(panel);
                o.index = Some(index);
                Ok(Op::Open(o))
            }
            Op::Close(mut c) => {
                match (&c.leaf, &c.panel) {
                    (Some(leaf), panel) => {
                        let from = self.holder_of(leaf)?;
                        if panel.as_ref().is_some_and(|p| *p != from) {
                            return Err(invalid(format!("{leaf} is not in panel {}", panel.clone().unwrap_or_default())));
                        }
                        let leaf = leaf.clone();
                        self.take_tab(&leaf)?;
                        c.panel = Some(from);
                    }
                    (None, Some(panel)) => {
                        self.panel_mut(panel)?;
                        self.root = self.root.take().and_then(|r| r.without_panel(panel));
                    }
                    (None, None) => return Err(invalid("a close names a leaf or a panel")),
                }
                Ok(Op::Close(c))
            }
            Op::Move(mut m) => {
                m.ratio = check_ratio(m.ratio)?;
                if m.beside.is_none() && m.panel.is_none() {
                    return Err(invalid("a move names a panel, or a panel to open one beside"));
                }
                if let (None, Some(dest)) = (&m.beside, &m.panel) {
                    // The destination is checked before the tab leaves, so a
                    // move into a panel that isn't there is refused, not lost.
                    self.panel_mut(dest)?;
                    if self.holder_of(&m.leaf)? == *dest {
                        // Within its own panel: a reorder.
                        let p = self.panel_mut(dest)?;
                        let at = p.tabs.iter().position(|t| t.leaf.id() == m.leaf).expect("the tab is in its panel");
                        let tab = p.tabs.remove(at);
                        let to = m.index.unwrap_or(p.tabs.len()).min(p.tabs.len());
                        p.tabs.insert(to, tab);
                        m.index = Some(to);
                        return Ok(Op::Move(m));
                    }
                }
                let (tab, _) = self.take_tab(&m.leaf)?;
                let (panel, index) = self.put_tab(tab, m.panel.take(), m.beside.as_deref(), m.dir, m.ratio, m.index)?;
                m.panel = Some(panel);
                m.index = Some(index);
                Ok(Op::Move(m))
            }
            Op::Rename(mut r) => {
                let from = self.holder_of(&r.leaf)?;
                r.label = r.label.filter(|l| !l.text.is_empty());
                if let Some(l) = &r.label {
                    check_id("label mode", &l.mode)?;
                    if l.text.len() > MAX_ID_LEN {
                        return Err(invalid("label too long"));
                    }
                }
                let panel = self.panel_mut(&from)?;
                let tab = panel.tabs.iter_mut().find(|t| t.leaf.id() == r.leaf).expect("the tab is in its panel");
                tab.label = r.label.clone();
                Ok(Op::Rename(r))
            }
            Op::Resize(mut r) => {
                r.ratio = check_ratio(r.ratio)?;
                let root = self.root.as_mut().ok_or_else(|| invalid(format!("no panel {} in the layout", r.panel)))?;
                let path = root.path_to(&r.panel).ok_or_else(|| invalid(format!("no panel {} in the layout", r.panel)))?;
                let Some(last_b) = path.rfind('b') else {
                    return Err(invalid(format!("no divider before panel {}", r.panel)));
                };
                let split = root.split_mut(&path[..last_b]).expect("the path leads to a split");
                split.ratio = r.ratio;
                Ok(Op::Resize(r))
            }
        }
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
        let saved: Saved = if head.doc.v < SCHEMA {
            // Schema 1: converted, its log of split ops dropped (they mean
            // nothing to the new document), and saved as schema 2 by the
            // next change.
            let old: serde_json::Value = serde_json::from_slice(&text).map_err(bad)?;
            Saved { doc: Layout::from_v1(&old["doc"]), log: VecDeque::new() }
        } else {
            serde_json::from_slice(&text).map_err(bad)?
        };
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

    fn pane(id: &str) -> Tab {
        Tab { leaf: Leaf::Pane(id.into()), label: None }
    }

    /// The tabs of each panel, in layout order.
    fn shape(l: &Layout) -> Vec<(String, Vec<String>)> {
        l.panels().iter().map(|p| (p.id.clone(), p.tabs.iter().map(|t| t.leaf.id().to_string()).collect())).collect()
    }

    fn row(id: &str, tabs: &[&str]) -> (String, Vec<String>) {
        (id.to_string(), tabs.iter().map(|t| t.to_string()).collect())
    }

    /// s1 and s2 in p1, then s3 in p2 to its right.
    fn two_panels() -> Layout {
        let mut l = Layout::empty("/w");
        l.apply(op(json!({"op": "open", "leaf": {"pane": "s1"}}))).unwrap();
        l.apply(op(json!({"op": "open", "leaf": {"pane": "s2"}}))).unwrap();
        l.apply(op(json!({"op": "open", "leaf": {"pane": "s3"}, "beside": "p1"}))).unwrap();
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
    fn the_schema_reads_as_drawn() {
        let mut l = two_panels();
        l.apply(op(json!({"op": "rename", "leaf": "s2", "label": {"mode": "name", "text": "logs"}}))).unwrap();
        let v = serde_json::to_value(&l).unwrap();
        assert_eq!(
            v,
            json!({"v": 2, "project": "/w", "rev": 4, "next_panel": 3, "root": {"split": {
                "dir": "row", "ratio": 0.5,
                "a": {"panel": {"id": "p1", "tabs": [{"pane": "s1"}, {"pane": "s2", "label": {"mode": "name", "text": "logs"}}]}},
                "b": {"panel": {"id": "p2", "tabs": [{"pane": "s3"}]}}}}})
        );
        assert_eq!(serde_json::from_value::<Layout>(v).unwrap(), l);
        let agent: Tab = serde_json::from_value(json!({"agent": "ag_m1kv"})).unwrap();
        assert_eq!(agent.leaf, Leaf::Agent("ag_m1kv".into()));
        assert_eq!(serde_json::to_value(Layout::empty("/w")).unwrap(), json!({"v": 2, "project": "/w", "rev": 0, "next_panel": 1}));
    }

    #[test]
    fn an_open_lands_in_a_panel_and_logs_what_the_host_chose() {
        let mut l = Layout::empty("/w");
        let c = l.apply(op(json!({"op": "open", "leaf": {"pane": "s1"}}))).unwrap();
        assert_eq!(
            serde_json::to_value(&c).unwrap(),
            json!({"rev": 1, "op": "open", "leaf": {"pane": "s1"}, "dir": "row", "ratio": 0.5, "panel": "p1", "index": 0})
        );
        // Into the first panel by default, at the end or where asked.
        l.apply(op(json!({"op": "open", "leaf": {"pane": "s2"}}))).unwrap();
        let c = l.apply(op(json!({"op": "open", "leaf": {"agent": "ag_1"}, "panel": "p1", "index": 0}))).unwrap();
        let Op::Open(o) = &c.op else { panic!() };
        assert_eq!((o.panel.as_deref(), o.index), (Some("p1"), Some(0)));
        assert_eq!(l.leaves(), ["ag_1", "s1", "s2"]);
        // Beside: a new panel on the far side, its id minted or asked.
        let c = l.apply(op(json!({"op": "open", "leaf": {"pane": "s3"}, "beside": "p1", "dir": "col", "ratio": 2.0}))).unwrap();
        let Op::Open(o) = &c.op else { panic!() };
        assert_eq!((o.panel.as_deref(), o.ratio), (Some("p2"), 1.0 - MIN_RATIO));
        l.apply(op(json!({"op": "open", "leaf": {"pane": "s4"}, "beside": "p2", "panel": "mine"}))).unwrap();
        let Some(Node::Split(root)) = &l.root else { panic!() };
        assert_eq!(root.dir, Dir::Col);
        let Node::Split(below) = &root.b else { panic!() };
        assert_eq!(below.dir, Dir::Row);
        assert_eq!(shape(&l), [row("p1", &["ag_1", "s1", "s2"]), row("p2", &["s3"]), row("mine", &["s4"])]);
        assert_eq!(l.panel_of("s4"), Some("mine"));
    }

    #[test]
    fn refused_ops_change_nothing_and_bump_no_revision() {
        let mut l = two_panels();
        let before = l.clone();
        for bad in [
            json!({"op": "open", "leaf": {"pane": "s1"}}),
            json!({"op": "open", "leaf": {"pane": "s9"}, "beside": "nope"}),
            json!({"op": "open", "leaf": {"pane": "s9"}, "panel": "nope"}),
            json!({"op": "open", "leaf": {"pane": "s9"}, "beside": "p1", "panel": "p2"}),
            json!({"op": "open", "leaf": {"pane": ""}}),
            json!({"op": "close", "leaf": "s9"}),
            json!({"op": "close", "leaf": "s1", "panel": "p2"}),
            json!({"op": "close", "panel": "p9"}),
            json!({"op": "close"}),
            json!({"op": "move", "leaf": "s1"}),
            json!({"op": "move", "leaf": "s9", "panel": "p1"}),
            json!({"op": "move", "leaf": "s3", "panel": "p9"}),
            // Its own panel's only tab, beside that panel: nothing to put it beside.
            json!({"op": "move", "leaf": "s3", "beside": "p2"}),
            json!({"op": "rename", "leaf": "s9", "label": {"mode": "name", "text": "x"}}),
            json!({"op": "resize", "panel": "p1", "ratio": 0.3}),
            json!({"op": "resize", "panel": "p9", "ratio": 0.3}),
        ] {
            assert!(l.apply(op(bad.clone())).is_err(), "{bad}");
            assert_eq!(l, before, "{bad}");
        }
    }

    #[test]
    fn closing_the_last_tab_takes_the_panel_and_lifts_its_sibling() {
        let mut l = two_panels();
        let c = l.apply(op(json!({"op": "close", "leaf": "s3"}))).unwrap();
        assert_eq!(c.op, Op::Close(CloseOp { leaf: Some("s3".into()), panel: Some("p2".into()) }));
        assert_eq!(l.root, Some(Node::Panel(Panel { id: "p1".into(), tabs: vec![pane("s1"), pane("s2")] })));
        l.apply(op(json!({"op": "close", "leaf": "s1"}))).unwrap();
        l.apply(op(json!({"op": "close", "leaf": "s2"}))).unwrap();
        assert_eq!(l.root, None);
        assert_eq!(l.rev, 6);
        // A whole panel and its tabs.
        let mut l = two_panels();
        l.apply(op(json!({"op": "close", "panel": "p1"}))).unwrap();
        assert_eq!(shape(&l), [row("p2", &["s3"])]);
    }

    #[test]
    fn move_reorders_and_carries_tabs_between_panels() {
        let mut l = two_panels();
        // A reorder within p1.
        let c = l.apply(op(json!({"op": "move", "leaf": "s2", "panel": "p1", "index": 0}))).unwrap();
        let Op::Move(m) = &c.op else { panic!() };
        assert_eq!((m.panel.as_deref(), m.index), (Some("p1"), Some(0)));
        assert_eq!(l.leaves(), ["s2", "s1", "s3"]);
        // The only tab of p2 into p1: p2 goes.
        l.apply(op(json!({"op": "move", "leaf": "s3", "panel": "p1", "index": 1}))).unwrap();
        assert_eq!(shape(&l), [row("p1", &["s2", "s3", "s1"])]);
        // Out into a new panel below.
        let c = l.apply(op(json!({"op": "move", "leaf": "s1", "beside": "p1", "dir": "col"}))).unwrap();
        let Op::Move(m) = &c.op else { panic!() };
        assert_eq!((m.panel.as_deref(), m.index), (Some("p3"), Some(0)));
        let Some(Node::Split(root)) = &l.root else { panic!() };
        assert_eq!(root.dir, Dir::Col);
        assert_eq!(shape(&l), [row("p1", &["s2", "s3"]), row("p3", &["s1"])]);
    }

    #[test]
    fn rename_and_resize() {
        let mut l = two_panels();
        l.apply(op(json!({"op": "rename", "leaf": "s1", "label": {"mode": "prefix", "text": "prod"}}))).unwrap();
        assert_eq!(l.panels()[0].tabs[0].label, Some(Label { mode: "prefix".into(), text: "prod".into() }));
        l.apply(op(json!({"op": "rename", "leaf": "s1", "label": {"mode": "name", "text": ""}}))).unwrap();
        assert_eq!(l.panels()[0].tabs[0].label, None);
        // p2's divider is the root's; then p3 below p2 has its own.
        l.apply(op(json!({"op": "resize", "panel": "p2", "ratio": 0.25}))).unwrap();
        l.apply(op(json!({"op": "open", "leaf": {"pane": "s4"}, "beside": "p2", "dir": "col"}))).unwrap();
        l.apply(op(json!({"op": "resize", "panel": "p3", "ratio": 0.7}))).unwrap();
        let Some(Node::Split(root)) = &l.root else { panic!() };
        assert_eq!(root.ratio, 0.25);
        let Node::Split(right) = &root.b else { panic!() };
        assert_eq!((right.dir, right.ratio), (Dir::Col, 0.7));
        // p2 is still just after the root's divider, nested or not.
        l.apply(op(json!({"op": "resize", "panel": "p2", "ratio": 0.4}))).unwrap();
        let Some(Node::Split(root)) = &l.root else { panic!() };
        assert_eq!(root.ratio, 0.4);
        assert_eq!(l.rev, 9);
    }

    #[test]
    fn replaying_the_logged_ops_rebuilds_the_same_document() {
        let mut host = Layout::empty("/w");
        let mut log = Vec::new();
        for o in [
            json!({"op": "open", "leaf": {"pane": "s1"}}),
            json!({"op": "open", "leaf": {"pane": "s2"}, "beside": "p1"}),
            json!({"op": "open", "leaf": {"agent": "ag_1"}, "index": 0}),
            json!({"op": "move", "leaf": "s2", "beside": "p1", "dir": "col"}),
            json!({"op": "open", "leaf": {"pane": "s4"}, "panel": "p3"}),
            json!({"op": "resize", "panel": "p3", "ratio": 0.3}),
            json!({"op": "rename", "leaf": "s4", "label": {"mode": "name", "text": "logs"}}),
            json!({"op": "close", "leaf": "s1"}),
            json!({"op": "move", "leaf": "s4", "panel": "p1", "index": 0}),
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
    fn a_schema_1_document_reads_as_one_panel_of_its_leaves() {
        let v1 = json!({"v": 1, "project": "/w", "rev": 7, "next_tab": 3, "tabs": [
            {"id": "t1", "label": {"mode": "name", "text": "dev"}, "root": {"split": {"dir": "row", "ratio": 0.3,
                "a": {"pane": "s1"}, "b": {"split": {"dir": "col", "ratio": 0.5, "a": {"agent": "ag_1"}, "b": {"pane": "s2"}}}}}},
            {"id": "t2", "root": {"pane": "s3"}},
            {"id": "t3", "root": {"pane": "s1"}},
            {"id": "t4", "root": {"shiny": true}},
        ]});
        let l = Layout::from_v1(&v1);
        assert_eq!((l.v, l.rev, l.next_panel, l.project.as_str()), (2, 8, 2, "/w"));
        let tabs = &l.panels()[0].tabs;
        assert_eq!(l.leaves(), ["s1", "ag_1", "s2", "s3"]);
        assert_eq!(tabs[0].label, Some(Label { mode: "name".into(), text: "dev".into() }));
        assert!(tabs[1..].iter().all(|t| t.label.is_none()));
        assert_eq!(Layout::from_v1(&json!({"v": 1, "project": "/w", "rev": 0, "tabs": []})).root, None);
    }

    /// The cases ui/test/hostLayout.test.js runs through the app's port
    /// (hostLayout.js applyOp) too, so the two can't drift apart: each a
    /// run of ops from an empty layout (or `from_v1`), and what the host
    /// logs for each (`null` for a refusal) and ends with.
    /// `HUT_BLESS_LAYOUT=1` rewrites the expected half from this build.
    #[test]
    fn the_shared_cases_hold() {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/layout_cases.json");
        let text = std::fs::read_to_string(&path).unwrap();
        let mut cases: Vec<serde_json::Value> = serde_json::from_str(&text).unwrap();
        let bless = std::env::var_os("HUT_BLESS_LAYOUT").is_some();
        for case in &mut cases {
            let mut l = match case.get("from_v1") {
                Some(v1) => Layout::from_v1(v1),
                None => Layout::empty("/w"),
            };
            let mut changes = Vec::new();
            for o in case["ops"].as_array().unwrap() {
                let got = serde_json::from_value::<Op>(o.clone()).map_err(|e| invalid(e.to_string())).and_then(|o| l.apply(o));
                changes.push(got.map(|c| serde_json::to_value(c).unwrap()).unwrap_or(serde_json::Value::Null));
            }
            let want = json!({"changes": changes, "doc": l});
            if bless {
                case["want"] = want;
            } else {
                assert_eq!(case["want"], want, "{}", case["name"]);
            }
        }
        if bless {
            std::fs::write(&path, serde_json::to_string_pretty(&cases).unwrap() + "\n").unwrap();
        }
    }

    #[test]
    fn the_store_persists_and_answers_since_rev_from_its_log() {
        let dir = temp("store");
        let store = Store::new(dir.join("layouts"));
        assert_eq!(store.load("/w").unwrap(), Layout::empty("/w"));
        let c1 = store.apply("/w", op(json!({"op": "open", "leaf": {"pane": "s1"}}))).unwrap();
        let c2 = store.apply("/w", op(json!({"op": "open", "leaf": {"pane": "s2"}}))).unwrap();
        let c3 = store.apply("/w", op(json!({"op": "open", "leaf": {"pane": "s3"}, "beside": "p1"}))).unwrap();
        assert_eq!((c1.rev, c2.rev, c3.rev), (1, 2, 3));
        // Another store on the same dir (another daemon, a restart) sees it.
        let again = Store::new(dir.join("layouts"));
        assert_eq!(again.load("/w").unwrap(), two_panels());
        assert_eq!(again.get("/w", Some(2)).unwrap(), Got { rev: 3, doc: None, ops: Some(vec![c3.clone()]) });
        assert_eq!(again.get("/w", Some(3)).unwrap(), Got { rev: 3, doc: None, ops: Some(vec![]) });
        assert_eq!(again.get("/w", Some(0)).unwrap().ops, Some(vec![c1, c2, c3]));
        assert_eq!(again.get("/w", None).unwrap().doc, Some(two_panels()));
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
        store.apply("/w", op(json!({"op": "open", "leaf": {"pane": "s1"}}))).unwrap();
        for i in 0..LOG_LEN as u64 + 4 {
            store.apply("/w", op(json!({"op": "rename", "leaf": "s1", "label": {"mode": "name", "text": format!("n{i}")}}))).unwrap();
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
        let newer = json!({"doc": {"v": 3, "project": "/w", "rev": 9, "shiny": true}, "log": []});
        std::fs::write(store.file("/w"), newer.to_string()).unwrap();
        assert!(matches!(store.get("/w", None), Err(CoreError::Refused(_))));
        assert!(store.apply("/w", op(json!({"op": "open", "leaf": {"pane": "s1"}}))).is_err());
        assert_eq!(std::fs::read_to_string(store.file("/w")).unwrap(), newer.to_string());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_schema_1_file_is_read_converted_and_saved_as_schema_2_by_the_next_change() {
        let dir = temp("v1");
        let store = Store::new(&dir);
        let v1 = json!({"doc": {"v": 1, "project": "/w", "rev": 4, "next_tab": 2, "tabs": [
            {"id": "t1", "root": {"split": {"dir": "row", "ratio": 0.5, "a": {"pane": "s1"}, "b": {"pane": "s2"}}}}]},
            "log": [{"rev": 4, "op": "split", "leaf": {"pane": "s2"}, "target": "s1", "dir": "row", "ratio": 0.5, "tab": "t1"}]});
        std::fs::write(store.file("/w"), v1.to_string()).unwrap();
        // A client that had rev 4 gets the whole converted document.
        let got = store.get("/w", Some(4)).unwrap();
        assert_eq!(got.rev, 5);
        assert_eq!(got.doc.as_ref().map(|d| d.leaves()), Some(vec!["s1", "s2"]));
        let c = store.apply("/w", op(json!({"op": "open", "leaf": {"pane": "s3"}, "beside": "p1"}))).unwrap();
        assert_eq!(c.rev, 6);
        let saved: serde_json::Value = serde_json::from_slice(&std::fs::read(store.file("/w")).unwrap()).unwrap();
        assert_eq!(saved["doc"]["v"], 2);
        assert_eq!(saved["log"].as_array().map(Vec::len), Some(1));
        assert_eq!(store.get("/w", Some(5)).unwrap().ops, Some(vec![c]));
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
                        .map(|i| store.apply("/w", op(json!({"op": "open", "leaf": {"pane": format!("s{n}-{i}")}}))).unwrap().rev)
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        let mut revs: Vec<u64> = threads.into_iter().flat_map(|t| t.join().unwrap()).collect();
        revs.sort();
        assert_eq!(revs, (1..=100).collect::<Vec<_>>(), "every change got its own revision");
        let l = Store::new(&dir).load("/w").unwrap();
        assert_eq!((l.rev, l.leaves().len()), (100, 100));
        let _ = std::fs::remove_dir_all(dir);
    }
}
