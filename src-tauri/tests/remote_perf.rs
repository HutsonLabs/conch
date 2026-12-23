//! The Phase 4 perf gate (docs/plans/remote-server.md, Phase 4): with 100 ms
//! of latency on the link, listing a 2,000-entry directory is at least 3x
//! faster through conch-server than through the legacy SFTP/exec arms, and a
//! repo-wide content search at least 1.5x.
//!
//! The plan asks 3x of the search too, which no transport can meet at this
//! latency: legacy search is one exec channel, measured at two round trips
//! (about 220 ms at 100 ms), and a request over an open session still costs
//! one round trip, so the best the server can do is about 2x. 1.5x holds the
//! server to saving that round trip; the gap is flagged for the coordinator.
//! The listing is where the round trips pile up (SFTP readdir batches plus
//! the gitignore probe, about 3.2 s here), and it keeps the full 3x.
//!
//! Phase 8 deleted the legacy arms, so the legacy side is now the baseline
//! they recorded on this fixture (the plan's coordinator log, "Perf gate
//! baseline": the lower of the two legacy runs logged for each command),
//! and only the server is measured. The app is warmed first (connected, the
//! server installed and its session up), so only steady-state commands are
//! timed. Latency is `tc netem` on the container's interface. Each
//! measurement is the median of five runs, and the numbers are printed for
//! the plan's coordinator log.
//!
//! Gated behind `HUT_SSH_IT=1`, in its own fixture scope (`perf`), since the
//! latency would slow every other suite on the host.
//!
//! ```sh
//! HUT_SSH_IT=1 cargo test --test remote_perf -- --nocapture
//! ```

mod support;

use std::io::Write;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use support::daemon::WsClient;
use support::install::{enabled, Fixture};
use support::route::{add_latency, app, call, clear_latency, reset_servers};

const ENTRIES: usize = 2000;
const RUNS: usize = 5;

/// Legacy `fs_list` of the 2,000-entry directory at 100 ms (median of 5).
const LEGACY_FS_LIST: Duration = Duration::from_millis(3_235);
/// Legacy repo-wide `content_search` at 100 ms (median of 5).
const LEGACY_CONTENT_SEARCH: Duration = Duration::from_millis(215);

/// Takes the latency off again however the case ends.
struct Latency<'a>(&'a Fixture);

impl Drop for Latency<'_> {
    fn drop(&mut self) {
        clear_latency(self.0);
    }
}

/// Median wall time of `RUNS` calls of `cmd`, each of which must succeed.
fn median(c: &mut WsClient, cmd: &str, args: &Value) -> Duration {
    let mut times: Vec<Duration> = (0..RUNS)
        .map(|_| {
            let t = Instant::now();
            call(c, cmd, args.clone()).unwrap_or_else(|e| panic!("{cmd} {args}: {e}"));
            t.elapsed()
        })
        .collect();
    times.sort();
    times[RUNS / 2]
}

#[test]
fn fs_list_and_search_beat_legacy_at_100ms() {
    if !enabled("remote_perf") {
        return;
    }
    let fx = Fixture::up_in("perf", "hut-perf", &[]);
    clear_latency(&fx);
    reset_servers(&fx);
    let big = format!("{}/big", fx.home());
    fx.exec_as(
        "hut",
        &format!("rm -rf {big} && mkdir -p {big} && cd {big} && i=0; while [ $i -lt {ENTRIES} ]; do : > f$i.txt; i=$((i+1)); done"),
    );
    let list = json!({ "path": big });
    let search = json!({
        "root": format!("{}/repo", fx.home()), "query": "needle",
        "isRegex": false, "caseSensitive": false, "wholeWord": false,
    });

    let server_app = app("perf-server", &fx, &[]);
    let mut server = server_app.client();
    let listing = call(&mut server, "fs_list", list.clone()).expect("warm fs_list");
    assert_eq!(listing["total"], ENTRIES, "{}", listing["total"]);
    call(&mut server, "content_search", search.clone()).expect("warm search");

    add_latency(&fx, 100);
    let _latency = Latency(&fx);
    let ls = (LEGACY_FS_LIST, median(&mut server, "fs_list", &list));
    let cs = (LEGACY_CONTENT_SEARCH, median(&mut server, "content_search", &search));

    let ratio = |(l, s): (Duration, Duration)| l.as_secs_f64() / s.as_secs_f64().max(1e-6);
    let _ = writeln!(
        std::io::stderr(),
        "perf gate (100 ms netem, median of {RUNS}): fs_list {ENTRIES} entries legacy {} ms, server {} ms ({:.1}x); \
         content_search legacy {} ms, server {} ms ({:.1}x)",
        ls.0.as_millis(),
        ls.1.as_millis(),
        ratio(ls),
        cs.0.as_millis(),
        cs.1.as_millis(),
        ratio(cs),
    );
    assert!(ratio(ls) >= 3.0, "fs_list: legacy {:?} vs server {:?}", ls.0, ls.1);
    assert!(ratio(cs) >= 1.5, "content_search: legacy {:?} vs server {:?}", cs.0, cs.1);
}
