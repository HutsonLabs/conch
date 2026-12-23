// pane_io: the two directions of a terminal pane's bytes, shared by every
// place that drives a shell (the app's local PTYs and holder attachments,
// `conch-server hold`, and `pty::Ptys`).
//
// Input goes through an [`OrderedWriter`]: one thread per pane owns the
// blocking write, and callers only enqueue. A program that stops reading
// its stdin (Ctrl+S, a wedged TUI, a pipeline that never drains) parks that
// thread and nothing else: no IPC worker, no reader, no other pane. The
// queue is bounded (`Limits`): past its cap, or once the write in progress
// has made no progress for the stall time, new input is refused with an
// error the page shows, rather than queued forever or silently dropped.
// Everything a pane writes rides the one queue, in order, so a resize or a
// query reply can never be reordered against keystrokes.
//
// Output comes from [`pump_output`]: one thread reads the PTY (an
// interrupted read is retried, never taken for the end), another hands the
// bytes on, batched up to `OUTPUT_BATCH` from what is already waiting plus a
// few milliseconds after a large read, so a flood costs one event per batch
// instead of one per read, while an echoed keystroke goes out at once. The
// exit callback runs on the same thread after the last batch, so it can
// never overtake output. [`output_payload`] is the event's JSON: the bytes
// ride base64 (`b64`), not a JSON number array.

use std::collections::VecDeque;
use std::io::{self, Read};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use base64::Engine;
use serde_json::{json, Value};

use crate::sync::LockExt;

// --- output ---------------------------------------------------------------------

/// Most bytes one output event carries.
pub const OUTPUT_BATCH: usize = 64 * 1024;

/// How long, after a large read, the emitter waits for more to join it.
pub const OUTPUT_LINGER: Duration = Duration::from_millis(4);

/// One read's buffer.
const READ_CHUNK: usize = 16 * 1024;

/// A read at least this big is taken as part of a burst (worth lingering
/// for); a smaller one (an echo, a prompt) goes out at once.
const BURST_READ: usize = 1024;

/// Reads queued between the reader and the emitter: past it the reader
/// waits, as it did when it emitted itself.
const OUTPUT_QUEUE: usize = 64;

/// The `pty://output/<term>` payload: `{ gen, b64 }`.
pub fn output_payload(gen: u64, bytes: &[u8]) -> Value {
    json!({ "gen": gen, "b64": base64::engine::general_purpose::STANDARD.encode(bytes) })
}

/// The bytes of a `pty://output` payload: `b64`, or an older sender's
/// `bytes` number array.
pub fn output_bytes(payload: &Value) -> Option<Vec<u8>> {
    if let Some(s) = payload.get("b64").and_then(Value::as_str) {
        return base64::engine::general_purpose::STANDARD.decode(s).ok();
    }
    payload
        .get("bytes")?
        .as_array()
        .map(|a| a.iter().filter_map(|n| n.as_u64().map(|n| n as u8)).collect())
}

/// `read`, retried when a signal interrupts it (EINTR is not the end).
pub fn read_retrying<R: Read + ?Sized>(r: &mut R, buf: &mut [u8]) -> io::Result<usize> {
    loop {
        match r.read(buf) {
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            other => return other,
        }
    }
}

/// Read `reader` to its end and hand `emit` the bytes in order, batched
/// (see the top of this file); then drop `hold` (on the reading thread, as
/// soon as the read side ends) and run `done` once, after the last `emit`.
///
/// `hold` is for what must outlive the slave: a portable-pty writer types
/// `\n` and VEOF into the pty on its last drop, which a client that has
/// not yet acted on its SIGHUP would take as C-j C-d.
pub fn pump_output<R, H, E, D>(mut reader: R, hold: H, mut emit: E, done: D)
where
    R: Read + Send + 'static,
    H: Send + 'static,
    E: FnMut(&[u8]) + Send + 'static,
    D: FnOnce() + Send + 'static,
{
    let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(OUTPUT_QUEUE);
    std::thread::spawn(move || {
        let mut buf = vec![0u8; READ_CHUNK];
        loop {
            match read_retrying(&mut reader, &mut buf) {
                // EIO on Linux: every slave fd is closed.
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if tx.send(buf[..n].to_vec()).is_err() {
                        break;
                    }
                }
            }
        }
        drop(hold);
    });
    std::thread::spawn(move || {
        let mut out = Vec::with_capacity(OUTPUT_BATCH);
        while let Ok(first) = rx.recv() {
            batch(&rx, first, &mut out, OUTPUT_LINGER);
            emit(&out);
        }
        done();
    });
}

/// `first` and whatever follows it into one batch in `out`: what is already
/// queued, and after a burst-sized read what arrives within `linger`, up to
/// `OUTPUT_BATCH`.
fn batch(rx: &Receiver<Vec<u8>>, first: Vec<u8>, out: &mut Vec<u8>, linger: Duration) {
    out.clear();
    let mut burst = first.len() >= BURST_READ;
    out.extend_from_slice(&first);
    let deadline = Instant::now() + linger;
    while out.len() < OUTPUT_BATCH {
        let next = match rx.try_recv() {
            Ok(b) => Ok(b),
            Err(_) if burst => match rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                Ok(b) => Ok(b),
                Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => Err(()),
            },
            Err(_) => Err(()),
        };
        match next {
            Ok(b) => {
                burst = b.len() >= BURST_READ;
                out.extend_from_slice(&b);
            }
            Err(()) => break,
        }
    }
}

// --- input ------------------------------------------------------------------------

/// How much an [`OrderedWriter`] holds, and how long its write may sit.
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    /// Bytes queued (the write in progress included) past which new input
    /// is refused. A queue with nothing in it takes any one push, so a
    /// paste bigger than the cap still goes when the pane is keeping up.
    pub cap: usize,
    /// How long the write in progress may go without finishing before new
    /// input is refused.
    pub stall: Duration,
}

/// The pane input default: 1 MiB, 5 s.
pub const INPUT_LIMITS: Limits = Limits { cap: 1024 * 1024, stall: Duration::from_secs(5) };

/// The size the pane writers cut input into, so the stall clock measures
/// progress rather than the length of a paste.
pub const INPUT_CHUNK: usize = 4 * 1024;

/// Why input was not (all) taken.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refused {
    /// The pane is gone.
    Closed,
    /// The write in progress has made no progress for `secs`; `dropped`
    /// bytes were not queued.
    Stalled { secs: u64, dropped: usize },
    /// `queued` bytes are still waiting; `dropped` were not queued.
    Full { queued: usize, dropped: usize },
    /// The input WAS queued, but an earlier write failed (the shell went,
    /// the connection to its holder dropped).
    Lost(String),
}

impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Refused::Closed => write!(f, "the terminal is closed"),
            Refused::Stalled { secs, dropped } => write!(
                f,
                "the program in this terminal hasn't read its input for {secs}s; {dropped} bytes of input were not sent"
            ),
            Refused::Full { queued, dropped } => write!(
                f,
                "{queued} bytes of input are still waiting for the program in this terminal; {dropped} more were not sent"
            ),
            Refused::Lost(e) => write!(f, "some input didn't reach the shell: {e}"),
        }
    }
}

struct Queue<T> {
    items: VecDeque<(T, usize)>,
    /// Weight queued, the item being written included.
    bytes: usize,
    closed: bool,
    /// When the item being written was taken, while one is.
    busy_since: Option<Instant>,
    /// The first input write error since a push last reported one.
    lost: Option<String>,
}

struct Shared<T> {
    q: Mutex<Queue<T>>,
    cv: Condvar,
    limits: Limits,
}

/// One pane's input, written in order by a thread of its own (see the top
/// of this file). Items carry a weight (their byte count; 0 for a control
/// message). Dropping it closes the queue: what was not written yet is
/// discarded, and the thread ends after the write in progress.
pub struct OrderedWriter<T: Send + 'static> {
    shared: Arc<Shared<T>>,
}

impl<T: Send + 'static> OrderedWriter<T> {
    /// Start the writer thread; `sink` performs one item's write.
    pub fn spawn(limits: Limits, mut sink: impl FnMut(T) -> io::Result<()> + Send + 'static) -> Self {
        let shared = Arc::new(Shared {
            q: Mutex::new(Queue { items: VecDeque::new(), bytes: 0, closed: false, busy_since: None, lost: None }),
            cv: Condvar::new(),
            limits,
        });
        let me = shared.clone();
        std::thread::spawn(move || loop {
            let (item, weight) = {
                let mut q = me.q.lock_unpoisoned();
                loop {
                    if q.closed {
                        return;
                    }
                    if let Some(next) = q.items.pop_front() {
                        q.busy_since = Some(Instant::now());
                        break next;
                    }
                    q = me.cv.wait(q).unwrap_or_else(std::sync::PoisonError::into_inner);
                }
            };
            let r = sink(item);
            let mut q = me.q.lock_unpoisoned();
            q.bytes = q.bytes.saturating_sub(weight);
            q.busy_since = None;
            // Lost input is worth telling; a lost control item (a resize,
            // a query) is the connection's business, mended by whoever
            // reconnects it.
            if let (Err(e), true) = (r, weight > 0) {
                q.lost.get_or_insert_with(|| e.to_string());
            }
            me.cv.notify_all();
        });
        OrderedWriter { shared }
    }

    /// Queue `items` (all or none), unless the queue is past its cap or
    /// stalled. `Err(Lost)` means they were queued but an earlier write
    /// failed.
    pub fn try_push(&self, items: Vec<(T, usize)>) -> Result<(), Refused> {
        let total: usize = items.iter().map(|(_, w)| w).sum();
        let mut q = self.shared.q.lock_unpoisoned();
        if q.closed {
            return Err(Refused::Closed);
        }
        if let Some(since) = q.busy_since {
            let stuck = since.elapsed();
            if stuck >= self.shared.limits.stall {
                return Err(Refused::Stalled { secs: stuck.as_secs(), dropped: total });
            }
        }
        if q.bytes > 0 && q.bytes + total > self.shared.limits.cap {
            return Err(Refused::Full { queued: q.bytes, dropped: total });
        }
        Self::enqueue(&mut q, items, total);
        self.shared.cv.notify_all();
        match q.lost.take() {
            Some(e) => Err(Refused::Lost(e)),
            None => Ok(()),
        }
    }

    /// Queue `items`, waiting while the queue is past its cap: the caller
    /// is the backpressure (a holder's connection reader, whose client
    /// then waits on its socket). False once closed.
    pub fn push_wait(&self, items: Vec<(T, usize)>) -> bool {
        let total: usize = items.iter().map(|(_, w)| w).sum();
        let mut q = self.shared.q.lock_unpoisoned();
        while !q.closed && q.bytes > 0 && q.bytes + total > self.shared.limits.cap {
            q = self.shared.cv.wait(q).unwrap_or_else(std::sync::PoisonError::into_inner);
        }
        if q.closed {
            return false;
        }
        Self::enqueue(&mut q, items, total);
        self.shared.cv.notify_all();
        true
    }

    /// Queue a small control item regardless of the cap, replacing the last
    /// queued item instead when `same` says it is one of its kind (a resize
    /// superseding a resize not yet sent). Never waits. False once closed.
    pub fn push_control(&self, item: T, same: impl Fn(&T) -> bool) -> bool {
        let mut q = self.shared.q.lock_unpoisoned();
        if q.closed {
            return false;
        }
        match q.items.back_mut() {
            Some((last, 0)) if same(last) => *last = item,
            _ => q.items.push_back((item, 0)),
        }
        self.shared.cv.notify_all();
        true
    }

    fn enqueue(q: &mut Queue<T>, items: Vec<(T, usize)>, total: usize) {
        q.items.extend(items);
        q.bytes += total;
    }

    /// Wait until everything queued has been written, up to `within`.
    pub fn wait_idle(&self, within: Duration) -> bool {
        let deadline = Instant::now() + within;
        let mut q = self.shared.q.lock_unpoisoned();
        while !(q.items.is_empty() && q.busy_since.is_none()) {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return false;
            }
            q = self.shared.cv.wait_timeout(q, left).unwrap_or_else(std::sync::PoisonError::into_inner).0;
        }
        true
    }

    /// Discard what is queued and end the thread (after the write in
    /// progress, which nothing can take back).
    pub fn close(&self) {
        let mut q = self.shared.q.lock_unpoisoned();
        q.closed = true;
        q.items.clear();
        self.shared.cv.notify_all();
    }
}

impl<T: Send + 'static> Drop for OrderedWriter<T> {
    fn drop(&mut self) {
        self.close();
    }
}

/// `data` as byte items of at most `size`, for [`OrderedWriter`].
pub fn byte_items(data: &[u8], size: usize) -> Vec<(Vec<u8>, usize)> {
    data.chunks(size.max(1)).map(|c| (c.to_vec(), c.len())).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    #[test]
    fn output_rides_base64_and_round_trips() {
        let bytes: Vec<u8> = (0..=255u8).chain(*b"\xe2\x9c\xb3 split utf-8 \xe2").collect();
        let p = output_payload(7, &bytes);
        assert_eq!(p["gen"], 7);
        assert!(p["b64"].is_string(), "{p}");
        assert!(p.get("bytes").is_none());
        assert_eq!(output_bytes(&p).unwrap(), bytes);
        // An older sender's number array still reads.
        assert_eq!(output_bytes(&json!({ "gen": 1, "bytes": [104, 105] })).unwrap(), b"hi");
        assert_eq!(output_bytes(&json!({ "gen": 1 })), None);
    }

    /// A reader that is interrupted between its chunks.
    struct Interrupted(VecDeque<io::Result<Vec<u8>>>);

    impl Read for Interrupted {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            match self.0.pop_front() {
                None => Ok(0),
                Some(Err(e)) => Err(e),
                Some(Ok(b)) => {
                    buf[..b.len()].copy_from_slice(&b);
                    Ok(b.len())
                }
            }
        }
    }

    fn eintr() -> io::Result<Vec<u8>> {
        Err(io::Error::from(io::ErrorKind::Interrupted))
    }

    #[test]
    fn an_interrupted_read_is_retried_not_taken_for_the_end() {
        let reader = Interrupted(VecDeque::from([eintr(), Ok(b"one ".to_vec()), eintr(), eintr(), Ok(b"two".to_vec())]));
        let got = Arc::new(Mutex::new(Vec::new()));
        let held = Arc::new(AtomicBool::new(true));
        let (tx, rx) = mpsc::channel();
        struct Hold(Arc<AtomicBool>);
        impl Drop for Hold {
            fn drop(&mut self) {
                self.0.store(false, Ordering::SeqCst);
            }
        }
        let (g, h) = (got.clone(), held.clone());
        pump_output(
            reader,
            Hold(held.clone()),
            move |b| g.lock_unpoisoned().extend_from_slice(b),
            move || {
                // Done comes after the last output, and after the hold went.
                tx.send((h.load(Ordering::SeqCst), g_len(&got))).unwrap();
            },
        );
        fn g_len(g: &Arc<Mutex<Vec<u8>>>) -> Vec<u8> {
            g.lock_unpoisoned().clone()
        }
        let (still_held, out) = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(out, b"one two");
        assert!(!still_held);
    }

    #[test]
    fn queued_reads_batch_into_one_emit_in_order() {
        let (tx, rx) = mpsc::sync_channel(OUTPUT_QUEUE);
        for part in [b"ab".to_vec(), b"cd".to_vec(), b"ef".to_vec()] {
            tx.send(part).unwrap();
        }
        let first = rx.recv().unwrap();
        let mut out = Vec::new();
        batch(&rx, first, &mut out, OUTPUT_LINGER);
        assert_eq!(out, b"abcdef");
        // A small read with nothing behind it goes at once (no linger).
        tx.send(b"x".to_vec()).unwrap();
        let first = rx.recv().unwrap();
        let t = Instant::now();
        batch(&rx, first, &mut out, Duration::from_secs(5));
        assert_eq!(out, b"x");
        assert!(t.elapsed() < Duration::from_secs(1));
        // A burst waits a moment for the rest, up to the batch size.
        let sender = std::thread::spawn(move || {
            tx.send(vec![1; BURST_READ]).unwrap();
            std::thread::sleep(Duration::from_millis(20));
            for _ in 0..10 {
                tx.send(vec![3; READ_CHUNK]).unwrap();
            }
        });
        let first = rx.recv().unwrap();
        batch(&rx, first, &mut out, Duration::from_secs(2));
        sender.join().unwrap();
        assert!(out.len() >= OUTPUT_BATCH && out.len() < OUTPUT_BATCH + READ_CHUNK, "{}", out.len());
        assert_eq!(&out[..BURST_READ + 1], [vec![1; BURST_READ], vec![3]].concat());
    }

    /// A sink that blocks until let go, like a PTY whose program doesn't
    /// read its stdin.
    type Gate = Arc<(Mutex<bool>, Condvar)>;
    type Wrote = Arc<Mutex<Vec<u8>>>;

    fn gated() -> (Gate, Wrote, impl FnMut(Vec<u8>) -> io::Result<()> + Send) {
        let gate = Arc::new((Mutex::new(false), Condvar::new()));
        let wrote = Arc::new(Mutex::new(Vec::new()));
        let (g, w) = (gate.clone(), wrote.clone());
        let sink = move |b: Vec<u8>| {
            let (m, cv) = &*g;
            let mut open = m.lock_unpoisoned();
            while !*open {
                open = cv.wait(open).unwrap();
            }
            w.lock_unpoisoned().extend_from_slice(&b);
            Ok(())
        };
        (gate, wrote, sink)
    }

    fn open(gate: &Gate) {
        *gate.0.lock_unpoisoned() = true;
        gate.1.notify_all();
    }

    #[test]
    fn a_stuck_write_refuses_more_input_without_blocking_the_caller() {
        let (gate, wrote, sink) = gated();
        let w = OrderedWriter::spawn(Limits { cap: 8, stall: Duration::from_millis(200) }, sink);
        let t = Instant::now();
        assert_eq!(w.try_push(byte_items(b"paste-that-sticks", 4)), Ok(()), "an empty queue takes any push");
        // Past the cap: refused at once, nothing queued.
        assert!(matches!(w.try_push(byte_items(b"x", 4)), Err(Refused::Full { dropped: 1, .. })));
        assert!(t.elapsed() < Duration::from_millis(150), "a push never waits on the write");
        // Stuck past the stall time: refused as such.
        std::thread::sleep(Duration::from_millis(250));
        let r = w.try_push(Vec::new());
        assert!(matches!(r, Err(Refused::Stalled { .. })), "{r:?}");
        assert!(r.unwrap_err().to_string().contains("hasn't read its input"));
        // Let go: everything taken is written, in order.
        open(&gate);
        assert!(w.wait_idle(Duration::from_secs(5)));
        assert_eq!(&*wrote.lock_unpoisoned(), b"paste-that-sticks");
        assert_eq!(w.try_push(byte_items(b"!", 4)), Ok(()));
        assert!(w.wait_idle(Duration::from_secs(5)));
        assert_eq!(&*wrote.lock_unpoisoned(), b"paste-that-sticks!");
    }

    #[test]
    fn control_items_keep_their_place_and_a_pending_one_is_superseded() {
        #[derive(Debug, PartialEq)]
        enum Op {
            Bytes(&'static str),
            Size(u16),
        }
        let (gate, _, _) = gated();
        let log = Arc::new(Mutex::new(Vec::new()));
        let (g, l) = (gate.clone(), log.clone());
        let w = OrderedWriter::spawn(INPUT_LIMITS, move |op: Op| {
            let (m, cv) = &*g;
            let mut open = m.lock_unpoisoned();
            while !*open {
                open = cv.wait(open).unwrap();
            }
            l.lock_unpoisoned().push(op);
            Ok(())
        });
        let is_size = |o: &Op| matches!(o, Op::Size(_));
        w.try_push(vec![(Op::Bytes("a"), 1)]).unwrap();
        // Let the writer take "a" (and stick on it) before queueing more.
        std::thread::sleep(Duration::from_millis(50));
        assert!(w.push_control(Op::Size(10), is_size));
        assert!(w.push_control(Op::Size(20), is_size));
        w.try_push(vec![(Op::Bytes("b"), 1)]).unwrap();
        assert!(w.push_control(Op::Size(30), is_size));
        open(&gate);
        assert!(w.wait_idle(Duration::from_secs(5)));
        assert_eq!(*log.lock_unpoisoned(), vec![Op::Bytes("a"), Op::Size(20), Op::Bytes("b"), Op::Size(30)]);
    }

    #[test]
    fn a_failed_write_is_reported_on_the_next_push() {
        let w = OrderedWriter::spawn(INPUT_LIMITS, |_: Vec<u8>| Err(io::Error::other("shell gone")));
        w.try_push(byte_items(b"a", 4)).unwrap();
        assert!(w.wait_idle(Duration::from_secs(5)));
        assert_eq!(w.try_push(byte_items(b"b", 4)), Err(Refused::Lost("shell gone".into())));
        w.close();
        assert_eq!(w.try_push(byte_items(b"c", 4)), Err(Refused::Closed));
        assert!(!w.push_wait(byte_items(b"c", 4)));
    }

    #[test]
    fn push_wait_is_backpressure_until_there_is_room() {
        let (gate, wrote, sink) = gated();
        let w = Arc::new(OrderedWriter::spawn(Limits { cap: 4, stall: Duration::from_secs(60) }, sink));
        assert!(w.push_wait(byte_items(b"abcd", 4)));
        let (tx, rx) = mpsc::channel();
        let w2 = w.clone();
        std::thread::spawn(move || tx.send(w2.push_wait(byte_items(b"ef", 4))).unwrap());
        assert!(rx.recv_timeout(Duration::from_millis(100)).is_err(), "waits while full");
        open(&gate);
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)), Ok(true));
        assert!(w.wait_idle(Duration::from_secs(5)));
        assert_eq!(&*wrote.lock_unpoisoned(), b"abcdef");
    }
}
