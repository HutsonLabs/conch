// Which background Claude session a pane shows: one that `claude agents` or
// `claude attach` has open. Such a session runs under Claude Code's own
// daemon, in no pane, and nothing outside it says where it is on screen. So
// its mods write its job's id at the start of its status line, a dim
// `conch:d7fe4c93` (claude-mods/shared/sidebar.ts), and this reads it off the
// pane's screen. (Text, not a link: Claude Code drops links from a session
// whose environment names no terminal, as its daemon's doesn't.)
//
// - The id on the lowest row that starts with one is the session shown, and
//   stays so while a dialog hides the status line.
// - The title `claude agents` is the list: no session, and none again until
//   the old id has left the screen or another shows. (Or it is still there
//   well after: then the title was no list coming up.)
// - A shell prompt (OSC 133 `A`) or a terminal reset (RIS, a respawn): neither.
//
// A replay on reconnect goes through the same parser, so it ends where the
// screen does. Any program can print an id: it only picks whose cards the
// person looks at, and the host serves just links of the person's own
// sessions (hut_proto::mods job_pane).

const BEACON = /^\s*conch:([0-9a-f]{8})(?=\s|$)/;
const LIST_TITLE = "claude agents";
/// How long after output the screen is read, and how long the list outlives
/// a title of something else (an agent opening, or `claude agents` quitting).
const SETTLE_MS = 150;
const LIST_MS = 1500;

/// The id on the lowest of `rows` (top to bottom) that starts with one.
export function beaconIn(rows) {
  for (let i = rows.length - 1; i >= 0; i--) {
    const m = BEACON.exec(rows[i]);
    if (m) return m[1];
  }
  return null;
}

/// The rows of xterm `term`'s screen, as text.
export function screenRows(term) {
  const buf = term.buffer.active;
  const rows = [];
  for (let y = 0; y < term.rows; y++) rows.push(buf.getLine(buf.baseY + y)?.translateToString(true) ?? "");
  return rows;
}

/// One pane's watch. `rows()` is its screen now; `onChange({ job, list })`
/// hears of each change: the job shown, or whether it is the list.
export function createJobWatch({ rows, onChange, later = setTimeout, cancel = clearTimeout }) {
  let job = null;
  let list = false;
  let spent = null; // left, and maybe still on the screen
  let look = null;
  let ends = null;
  let trust = null; // when what is still on the screen counts again
  const set = (j, l) => {
    cancel(ends);
    ends = null;
    if (j === job && l === list) return;
    job = j;
    list = l;
    onChange({ job, list });
  };
  const scan = () => {
    cancel(look);
    look = null;
    const id = beaconIn(rows());
    if (id !== spent) spent = null;
    if (id && id !== spent) set(id, false);
  };
  const leave = (toList) => {
    spent = beaconIn(rows()) ?? job;
    cancel(trust);
    // After a prompt it may just be left in the scrollback: never.
    trust = toList ? later(() => { trust = null; spent = null; scan(); }, LIST_MS) : null;
    set(null, toList);
  };
  return {
    get view() {
      return { job, list };
    },
    /// Output landed on the screen.
    wrote() {
      look ??= later(scan, SETTLE_MS);
    },
    title(raw) {
      if (raw.trim() === LIST_TITLE) {
        cancel(ends);
        ends = null;
        return leave(true);
      }
      if (list) ends ??= later(() => { ends = null; set(null, false); }, LIST_MS);
    },
    /// The shell is at a prompt.
    prompt() {
      if (job || list) leave(false);
    },
    /// The screen was reset.
    reset() {
      cancel(trust);
      spent = null;
      set(null, false);
    },
    end() {
      cancel(look);
      cancel(ends);
      cancel(trust);
    },
  };
}

const RETRIES = 5;

/// Keep the backend's word on terminal `termId` at `current()`, the job it
/// shows: `tell()` says it, again each second while the terminal has no pane
/// to hear mods in yet.
export function createJobTeller({ termId, current, invoke, later = setTimeout }) {
  let turn = 0;
  const tell = (left = RETRIES) => {
    const mine = ++turn;
    const again = () => { if (mine === turn && left > 0) later(() => mine === turn && tell(left - 1), 1000); };
    Promise.resolve(invoke("claude_mods_viewing", { termId, job: current() })).then((ok) => { if (!ok && current()) again(); }, again);
  };
  return tell;
}
