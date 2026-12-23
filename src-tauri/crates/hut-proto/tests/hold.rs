//! #36: holder protocol v1 (`hut_proto::hold`).
//!
//! v1 is frozen: a newer conch-server talks to an older holder over it for as
//! long as that holder's shell lives. The golden-bytes tests pin every frame's
//! exact wire layout, so a change to v1 fails here rather than in the field.
//! Every test name starts `hold_`, so `cargo test -p hut-proto hold` runs them.

use std::io::Cursor;

use hut_proto::hold::{
    agree, encode, read_frame, write_frame, HoldDecoder, HoldError, Info, Reply, Request, HOLD_PROTO, MAX_HOLD_FRAME_LEN,
};

fn info() -> Info {
    Info {
        pid: 100,
        shell_pid: 101,
        version: "26.11.3".into(),
        cwd: "/h".into(),
        cols: 80,
        rows: 24,
        started: 1000,
        exited: Some(0),
    }
}

/// Every request, with the exact bytes v1 puts on the wire for it.
fn golden_requests() -> Vec<(Request, Vec<u8>)> {
    vec![
        (Request::Hello { proto: 1 }, vec![4, 0, 0, 0, 0x0a, 2, 0x08, 1]),
        (Request::Attach { from_seq: 300 }, vec![5, 0, 0, 0, 0x12, 3, 0x08, 0xac, 0x02]),
        (Request::Write { bytes: b"ls\r".to_vec() }, vec![7, 0, 0, 0, 0x1a, 5, 0x0a, 3, b'l', b's', b'\r']),
        (Request::Resize { cols: 80, rows: 24 }, vec![6, 0, 0, 0, 0x22, 4, 0x08, 80, 0x10, 24]),
        (Request::Snapshot, vec![2, 0, 0, 0, 0x2a, 0]),
        (Request::Signal { sig: 2 }, vec![4, 0, 0, 0, 0x32, 2, 0x08, 2]),
        (Request::Info, vec![2, 0, 0, 0, 0x3a, 0]),
    ]
}

/// Every reply or push, with its exact v1 bytes.
fn golden_replies() -> Vec<(Reply, Vec<u8>)> {
    let mut info_bytes = vec![28, 0, 0, 0, 0x2a, 26];
    info_bytes.extend([0x08, 100, 0x10, 101, 0x1a, 7]);
    info_bytes.extend(b"26.11.3");
    info_bytes.extend([0x22, 2, b'/', b'h', 0x28, 80, 0x30, 24, 0x38, 0xe8, 0x07, 0x40, 0]);
    vec![
        (Reply::Hello { proto: 1 }, vec![4, 0, 0, 0, 0x0a, 2, 0x08, 1]),
        (
            Reply::Output { seq: 5, bytes: b"hi".to_vec() },
            vec![8, 0, 0, 0, 0x12, 6, 0x08, 5, 0x12, 2, b'h', b'i'],
        ),
        (Reply::Gap { from: 10, to: 20 }, vec![6, 0, 0, 0, 0x1a, 4, 0x08, 10, 0x10, 20]),
        (
            Reply::Snapshot { cols: 80, rows: 24, screen_vt: b"\x1b[H".to_vec(), tail: b"ok".to_vec(), seq: 7 },
            vec![
                17, 0, 0, 0, 0x22, 15, 0x08, 80, 0x10, 24, 0x1a, 3, 0x1b, b'[', b'H', 0x22, 2, b'o', b'k', 0x28, 7,
            ],
        ),
        (Reply::Info(info()), info_bytes),
        (Reply::Exited { status: 3 }, vec![4, 0, 0, 0, 0x32, 2, 0x08, 3]),
    ]
}

#[test]
fn hold_golden_bytes_for_every_request() {
    for (req, bytes) in golden_requests() {
        assert_eq!(encode(&req).unwrap(), bytes, "{req:?}");
        let mut dec = HoldDecoder::<Request>::new();
        dec.push(&bytes);
        assert_eq!(dec.next_frame().unwrap(), Some(req.clone()), "{req:?}");
        assert_eq!(dec.next_frame().unwrap(), None);
    }
}

#[test]
fn hold_golden_bytes_for_every_reply() {
    for (reply, bytes) in golden_replies() {
        assert_eq!(encode(&reply).unwrap(), bytes, "{reply:?}");
        let mut dec = HoldDecoder::<Reply>::new();
        dec.push(&bytes);
        assert_eq!(dec.next_frame().unwrap(), Some(reply.clone()), "{reply:?}");
    }
}

#[test]
fn hold_round_trips_edge_values() {
    let reqs = vec![
        Request::Hello { proto: 0 },
        Request::Attach { from_seq: 0 },
        Request::Attach { from_seq: u64::MAX },
        Request::Write { bytes: vec![] },
        Request::Write { bytes: (0..=255).collect() },
        Request::Resize { cols: u16::MAX, rows: 0 },
        Request::Signal { sig: -1 },
    ];
    let replies = vec![
        Reply::Output { seq: u64::MAX, bytes: vec![0; 4096] },
        Reply::Gap { from: 0, to: 0 },
        Reply::Snapshot { cols: 0, rows: 0, screen_vt: vec![], tail: vec![], seq: 0 },
        Reply::Info(Info { exited: None, ..info() }),
        Reply::Info(Info { exited: Some(-9), ..info() }),
        Reply::Info(Info::default()),
        Reply::Exited { status: 0 },
        Reply::Exited { status: 137 },
    ];
    // Many frames in one read, then the same stream one byte at a time.
    let wire: Vec<u8> = reqs.iter().flat_map(|r| encode(r).unwrap()).collect();
    let mut dec = HoldDecoder::<Request>::new();
    dec.push(&wire);
    let mut got = Vec::new();
    while let Some(r) = dec.next_frame().unwrap() {
        got.push(r);
    }
    assert_eq!(got, reqs);

    let wire: Vec<u8> = replies.iter().flat_map(|r| encode(r).unwrap()).collect();
    let mut dec = HoldDecoder::<Reply>::new();
    let mut got = Vec::new();
    for b in &wire {
        dec.push(std::slice::from_ref(b));
        while let Some(r) = dec.next_frame().unwrap() {
            got.push(r);
        }
    }
    assert_eq!(got, replies);
}

#[test]
fn hold_sync_read_and_write_frames() {
    let mut wire = Vec::new();
    for (req, _) in golden_requests() {
        write_frame(&mut wire, &req).unwrap();
    }
    let mut r = Cursor::new(wire);
    for (req, _) in golden_requests() {
        assert_eq!(read_frame::<Request>(&mut r).unwrap(), Some(req));
    }
    assert_eq!(read_frame::<Request>(&mut r).unwrap(), None, "clean EOF at a frame boundary");

    let mut cut = encode(&Request::Write { bytes: b"abc".to_vec() }).unwrap();
    cut.pop();
    let err = read_frame::<Request>(&mut Cursor::new(cut)).unwrap_err();
    assert_eq!(err.kind(), std::io::ErrorKind::UnexpectedEof, "EOF inside a frame is an error");
}

/// A frame kind v1 doesn't know (what a v2 peer might send) fails cleanly:
/// it is consumed, reported as `Unknown`, and the next frame still decodes.
#[test]
fn hold_a_frame_from_a_future_version_fails_cleanly() {
    // Field 16 of the frame's oneof, empty body: no v1 frame uses tag 16.
    let future = [3u8, 0, 0, 0, 0x82, 0x01, 0];
    for_both(&future);

    // A known frame kind carrying a field v1 doesn't know still decodes:
    // that is how a v2 may extend a frame in a way v1 ignores.
    let mut dec = HoldDecoder::<Request>::new();
    dec.push(&[6, 0, 0, 0, 0x12, 4, 0x08, 7, 0x10, 1]);
    assert_eq!(dec.next_frame().unwrap(), Some(Request::Attach { from_seq: 7 }));

    // An empty body names no frame at all.
    let mut dec = HoldDecoder::<Reply>::new();
    dec.push(&[0, 0, 0, 0]);
    assert_eq!(dec.next_frame(), Err(HoldError::Unknown));

    fn for_both(future: &[u8]) {
        let next = encode(&Request::Info).unwrap();
        let mut dec = HoldDecoder::<Request>::new();
        dec.push(future);
        dec.push(&next);
        assert_eq!(dec.next_frame(), Err(HoldError::Unknown));
        assert_eq!(dec.next_frame().unwrap(), Some(Request::Info), "the stream survives an unknown frame");

        let next = encode(&Reply::Exited { status: 1 }).unwrap();
        let mut dec = HoldDecoder::<Reply>::new();
        dec.push(future);
        dec.push(&next);
        assert_eq!(dec.next_frame(), Err(HoldError::Unknown));
        assert_eq!(dec.next_frame().unwrap(), Some(Reply::Exited { status: 1 }));

        let mut r = Cursor::new([future, &next[..]].concat());
        let err = read_frame::<Reply>(&mut r).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
        assert_eq!(read_frame::<Reply>(&mut r).unwrap(), Some(Reply::Exited { status: 1 }));
    }
}

#[test]
fn hold_garbage_and_out_of_range_bodies_are_decode_errors() {
    let mut dec = HoldDecoder::<Request>::new();
    dec.push(&[2, 0, 0, 0, 0xff, 0xff]);
    assert!(matches!(dec.next_frame(), Err(HoldError::Decode(_))));

    // cols is a u16; a wire value above it is malformed, not truncated.
    dec.push(&[8, 0, 0, 0, 0x22, 6, 0x08, 0x80, 0x80, 0x04, 0x10, 1]);
    assert!(matches!(dec.next_frame(), Err(HoldError::Decode(_))));
    assert_eq!(dec.next_frame().unwrap(), None);
}

#[test]
fn hold_oversize_frames_are_refused() {
    for claimed in [MAX_HOLD_FRAME_LEN as u32 + 1, u32::MAX] {
        let mut dec = HoldDecoder::<Reply>::new();
        dec.push(&claimed.to_le_bytes());
        dec.push(&[0xab; 16]);
        let want = Err(HoldError::Oversize { len: claimed as usize, max: MAX_HOLD_FRAME_LEN });
        assert_eq!(dec.next_frame(), want);
        assert_eq!(dec.next_frame(), want, "the stream stays unusable");

        let mut r = Cursor::new([&claimed.to_le_bytes()[..], &[0xab; 16]].concat());
        assert_eq!(read_frame::<Reply>(&mut r).unwrap_err().kind(), std::io::ErrorKind::InvalidData);
    }

    let mut dec = HoldDecoder::<Reply>::new();
    dec.push(&(MAX_HOLD_FRAME_LEN as u32).to_le_bytes());
    assert_eq!(dec.next_frame(), Ok(None), "at the cap is allowed; the body has not arrived");

    let big = Reply::Output { seq: 0, bytes: vec![0; MAX_HOLD_FRAME_LEN] };
    assert!(matches!(encode(&big), Err(HoldError::Oversize { max: MAX_HOLD_FRAME_LEN, .. })));
    assert!(write_frame(&mut Vec::new(), &big).is_err());
}

#[test]
fn hold_version_negotiation() {
    assert_eq!(HOLD_PROTO, 1);
    // Both sides settle on the highest version both speak; every version
    // stays supported, so that is the lower of the two.
    assert_eq!(agree(HOLD_PROTO, 1), Some(1));
    assert_eq!(agree(HOLD_PROTO, 2), Some(1), "a v1 holder answers a v2 client with v1");
    assert_eq!(agree(2, 1), Some(1), "a v2 client speaks v1 to a v1 holder");
    assert_eq!(agree(HOLD_PROTO, 0), None, "there is no v0");
}
