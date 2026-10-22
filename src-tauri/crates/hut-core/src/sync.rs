// Locks that outlive a panic (#13).
//
// hut-server runs each request on a thread of its own and catches a
// handler's panic, so one bad request fails alone. But the services behind
// the handlers (the watch registry, the language servers, the git status
// pollers, the terminals, the installs) are shared by every request for the
// daemon's whole life, and a panic while one of their mutexes was held
// poisons it: with `.lock().unwrap()` every later request touching it then
// panics too, and the workspace is dead until the daemon is replaced. A
// panic can come from code these locks call out to, too (an `EventSink`
// runs under `git_watch`'s registry lock).
//
// Every one of those locks guards bookkeeping a panic can't leave worse
// than slightly stale: maps of watchers, servers, terminals and pending
// replies, whose std operations are themselves panic-safe, and cached
// values that are recomputed. So poisoning is ignored and the guard taken
// as it stands; whatever the panicking request was doing is lost with it,
// and the next request carries on.

use std::sync::{LockResult, Mutex, MutexGuard, PoisonError};

/// `lock()`, poisoned or not.
pub(crate) trait LockExt<T: ?Sized> {
    fn lock_unpoisoned(&self) -> MutexGuard<'_, T>;
}

impl<T: ?Sized> LockExt<T> for Mutex<T> {
    fn lock_unpoisoned(&self) -> MutexGuard<'_, T> {
        self.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// A condvar wait's guard (or guard and timeout), poisoned or not.
pub(crate) fn unpoisoned<G>(result: LockResult<G>) -> G {
    result.unwrap_or_else(PoisonError::into_inner)
}
