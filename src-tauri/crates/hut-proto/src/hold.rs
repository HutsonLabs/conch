// Holder protocol: what conch-server (or `conch-server attach`) says to a shell
// holder (`conch-server hold`) over the holder's Unix socket
// (docs/hut-server-next.html, "Inside a holder").
//
// VERSION RULE. v1 never changes: not a field, not a tag, not a meaning. A
// holder lives as long as its shell and keeps the version it started with,
// so a daemon from any later release must still reach it over v1. A v2 is
// added beside v1 (new frame kinds on new oneof tags, or a new module) and
// chosen in `Hello`: the client sends the highest version it speaks, the
// holder answers with the version both will use ([`agree`]). No version is
// ever dropped, so that is the lower of the two. A v1 peer handed a frame
// kind it doesn't know reports `HoldError::Unknown` for that one frame and
// reads on.
//
// Framing is `codec.rs`'s: a u32 little-endian body length, then a protobuf
// body, with an oversize length refused from the header alone. The body is
// a oneof of the frame kinds, one message for each direction: `Request`
// (client to holder) and `Reply` (holder to client, answers and pushes).
// The prost structs are private wire types; callers use the `Request` and
// `Reply` enums, and tests/hold.rs pins every frame's bytes.
//
// The conversation:
// - The client's first frame is `Hello{proto}`; the holder answers
//   `Hello{proto}` with the agreed version, or closes if there is none.
// - `Attach{from_seq}` replays the output from `from_seq` on and then
//   pushes live `Output` as the shell prints it. If the bytes from
//   `from_seq` have already fallen out of the holder's buffer, a
//   `Gap{from, to}` comes first: `[from, to)` is gone, output resumes at
//   `to`. A client that can't live with a gap asks for a `Snapshot`.
// - `Write`, `Resize` and `Signal` have no answer. `Snapshot` and `Info`
//   are answered with the frame of the same name.
// - `Exited{status}` is pushed to an attached client when the shell exits.
//
// `seq` is a u64 byte offset into the PTY's output since the holder
// started: `Output{seq, bytes}` carries the bytes `[seq, seq + len)`.
//
// The codec is I/O-free like the rest of the crate: `encode` makes a frame
// and `HoldDecoder` takes whatever bytes a read returned (sync or tokio),
// while `read_frame`/`write_frame` are the blocking-`std::io` convenience.

use std::io::{self, Read, Write};
use std::marker::PhantomData;

use prost::Message;

#[cfg(feature = "fake")]
pub mod fake;

/// The newest holder protocol version this build speaks.
pub const HOLD_PROTO: u32 = 1;

/// Bytes in the length prefix.
const HEADER_LEN: usize = 4;

/// Largest frame body either side sends or accepts. A holder chunks its
/// output (and bounds a snapshot's `tail`) well below this.
pub const MAX_HOLD_FRAME_LEN: usize = 16 * 1024 * 1024;

/// The version both sides use when one speaks up to `ours` and the other up
/// to `theirs`: the lower one, as every version stays supported. `None` if
/// that is not a real version (there is no v0).
pub fn agree(ours: u32, theirs: u32) -> Option<u32> {
    let v = ours.min(theirs);
    (v >= 1).then_some(v)
}

/// Client to holder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Request {
    /// The first frame: the highest protocol version the client speaks.
    Hello { proto: u32 },
    /// Replay output from `from_seq` on, then push it live.
    Attach { from_seq: u64 },
    /// Bytes for the shell's input.
    Write { bytes: Vec<u8> },
    /// Resize the PTY.
    Resize { cols: u16, rows: u16 },
    /// Ask for the current screen; answered with `Reply::Snapshot`.
    Snapshot,
    /// Send a signal to the shell's process group. Only the numbers POSIX
    /// fixes (HUP 1, INT 2, QUIT 3, KILL 9, TERM 15) mean the same on every
    /// host; the holder delivers the number as given.
    Signal { sig: i32 },
    /// Ask for `Reply::Info`.
    Info,
}

/// Holder to client: answers and pushes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Reply {
    /// Answer to `Request::Hello`: the version both sides now speak.
    Hello { proto: u32 },
    /// PTY output: the bytes `[seq, seq + bytes.len())`.
    Output { seq: u64, bytes: Vec<u8> },
    /// The output `[from, to)` asked for has fallen out of the buffer; the
    /// next `Output` starts at `to`.
    Gap { from: u64, to: u64 },
    /// The screen as of output offset `seq`. `screen_vt` is VT bytes that
    /// paint it (cursor, modes and alt screen included) on a fresh terminal
    /// of `cols` x `rows`; `tail` is the raw output that ended at `seq`, as
    /// much as the holder keeps, for scrollback. Live output continues at
    /// `seq`.
    Snapshot { cols: u16, rows: u16, screen_vt: Vec<u8>, tail: Vec<u8>, seq: u64 },
    /// Answer to `Request::Info`.
    Info(Info),
    /// The shell exited: its exit code, or 128 + the signal that killed it.
    Exited { status: i32 },
}

/// What a holder says about itself.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Info {
    /// The holder process.
    pub pid: u32,
    /// The shell it runs.
    pub shell_pid: u32,
    /// The conch-server version the holder runs from, e.g. `26.11.3`.
    pub version: String,
    /// The shell's working directory, as far as the holder knows.
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
    /// When the holder started, in Unix milliseconds.
    pub started: u64,
    /// The shell's `Exited` status once it has exited.
    pub exited: Option<i32>,
}

/// Why a frame could not be encoded or decoded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HoldError {
    /// The length prefix (or the frame being encoded) exceeds
    /// `MAX_HOLD_FRAME_LEN`. The stream has no next boundary and is done.
    Oversize { len: usize, max: usize },
    /// The body is not a valid frame of a kind this version knows.
    Decode(String),
    /// The body is a frame kind this version doesn't know (a later
    /// version's, or none). Only that frame is lost; the stream reads on.
    Unknown,
}

impl std::fmt::Display for HoldError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            HoldError::Oversize { len, max } => write!(f, "holder frame of {len} bytes exceeds {max}"),
            HoldError::Decode(e) => write!(f, "bad holder frame: {e}"),
            HoldError::Unknown => write!(f, "holder frame of a kind protocol v1 doesn't know"),
        }
    }
}

impl std::error::Error for HoldError {}

/// A frame type: `Request` or `Reply`.
pub trait Frame: Sized {
    #[doc(hidden)]
    fn encode_body(&self) -> Vec<u8>;
    #[doc(hidden)]
    fn decode_body(body: &[u8]) -> Result<Self, HoldError>;
}

/// Encode one frame: length prefix plus body.
pub fn encode<F: Frame>(frame: &F) -> Result<Vec<u8>, HoldError> {
    let body = frame.encode_body();
    if body.len() > MAX_HOLD_FRAME_LEN {
        return Err(HoldError::Oversize { len: body.len(), max: MAX_HOLD_FRAME_LEN });
    }
    let mut out = Vec::with_capacity(HEADER_LEN + body.len());
    out.extend_from_slice(&(body.len() as u32).to_le_bytes());
    out.extend_from_slice(&body);
    Ok(out)
}

/// Incremental frame reader, as `codec::FrameDecoder`: push whatever bytes a
/// read returned, pull out complete frames. Never reserves a claimed body
/// length up front.
#[derive(Debug)]
pub struct HoldDecoder<F> {
    buf: Vec<u8>,
    _frame: PhantomData<fn() -> F>,
}

impl<F> Default for HoldDecoder<F> {
    fn default() -> Self {
        Self { buf: Vec::new(), _frame: PhantomData }
    }
}

impl<F: Frame> HoldDecoder<F> {
    pub fn new() -> Self {
        Self::default()
    }

    /// Buffer bytes from the transport.
    pub fn push(&mut self, bytes: &[u8]) {
        self.buf.extend_from_slice(bytes);
    }

    /// The next complete frame, `Ok(None)` if more bytes are needed.
    ///
    /// An oversize length is reported again on every call (no next frame
    /// boundary can be found). A body that fails to decode, or names an
    /// unknown kind, is consumed first: its length was still a boundary.
    pub fn next_frame(&mut self) -> Result<Option<F>, HoldError> {
        let Some(header) = self.buf.get(..HEADER_LEN) else {
            return Ok(None);
        };
        let len = u32::from_le_bytes(header.try_into().expect("4 bytes")) as usize;
        if len > MAX_HOLD_FRAME_LEN {
            return Err(HoldError::Oversize { len, max: MAX_HOLD_FRAME_LEN });
        }
        let end = HEADER_LEN + len;
        if self.buf.len() < end {
            return Ok(None);
        }
        let decoded = F::decode_body(&self.buf[HEADER_LEN..end]);
        self.buf.drain(..end);
        decoded.map(Some)
    }
}

/// Write one frame to a blocking writer. An unencodable frame is
/// `InvalidInput` wrapping the `HoldError`.
pub fn write_frame<F: Frame>(w: &mut impl Write, frame: &F) -> io::Result<()> {
    let bytes = encode(frame).map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e))?;
    w.write_all(&bytes)
}

/// Read one frame from a blocking reader: `Ok(None)` on a clean EOF before
/// a frame starts, `UnexpectedEof` inside one, `InvalidData` wrapping the
/// `HoldError` for a frame that doesn't decode. After `Unknown` or `Decode`
/// the reader is at the next frame; after `Oversize` it is unusable.
pub fn read_frame<F: Frame>(r: &mut impl Read) -> io::Result<Option<F>> {
    let mut header = [0u8; HEADER_LEN];
    let mut got = 0;
    while got < HEADER_LEN {
        match r.read(&mut header[got..]) {
            Ok(0) if got == 0 => return Ok(None),
            Ok(0) => return Err(io::ErrorKind::UnexpectedEof.into()),
            Ok(n) => got += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    let len = u32::from_le_bytes(header) as usize;
    if len > MAX_HOLD_FRAME_LEN {
        let e = HoldError::Oversize { len, max: MAX_HOLD_FRAME_LEN };
        return Err(io::Error::new(io::ErrorKind::InvalidData, e));
    }
    let mut body = vec![0u8; len];
    r.read_exact(&mut body)?;
    F::decode_body(&body).map(Some).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
}

impl Frame for Request {
    fn encode_body(&self) -> Vec<u8> {
        let msg = match self.clone() {
            Request::Hello { proto } => wire::Req::Hello(wire::Hello { proto }),
            Request::Attach { from_seq } => wire::Req::Attach(wire::Attach { from_seq }),
            Request::Write { bytes } => wire::Req::Write(wire::Write { bytes }),
            Request::Resize { cols, rows } => {
                wire::Req::Resize(wire::Resize { cols: cols.into(), rows: rows.into() })
            }
            Request::Snapshot => wire::Req::Snapshot(wire::Empty {}),
            Request::Signal { sig } => wire::Req::Signal(wire::Signal { sig }),
            Request::Info => wire::Req::Info(wire::Empty {}),
        };
        wire::RequestFrame { msg: Some(msg) }.encode_to_vec()
    }

    fn decode_body(body: &[u8]) -> Result<Self, HoldError> {
        let frame = wire::RequestFrame::decode(body).map_err(|e| HoldError::Decode(e.to_string()))?;
        Ok(match frame.msg.ok_or(HoldError::Unknown)? {
            wire::Req::Hello(m) => Request::Hello { proto: m.proto },
            wire::Req::Attach(m) => Request::Attach { from_seq: m.from_seq },
            wire::Req::Write(m) => Request::Write { bytes: m.bytes },
            wire::Req::Resize(m) => Request::Resize { cols: dim(m.cols)?, rows: dim(m.rows)? },
            wire::Req::Snapshot(_) => Request::Snapshot,
            wire::Req::Signal(m) => Request::Signal { sig: m.sig },
            wire::Req::Info(_) => Request::Info,
        })
    }
}

impl Frame for Reply {
    fn encode_body(&self) -> Vec<u8> {
        let msg = match self.clone() {
            Reply::Hello { proto } => wire::Rep::Hello(wire::Hello { proto }),
            Reply::Output { seq, bytes } => wire::Rep::Output(wire::Output { seq, bytes }),
            Reply::Gap { from, to } => wire::Rep::Gap(wire::Gap { from, to }),
            Reply::Snapshot { cols, rows, screen_vt, tail, seq } => wire::Rep::Snapshot(wire::Snapshot {
                cols: cols.into(),
                rows: rows.into(),
                screen_vt,
                tail,
                seq,
            }),
            Reply::Info(i) => wire::Rep::Info(wire::Info {
                pid: i.pid,
                shell_pid: i.shell_pid,
                version: i.version,
                cwd: i.cwd,
                cols: i.cols.into(),
                rows: i.rows.into(),
                started: i.started,
                exited: i.exited,
            }),
            Reply::Exited { status } => wire::Rep::Exited(wire::Exited { status }),
        };
        wire::ReplyFrame { msg: Some(msg) }.encode_to_vec()
    }

    fn decode_body(body: &[u8]) -> Result<Self, HoldError> {
        let frame = wire::ReplyFrame::decode(body).map_err(|e| HoldError::Decode(e.to_string()))?;
        Ok(match frame.msg.ok_or(HoldError::Unknown)? {
            wire::Rep::Hello(m) => Reply::Hello { proto: m.proto },
            wire::Rep::Output(m) => Reply::Output { seq: m.seq, bytes: m.bytes },
            wire::Rep::Gap(m) => Reply::Gap { from: m.from, to: m.to },
            wire::Rep::Snapshot(m) => Reply::Snapshot {
                cols: dim(m.cols)?,
                rows: dim(m.rows)?,
                screen_vt: m.screen_vt,
                tail: m.tail,
                seq: m.seq,
            },
            wire::Rep::Info(m) => Reply::Info(Info {
                pid: m.pid,
                shell_pid: m.shell_pid,
                version: m.version,
                cwd: m.cwd,
                cols: dim(m.cols)?,
                rows: dim(m.rows)?,
                started: m.started,
                exited: m.exited,
            }),
            wire::Rep::Exited(m) => Reply::Exited { status: m.status },
        })
    }
}

/// A terminal dimension: a uint32 on the wire, a u16 everywhere else.
fn dim(v: u32) -> Result<u16, HoldError> {
    u16::try_from(v).map_err(|_| HoldError::Decode(format!("dimension {v} exceeds u16")))
}

/// The v1 wire messages. Frozen: never renumber, retype or reuse a tag.
mod wire {
    #[derive(Clone, PartialEq, prost::Message)]
    pub struct RequestFrame {
        #[prost(oneof = "Req", tags = "1, 2, 3, 4, 5, 6, 7")]
        pub msg: Option<Req>,
    }

    #[derive(Clone, PartialEq, prost::Oneof)]
    pub enum Req {
        #[prost(message, tag = "1")]
        Hello(Hello),
        #[prost(message, tag = "2")]
        Attach(Attach),
        #[prost(message, tag = "3")]
        Write(Write),
        #[prost(message, tag = "4")]
        Resize(Resize),
        #[prost(message, tag = "5")]
        Snapshot(Empty),
        #[prost(message, tag = "6")]
        Signal(Signal),
        #[prost(message, tag = "7")]
        Info(Empty),
    }

    #[derive(Clone, PartialEq, prost::Message)]
    pub struct ReplyFrame {
        #[prost(oneof = "Rep", tags = "1, 2, 3, 4, 5, 6")]
        pub msg: Option<Rep>,
    }

    #[derive(Clone, PartialEq, prost::Oneof)]
    pub enum Rep {
        #[prost(message, tag = "1")]
        Hello(Hello),
        #[prost(message, tag = "2")]
        Output(Output),
        #[prost(message, tag = "3")]
        Gap(Gap),
        #[prost(message, tag = "4")]
        Snapshot(Snapshot),
        #[prost(message, tag = "5")]
        Info(Info),
        #[prost(message, tag = "6")]
        Exited(Exited),
    }

    #[derive(Clone, PartialEq, prost::Message)]
    pub struct Empty {}

    #[derive(Clone, PartialEq, prost::Message)]
    pub struct Hello {
        #[prost(uint32, tag = "1")]
        pub proto: u32,
    }

    #[derive(Clone, PartialEq, prost::Message)]
    pub struct Attach {
        #[prost(uint64, tag = "1")]
        pub from_seq: u64,
    }

    #[derive(Clone, PartialEq, prost::Message)]
    pub struct Write {
        #[prost(bytes = "vec", tag = "1")]
        pub bytes: Vec<u8>,
    }

    #[derive(Clone, PartialEq, prost::Message)]
    pub struct Resize {
        #[prost(uint32, tag = "1")]
        pub cols: u32,
        #[prost(uint32, tag = "2")]
        pub rows: u32,
    }

    #[derive(Clone, PartialEq, prost::Message)]
    pub struct Signal {
        #[prost(int32, tag = "1")]
        pub sig: i32,
    }

    #[derive(Clone, PartialEq, prost::Message)]
    pub struct Output {
        #[prost(uint64, tag = "1")]
        pub seq: u64,
        #[prost(bytes = "vec", tag = "2")]
        pub bytes: Vec<u8>,
    }

    #[derive(Clone, PartialEq, prost::Message)]
    pub struct Gap {
        #[prost(uint64, tag = "1")]
        pub from: u64,
        #[prost(uint64, tag = "2")]
        pub to: u64,
    }

    #[derive(Clone, PartialEq, prost::Message)]
    pub struct Snapshot {
        #[prost(uint32, tag = "1")]
        pub cols: u32,
        #[prost(uint32, tag = "2")]
        pub rows: u32,
        #[prost(bytes = "vec", tag = "3")]
        pub screen_vt: Vec<u8>,
        #[prost(bytes = "vec", tag = "4")]
        pub tail: Vec<u8>,
        #[prost(uint64, tag = "5")]
        pub seq: u64,
    }

    #[derive(Clone, PartialEq, prost::Message)]
    pub struct Info {
        #[prost(uint32, tag = "1")]
        pub pid: u32,
        #[prost(uint32, tag = "2")]
        pub shell_pid: u32,
        #[prost(string, tag = "3")]
        pub version: String,
        #[prost(string, tag = "4")]
        pub cwd: String,
        #[prost(uint32, tag = "5")]
        pub cols: u32,
        #[prost(uint32, tag = "6")]
        pub rows: u32,
        #[prost(uint64, tag = "7")]
        pub started: u64,
        #[prost(int32, optional, tag = "8")]
        pub exited: Option<i32>,
    }

    #[derive(Clone, PartialEq, prost::Message)]
    pub struct Exited {
        #[prost(int32, tag = "1")]
        pub status: i32,
    }
}
