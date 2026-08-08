// Single-flight + freshness for a poll-style refresh (tree.js's git status).
//
// The refresh is called from a timer, an fs-watcher flush and every
// post-action invalidation, and those overlap freely. Two problems fall out:
// a slow early response can land *after* — and overwrite — a newer one, then
// latch its own fingerprint and freeze the view; and overlapping calls each
// pay the full subprocess cost for the same answer.
//
// makeSingleFlight collapses the overlap: callers arriving while a run is in
// flight share its promise, and their request isn't dropped — the run
// re-executes until no newer request has arrived, so the shared promise never
// resolves against data older than the request that awaited it. `run`
// receives a `stale()` probe that turns true the moment a newer request
// supersedes this pass; the pass must not paint (or latch fingerprints) once
// it does.
export function makeSingleFlight(run) {
  let seq = 0; // bumped by every request; a pass older than it is stale
  let inflight = null;
  return () => {
    seq++;
    if (inflight) return inflight;
    inflight = (async () => {
      for (;;) {
        const token = seq;
        await run(() => token !== seq);
        if (token === seq) return;
      }
    })().finally(() => {
      inflight = null;
    });
    return inflight;
  };
}
