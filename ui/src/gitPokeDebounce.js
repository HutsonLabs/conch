// The tree's fs watcher → git status poke (tree.js). A build (`cargo build`,
// `vite`, `tsc -w`) changes files for as long as it runs, and every change
// used to poke the status service, so git ran about twice a second for the
// whole build. Pokes now collect the changed directories and fire once the
// burst goes quiet for `wait` ms (trailing), or at the latest `maxWait` ms
// after the burst's first change, so a build that never pauses still refreshes
// the status every few seconds. The backend drops a poke whose directories are
// all gitignored (worktrees.rs `all_gitignored`), so build output in
// `target/` or `dist/` costs no git run at all.

/// Above this many directories the poke goes without them (an unfiltered
/// poke): a checkout touching thousands of dirs isn't worth shipping.
export const MAX_POKE_DIRS = 200;

/// `fire(dirs | null)` once per burst of `add(dirs)` calls; `dirs` is the
/// burst's distinct directories, or null when there were more than
/// MAX_POKE_DIRS. `timers` is injectable for tests.
export function gitPokeDebounce(fire, { wait = 500, maxWait = 3000, timers = globalThis } = {}) {
  let pending = new Set();
  let overflow = false;
  let quiet = null;
  let ceiling = null;
  const flush = () => {
    timers.clearTimeout(quiet);
    timers.clearTimeout(ceiling);
    quiet = ceiling = null;
    const dirs = overflow ? null : [...pending];
    pending = new Set();
    overflow = false;
    fire(dirs);
  };
  return {
    add(dirs) {
      for (const d of dirs ?? []) {
        if (pending.size >= MAX_POKE_DIRS) {
          overflow = true;
          break;
        }
        pending.add(d);
      }
      if (!dirs?.length) overflow = true; // no dirs to judge by: a plain poke
      timers.clearTimeout(quiet);
      quiet = timers.setTimeout(flush, wait);
      ceiling ??= timers.setTimeout(flush, maxWait);
    },
    /// Drop whatever is pending (the root changed).
    cancel() {
      timers.clearTimeout(quiet);
      timers.clearTimeout(ceiling);
      quiet = ceiling = null;
      pending = new Set();
      overflow = false;
    },
  };
}
