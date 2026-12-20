//! OSC 7501, the Program Status Protocol (#61; the grammar is
//! docs/rex/build/program-status.md): its reports parsed by the rules there,
//! the records a terminal keeps from them, and the scanner that finds them
//! (and OSC 133 prompts, and RIS) in a pane's output.

use hut_proto::program_status::{parse_report, report_body, sequence, Kind, Records, Report, Scan, Seen, State, StatusRecord, MAX_RECORDS};

/// Standard base64, as a program's `msg` / `title`.
fn b64(s: &str) -> String {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD.encode(s)
}

fn set(body: &str) -> StatusRecord {
    match parse_report(body) {
        Some(Report::Set(r)) => r,
        other => panic!("{body:?} parsed as {other:?}"),
    }
}

#[test]
fn the_docs_terraform_example_parses() {
    let r = set("state=blocked:kind=permission:app=terraform:msg=QXBwbHkgMyB0byBhZGQsIDEgdG8gY2hhbmdlLCAwIHRvIGRlc3Ryb3k/");
    assert_eq!(r.state, State::Blocked);
    assert_eq!(r.kind, Some(Kind::Permission));
    assert_eq!(r.app.as_deref(), Some("terraform"));
    assert_eq!(r.msg.as_deref(), Some("Apply 3 to add, 1 to change, 0 to destroy?"));
    assert_eq!(r.id, None);
}

#[test]
fn every_field_parses() {
    let body = format!("state=working:id=build/test:progress=40:app=cargo:title={}:msg={}", b64("Tests"), b64("3/5 passed"));
    let r = set(&body);
    assert_eq!(r.state, State::Working);
    assert_eq!(r.id.as_deref(), Some("build/test"));
    assert_eq!(r.progress, Some(40));
    assert_eq!(r.title.as_deref(), Some("Tests"));
    assert_eq!(r.msg.as_deref(), Some("3/5 passed"));
    for (s, want) in [("idle", State::Idle), ("working", State::Working), ("done", State::Done), ("blocked", State::Blocked), ("error", State::Error)] {
        assert_eq!(set(&format!("state={s}")).state, want);
    }
}

#[test]
fn msg_is_base64_with_padding_optional_and_utf8() {
    assert_eq!(set("state=done:msg=VXBncmFkZWQgMTIgcGFja2FnZXM=").msg.as_deref(), Some("Upgraded 12 packages"));
    assert_eq!(set("state=done:msg=VXBncmFkZWQgMTIgcGFja2FnZXM").msg.as_deref(), Some("Upgraded 12 packages"));
    assert_eq!(set(&format!("state=done:msg={}", b64("Déployé ✓"))).msg.as_deref(), Some("Déployé ✓"));
}

#[test]
fn a_bad_msg_discards_the_whole_report() {
    // Not base64 (in the value's character set), a control character (a newline, a C1), not UTF-8.
    assert_eq!(parse_report("state=done:msg=A"), None);
    assert_eq!(parse_report("state=done:msg=ab=c"), None);
    assert_eq!(parse_report(&format!("state=done:msg={}", b64("two\nlines"))), None);
    assert_eq!(parse_report(&format!("state=done:msg={}", b64("c1\u{85}"))), None);
    assert_eq!(parse_report(&format!("state=done:title={}", b64("tab\there"))), None);
    use base64::Engine as _;
    let bad_utf8 = base64::engine::general_purpose::STANDARD.encode([0xff, 0xfe]);
    assert_eq!(parse_report(&format!("state=done:msg={bad_utf8}")), None);
}

#[test]
fn limits_discard_the_whole_report() {
    let long = b64(&"x".repeat(2049));
    assert_eq!(parse_report(&format!("state=done:msg={long}")), None);
    assert!(parse_report(&format!("state=done:msg={}", b64(&"x".repeat(2048)))).is_some());
    assert_eq!(parse_report(&format!("state=done:title={}", b64(&"t".repeat(193)))), None);
    assert_eq!(parse_report(&format!("state=done:{}=1", "k".repeat(17))), None);
    assert_eq!(parse_report(&format!("state=done:id={}", "a".repeat(33))), None);
    let deep = ["a"; 9].join("/");
    assert_eq!(parse_report(&format!("state=done:id={deep}")), None);
    assert!(parse_report(&format!("state=done:id={}", ["a"; 8].join("/"))).is_some());
}

#[test]
fn state_is_required_and_must_be_known() {
    assert_eq!(parse_report("app=x"), None);
    assert_eq!(parse_report("state=paused"), None);
    assert_eq!(parse_report("state="), None);
    // #38's fidelity probe (`ESC ] 7501 ; blocked ; fid-osc7501 BEL`) isn't
    // the grammar: no `state=` pair, so it is ignored.
    assert_eq!(parse_report("blocked;fid-osc7501"), None);
}

#[test]
fn malformed_pairs_are_skipped_and_unknown_keys_ignored() {
    let r = set(" state = done :nokey:=v:app=ok:bad=a;b:future=1:Up=2");
    assert_eq!(r.state, State::Done);
    assert_eq!(r.app.as_deref(), Some("ok"));
    // The last of a repeated key wins.
    assert_eq!(set("state=working:state=error").state, State::Error);
}

#[test]
fn keys_only_count_where_the_state_allows_them() {
    assert_eq!(set("state=done:kind=permission:progress=5").kind, None);
    assert_eq!(set("state=done:progress=5").progress, None);
    assert_eq!(set("state=blocked:kind=telepathy").kind, None);
    assert_eq!(set("state=blocked:kind=question").kind, Some(Kind::Question));
    assert_eq!(set("state=blocked:kind=auth:progress=100").progress, Some(100));
    assert_eq!(set("state=working:progress=101").progress, None);
    assert_eq!(set("state=working:progress=-1").progress, None);
    assert_eq!(set("state=working:progress=4.5").progress, None);
    // An app outside its character set is absent.
    assert_eq!(set("state=done:app=a/b").app, None);
    assert_eq!(set(&format!("state=done:app={}", "a".repeat(33))).app, None);
}

#[test]
fn a_bad_id_ignores_the_report_rather_than_hitting_the_root() {
    assert_eq!(parse_report("state=done:id=a//b"), None);
    assert_eq!(parse_report("state=done:id=/a"), None);
    assert_eq!(parse_report("state=done:id=a,b"), None);
}

#[test]
fn clear_and_the_query_parse() {
    assert_eq!(parse_report("state=clear"), Some(Report::Clear { id: None }));
    assert_eq!(parse_report("state=clear:id=us-east"), Some(Report::Clear { id: Some("us-east".into()) }));
    assert_eq!(parse_report("?"), Some(Report::Query));
}

#[test]
fn a_report_replaces_its_record_whole() {
    let mut recs = Records::default();
    assert!(recs.apply(parse_report("state=working:app=brew:msg=SW5zdGFsbGluZyB1cGRhdGVz").unwrap()));
    assert!(recs.apply(parse_report("state=blocked:kind=auth").unwrap()));
    assert_eq!(recs.list().len(), 1);
    assert_eq!(recs.list()[0].app, None, "a key missing from the report is missing from the record");
    assert_eq!(recs.list()[0].state, State::Blocked);
    // The same report again changes nothing.
    assert!(!recs.apply(parse_report("state=blocked:kind=auth").unwrap()));
}

#[test]
fn clear_removes_the_record_and_its_children() {
    let mut recs = Records::default();
    for body in ["state=working", "state=working:id=a", "state=done:id=a/b", "state=blocked:id=ab"] {
        recs.apply(parse_report(body).unwrap());
    }
    recs.apply(Report::Clear { id: Some("a".into()) });
    let ids: Vec<Option<&str>> = recs.list().iter().map(|r| r.id.as_deref()).collect();
    assert_eq!(ids, [None, Some("ab")]);
    recs.apply(Report::Clear { id: None });
    assert!(recs.list().is_empty());
}

#[test]
fn done_and_error_survive_the_shell_prompt_working_and_blocked_dont() {
    let mut recs = Records::default();
    for body in ["state=done:app=brew", "state=working:id=w", "state=blocked:id=b", "state=error:id=e", "state=idle:id=i"] {
        recs.apply(parse_report(body).unwrap());
    }
    assert!(recs.prompt());
    let left: Vec<State> = recs.list().iter().map(|r| r.state).collect();
    assert_eq!(left, [State::Done, State::Error, State::Idle]);
    assert!(!recs.prompt());
    // A full reset removes everything.
    assert!(recs.reset());
    assert!(recs.list().is_empty());
}

#[test]
fn records_past_the_cap_push_out_the_least_recently_updated() {
    let mut recs = Records::default();
    for i in 0..MAX_RECORDS {
        recs.apply(parse_report(&format!("state=working:id=r{i}")).unwrap());
    }
    // r0 is updated, so r1 is now the oldest.
    recs.apply(parse_report("state=done:id=r0").unwrap());
    recs.apply(parse_report("state=working:id=new").unwrap());
    assert_eq!(recs.list().len(), MAX_RECORDS);
    assert!(recs.list().iter().all(|r| r.id.as_deref() != Some("r1")));
    assert!(recs.list().iter().any(|r| r.id.as_deref() == Some("r0")));
}

fn scan_all(scan: &mut Scan, chunks: &[&[u8]]) -> Vec<Seen> {
    let mut out = Vec::new();
    for c in chunks {
        scan.feed(c, |s| out.push(s));
    }
    out
}

#[test]
fn the_scanner_finds_reports_with_either_terminator_across_reads() {
    let mut scan = Scan::default();
    let got = scan_all(
        &mut scan,
        &[b"hi \x1b]7501;state=wor", b"king\x1b", b"\\ more \x1b]7501;state=done\x07", b"\x1b]0;title\x07\x1b]7;file:///x\x1b\\"],
    );
    assert_eq!(got, [Seen::Report("state=working".into()), Seen::Report("state=done".into())]);
}

#[test]
fn the_scanner_sees_prompts_and_full_resets() {
    let mut scan = Scan::default();
    let got = scan_all(&mut scan, &[b"\x1b]133;A\x07$ ", b"\x1b]133;B\x07\x1b]133;A;cl=m\x1b\\", b"\x1bc"]);
    assert_eq!(got, [Seen::Prompt, Seen::Prompt, Seen::Reset]);
}

#[test]
fn the_scanner_drops_an_overlong_or_broken_sequence() {
    let mut scan = Scan::default();
    let long = format!("\x1b]7501;state=done:msg={}\x07", "A".repeat(5000));
    let got = scan_all(&mut scan, &[long.as_bytes(), b"\x1b]7501;state=idle\x18", b"\x1b]7501;state=error\x07"]);
    assert_eq!(got, [Seen::Report("state=error".into())]);
}

/// `report_body` is what `conch status` writes: it parses back as the
/// record it was made from, a sequence the scanner finds, and a record too
/// big for the protocol makes a report the parser discards.
#[test]
fn a_report_body_parses_back_as_its_record() {
    let rec = StatusRecord {
        id: Some("claude/tool".into()),
        state: State::Blocked,
        kind: Some(Kind::Question),
        progress: Some(30),
        app: Some("claude".into()),
        title: Some("Claude · conch".into()),
        msg: Some("Which branch? (main or release)".into()),
    };
    assert_eq!(set(&report_body(&rec)), rec);
    let bare = StatusRecord { id: None, state: State::Done, kind: None, progress: None, app: None, title: None, msg: None };
    assert_eq!(report_body(&bare), "state=done");
    let mut found = Vec::new();
    Scan::default().feed(&sequence(&report_body(&rec)), |s| found.push(s));
    assert_eq!(found, vec![Seen::Report(report_body(&rec))]);
    let huge = StatusRecord { msg: Some("x".repeat(5000)), ..bare };
    assert_eq!(parse_report(&report_body(&huge)), None);
}
