//! #36: the scripted fake holder (`hut_proto::hold::fake`, feature `fake`),
//! what `conch-server attach` (#40) and the app lanes test against until the
//! real holder (#39) lands.
#![cfg(unix)]

use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::time::Duration;

use hut_proto::hold::fake::{serve, FakeHolder, Refused, Step};
use hut_proto::hold::{read_frame, write_frame, Info, Reply, Request};

fn holder() -> FakeHolder {
    FakeHolder::new(Info { pid: 10, shell_pid: 11, version: "26.11.3".into(), cols: 80, rows: 24, ..Info::default() })
}

fn hello(h: &mut FakeHolder) {
    assert_eq!(h.handle(&Request::Hello { proto: 1 }), Ok(vec![Reply::Hello { proto: 1 }]));
}

#[test]
fn hold_fake_refuses_anything_before_hello_and_unknown_versions() {
    let mut h = holder();
    assert_eq!(h.handle(&Request::Info), Err(Refused));
    assert_eq!(h.handle(&Request::Hello { proto: 0 }), Err(Refused));
    assert_eq!(h.handle(&Request::Hello { proto: 7 }), Ok(vec![Reply::Hello { proto: 1 }]), "a v7 client gets v1");
}

#[test]
fn hold_fake_attach_replays_then_pushes_live() {
    let mut h = holder().with_output(b"hello ");
    hello(&mut h);
    assert_eq!(h.handle(&Request::Attach { from_seq: 2 }), Ok(vec![Reply::Output { seq: 2, bytes: b"llo ".to_vec() }]));
    assert_eq!(h.output(b"world"), vec![Reply::Output { seq: 6, bytes: b"world".to_vec() }]);
    assert_eq!(h.seq(), 11);
    assert_eq!(h.handle(&Request::Attach { from_seq: 11 }), Ok(vec![]), "caught up: nothing to replay");
}

#[test]
fn hold_fake_reports_a_gap_when_the_buffer_no_longer_covers_from_seq() {
    let mut h = holder().with_capacity(4).with_output(b"0123456789");
    hello(&mut h);
    assert_eq!(
        h.handle(&Request::Attach { from_seq: 1 }),
        Ok(vec![Reply::Gap { from: 1, to: 6 }, Reply::Output { seq: 6, bytes: b"6789".to_vec() }])
    );
}

#[test]
fn hold_fake_snapshot_info_resize_signal_echo_and_exit() {
    let mut h = holder().with_screen(b"\x1b[Hscreen").with_echo(true).with_output(b"ab");
    // No output reaches a client that isn't attached.
    assert_eq!(h.output(b"c"), vec![]);
    hello(&mut h);
    assert_eq!(h.handle(&Request::Resize { cols: 100, rows: 30 }), Ok(vec![]));
    assert_eq!(
        h.handle(&Request::Snapshot),
        Ok(vec![Reply::Snapshot { cols: 100, rows: 30, screen_vt: b"\x1b[Hscreen".to_vec(), tail: b"abc".to_vec(), seq: 3 }])
    );
    h.handle(&Request::Attach { from_seq: 3 }).unwrap();
    assert_eq!(h.handle(&Request::Write { bytes: b"x".to_vec() }), Ok(vec![Reply::Output { seq: 3, bytes: b"x".to_vec() }]));
    assert_eq!(h.handle(&Request::Signal { sig: 2 }), Ok(vec![]));
    assert_eq!(h.exit(130), vec![Reply::Exited { status: 130 }]);
    let Ok(replies) = h.handle(&Request::Info) else { panic!() };
    let [Reply::Info(info)] = &replies[..] else { panic!("{replies:?}") };
    assert_eq!((info.pid, info.cols, info.rows, info.exited), (10, 100, 30, Some(130)));
    assert_eq!(
        h.received(),
        &[
            Request::Hello { proto: 1 },
            Request::Resize { cols: 100, rows: 30 },
            Request::Snapshot,
            Request::Attach { from_seq: 3 },
            Request::Write { bytes: b"x".to_vec() },
            Request::Signal { sig: 2 },
            Request::Info,
        ]
    );
}

fn sock(name: &str) -> PathBuf {
    std::env::temp_dir().join(format!("hut-fake-{}-{name}.sock", std::process::id()))
}

fn read(s: &mut UnixStream) -> Reply {
    read_frame::<Reply>(s).unwrap().expect("a frame")
}

/// Over a real socket: the script waits for the attach, prints, exits.
#[test]
fn hold_fake_serves_a_script_over_a_unix_socket() {
    let path = sock("script");
    let served = serve(
        &path,
        holder().with_output(b"$ "),
        vec![
            Step::await_request(|r| matches!(r, Request::Write { .. })),
            Step::Output(b"ok\r\n".to_vec()),
            Step::Sleep(Duration::from_millis(5)),
            Step::Exit(0),
        ],
    )
    .unwrap();

    let mut s = UnixStream::connect(&path).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    write_frame(&mut s, &Request::Hello { proto: 1 }).unwrap();
    assert_eq!(read(&mut s), Reply::Hello { proto: 1 });
    write_frame(&mut s, &Request::Attach { from_seq: 0 }).unwrap();
    assert_eq!(read(&mut s), Reply::Output { seq: 0, bytes: b"$ ".to_vec() });
    write_frame(&mut s, &Request::Write { bytes: b"true\r".to_vec() }).unwrap();
    assert_eq!(read(&mut s), Reply::Output { seq: 2, bytes: b"ok\r\n".to_vec() });
    assert_eq!(read(&mut s), Reply::Exited { status: 0 });
    assert_eq!(read_frame::<Reply>(&mut s).unwrap(), None, "the holder hangs up after Exited");

    served.finish();
    assert!(!path.exists(), "an exited holder removes its socket");
}

/// The newest connection wins; the old one is hung up.
#[test]
fn hold_fake_newest_connection_wins() {
    let path = sock("newest");
    let served = serve(&path, holder(), vec![]).unwrap();
    let mut a = UnixStream::connect(&path).unwrap();
    a.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    write_frame(&mut a, &Request::Hello { proto: 1 }).unwrap();
    assert_eq!(read(&mut a), Reply::Hello { proto: 1 });

    let mut b = UnixStream::connect(&path).unwrap();
    b.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    write_frame(&mut b, &Request::Hello { proto: 1 }).unwrap();
    assert_eq!(read(&mut b), Reply::Hello { proto: 1 });
    assert_eq!(read_frame::<Reply>(&mut a).unwrap(), None, "the older client was hung up");

    write_frame(&mut b, &Request::Info).unwrap();
    assert!(matches!(read(&mut b), Reply::Info(_)));
    assert_eq!(served.received().len(), 3);
    drop(served);
    assert!(!path.exists());
}
