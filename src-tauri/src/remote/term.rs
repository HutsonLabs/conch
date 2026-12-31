// A host's holder pane shown over the workspace's conch-server session when
// it advertises `term`, and over the pane's own SSH channel when it doesn't
// (#48; docs/hut-server-next.html, phase 2 "term cap", and the crash story:
// "the app switches each pane to its own SSH channel running conch-server
// attach, straight to the holder ... panes move back to the term cap").
//
// remote::holders makes sure the pane's holder is up (over `ssh exec`, so it
// never waits on the daemon) and hands the pane here. Then:
//
// - Cap: with the session `Connected` and `term` negotiated
//   (`hut_proto::caps::carrier_for` sends `pty_spawn` to the session), the
//   pane is `term.attach`ed over it and its `term.output` painted, so a
//   host's panes share one channel. A fresh pane is `term.resize`d to the
//   tab, its `term.snapshot` painted, and attached from the snapshot's seq.
// - Channel: otherwise the pane's own PTY channel execs `conch-server attach
//   --seq-marks` (remote::holders::attach_cmd), fresh, or with `--from-seq`
//   when it takes over mid-session.
// - The pane counts `rendered`, the holder seq of the next byte the tab has
//   not been shown (from the cap's seqs, and the channel's seq marks), and
//   every switch resumes from it: the new transport replays exactly what
//   the tab is missing, so there is no repaint and no duplicate. On the cap
//   output below it is dropped (a second `term.attach` replaces the server's
//   stream from the seq it names), and a jump past it, or a `term.gap`, asks
//   for `term.snapshot` (`hut_proto::term`'s gap rule), holding output that
//   comes meanwhile, and the tab is repainted from it (after `REPAINT`,
//   which undoes the modes it was left in): the snapshot floor (#49), so
//   a pane whose bytes are gone shows the holder's screen, never a blank.
// - Leaving the cap: the session goes down (not `Connected`, `term` no
//   longer negotiated, a fresh daemon without it), or a request on it
//   fails. Leaving the channel: the session is back with `term`, once input
//   has been idle for `IDLE` (below), and never back to a session that failed
//   the pane until it has connected again since (a wedged daemon stays
//   `Connected`).
// - Input is delivered exactly once, in order. On the cap one `term.write`
//   is in flight at a time, carrying what was typed meanwhile; while a
//   switch is under way input waits in the pane's queue and goes to the new
//   transport once it is up. A write is never on both: one the session did
//   not run (`Disconnected`, or an error from the server) goes back to the
//   front of the queue; one whose fate is unknown (its daemon died with it
//   unanswered, or it timed out) is a mutation and is never sent again
//   (`hut_proto::caps`, "typed input applied twice is worse than once"), and
//   the switch to the channel waits until no write is in flight. On the
//   channel, the switch back closes it only after `IDLE` with nothing
//   written to it, by which time `attach` has handed its stdin to the
//   holder; writes and that switch are serialized (`io`).
// - Size: a fresh pane is sized to the tab (attaching is using it, as with
//   tmux's `window-size latest`); after that only the tab's own resizes
//   size it: going back to the cap doesn't (#55). `term.resized`, the
//   holder's size whoever set it, goes to the tab as `pty://size`, on
//   either transport, for the page to tell another client's size from its
//   own (ui/src/resizePolicy.js). A channel's `conch-server attach` sizes
//   the holder to its PTY as it starts: a switch to the channel does.
// - Program status (OSC 7501, #61): `term.status`, the pane's records
//   whole, goes to the tab as `pty://status` whichever transport carries
//   the output; only the session says it, so a pane on its channel hears
//   no change until the session is back. What the pane's Claude Code mods
//   report (`mods.changed`) goes to it as `pty://mods` likewise (super::mods).
// - The pane ends (the tab's `pty://exit`) when its shell exits
//   (`term.exited`, a `gone:` answer, the channel's attach ending), or with
//   `lost` when neither transport can carry it (the SSH connection is gone).
//
// This Mac (this_mac.rs) has no SSH, so there the channel is `Parked`: it
// carries nothing, and the pane waits on it for the session to be back.
//
// The session's events reach panes through [`tap`] (the `term.*` it pushes)
// and [`watch`] (its `remote://state` and `remote://restarted`), installed
// on each session by remote::session; a pane opened before its host has a
// session finds the session's link here once one is made.
//
// A tab that goes away lets its pane go (`Registered`'s drop): its channel
// closes. The daemon keeps its connection to the holder (the protocol has no
// detach); the pane's next attach, from any tab, replaces it.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock, Weak};
use std::time::{Duration, Instant};

use hut_proto::program_status::StatusRecord;
use hut_proto::term::{self as proto, Output, Resized, Snapshot, Status};
use serde_json::{json, Value};

use super::mods::ModsWatch;
use crate::panes::SeqMarks;
use crate::PtyGrid;

/// How long input must have been idle on a pane's channel before it is
/// closed for the cap.
const IDLE: Duration = Duration::from_millis(400);

/// How often a pane waiting to go back to the cap looks again.
const RETURN_POLL: Duration = Duration::from_millis(50);

/// The most input one `term.write` carries.
const WRITE_BATCH: usize = 256 * 1024;

/// What a request on the session came to, as a pane needs to know it.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Sent {
    /// Answered.
    Done(Value),
    /// Not run: there is no session, or it is disconnected.
    NotRun(String),
    /// The server ran it and refused; `gone:` means the pane's shell has
    /// ended.
    Failed(String),
    /// It may or may not have run: its daemon died with it unanswered, or
    /// it timed out.
    Unknown(String),
}

/// The workspace's conch-server session, as a pane sees it.
pub(crate) trait Cap: Send + Sync {
    /// Whether the session can carry the pane now: `Connected`, `term`
    /// negotiated.
    fn up(&self) -> bool;
    /// How many times the session has connected: a pane the session failed
    /// while still up goes back to it only after a newer connect.
    fn epoch(&self) -> u64;
    /// Whether the session can say what panes' mods report: `Connected`,
    /// `mods` negotiated.
    fn mods_up(&self) -> bool {
        false
    }
    /// Run `term.*` request `cmd`, blocking.
    fn request(&self, cmd: &str, args: Value) -> Sent;
}

/// Opens a pane's own channel: `conch-server attach` from `from_seq` (fresh
/// when `None`), at `size`, its output and end to `out`.
pub(crate) trait Channels: Send + Sync {
    fn open(&self, from_seq: Option<u64>, size: PtyGrid, out: Arc<ChannelOut>) -> Result<Arc<dyn Channel>, String>;
}

/// A pane's open channel.
pub(crate) trait Channel: Send + Sync {
    fn write(&self, bytes: &[u8]) -> Result<(), String>;
    fn resize(&self, size: PtyGrid) -> Result<(), String>;
    /// Close it; its end is not the pane's.
    fn close(&self);
}

/// The tab: `pty://output/<term>` and `pty://exit/<term>`.
pub(crate) trait Screen: Send + Sync {
    fn output(&self, bytes: &[u8]);
    fn exit(&self, lost: bool);
    /// The holder is `cols` x `rows` now (`pty://size/<term>`).
    fn size(&self, _cols: u16, _rows: u16) {}
    /// The pane's program status records now (`pty://status/<term>`).
    fn status(&self, _records: &[StatusRecord]) {}
    /// What the pane's Claude Code mods report, at the host's `now`
    /// (`pty://mods/<term>`): background session `job`'s while it shows one.
    fn mods(&self, _now: u64, _job: Option<&str>, _mods: &[Value]) {}
}

/// Which transport carries the pane.
enum Mode {
    /// Being attached over the cap: its output counts (the replay), input
    /// waits.
    ToCap,
    /// The cap carries it.
    Cap,
    /// Its channel is being opened: input waits, the cap's output no
    /// longer counts.
    ToChannel,
    /// Its channel carries it.
    Channel(Arc<dyn Channel>),
    Ended,
}

struct State {
    mode: Mode,
    /// The holder seq of the next byte the tab hasn't been shown; `None`
    /// until something is painted.
    rendered: Option<u64>,
    /// Input no transport has taken yet.
    queue: Vec<u8>,
    /// A `term.write` or `term.resize` pump is running.
    pumping: bool,
    /// The tab's size, and whether the cap still has to be told it.
    size: PtyGrid,
    resize_due: bool,
    /// While a `term.snapshot` is awaited, the cap's output meanwhile.
    held: Option<Vec<Output>>,
    /// Bumped on every switch: what an older transport says is ignored.
    epoch: u64,
    /// When input last went to the channel.
    last_write: Option<Instant>,
    /// The session's epoch when it failed the pane while still up.
    failed_at: Option<u64>,
    /// A wait to go back to the cap is running.
    returning: bool,
}

/// One tab's view of a holder pane.
pub(crate) struct TermPane {
    pane: String,
    cap: Arc<dyn Cap>,
    channels: Arc<dyn Channels>,
    screen: Arc<dyn Screen>,
    state: Mutex<State>,
    /// Signalled when a pump stops.
    settled: Condvar,
    /// Held across a write to the channel and across closing it, so the
    /// switch back sees every write that went to it.
    io: Mutex<()>,
    idle: Duration,
}

/// Where a channel's output and end go: the pane, if the channel is still
/// its transport.
pub(crate) struct ChannelOut {
    pane: Weak<TermPane>,
    epoch: u64,
    marks: Mutex<SeqMarks>,
}

/// Why a request on the session didn't do what the pane asked.
enum Trouble {
    /// The pane's shell has ended (`gone:`).
    Gone,
    /// The session can't carry the pane now; nothing was done.
    Down(String),
    /// It may or may not have been done.
    Unknown(String),
}

impl Trouble {
    fn why(&self) -> &str {
        match self {
            Trouble::Gone => "the shell has ended",
            Trouble::Down(why) | Trouble::Unknown(why) => why,
        }
    }
}

impl TermPane {
    /// A pane not yet shown; [`TermPane::start`] shows it.
    pub(crate) fn new(
        pane: String,
        cap: Arc<dyn Cap>,
        channels: Arc<dyn Channels>,
        screen: Arc<dyn Screen>,
        size: PtyGrid,
    ) -> Arc<Self> {
        Self::build(pane, cap, channels, screen, size, IDLE)
    }

    fn build(
        pane: String,
        cap: Arc<dyn Cap>,
        channels: Arc<dyn Channels>,
        screen: Arc<dyn Screen>,
        size: PtyGrid,
        idle: Duration,
    ) -> Arc<Self> {
        Arc::new(TermPane {
            pane,
            cap,
            channels,
            screen,
            state: Mutex::new(State {
                mode: Mode::ToChannel,
                rendered: None,
                queue: Vec::new(),
                pumping: false,
                size,
                resize_due: false,
                held: None,
                epoch: 0,
                last_write: None,
                failed_at: None,
                returning: false,
            }),
            settled: Condvar::new(),
            io: Mutex::new(()),
            idle,
        })
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        lock(&self.state)
    }

    /// Show the pane: over the cap if it is up, else (or if that fails)
    /// over its channel. Fails only if the channel can't be had.
    pub(crate) fn start(self: &Arc<Self>) -> Result<(), String> {
        if self.cap.up() {
            self.lock().mode = Mode::ToCap;
            self.to_cap()
        } else {
            self.to_channel()
        }
    }

    /// Input for the shell: straight to its channel, or queued for the cap
    /// (or for whichever transport a switch under way ends on).
    pub(crate) fn write(self: &Arc<Self>, data: &[u8]) -> Result<(), String> {
        let _io = lock(&self.io);
        let ch = {
            let mut st = self.lock();
            match &st.mode {
                Mode::Channel(ch) => {
                    let ch = ch.clone();
                    st.last_write = Some(Instant::now());
                    ch
                }
                Mode::Ended => return Err("the shell has ended".into()),
                _ => {
                    st.queue.extend_from_slice(data);
                    self.kick(&mut st);
                    return Ok(());
                }
            }
        };
        ch.write(data)
    }

    pub(crate) fn resize(self: &Arc<Self>, size: PtyGrid) -> Result<(), String> {
        let ch = {
            let mut st = self.lock();
            st.size = size;
            match &st.mode {
                Mode::Channel(ch) => ch.clone(),
                Mode::Ended => return Ok(()),
                // A channel on its way is given the newest size once it is
                // up (`to_channel`).
                _ => {
                    st.resize_due = true;
                    self.kick(&mut st);
                    return Ok(());
                }
            }
        };
        ch.resize(size)
    }

    /// The session's link changed: leave a cap that is down, or go back to
    /// one that is up.
    pub(crate) fn reconsider(self: &Arc<Self>) {
        let mut st = self.lock();
        match &st.mode {
            Mode::Cap if !self.cap.up() => self.leave_cap(&mut st, "the session is down"),
            Mode::Channel(_) if !st.returning && self.may_return(&st) => {
                st.returning = true;
                let me = self.clone();
                std::thread::spawn(move || me.return_to_cap());
            }
            _ => {}
        }
    }

    /// A fresh daemon serves the session: one the pane was on has no
    /// stream for it, so it is attached again where the tab is.
    pub(crate) fn resume(self: &Arc<Self>) {
        let (from, epoch) = {
            let st = self.lock();
            match (&st.mode, st.rendered) {
                (Mode::Cap, Some(seq)) => (seq, st.epoch),
                _ => return,
            }
        };
        let me = self.clone();
        std::thread::spawn(move || {
            let r = me.call(proto::ATTACH, json!({ "pane": me.pane, "from_seq": from }));
            let mut st = me.lock();
            if st.epoch != epoch {
                return;
            }
            match r {
                Ok(_) => {}
                Err(Trouble::Gone) => {
                    drop(st);
                    me.finish(false);
                }
                Err(t) => me.leave_cap(&mut st, t.why()),
            }
        });
    }

    /// A `term.*` event the session pushed for this pane.
    pub(crate) fn on_cap_event(self: &Arc<Self>, name: &str, payload: Value) {
        if name == proto::RESIZED {
            match serde_json::from_value::<Resized>(payload) {
                Ok(r) if !matches!(self.lock().mode, Mode::Ended) => self.screen.size(r.cols, r.rows),
                Ok(_) => {}
                Err(e) => tracing::warn!(pane = %self.pane, "an unreadable term.resized: {e}"),
            }
            return;
        }
        // Whichever transport carries the output: only the session says it.
        if name == proto::STATUS {
            match serde_json::from_value::<Status>(payload) {
                Ok(s) if !matches!(self.lock().mode, Mode::Ended) => self.screen.status(&s.records),
                Ok(_) => {}
                Err(e) => tracing::warn!(pane = %self.pane, "an unreadable term.status: {e}"),
            }
            return;
        }
        let mut st = self.lock();
        if !matches!(st.mode, Mode::Cap | Mode::ToCap) {
            return;
        }
        match name {
            proto::OUTPUT => match serde_json::from_value::<Output>(payload) {
                Ok(out) => self.take_output(&mut st, out),
                Err(e) => tracing::warn!(pane = %self.pane, "an unreadable term.output: {e}"),
            },
            proto::GAP => {
                if st.held.is_none() {
                    self.snapshot(&mut st);
                }
            }
            proto::EXITED => {
                drop(st);
                self.finish(false);
            }
            _ => {}
        }
    }

    /// The tab let go of the pane: close its channel, say nothing.
    pub(crate) fn shut(&self) {
        let old = {
            let mut st = self.lock();
            st.epoch += 1;
            std::mem::replace(&mut st.mode, Mode::Ended)
        };
        self.settled.notify_all();
        if let Mode::Channel(ch) = old {
            ch.close();
        }
    }

    /// The pane is over: its shell ended, or with `lost`, nothing can carry
    /// it. Said to the tab once.
    fn finish(&self, lost: bool) {
        let old = {
            let mut st = self.lock();
            if matches!(st.mode, Mode::Ended) {
                return;
            }
            st.epoch += 1;
            std::mem::replace(&mut st.mode, Mode::Ended)
        };
        self.settled.notify_all();
        if let Mode::Channel(ch) = old {
            ch.close();
        }
        tracing::info!(pane = %self.pane, lost, "a remote holder pane ended");
        self.screen.exit(lost);
    }

    /// [`TermPane::finish`], if transport `epoch` is still the pane's.
    fn finish_from(&self, epoch: u64, lost: bool) {
        if self.lock().epoch == epoch {
            self.finish(lost);
        }
    }

    fn call(&self, cmd: &str, args: Value) -> Result<Value, Trouble> {
        match self.cap.request(cmd, args) {
            Sent::Done(v) => Ok(v),
            Sent::Failed(why) if why.starts_with("gone:") => Err(Trouble::Gone),
            Sent::NotRun(why) | Sent::Failed(why) => Err(Trouble::Down(why)),
            Sent::Unknown(why) => Err(Trouble::Unknown(why)),
        }
    }

    // --- The cap ---

    /// From `ToCap`: attach over the cap where the tab is, or painting a
    /// snapshot first when nothing is on it yet; else carry on over the
    /// channel. Fails only if that can't be had.
    fn to_cap(self: &Arc<Self>) -> Result<(), String> {
        match self.attach_cap() {
            Ok(()) => {
                self.reconsider();
                Ok(())
            }
            Err(Trouble::Gone) => {
                self.finish(false);
                Ok(())
            }
            Err(t) => {
                {
                    let mut st = self.lock();
                    if !matches!(st.mode, Mode::ToCap) {
                        return Ok(());
                    }
                    tracing::info!(pane = %self.pane, why = t.why(), "the term cap can't carry the pane: its own channel");
                    st.mode = Mode::ToChannel;
                    st.epoch += 1;
                    st.held = None;
                    self.note_failure(&mut st);
                }
                self.to_channel()
            }
        }
    }

    fn attach_cap(self: &Arc<Self>) -> Result<(), Trouble> {
        // Sized when fresh, or when the tab was resized on the way.
        let (size, epoch, resize) = {
            let mut st = self.lock();
            let resize = st.rendered.is_none() || st.resize_due;
            st.resize_due = false;
            (st.size, st.epoch, resize)
        };
        let current = |st: &State| st.epoch == epoch && matches!(st.mode, Mode::ToCap);
        if resize {
            self.call(proto::RESIZE, json!({ "pane": self.pane, "cols": size.cols, "rows": size.rows }))?;
        }
        let rendered = self.lock().rendered;
        let from = match rendered {
            Some(seq) => seq,
            None => {
                let v = self.call(proto::SNAPSHOT, json!({ "pane": self.pane }))?;
                let snap: Snapshot =
                    serde_json::from_value(v).map_err(|e| Trouble::Down(format!("an unreadable snapshot: {e}")))?;
                let mut st = self.lock();
                if !current(&st) {
                    return Ok(());
                }
                self.screen.output(&snap.screen_vt);
                st.rendered = Some(snap.seq);
                snap.seq
            }
        };
        self.call(proto::ATTACH, json!({ "pane": self.pane, "from_seq": from }))?;
        let mut st = self.lock();
        if current(&st) {
            st.mode = Mode::Cap;
            tracing::info!(pane = %self.pane, from, "a remote holder pane rides the term cap");
            self.kick(&mut st);
        }
        Ok(())
    }

    /// Paint `out` where it continues the tab; ask for a snapshot if it
    /// leaves a hole.
    fn take_output(self: &Arc<Self>, st: &mut State, out: Output) {
        if let Some(held) = &mut st.held {
            held.push(out);
            return;
        }
        // Nothing painted yet: the attach under way paints first.
        let Some(next) = st.rendered else { return };
        let end = out.seq + out.bytes.len() as u64;
        if end <= next {
            return;
        }
        if out.seq > next {
            // Attaching: the replay from `next` covers it (an older
            // stream's last push, overtaken).
            if matches!(st.mode, Mode::Cap) {
                self.snapshot(st);
                if let Some(held) = &mut st.held {
                    held.push(out);
                }
            }
            return;
        }
        self.screen.output(&out.bytes[(next - out.seq) as usize..]);
        st.rendered = Some(end);
    }

    /// The cap's output has a hole: repaint from `term.snapshot`, then go
    /// on with what came meanwhile from the snapshot's seq.
    fn snapshot(self: &Arc<Self>, st: &mut State) {
        st.held = Some(Vec::new());
        let (me, epoch) = (self.clone(), st.epoch);
        std::thread::spawn(move || {
            let r = me.call(proto::SNAPSHOT, json!({ "pane": me.pane }));
            let mut st = me.lock();
            if st.epoch != epoch || !matches!(st.mode, Mode::Cap | Mode::ToCap) {
                return;
            }
            let held = st.held.take().unwrap_or_default();
            match r.and_then(|v| {
                serde_json::from_value::<Snapshot>(v).map_err(|e| Trouble::Down(format!("an unreadable snapshot: {e}")))
            }) {
                Ok(snap) => {
                    tracing::info!(pane = %me.pane, seq = snap.seq, "repainted a remote holder pane from a snapshot");
                    // The tab shows the pane from before the hole.
                    let mut paint = proto::REPAINT.to_vec();
                    paint.extend_from_slice(&snap.screen_vt);
                    me.screen.output(&paint);
                    st.rendered = Some(snap.seq);
                    for out in held {
                        me.take_output(&mut st, out);
                    }
                }
                Err(Trouble::Gone) => {
                    drop(st);
                    me.finish(false);
                }
                // The channel's attach resumes from `rendered` and mends
                // the hole itself.
                Err(t) => me.leave_cap(&mut st, t.why()),
            }
        });
    }

    /// Start the pump that takes input (and a resize) over the cap, unless
    /// one runs or there is nothing to take.
    fn kick(self: &Arc<Self>, st: &mut State) {
        if st.pumping || !matches!(st.mode, Mode::Cap) || (st.queue.is_empty() && !st.resize_due) {
            return;
        }
        st.pumping = true;
        let me = self.clone();
        std::thread::spawn(move || me.pump());
    }

    /// One request at a time over the cap: the resize due, then what was
    /// typed so far. Stops when there is nothing more, or the pane left the
    /// cap.
    fn pump(self: &Arc<Self>) {
        loop {
            let (cmd, args, batch) = {
                let mut st = self.lock();
                if !matches!(st.mode, Mode::Cap) || (st.queue.is_empty() && !st.resize_due) {
                    st.pumping = false;
                    self.settled.notify_all();
                    return;
                }
                if st.resize_due {
                    st.resize_due = false;
                    let args = json!({ "pane": self.pane, "cols": st.size.cols, "rows": st.size.rows });
                    (proto::RESIZE, args, None)
                } else {
                    let n = st.queue.len().min(WRITE_BATCH);
                    let batch: Vec<u8> = st.queue.drain(..n).collect();
                    let args = serde_json::to_value(proto::Write { pane: self.pane.clone(), bytes: batch.clone() })
                        .expect("a write serializes");
                    (proto::WRITE, args, Some(batch))
                }
            };
            let r = self.call(cmd, args);
            let mut st = self.lock();
            match r {
                Ok(_) => {}
                Err(Trouble::Gone) => {
                    drop(st);
                    self.finish(false);
                }
                // Not run: it goes first, over whichever transport is next.
                Err(Trouble::Down(why)) => {
                    match batch {
                        Some(mut batch) => {
                            batch.append(&mut st.queue);
                            st.queue = batch;
                        }
                        None => st.resize_due = true,
                    }
                    self.leave_cap(&mut st, &why);
                }
                Err(Trouble::Unknown(why)) => {
                    if let Some(batch) = batch {
                        tracing::warn!(
                            pane = %self.pane, bytes = batch.len(), why = %why,
                            "input may or may not have reached a remote holder pane: not sent again"
                        );
                    }
                    self.leave_cap(&mut st, &why);
                }
            }
        }
    }

    /// From `Cap`: over to the channel, from where the tab is.
    fn leave_cap(self: &Arc<Self>, st: &mut State, why: &str) {
        if !matches!(st.mode, Mode::Cap) {
            return;
        }
        tracing::info!(pane = %self.pane, why, "a remote holder pane leaves the term cap for its own channel");
        st.mode = Mode::ToChannel;
        st.epoch += 1;
        st.held = None;
        self.note_failure(st);
        let me = self.clone();
        std::thread::spawn(move || {
            if let Err(e) = me.to_channel() {
                tracing::warn!(pane = %me.pane, "neither the term cap nor its own channel can carry the pane: {e}");
                me.finish(true);
            }
        });
    }

    /// A session still up that failed the pane is not gone back to until
    /// it has connected again.
    fn note_failure(&self, st: &mut State) {
        if self.cap.up() {
            st.failed_at = Some(self.cap.epoch());
        }
    }

    fn may_return(&self, st: &State) -> bool {
        st.rendered.is_some() && self.cap.up() && st.failed_at.is_none_or(|at| self.cap.epoch() > at)
    }

    // --- The channel ---

    /// From `ToChannel`: once no write is out on the cap, start the pane's
    /// channel from where the tab is and hand it what was typed meanwhile.
    fn to_channel(self: &Arc<Self>) -> Result<(), String> {
        let (from, size, epoch) = {
            let mut st = self.lock();
            while st.pumping {
                st = self.settled.wait(st).unwrap_or_else(|p| p.into_inner());
            }
            if !matches!(st.mode, Mode::ToChannel) {
                return Ok(());
            }
            (st.rendered, st.size, st.epoch)
        };
        let out = Arc::new(ChannelOut { pane: Arc::downgrade(self), epoch, marks: Mutex::new(SeqMarks::at(from)) });
        let ch = self.channels.open(from, size, out)?;
        {
            let _io = lock(&self.io);
            let (queue, now) = {
                let mut st = self.lock();
                if st.epoch != epoch || !matches!(st.mode, Mode::ToChannel) {
                    drop(st);
                    ch.close();
                    return Ok(());
                }
                st.mode = Mode::Channel(ch.clone());
                let queue = std::mem::take(&mut st.queue);
                if !queue.is_empty() {
                    st.last_write = Some(Instant::now());
                }
                (queue, st.size)
            };
            tracing::info!(pane = %self.pane, from = ?from, queued = queue.len(), "a remote holder pane rides its own channel");
            if !queue.is_empty() {
                if let Err(e) = ch.write(&queue) {
                    tracing::warn!(pane = %self.pane, bytes = queue.len(), "input queued for a remote holder pane's channel was not taken: {e}");
                }
            }
            if (now.cols, now.rows, now.px_width, now.px_height) != (size.cols, size.rows, size.px_width, size.px_height) {
                let _ = ch.resize(now);
            }
        }
        self.reconsider();
        Ok(())
    }

    /// The cap is back: once input to the channel has been idle for
    /// `idle`, close it and attach over the cap from where the tab is.
    fn return_to_cap(self: &Arc<Self>) {
        loop {
            std::thread::sleep(RETURN_POLL);
            let io = lock(&self.io);
            let ch = {
                let mut st = self.lock();
                let Mode::Channel(ch) = &st.mode else {
                    st.returning = false;
                    return;
                };
                let ch = ch.clone();
                if !self.may_return(&st) {
                    st.returning = false;
                    return;
                }
                if st.last_write.is_some_and(|t| t.elapsed() < self.idle) {
                    continue;
                }
                st.mode = Mode::ToCap;
                st.epoch += 1;
                st.returning = false;
                st.held = None;
                ch
            };
            ch.close();
            drop(io);
            if let Err(e) = self.to_cap() {
                tracing::warn!(pane = %self.pane, "neither the term cap nor its own channel can carry the pane: {e}");
                self.finish(true);
            }
            return;
        }
    }
}

impl ChannelOut {
    /// Raw channel output, seq marks and all.
    pub(crate) fn data(&self, raw: &[u8]) {
        let Some(pane) = self.pane.upgrade() else { return };
        let mut marks = lock(&self.marks);
        let bytes = marks.feed(raw);
        let mut st = pane.lock();
        if st.epoch != self.epoch || matches!(st.mode, Mode::Ended) {
            return;
        }
        if !bytes.is_empty() {
            pane.screen.output(&bytes);
        }
        if let Some(seq) = marks.seq() {
            st.rendered = Some(seq);
        }
    }

    /// The channel ended; `lost` if its connection did.
    pub(crate) fn ended(&self, lost: bool) {
        if let Some(pane) = self.pane.upgrade() {
            pane.finish_from(self.epoch, lost);
        }
    }
}

// --- The app's side: a host's session, its panes, the SSH channel, the tab ---

/// A host's conch-server session as its holder panes see it, and the panes
/// shown on that host: one per `SshConn::key`, made by whichever comes
/// first, the session ([`watch`]) or a pane ([`open_remote`]).
pub(crate) struct HostLink {
    client: Mutex<Weak<hut_client::RemoteClient>>,
    /// Times the session has connected (`remote://state` `connected`).
    connects: AtomicU64,
    /// The panes shown, by pane id; one pane may be in several tabs.
    panes: Mutex<HashMap<String, Vec<Weak<TermPane>>>>,
    /// The tabs' watches of their panes' mods.
    mods: Mutex<Vec<Weak<ModsWatch>>>,
}

fn hosts() -> &'static Mutex<HashMap<String, Arc<HostLink>>> {
    static HOSTS: OnceLock<Mutex<HashMap<String, Arc<HostLink>>>> = OnceLock::new();
    HOSTS.get_or_init(Mutex::default)
}

fn host(key: &str) -> Arc<HostLink> {
    lock(hosts())
        .entry(key.to_string())
        .or_insert_with(|| {
            Arc::new(HostLink {
                client: Mutex::new(Weak::new()),
                connects: AtomicU64::new(0),
                panes: Mutex::default(),
                mods: Mutex::default(),
            })
        })
        .clone()
}

impl HostLink {
    /// Every live pane, pruning the ones gone.
    fn panes(&self) -> Vec<Arc<TermPane>> {
        let mut panes = lock(&self.panes);
        panes.retain(|_, tabs| {
            tabs.retain(|t| t.strong_count() > 0);
            !tabs.is_empty()
        });
        panes.values().flatten().filter_map(Weak::upgrade).collect()
    }

    fn add(&self, pane: &Arc<TermPane>) {
        lock(&self.panes).entry(pane.pane.clone()).or_default().push(Arc::downgrade(pane));
    }

    fn remove(&self, pane: &Arc<TermPane>) {
        let mut panes = lock(&self.panes);
        if let Some(tabs) = panes.get_mut(&pane.pane) {
            tabs.retain(|t| t.strong_count() > 0 && !std::ptr::eq(t.as_ptr(), Arc::as_ptr(pane)));
            if tabs.is_empty() {
                panes.remove(&pane.pane);
            }
        }
    }

    /// The session's link changed: the mods' watches hear of it.
    fn poke_mods(&self) {
        let mut mods = lock(&self.mods);
        mods.retain(|w| w.strong_count() > 0);
        mods.iter().filter_map(Weak::upgrade).for_each(|w| w.poke());
    }

    /// A `term.*` event, to the panes it names; `mods.changed`, to the tabs
    /// that watch what it names (a pane, or the session one shows).
    fn deliver(&self, name: &str, payload: Value) {
        if name == hut_proto::mods::CHANGED {
            let watches: Vec<Arc<ModsWatch>> = lock(&self.mods).iter().filter_map(Weak::upgrade).collect();
            match serde_json::from_value::<hut_proto::mods::Changed>(payload) {
                Ok(c) => watches.iter().for_each(|w| w.heard(&c)),
                Err(e) => tracing::warn!("an unreadable mods.changed: {e}"),
            }
            return;
        }
        let Some(id) = payload.get("pane").and_then(Value::as_str) else { return };
        let tabs: Vec<Arc<TermPane>> =
            lock(&self.panes).get(id).into_iter().flatten().filter_map(Weak::upgrade).collect();
        for pane in tabs {
            pane.on_cap_event(name, payload.clone());
        }
    }
}

impl Cap for HostLink {
    fn up(&self) -> bool {
        use hut_proto::caps::{carrier_for, Carrier, ConnKind};
        let Some(client) = lock(&self.client).upgrade() else { return false };
        client.state() == hut_proto::heartbeat::LinkState::Connected
            && client
                .negotiated()
                .is_some_and(|n| carrier_for("pty_spawn", ConnKind::Ssh, &n.caps) == Carrier::Session)
    }

    fn epoch(&self) -> u64 {
        self.connects.load(Ordering::SeqCst)
    }

    fn mods_up(&self) -> bool {
        let Some(client) = lock(&self.client).upgrade() else { return false };
        client.state() == hut_proto::heartbeat::LinkState::Connected
            && client.negotiated().is_some_and(|n| n.caps.iter().any(|c| c == hut_proto::caps::Cap::Mods.name()))
    }

    fn request(&self, cmd: &str, args: Value) -> Sent {
        use hut_client::{Outcome, RequestError};
        let Some(client) = lock(&self.client).upgrade() else { return Sent::NotRun("no session".into()) };
        match crate::ssh::block_on(client.request(cmd, args)) {
            Ok(Outcome::Done(v)) => Sent::Done(v),
            Ok(Outcome::Unverified { .. }) => Sent::Unknown("its daemon went with it unanswered".into()),
            Err(RequestError::Remote { message }) => Sent::Failed(message),
            Err(RequestError::Disconnected { error, .. }) => Sent::NotRun(error.detail),
            Err(RequestError::TimedOut { error }) => Sent::Unknown(error.detail),
        }
    }
}

/// `conn`'s session's emit (remote::session), watched: a `remote://state`
/// change has its host's panes reconsider their transport, and a fresh
/// daemon (`remote://restarted`) has those on the cap attach again.
pub(crate) fn watch(
    conn: &crate::ssh::SshConn,
    client: &Arc<hut_client::RemoteClient>,
    emit: super::session::Emit,
) -> super::session::Emit {
    let link = host(&conn.key());
    *lock(&link.client) = Arc::downgrade(client);
    Arc::new(move |name: &str, payload: Value| {
        match name {
            "remote://state" => {
                if payload["state"] == "connected" {
                    link.connects.fetch_add(1, Ordering::SeqCst);
                }
                link.panes().iter().for_each(|p| p.reconsider());
                link.poke_mods();
            }
            "remote://restarted" => {
                link.panes().iter().for_each(|p| p.resume());
                link.poke_mods();
            }
            _ => {}
        }
        emit(name, payload)
    })
}

/// `conn`'s session's event sink: the `term.*` and `mods.*` it pushes go to the host's
/// panes, everything else to `relay`.
pub(crate) fn tap(conn: &crate::ssh::SshConn, relay: super::session::Emit) -> super::session::Emit {
    let link = host(&conn.key());
    Arc::new(move |name: &str, payload: Value| {
        if name.starts_with("term.") || name.starts_with("mods.") {
            link.deliver(name, payload)
        } else {
            relay(name, payload)
        }
    })
}

/// Pane `pane`'s `term.snapshot` over `conn`'s session, for reading its
/// screen and `history` lines above it (remote::holders::capture_remote):
/// None when the session can't carry it now (not `Connected`, no `term`),
/// so the caller asks the host over SSH instead. A read: it attaches, sizes
/// and writes nothing. It asks for only the tail `history` needs (none for
/// the screen alone), so a poll doesn't pull the holder's whole tail (up to
/// 4 MiB, base64) over a slow link; a server that predates `max_tail` sends
/// it whole, which still reads.
pub(crate) fn snapshot(conn: &crate::ssh::SshConn, pane: &str, history: u32) -> Option<Result<Snapshot, String>> {
    let link = host(&conn.key());
    if !link.up() {
        return None;
    }
    let max_tail = proto::tail_for_history(history);
    match link.request(proto::SNAPSHOT, json!({ "pane": pane, "max_tail": max_tail })) {
        Sent::Done(v) => Some(serde_json::from_value(v).map_err(|e| format!("an unreadable snapshot: {e}"))),
        Sent::Failed(why) if why.starts_with("gone:") => Some(Err(why)),
        // Down, refused or unanswered: SSH may still reach it.
        Sent::NotRun(_) | Sent::Failed(_) | Sent::Unknown(_) => None,
    }
}

/// A shown pane, let go of when its tab's terminal goes.
pub(crate) struct Registered {
    link: Arc<HostLink>,
    pane: Arc<TermPane>,
    mods: Arc<ModsWatch>,
}

impl Registered {
    pub(crate) fn pane(&self) -> &Arc<TermPane> {
        &self.pane
    }

    pub(crate) fn mods(&self) -> &Arc<ModsWatch> {
        &self.mods
    }
}

impl Drop for Registered {
    fn drop(&mut self) {
        self.mods.end();
        self.link.remove(&self.pane);
        self.pane.shut();
    }
}

/// Show `held` in terminal `term_id` (generation `gen`): over `conn`'s
/// session when it has `term`, else over a channel of its own.
pub(crate) fn open_remote(
    app: tauri::AppHandle,
    conn: &crate::ssh::SshConn,
    held: &crate::panes::HeldPane,
    size: PtyGrid,
    gen: u64,
    term_id: &str,
) -> Result<Registered, String> {
    let link = host(&conn.key());
    let screen = Arc::new(TabScreen {
        app: app.clone(),
        out: format!("pty://output/{term_id}"),
        exit: format!("pty://exit/{term_id}"),
        size: format!("pty://size/{term_id}"),
        status: format!("pty://status/{term_id}"),
        mods: format!("pty://mods/{term_id}"),
        gen,
        key: conn.key(),
    });
    let channels: Arc<dyn Channels> = if super::this_mac::is(conn) {
        Arc::new(super::this_mac::Parked)
    } else {
        Arc::new(SshChannels { app, conn: conn.clone(), held: held.clone() })
    };
    let pane = TermPane::new(held.pane.clone(), link.clone(), channels, screen.clone(), size);
    // Listed before it attaches: the replay may come before the answer.
    link.add(&pane);
    let mods = {
        // Listed before an answer to its first watch can come.
        let mut listed = lock(&link.mods);
        let mods = ModsWatch::start(held.pane.clone(), link.clone(), screen);
        listed.push(Arc::downgrade(&mods));
        mods
    };
    let shown = Registered { link, pane, mods };
    shown.pane.start()?;
    Ok(shown)
}

/// The tab's events, as ssh.rs `spawn_pty` emits a channel's.
struct TabScreen {
    app: tauri::AppHandle,
    out: String,
    exit: String,
    size: String,
    status: String,
    mods: String,
    gen: u64,
    key: String,
}

impl Screen for TabScreen {
    fn output(&self, bytes: &[u8]) {
        crate::web::emit_all(&self.app, &self.out, hut_core::pane_io::output_payload(self.gen, bytes));
    }

    fn size(&self, cols: u16, rows: u16) {
        crate::web::emit_all(&self.app, &self.size, json!({ "gen": self.gen, "cols": cols, "rows": rows }));
    }

    fn status(&self, records: &[StatusRecord]) {
        crate::web::emit_all(&self.app, &self.status, json!({ "gen": self.gen, "records": records }));
    }

    fn mods(&self, now: u64, job: Option<&str>, mods: &[Value]) {
        crate::web::emit_all(&self.app, &self.mods, json!({ "gen": self.gen, "now": now, "job": job, "mods": mods }));
    }

    fn exit(&self, lost: bool) {
        if lost {
            // As spawn_pty does: the titlebar badge and the reconnect card
            // agree from the same moment.
            use tauri::Manager;
            self.app.state::<crate::ssh::SshManager>().connection_lost(&self.key);
        }
        crate::web::emit_all(&self.app, &self.exit, json!({ "gen": self.gen, "lost": lost }));
    }
}

/// A pane's own PTY channel on the workspace's SSH connection, running
/// `conch-server attach --seq-marks` (from a seq when it takes over).
struct SshChannels {
    app: tauri::AppHandle,
    conn: crate::ssh::SshConn,
    held: crate::panes::HeldPane,
}

impl Channels for SshChannels {
    fn open(&self, from_seq: Option<u64>, size: PtyGrid, out: Arc<ChannelOut>) -> Result<Arc<dyn Channel>, String> {
        use tauri::Manager;
        let mut cmd = super::holders::attach_cmd(&self.held.bin, &self.held.pane);
        if let Some(seq) = from_seq {
            cmd.push_str(&format!(" --from-seq {seq}"));
        }
        let ssh = self.app.state::<crate::ssh::SshManager>();
        let (data, end) = (out.clone(), out);
        let io = ssh.pty_channel(&self.conn, cmd, size, move |b| data.data(b), move |lost| end.ended(lost))?;
        Ok(Arc::new(io))
    }
}

impl Channel for crate::ssh::ChannelIo {
    fn write(&self, bytes: &[u8]) -> Result<(), String> {
        crate::ssh::ChannelIo::write(self, bytes)
    }

    fn resize(&self, size: PtyGrid) -> Result<(), String> {
        crate::ssh::ChannelIo::resize(self, size)
    }

    fn close(&self) {
        crate::ssh::ChannelIo::close(self)
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;
    use hut_proto::term::{Exited, Gap};
    use std::sync::atomic::AtomicBool;

    // --- A holder, the session's cap and the pane's channels, in memory ---
    //
    // The holder echoes what is written to it (a shell at its prompt), so
    // the tab's bytes must be its output exactly: no hole, nothing twice.

    #[derive(Default)]
    struct Holder {
        input: Vec<u8>,
        output: Vec<u8>,
        /// Output below this has fallen out of the buffer.
        start: u64,
        exited: bool,
    }

    /// What the tab got.
    #[derive(Default)]
    struct Tab {
        bytes: Mutex<Vec<u8>>,
        exits: Mutex<Vec<bool>>,
        sizes: Mutex<Vec<(u16, u16)>>,
        statuses: Mutex<Vec<Vec<StatusRecord>>>,
    }

    impl Screen for Tab {
        fn output(&self, bytes: &[u8]) {
            lock(&self.bytes).extend_from_slice(bytes);
        }
        fn size(&self, cols: u16, rows: u16) {
            lock(&self.sizes).push((cols, rows));
        }
        fn status(&self, records: &[StatusRecord]) {
            lock(&self.statuses).push(records.to_vec());
        }
        fn exit(&self, lost: bool) {
            lock(&self.exits).push(lost);
        }
    }

    /// One pane's world: its holder, the cap (a daemon that can be killed
    /// and restarted) and its channels.
    struct World {
        holder: Mutex<Holder>,
        /// The pane the events are for.
        pane: Mutex<Weak<TermPane>>,
        up: AtomicBool,
        epoch: AtomicU64,
        /// The daemon is attached to the holder, pushing output from here.
        cap_next: Mutex<Option<u64>>,
        /// Answers to give instead of running, next first.
        cap_faults: Mutex<Vec<Sent>>,
        /// Every request the cap got, by name.
        cap_log: Mutex<Vec<String>>,
        /// Open channels: their output sink and where they are.
        channels: Mutex<Vec<Arc<FakeChannel>>>,
        opened: Mutex<Vec<Option<u64>>>,
        refuse_channels: AtomicBool,
    }

    struct FakeChannel {
        world: Weak<World>,
        out: Arc<ChannelOut>,
        next: Mutex<u64>,
        open: AtomicBool,
    }

    const SCREEN: &[u8] = b"<screen>";

    impl World {
        fn new() -> Arc<World> {
            Arc::new(World {
                holder: Mutex::default(),
                pane: Mutex::new(Weak::new()),
                up: AtomicBool::new(false),
                epoch: AtomicU64::new(0),
                cap_next: Mutex::default(),
                cap_faults: Mutex::default(),
                cap_log: Mutex::default(),
                channels: Mutex::default(),
                opened: Mutex::default(),
                refuse_channels: AtomicBool::new(false),
            })
        }

        /// The shell prints `bytes`: to the daemon's stream and every open
        /// channel.
        fn print(&self, bytes: &[u8]) {
            lock(&self.holder).output.extend_from_slice(bytes);
            self.flush();
        }

        /// Push what each attached reader hasn't had yet.
        fn flush(&self) {
            let (out, start) = {
                let h = lock(&self.holder);
                (h.output.clone(), h.start)
            };
            let pushes: Vec<(u64, Vec<u8>)> = {
                let mut next = lock(&self.cap_next);
                match *next {
                    Some(n) if (n as usize) < out.len() && self.up.load(Ordering::SeqCst) => {
                        *next = Some(out.len() as u64);
                        if n < start {
                            vec![(u64::MAX, vec![]), (start, out[start as usize..].to_vec())]
                        } else {
                            vec![(n, out[n as usize..].to_vec())]
                        }
                    }
                    _ => vec![],
                }
            };
            if let Some(pane) = lock(&self.pane).upgrade() {
                for (seq, bytes) in pushes {
                    if seq == u64::MAX {
                        let gap = Gap { pane: "p1".into(), from: 0, to: start };
                        pane.on_cap_event(proto::GAP, serde_json::to_value(gap).unwrap());
                    } else {
                        pane.on_cap_event(proto::OUTPUT, serde_json::to_value(Output { pane: "p1".into(), seq, bytes }).unwrap());
                    }
                }
            }
            let channels: Vec<Arc<FakeChannel>> = lock(&self.channels).clone();
            for ch in channels {
                ch.flush(&out);
            }
        }

        /// The shell types back what it gets.
        fn input(&self, bytes: &[u8]) {
            lock(&self.holder).input.extend_from_slice(bytes);
            self.print(bytes);
        }

        fn kill_daemon(&self) {
            self.up.store(false, Ordering::SeqCst);
            *lock(&self.cap_next) = None;
            self.changed();
        }

        fn start_daemon(&self) {
            self.epoch.fetch_add(1, Ordering::SeqCst);
            self.up.store(true, Ordering::SeqCst);
            self.changed();
        }

        fn changed(&self) {
            if let Some(pane) = lock(&self.pane).upgrade() {
                pane.reconsider();
            }
        }

        fn typed(&self) -> Vec<u8> {
            lock(&self.holder).input.clone()
        }

        fn requests(&self, cmd: &str) -> usize {
            lock(&self.cap_log).iter().filter(|c| *c == cmd).count()
        }

        fn open_channels(&self) -> usize {
            lock(&self.channels).iter().filter(|c| c.open.load(Ordering::SeqCst)).count()
        }
    }

    impl FakeChannel {
        fn flush(&self, out: &[u8]) {
            if !self.open.load(Ordering::SeqCst) {
                return;
            }
            let mut next = lock(&self.next);
            if (*next as usize) < out.len() {
                let bytes = out[*next as usize..].to_vec();
                *next = out.len() as u64;
                drop(next);
                self.out.data(&bytes);
            }
        }
    }

    impl Channel for FakeChannel {
        fn write(&self, bytes: &[u8]) -> Result<(), String> {
            if !self.open.load(Ordering::SeqCst) {
                return Err("closed".into());
            }
            self.world.upgrade().unwrap().input(bytes);
            Ok(())
        }
        fn resize(&self, _: PtyGrid) -> Result<(), String> {
            Ok(())
        }
        fn close(&self) {
            self.open.store(false, Ordering::SeqCst);
        }
    }

    struct FakeChannels(Weak<World>);

    impl Channels for FakeChannels {
        fn open(&self, from_seq: Option<u64>, _: PtyGrid, out: Arc<ChannelOut>) -> Result<Arc<dyn Channel>, String> {
            let world = self.0.upgrade().unwrap();
            lock(&world.opened).push(from_seq);
            if world.refuse_channels.load(Ordering::SeqCst) {
                return Err("the connection to the host is gone".into());
            }
            let len = lock(&world.holder).output.len() as u64;
            // Fresh: the screen, marked with where live output starts.
            let next = from_seq.unwrap_or(len);
            if from_seq.is_none() {
                let mut painted = SCREEN.to_vec();
                painted.extend(hut_proto::attach::seq_mark(len));
                out.data(&painted);
            }
            let ch = Arc::new(FakeChannel { world: self.0.clone(), out, next: Mutex::new(next), open: AtomicBool::new(true) });
            lock(&world.channels).push(ch.clone());
            ch.flush(&lock(&world.holder).output.clone());
            Ok(ch)
        }
    }

    impl Cap for World {
        fn up(&self) -> bool {
            self.up.load(Ordering::SeqCst)
        }
        fn epoch(&self) -> u64 {
            self.epoch.load(Ordering::SeqCst)
        }
        fn request(&self, cmd: &str, args: Value) -> Sent {
            lock(&self.cap_log).push(cmd.to_string());
            if !self.up() {
                return Sent::NotRun("disconnected".into());
            }
            if let Some(fault) = lock(&self.cap_faults).pop() {
                return fault;
            }
            if lock(&self.holder).exited {
                return Sent::Failed("gone: pane p1 has no holder".into());
            }
            match cmd {
                proto::RESIZE => Sent::Done(json!({})),
                proto::SNAPSHOT => {
                    let len = lock(&self.holder).output.len() as u64;
                    let snap = Snapshot { cols: 80, rows: 24, screen_vt: SCREEN.to_vec(), tail: vec![], seq: len };
                    Sent::Done(serde_json::to_value(snap).unwrap())
                }
                proto::ATTACH => {
                    *lock(&self.cap_next) = Some(args["from_seq"].as_u64().unwrap());
                    self.flush();
                    Sent::Done(json!({}))
                }
                proto::WRITE => {
                    let w: proto::Write = serde_json::from_value(args).unwrap();
                    self.input(&w.bytes);
                    Sent::Done(json!({}))
                }
                other => panic!("unexpected {other}"),
            }
        }
    }

    fn size() -> PtyGrid {
        PtyGrid::new(80, 24, None, None)
    }

    /// A pane over `world`, shown, with the tab it paints.
    fn shown(world: &Arc<World>) -> (Arc<TermPane>, Arc<Tab>) {
        let tab = Arc::new(Tab::default());
        let channels = Arc::new(FakeChannels(Arc::downgrade(world)));
        let pane = TermPane::build("p1".into(), world.clone(), channels, tab.clone(), size(), Duration::from_millis(60));
        *lock(&world.pane) = Arc::downgrade(&pane);
        pane.start().expect("shown");
        (pane, tab)
    }

    /// This Mac's panes have no channel: one whose session drops stays put,
    /// refuses typing, and goes on from its last byte when it is back.
    #[test]
    fn a_pane_with_no_channel_waits_for_its_session() {
        let world = World::new();
        world.start_daemon();
        let tab = Arc::new(Tab::default());
        let parked = Arc::new(crate::remote::this_mac::Parked);
        let pane = TermPane::build("p1".into(), world.clone(), parked, tab.clone(), size(), Duration::from_millis(60));
        *lock(&world.pane) = Arc::downgrade(&pane);
        pane.start().expect("shown");
        world.print(b"one ");
        until("one", || painted(&tab).ends_with(b"one "));
        world.kill_daemon();
        until("typing is refused", || pane.write(b"x").is_err());
        world.print(b"two ");
        world.start_daemon();
        until("two", || painted(&tab).ends_with(b"two "));
        pane.write(b"three").unwrap();
        until("three", || painted(&tab).ends_with(b"three"));
        assert_eq!(painted(&tab), [SCREEN, b"one two three"].concat());
        assert!(lock(&tab.exits).is_empty());

        // With the session down from the start there is nothing to wait on.
        let down = TermPane::build("p1".into(), World::new(), Arc::new(crate::remote::this_mac::Parked), tab, size(), IDLE);
        assert!(down.start().unwrap_err().contains("isn't answering"));
    }

    fn painted(tab: &Tab) -> Vec<u8> {
        lock(&tab.bytes).clone()
    }

    fn until(what: &str, mut f: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !f() {
            assert!(Instant::now() < deadline, "timed out waiting for {what}");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    /// What the tab should show: a fresh attach's screen, then everything
    /// the shell printed since.
    fn screen_then(world: &World, from: usize) -> Vec<u8> {
        let mut want = SCREEN.to_vec();
        want.extend_from_slice(&lock(&world.holder).output[from..]);
        want
    }

    // --- The cases ---

    #[test]
    fn term_a_pane_rides_the_cap_when_it_is_up() {
        let world = World::new();
        world.up.store(true, Ordering::SeqCst);
        world.print(b"$ ");
        let (pane, tab) = shown(&world);
        // Sized to the tab, painted from a snapshot, attached from its seq.
        assert_eq!(*lock(&world.cap_log), [proto::RESIZE, proto::SNAPSHOT, proto::ATTACH]);
        pane.write(b"ls\n").unwrap();
        until("the echo", || painted(&tab).ends_with(b"ls\n"));
        assert_eq!(world.typed(), b"ls\n");
        assert_eq!(painted(&tab), screen_then(&world, 2));
        assert!(lock(&world.opened).is_empty(), "no channel of its own");
    }

    #[test]
    fn term_without_the_cap_a_pane_rides_its_channel_then_moves_to_the_cap() {
        let world = World::new();
        world.print(b"$ ");
        let (pane, tab) = shown(&world);
        assert_eq!(*lock(&world.opened), [None], "a fresh attach on its own channel");
        assert_eq!(painted(&tab), SCREEN, "the attach's screen, marks taken out");
        pane.write(b"pwd\n").unwrap();
        world.print(b"/home\n$ ");

        world.start_daemon();
        until("the channel to close", || world.open_channels() == 0);
        until("the cap attach", || world.requests(proto::ATTACH) == 1);
        assert_eq!(world.requests(proto::SNAPSHOT), 0, "resumed, not repainted");
        pane.write(b"id\n").unwrap();
        until("the echo", || painted(&tab).ends_with(b"id\n"));
        assert_eq!(world.typed(), b"pwd\nid\n");
        assert_eq!(painted(&tab), screen_then(&world, 2), "nothing missed, nothing twice");
    }

    /// Only a fresh attach sizes the pane (#55): going back to the cap is
    /// not using the pane, and another client may have it by then.
    #[test]
    fn term_a_pane_back_on_the_cap_is_not_resized_again() {
        let world = World::new();
        let (_pane, _tab) = shown(&world);
        world.start_daemon();
        until("the cap attach", || world.requests(proto::ATTACH) == 1);
        assert_eq!(world.requests(proto::RESIZE), 0);
    }

    /// The pane's new size, whoever set it, reaches the tab, on either
    /// transport (the page decides whether it is another client's).
    #[test]
    fn term_the_holders_new_size_reaches_the_tab() {
        let world = World::new();
        world.up.store(true, Ordering::SeqCst);
        let (pane, tab) = shown(&world);
        let resized = |cols: u16, rows: u16| json!({ "pane": "p1", "cols": cols, "rows": rows });
        pane.on_cap_event(proto::RESIZED, resized(120, 40));
        world.kill_daemon();
        pane.write(b"x").unwrap();
        until("the channel", || world.open_channels() == 1);
        pane.on_cap_event(proto::RESIZED, resized(90, 20));
        assert_eq!(*lock(&tab.sizes), [(120, 40), (90, 20)]);
    }

    /// The pane's program status (OSC 7501, #61) reaches the tab whole, on
    /// either transport.
    #[test]
    fn term_the_panes_program_status_reaches_the_tab() {
        use hut_proto::program_status::State;
        let world = World::new();
        world.up.store(true, Ordering::SeqCst);
        let (pane, tab) = shown(&world);
        pane.on_cap_event(proto::STATUS, json!({ "pane": "p1", "records": [{ "state": "blocked", "kind": "question" }] }));
        world.kill_daemon();
        pane.write(b"x").unwrap();
        until("the channel", || world.open_channels() == 1);
        pane.on_cap_event(proto::STATUS, json!({ "pane": "p1", "records": [{ "state": "done" }] }));
        let states: Vec<Vec<State>> = lock(&tab.statuses).iter().map(|r| r.iter().map(|r| r.state).collect()).collect();
        assert_eq!(states, [vec![State::Blocked], vec![State::Done]]);
    }

    #[test]
    fn term_killing_the_daemon_mid_typing_loses_no_keystroke_and_the_pane_returns_to_the_cap() {
        let world = World::new();
        world.up.store(true, Ordering::SeqCst);
        let (pane, tab) = shown(&world);
        pane.write(b"echo he").unwrap();
        until("he", || world.typed() == b"echo he");

        world.kill_daemon();
        pane.write(b"llo").unwrap();
        pane.write(b"\n").unwrap();
        until("the rest", || world.typed() == b"echo hello\n");
        assert_eq!(*lock(&world.opened), [Some(7)], "the channel took over from the last rendered seq");
        world.print(b"hello\n");
        until("the output", || painted(&tab).ends_with(b"hello\n"));
        assert_eq!(painted(&tab), screen_then(&world, 0));

        world.start_daemon();
        until("back on the cap", || world.open_channels() == 0 && world.requests(proto::ATTACH) == 2);
        pane.write(b"x").unwrap();
        until("x", || world.typed().ends_with(b"x"));
        assert_eq!(world.typed(), b"echo hello\nx");
        assert_eq!(painted(&tab), screen_then(&world, 0), "nothing missed, nothing twice");
        assert!(lock(&tab.exits).is_empty());
    }

    #[test]
    fn term_typing_through_daemon_restarts_delivers_every_key_once_in_order() {
        let world = World::new();
        world.up.store(true, Ordering::SeqCst);
        let (pane, tab) = shown(&world);
        let keys: Vec<u8> = (0..400u32).map(|i| b'a' + (i % 26) as u8).collect();
        let typist = {
            let (pane, keys) = (pane.clone(), keys.clone());
            std::thread::spawn(move || {
                for k in keys {
                    pane.write(&[k]).unwrap();
                    std::thread::sleep(Duration::from_micros(500));
                }
            })
        };
        for _ in 0..4 {
            std::thread::sleep(Duration::from_millis(30));
            world.kill_daemon();
            std::thread::sleep(Duration::from_millis(30));
            world.start_daemon();
        }
        typist.join().unwrap();
        until("every key", || world.typed().len() >= keys.len());
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(world.typed(), keys, "every key once, in order");
        until("the echo", || painted(&tab).len() == SCREEN.len() + keys.len());
        assert_eq!(painted(&tab), screen_then(&world, 0));
    }

    #[test]
    fn term_a_write_the_session_did_not_run_goes_again_and_one_it_may_have_run_does_not() {
        let world = World::new();
        world.up.store(true, Ordering::SeqCst);
        let (pane, _tab) = shown(&world);
        lock(&world.cap_faults).push(Sent::NotRun("disconnected".into()));
        pane.write(b"a").unwrap();
        until("a, over the channel", || world.typed() == b"a");
        assert_eq!(world.open_channels(), 1, "the pane left the cap that failed it");

        // Back on the cap after it connects again; then a write whose
        // daemon died with it unanswered.
        world.start_daemon();
        until("back on the cap", || world.open_channels() == 0 && world.requests(proto::ATTACH) == 2);
        lock(&world.cap_faults).push(Sent::Unknown("its daemon died".into()));
        pane.write(b"b").unwrap();
        until("the channel", || world.open_channels() == 1);
        pane.write(b"c").unwrap();
        until("c", || world.typed() == b"ac");
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(world.typed(), b"ac", "a write that may have run is never sent again");
    }

    #[test]
    fn term_a_session_that_failed_the_pane_while_up_is_left_until_it_connects_again() {
        let world = World::new();
        world.up.store(true, Ordering::SeqCst);
        let (pane, _tab) = shown(&world);
        lock(&world.cap_faults).push(Sent::Failed("pane p1's holder: broken pipe".into()));
        pane.write(b"a").unwrap();
        until("a", || world.typed() == b"a");
        // Still up: not gone back to.
        world.changed();
        std::thread::sleep(Duration::from_millis(200));
        assert_eq!((world.open_channels(), world.requests(proto::ATTACH)), (1, 1));
        world.start_daemon();
        until("back on the cap", || world.open_channels() == 0 && world.requests(proto::ATTACH) == 2);
    }

    #[test]
    fn term_output_below_the_rendered_seq_is_dropped_and_a_jump_repaints_from_a_snapshot() {
        let world = World::new();
        world.up.store(true, Ordering::SeqCst);
        world.print(b"0123456789");
        let (pane, tab) = shown(&world);
        let out = |seq: u64, b: &[u8]| serde_json::to_value(Output { pane: "p1".into(), seq, bytes: b.to_vec() }).unwrap();
        // A replay overlapping what is shown: only the new part.
        pane.on_cap_event(proto::OUTPUT, out(8, b"89ab"));
        assert_eq!(painted(&tab), b"<screen>ab");
        pane.on_cap_event(proto::OUTPUT, out(0, b"0123"));
        assert_eq!(painted(&tab), b"<screen>ab");
        // Past the next byte: a hole, so the screen comes back whole.
        lock(&world.holder).output.extend_from_slice(b"abcdef");
        pane.on_cap_event(proto::OUTPUT, out(14, b"ef"));
        until("the snapshot", || world.requests(proto::SNAPSHOT) == 2);
        let repainted = [b"<screen>ab".as_slice(), proto::REPAINT, SCREEN].concat();
        until("its screen, after the modes of before are undone", || painted(&tab) == repainted);
        world.print(b"g");
        until("live again", || painted(&tab) == [repainted.as_slice(), b"g"].concat());
        // A gap says so outright.
        pane.on_cap_event(proto::GAP, serde_json::to_value(Gap { pane: "p1".into(), from: 0, to: 5 }).unwrap());
        until("a third snapshot", || world.requests(proto::SNAPSHOT) == 3);
    }

    #[test]
    fn term_a_pane_ends_when_its_shell_does_on_either_transport() {
        let world = World::new();
        world.up.store(true, Ordering::SeqCst);
        let (pane, tab) = shown(&world);
        let exited = serde_json::to_value(Exited { pane: "p1".into(), status: 0 }).unwrap();
        pane.on_cap_event(proto::EXITED, exited.clone());
        pane.on_cap_event(proto::EXITED, exited);
        assert_eq!(*lock(&tab.exits), [false], "once");
        assert!(pane.write(b"x").is_err());

        // On its channel: attach ends.
        let world = World::new();
        let (_pane, tab) = shown(&world);
        let ch = lock(&world.channels)[0].clone();
        ch.out.ended(false);
        assert_eq!(*lock(&tab.exits), [false]);

        // Going back to a cap that says the shell is gone.
        let world = World::new();
        let (_pane, tab) = shown(&world);
        lock(&world.holder).exited = true;
        world.start_daemon();
        until("the end", || !lock(&tab.exits).is_empty());
        assert_eq!(*lock(&tab.exits), [false]);
    }

    #[test]
    fn term_with_neither_transport_the_pane_is_lost() {
        let world = World::new();
        world.up.store(true, Ordering::SeqCst);
        let (_pane, tab) = shown(&world);
        world.refuse_channels.store(true, Ordering::SeqCst);
        world.kill_daemon();
        until("the end", || !lock(&tab.exits).is_empty());
        assert_eq!(*lock(&tab.exits), [true], "lost: the reconnect card");

        // A pane that can't be shown at all says so to its spawn.
        let world = World::new();
        world.refuse_channels.store(true, Ordering::SeqCst);
        let tab = Arc::new(Tab::default());
        let channels = Arc::new(FakeChannels(Arc::downgrade(&world)));
        let pane = TermPane::build("p1".into(), world.clone(), channels, tab.clone(), size(), IDLE);
        assert!(pane.start().is_err());
        assert!(lock(&tab.exits).is_empty());
    }

    #[test]
    fn term_a_tab_that_lets_go_closes_its_channel_and_says_nothing() {
        let world = World::new();
        let (pane, tab) = shown(&world);
        pane.shut();
        assert_eq!(world.open_channels(), 0);
        world.start_daemon();
        std::thread::sleep(Duration::from_millis(150));
        assert_eq!(world.requests(proto::ATTACH), 0, "a pane let go of is not attached");
        assert!(lock(&tab.exits).is_empty());
    }

    // conch_server and its holders are desktop-only (Cargo.toml), so is this.
    #[cfg(desktop)]
    mod real_holder {
        use super::*;

        // --- The real thing: a holder, conch-server's `Terms`, `conch-server attach` ---
        //
        // remote::holders' stand-in host: `sh` with a temp HOME stands in for
        // the host, and its `conch-server` re-runs this test binary as the real
        // hold and attach. The daemon is conch-server's own `Terms` in this
        // process; killing it stops its answers and its pushes.

        use crate::remote::holders::tests::{host, run, sh, Reap};
        use std::io::{Read as _, Write as _};
        use std::process::{Child, ChildStdin, Stdio};

        /// conch-server's term cap over the stand-in's holders, as a session that
        /// can lose its daemon and get a fresh one.
        struct Daemon {
            dir: conch_server::holders::HoldersDir,
            /// The live daemon's `Terms`, and its number.
            terms: Mutex<Option<(Arc<conch_server::term::Terms>, u64)>>,
            epoch: AtomicU64,
            pane: Mutex<Weak<TermPane>>,
            /// The session is down while its daemon lives on (a sleep, a link
            /// being resumed): nothing is run, nothing pushed reaches the pane.
            asleep: AtomicBool,
            /// The daemon's event budget drops what it pushes for the pane
            /// (`ReplayBuffer::trim_events`), the session still up.
            dropping: AtomicBool,
        }

        impl Daemon {
            fn new(dir: conch_server::holders::HoldersDir) -> Arc<Daemon> {
                Arc::new(Daemon {
                    dir,
                    terms: Mutex::default(),
                    epoch: AtomicU64::new(0),
                    pane: Mutex::new(Weak::new()),
                    asleep: AtomicBool::new(false),
                    dropping: AtomicBool::new(false),
                })
            }

            fn start(self: &Arc<Self>) {
                let n = self.epoch.fetch_add(1, Ordering::SeqCst) + 1;
                let me = Arc::downgrade(self);
                // What a dead daemon's holder connections still read goes
                // nowhere, nor what a daemon pushes while the session is down
                // or over its budget.
                let sink = move |name: &str, payload: Value| {
                    let Some(d) = me.upgrade() else { return };
                    let live = lock(&d.terms).as_ref().map(|(_, live)| *live);
                    if live != Some(n) || d.asleep.load(Ordering::SeqCst) || d.dropping.load(Ordering::SeqCst) {
                        return;
                    }
                    let pane = lock(&d.pane).upgrade();
                    if let Some(pane) = pane {
                        pane.on_cap_event(name, payload);
                    }
                };
                *lock(&self.terms) = Some((Arc::new(conch_server::term::Terms::new(self.dir.clone(), Arc::new(sink))), n));
                self.changed();
            }

            fn kill(&self) {
                *lock(&self.terms) = None;
                self.changed();
            }

            fn changed(&self) {
                if let Some(pane) = lock(&self.pane).upgrade() {
                    pane.reconsider();
                }
            }
        }

        impl Cap for Daemon {
            fn up(&self) -> bool {
                lock(&self.terms).is_some() && !self.asleep.load(Ordering::SeqCst)
            }
            fn epoch(&self) -> u64 {
                self.epoch.load(Ordering::SeqCst)
            }
            fn request(&self, cmd: &str, args: Value) -> Sent {
                if self.asleep.load(Ordering::SeqCst) {
                    return Sent::NotRun("reconnecting".into());
                }
                let Some((terms, _)) = lock(&self.terms).clone() else { return Sent::NotRun("no daemon".into()) };
                match terms.run(cmd, &args) {
                    Ok(v) => Sent::Done(v),
                    Err(e) => Sent::Failed(e.detail),
                }
            }
        }

        /// `conch-server attach` run by the stand-in host's `sh`, its stdin the
        /// channel's input. Closing it ends attach as the app's closing its
        /// channel does.
        struct ShChannels {
            home: std::path::PathBuf,
            bin: String,
            pane: String,
            children: Mutex<Vec<Arc<ShChannel>>>,
            /// The SSH connection can't take a channel yet: an open waits.
            held_back: AtomicBool,
        }

        struct ShChannel {
            child: Mutex<Child>,
            stdin: Mutex<Option<ChildStdin>>,
        }

        impl Channels for ShChannels {
            fn open(&self, from_seq: Option<u64>, _: PtyGrid, out: Arc<ChannelOut>) -> Result<Arc<dyn Channel>, String> {
                while self.held_back.load(Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_millis(10));
                }
                let mut cmd = crate::remote::holders::attach_cmd(&self.bin, &self.pane);
                if let Some(seq) = from_seq {
                    cmd.push_str(&format!(" --from-seq {seq}"));
                }
                let mut child = sh(&self.home, &cmd)
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::null())
                    .spawn()
                    .map_err(|e| e.to_string())?;
                let mut stdout = child.stdout.take().unwrap();
                let stdin = child.stdin.take();
                std::thread::spawn(move || {
                    let mut buf = [0u8; 4096];
                    while let Ok(n) = stdout.read(&mut buf) {
                        if n == 0 {
                            break;
                        }
                        out.data(&buf[..n]);
                    }
                    out.ended(false);
                });
                let ch = Arc::new(ShChannel { child: Mutex::new(child), stdin: Mutex::new(stdin) });
                lock(&self.children).push(ch.clone());
                Ok(ch)
            }
        }

        impl ShChannels {
            /// Attaches still running.
            fn running(&self) -> usize {
                lock(&self.children).iter().filter(|c| matches!(lock(&c.child).try_wait(), Ok(None))).count()
            }
        }

        impl Drop for ShChannels {
            fn drop(&mut self) {
                for c in lock(&self.children).iter() {
                    let mut child = lock(&c.child);
                    let _ = child.kill();
                    let _ = child.wait();
                }
            }
        }

        impl Channel for ShChannel {
            fn write(&self, bytes: &[u8]) -> Result<(), String> {
                let mut stdin = lock(&self.stdin);
                let stdin = stdin.as_mut().ok_or("closed")?;
                stdin.write_all(bytes).and_then(|_| stdin.flush()).map_err(|e| e.to_string())
            }
            fn resize(&self, _: PtyGrid) -> Result<(), String> {
                Ok(())
            }
            fn close(&self) {
                lock(&self.stdin).take();
            }
        }

        fn vt(bytes: &[u8]) -> String {
            let mut vt = vt100::Parser::new(24.try_into().unwrap(), 80.try_into().unwrap(), 0);
            vt.process(bytes);
            vt.screen().contents()
        }

        /// What `bytes` show, and in which modes: the alternate screen, mouse
        /// reporting.
        fn vt_state(bytes: &[u8]) -> (String, bool, vt100::MouseProtocolMode) {
            let mut vt = vt100::Parser::new(24.try_into().unwrap(), 80.try_into().unwrap(), 0);
            vt.process(bytes);
            let s = vt.screen();
            (s.contents(), s.alternate_screen(), s.mouse_protocol_mode())
        }

        /// A real pane on the stand-in host, shown over a live daemon. Its
        /// fields drop in order: the pane, its attaches, then its holder.
        struct Real {
            pane: Arc<TermPane>,
            tab: Arc<Tab>,
            channels: Arc<ShChannels>,
            daemon: Arc<Daemon>,
            _reap: Reap,
        }

        /// `pane_id`'s holder started with `extra` hold flags (`--buffer N`),
        /// and a tab showing it.
        fn real(pane_id: &str, extra: &str) -> Real {
            let (home, bin) = host();
            let reap = Reap(home);
            let home = reap.0.path();
            let script = crate::remote::holders::spawn_script(&bin, pane_id, "proj", None, 80, 24, false)
                .replacen(" hold --pane", &format!(" hold {extra} --pane"), 1);
            let (_, err, code) = run(home, &script);
            assert_eq!(code, 0, "spawn: {err}");
            let env = conch_server::paths::PathEnv {
                home: home.into(),
                xdg_data_home: None,
                xdg_runtime_dir: None,
                uid: unsafe { libc::getuid() },
            };
            let daemon = Daemon::new(conch_server::holders::HoldersDir::resolve_with(&env, false));
            daemon.start();
            let channels = Arc::new(ShChannels {
                home: home.into(),
                bin,
                pane: pane_id.into(),
                children: Mutex::default(),
                held_back: AtomicBool::new(false),
            });
            let tab = Arc::new(Tab::default());
            let pane =
                TermPane::build(pane_id.into(), daemon.clone(), channels.clone(), tab.clone(), size(), Duration::from_millis(150));
            *lock(&daemon.pane) = Arc::downgrade(&pane);
            pane.start().expect("shown");
            Real { pane, tab, channels, daemon, _reap: reap }
        }

        impl Real {
            /// The holder's screen now, asked of it directly.
            fn holder_screen(&self) -> String {
                vt(&self.holder_vt())
            }

            /// The holder's `term.snapshot` screen, as VT.
            fn holder_vt(&self) -> Vec<u8> {
                let dir = self.daemon.dir.clone();
                let terms = Arc::new(conch_server::term::Terms::new(dir, Arc::new(|_: &str, _: Value| {})));
                let v = terms.run(proto::SNAPSHOT, &json!({ "pane": self.pane.pane })).expect("the holder's snapshot");
                serde_json::from_value::<Snapshot>(v).unwrap().screen_vt
            }

            /// Whether the holder's screen shows `text`.
            fn holder_shows(&self, text: &str) -> bool {
                self.holder_screen().contains(text)
            }

            /// Wait until the tab shows what the holder's screen does, in the
            /// same modes: which screen, the mouse's.
            fn shows_the_holders_screen(&self) {
                let deadline = Instant::now() + Duration::from_secs(10);
                loop {
                    let (tab, holder) = (vt_state(&painted(&self.tab)), vt_state(&self.holder_vt()));
                    if tab == holder {
                        return;
                    }
                    assert!(Instant::now() < deadline, "the tab:\n{tab:?}\n--- the holder:\n{holder:?}");
                    std::thread::sleep(Duration::from_millis(20));
                }
            }
        }

        /// A busy pane: `line-0` to `line-20`, a pause mid-output, then far
        /// more lines than a 2 KiB holder buffer keeps, ending with `<tag>-42`.
        fn busy(tag: &str) -> Vec<u8> {
            format!(
                "i=0; while [ $i -lt 400 ]; do echo line-$i-xxxxxxxxxxxxxxxx; \
                 if [ $i = 20 ]; then sleep 0.5; fi; i=$((i+1)); done; echo {tag}-$((40+2))\n"
            )
            .into_bytes()
        }

        /// A full-screen program (the alternate screen, mouse reporting) shows
        /// `FULL-2`, pauses, quits, and the pane goes [`busy`].
        fn full_screen_then(tag: &str) -> Vec<u8> {
            let mut cmd = b"printf '\\033[?1049h\\033[?1000hFULL-%s\\n' $((1+1)); sleep 0.5; printf '\\033[?1000l\\033[?1049l'; "
                .to_vec();
            cmd.extend(busy(tag));
            cmd
        }

        /// Typed, and its output on the tab.
        fn typed_and_shown(r: &Real, line: &[u8], shows: &str) {
            r.pane.write(line).unwrap();
            until(shows, || vt(&painted(&r.tab)).contains(shows));
        }

        #[test]
        fn term_a_real_holder_keeps_every_key_when_its_daemon_dies_mid_typing_and_returns_to_the_cap() {
            let r = real("hut_term_cutover", "");
            let (pane, tab, channels, daemon) = (r.pane.clone(), r.tab.clone(), r.channels.clone(), r.daemon.clone());

            // Over the cap: no attach of its own.
            pane.write(b"echo ca$((1+1))p\n").unwrap();
            until("the cap's echo", || vt(&painted(&tab)).contains("ca2p"));
            assert_eq!(channels.running(), 0);

            // The daemon dies mid-command: the rest goes over the channel,
            // which takes over where the tab is.
            pane.write(b"echo ab").unwrap();
            until("ab on screen", || vt(&painted(&tab)).contains("echo ab"));
            daemon.kill();
            pane.write(b"cd-$((6*7))").unwrap();
            pane.write(b"\n").unwrap();
            until("the whole command ran", || vt(&painted(&tab)).contains("abcd-42\n"));
            until("its own channel", || channels.running() == 1);

            // A fresh daemon: back to the cap, the channel's attach gone.
            daemon.start();
            until("the channel closed", || channels.running() == 0);
            pane.write(b"echo back-$((2+3))\n").unwrap();
            until("the cap again", || vt(&painted(&tab)).contains("back-5\n"));
            let screen = vt(&painted(&tab));
            assert_eq!(screen.matches("abcd-42").count(), 1, "every key once, the output once: {screen}");
            assert_eq!(screen.matches("echo abcd-$((6*7))").count(), 1, "the command line once: {screen}");
            assert_eq!(screen.matches("back-5").count(), 1, "{screen}");
            assert!(!painted(&tab).windows(5).any(|w| w == b"\x1b]770"), "no seq mark reaches the tab");
            assert!(lock(&tab.exits).is_empty());
            pane.shut();
        }

        // --- The snapshot floor (docs/remote-recovery.md, "A pane's output the
        // replay can't cover"): whatever dropped the pane's output, it ends
        // showing the holder's current screen, the same pane, never lost ---

        #[test]
        fn term_a_long_sleep_over_a_busy_pane_ends_on_the_holders_screen() {
            let r = real("hut_term_sleep", "--buffer 2048");
            typed_and_shown(&r, &full_screen_then("slept"), "FULL-2");
            // The Mac sleeps mid-output: the app runs nothing, and what the
            // daemon reads meanwhile is pushed to nobody (its budget drops it).
            r.daemon.asleep.store(true, Ordering::SeqCst);
            until("the busy pane to finish", || r.holder_shows("slept-42"));
            // On wake the session is reconnecting: the pane's own channel takes
            // over from where the tab is, which the holder no longer has.
            r.daemon.changed();
            until("the snapshot", || vt(&painted(&r.tab)).contains("slept-42"));
            r.shows_the_holders_screen();
            // The session resumes: back to the cap, and live.
            r.daemon.asleep.store(false, Ordering::SeqCst);
            r.daemon.changed();
            until("the channel closed", || r.channels.running() == 0);
            typed_and_shown(&r, b"echo back-$((2+3))\n", "back-5");
            r.shows_the_holders_screen();
            assert_eq!(lock(&r.channels.children).len(), 1, "one channel, while the session was down");
            assert!(lock(&r.tab.exits).is_empty(), "the pane was never lost");
            r.pane.shut();
        }

        #[test]
        fn term_a_daemon_crash_mid_output_ends_on_the_holders_screen() {
            let r = real("hut_term_crash", "--buffer 2048");
            // The crash comes mid-output, and the SSH connection is slow to give
            // the pane a channel: by then the holder's buffer has moved on.
            r.channels.held_back.store(true, Ordering::SeqCst);
            typed_and_shown(&r, &busy("crashed"), "line-20");
            r.daemon.kill();
            until("the busy pane to finish", || r.holder_shows("crashed-42"));
            r.channels.held_back.store(false, Ordering::SeqCst);
            until("the snapshot", || vt(&painted(&r.tab)).contains("crashed-42"));
            r.shows_the_holders_screen();
            // The proxy starts a fresh daemon: back to the cap.
            r.daemon.start();
            until("the channel closed", || r.channels.running() == 0);
            typed_and_shown(&r, b"echo back-$((2+3))\n", "back-5");
            r.shows_the_holders_screen();
            assert!(lock(&r.tab.exits).is_empty(), "the pane was never lost");
            r.pane.shut();
        }

        #[test]
        fn term_a_replay_overflow_repaints_the_pane_from_a_snapshot_not_afresh() {
            let r = real("hut_term_overflow", "--buffer 2048");
            // The daemon's event budget drops the pane's output while the
            // session stays up: the next output lands past the hole.
            typed_and_shown(&r, &full_screen_then("dropped"), "FULL-2");
            r.daemon.dropping.store(true, Ordering::SeqCst);
            until("the busy pane to finish", || r.holder_shows("dropped-42"));
            r.daemon.dropping.store(false, Ordering::SeqCst);
            typed_and_shown(&r, b"echo hole-$((3+4))\n", "hole-7");
            r.shows_the_holders_screen();

            // A session too far behind to resume starts afresh with a fresh
            // daemon, as it always has (`remote://restarted`); the pane is
            // attached again from where the tab is, and the holder's `Gap`
            // repaints it.
            r.daemon.dropping.store(true, Ordering::SeqCst);
            r.pane.write(&busy("restarted")).unwrap();
            until("the busy pane to finish", || r.holder_shows("restarted-42"));
            r.daemon.start();
            r.daemon.dropping.store(false, Ordering::SeqCst);
            r.pane.resume();
            until("the snapshot", || vt(&painted(&r.tab)).contains("restarted-42"));
            r.shows_the_holders_screen();
            typed_and_shown(&r, b"echo back-$((2+3))\n", "back-5");
            r.shows_the_holders_screen();
            assert!(lock(&r.channels.children).is_empty(), "the cap carried it throughout");
            assert!(lock(&r.tab.exits).is_empty(), "the pane was never lost");
            r.pane.shut();
        }
    }
}
