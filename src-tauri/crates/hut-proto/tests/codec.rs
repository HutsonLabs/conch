//! T1.1: the `Envelope` and its u32-LE length framing.
//!
//! Zed parity (docs/plans/remote-server.md, "Zed behavior we copy exactly"):
//! - `zed_parity::framing`  — "Framing: u32 LE length + protobuf Envelope"
//! - `zed_parity::envelope` — "Envelope: id, responding_to, ack_id, payload oneof"
//!
//! Beyond Zed: an oversize length prefix is rejected from the header alone,
//! before any buffer of that size is allocated. A counting global allocator
//! records the largest single allocation so the test can prove it.

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};

use hut_proto::codec::{encode_frame, CodecError, FrameDecoder, MAX_FRAME_LEN};
use hut_proto::envelope::{Ack, FlushBufferedMessages, Payload, Ping, Request, Response};
use hut_proto::hello::Hello;
use hut_proto::Envelope;

/// System allocator that remembers the largest single request since reset.
struct Largest;

static LARGEST: AtomicUsize = AtomicUsize::new(0);

/// Tests that read `LARGEST`, or allocate a huge buffer themselves, hold this
/// so a parallel test cannot pollute the measurement.
static ALLOC_SENSITIVE: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn serial() -> std::sync::MutexGuard<'static, ()> {
    ALLOC_SENSITIVE.lock().unwrap_or_else(|p| p.into_inner())
}

unsafe impl GlobalAlloc for Largest {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        LARGEST.fetch_max(layout.size(), Ordering::Relaxed);
        System.alloc(layout)
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        System.dealloc(ptr, layout)
    }
    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        LARGEST.fetch_max(new_size, Ordering::Relaxed);
        System.realloc(ptr, layout, new_size)
    }
}

#[global_allocator]
static ALLOC: Largest = Largest;

fn env(id: u32, payload: Payload) -> Envelope {
    Envelope { id, responding_to: None, ack_id: Some(id.saturating_sub(1)), payload: Some(payload) }
}

fn request(id: u32, cmd: &str, args: &str) -> Envelope {
    env(id, Payload::Request(Request { cmd: cmd.into(), args: args.as_bytes().to_vec() }))
}

/// Decode every complete frame currently buffered.
fn drain(dec: &mut FrameDecoder) -> Vec<Envelope> {
    let mut out = Vec::new();
    while let Some(e) = dec.next_frame().expect("valid frames") {
        out.push(e);
    }
    out
}

mod zed_parity {
    use super::*;

    /// The wire layout is exactly `len as u32 LE` followed by the prost body.
    #[test]
    fn framing() {
        let e = request(7, "fs_list", r#"{"path":"/repo"}"#);
        let frame = encode_frame(&e).unwrap();
        let body = prost::Message::encode_to_vec(&e);
        assert_eq!(&frame[..4], &(body.len() as u32).to_le_bytes());
        assert_eq!(&frame[4..], &body[..]);
    }

    /// Every Zed envelope field survives a round trip.
    #[test]
    fn envelope() {
        let e = Envelope {
            id: 42,
            responding_to: Some(41),
            ack_id: Some(40),
            payload: Some(Payload::Response(Response { result: b"[1,2]".to_vec() })),
        };
        let mut dec = FrameDecoder::new();
        dec.push(&encode_frame(&e).unwrap());
        assert_eq!(drain(&mut dec), vec![e]);
    }
}

#[test]
fn round_trips_every_payload_kind() {
    let all = vec![
        env(1, Payload::Ping(Ping {})),
        env(2, Payload::Ack(Ack::default())),
        env(3, Payload::FlushBufferedMessages(FlushBufferedMessages::default())),
        env(4, Payload::Hello(Hello { proto: 1, build: "26.9.10".into(), caps: vec!["fs".into(), "git".into()], ..Default::default() })),
        request(5, "fs_read_text", r#"{"path":"/a"}"#),
        env(6, Payload::Error(hut_proto::envelope::ErrorPayload { message: "nope".into(), ..Default::default() })),
        Envelope { id: 7, responding_to: None, ack_id: None, payload: None },
        env(8, Payload::Ack(Ack { lost_events: 3, ..Default::default() })),
        env(
            9,
            Payload::Event(hut_proto::envelope::Event { name: "fs://changed".into(), payload: br#"{"root":"/r"}"#.to_vec() }),
        ),
    ];
    let mut wire = Vec::new();
    for e in &all {
        wire.extend(encode_frame(e).unwrap());
    }
    let mut dec = FrameDecoder::new();
    dec.push(&wire);
    assert_eq!(drain(&mut dec), all, "many frames in one read decode in order");
}

#[test]
fn a_frame_split_into_single_bytes_decodes_once_complete() {
    let e = request(9, "content_search", r#"{"query":"needle"}"#);
    let frame = encode_frame(&e).unwrap();
    let mut dec = FrameDecoder::new();
    for (i, b) in frame.iter().enumerate() {
        dec.push(std::slice::from_ref(b));
        let got = dec.next_frame().expect("partial input is not an error");
        if i + 1 < frame.len() {
            assert_eq!(got, None, "no envelope before byte {} of {}", i + 1, frame.len());
        } else {
            assert_eq!(got, Some(e.clone()));
        }
    }
    assert_eq!(dec.next_frame().unwrap(), None, "nothing left over");
}

#[test]
fn frames_split_at_arbitrary_boundaries_all_decode() {
    let all: Vec<Envelope> = (1..=20).map(|i| request(i, "fs_stat", &"x".repeat(i as usize * 13))).collect();
    let wire: Vec<u8> = all.iter().flat_map(|e| encode_frame(e).unwrap()).collect();
    for chunk in [1, 2, 3, 4, 5, 7, 64, 1000] {
        let mut dec = FrameDecoder::new();
        let mut got = Vec::new();
        for piece in wire.chunks(chunk) {
            dec.push(piece);
            got.extend(drain(&mut dec));
        }
        assert_eq!(got, all, "chunk size {chunk}");
    }
}

#[test]
fn a_partial_header_is_not_a_frame() {
    let mut dec = FrameDecoder::new();
    dec.push(&[3, 0]);
    assert_eq!(dec.next_frame().unwrap(), None);
}

#[test]
fn a_zero_length_frame_is_an_empty_envelope() {
    let mut dec = FrameDecoder::new();
    dec.push(&0u32.to_le_bytes());
    assert_eq!(dec.next_frame().unwrap(), Some(Envelope::default()));
}

#[test]
fn an_oversize_length_is_rejected_from_the_header_without_allocating_it() {
    let _serial = serial();
    for claimed in [MAX_FRAME_LEN as u32 + 1, u32::MAX] {
        let mut dec = FrameDecoder::new();
        LARGEST.store(0, Ordering::Relaxed);
        dec.push(&claimed.to_le_bytes());
        dec.push(&[0xAB; 16]);
        let got = dec.next_frame();
        let largest = LARGEST.load(Ordering::Relaxed);
        assert_eq!(got, Err(CodecError::Oversize { len: claimed as usize, max: MAX_FRAME_LEN }));
        assert!(largest < 1024 * 1024, "claimed {claimed} bytes, allocated {largest} in one go");
    }
}

#[test]
fn a_length_at_the_cap_waits_for_its_body() {
    let _serial = serial();
    let mut dec = FrameDecoder::new();
    LARGEST.store(0, Ordering::Relaxed);
    dec.push(&(MAX_FRAME_LEN as u32).to_le_bytes());
    assert_eq!(dec.next_frame(), Ok(None), "at the cap is allowed; the body has not arrived");
    assert!(LARGEST.load(Ordering::Relaxed) < 1024 * 1024, "no up-front allocation of the claimed body");
}

#[test]
fn encoding_an_oversize_envelope_is_refused() {
    let _serial = serial();
    let big = Envelope {
        id: 1,
        responding_to: None,
        ack_id: None,
        payload: Some(Payload::Response(Response { result: vec![0; MAX_FRAME_LEN] })),
    };
    assert!(matches!(encode_frame(&big), Err(CodecError::Oversize { max: MAX_FRAME_LEN, .. })));
}

#[test]
fn a_corrupt_body_is_a_decode_error_not_a_panic() {
    let mut dec = FrameDecoder::new();
    // Length 3, then bytes that are not a valid protobuf message (a field
    // header announcing a length-delimited field longer than the body).
    dec.push(&3u32.to_le_bytes());
    dec.push(&[0x0A, 0x7F, 0x01]);
    assert!(matches!(dec.next_frame(), Err(CodecError::Decode(_))));
}
