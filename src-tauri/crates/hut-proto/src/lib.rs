// hut-proto: the wire protocol between term.hut and hut-server.
//
// This crate holds the pure logic both ends of a remote connection share
// (docs/plans/remote-server.md, "Architecture"): the prost `Envelope` and its
// u32-LE length framing, the seq/ack replay buffer, the heartbeat and
// reconnect state machine, the install planner, and `RemoteError`. It does
// no I/O of its own: transports hand it bytes and a clock, which is what lets
// every Zed behavior the plan copies be pinned by unit tests on a fake clock.
//
// Messages are hand-written `#[derive(prost::Message)]` structs rather than
// generated from .proto files, so the build needs no protoc.
