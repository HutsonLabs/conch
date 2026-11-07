// Program status (OSC 7501, docs/rex/build/program-status.md; #61) per
// shell, for the notch. Any program in a pane, not only an agent with
// hooks, can say it is working, blocked on you, done or failed. The pane's
// holder keeps its records and the backend tells the tab whenever they
// change (`pty://status/<term_id>`, terminals.js wire): from the holder's
// record for a local pane, from the host's `term.status` for an SSH one.
// The records arrive whole, already by the protocol's rules: `working` and
// `blocked` gone at the next prompt, `done` and `error` kept.
//
// Done and error stay until the program says something new or you come back
// to the pane and type in it, which puts them away here (the protocol leaves
// that to the terminal); the holder still has them, so another window or a
// relaunch shows them until it is typed in there too. The notch shows what
// is left beside the agents' cards (notchModel.js programCards); nothing
// here answers or controls the program.

/// termId → { termId, name, host, records, seen }
const panes = new Map();

/// What a record looks like, to know a put-away one from a new report.
const sig = (r) => JSON.stringify([r.id ?? null, r.state, r.app ?? null, r.title ?? null, r.msg ?? null]);

const changed = () => window.dispatchEvent(new CustomEvent("program-status"));

/// The pane's records now; `where` names it: `{ name, host }`.
export function setProgramStatus(termId, where, records) {
  const was = panes.get(termId);
  const list = Array.isArray(records) ? records : [];
  if (!list.length && !was) return;
  if (!list.length) panes.delete(termId);
  else {
    // Only what is still there stays put away.
    const now = new Set(list.map(sig));
    const seen = new Set([...(was?.seen ?? [])].filter((s) => now.has(s)));
    panes.set(termId, { termId, name: where?.name ?? "", host: where?.host ?? "", records: list, seen });
  }
  changed();
}

/// The pane is gone (closed, replaced, its shell exited).
export function dropProgramStatus(termId) {
  if (panes.delete(termId)) changed();
}

/// You typed in the pane: its done and error records are put away.
export function seenProgramStatus(termId) {
  const p = panes.get(termId);
  if (!p) return;
  const before = p.seen.size;
  for (const r of p.records) if (r.state === "done" || r.state === "error") p.seen.add(sig(r));
  if (p.seen.size !== before) changed();
}

/// Every pane with something to show: `{ termId, name, host, records }`,
/// put-away records left out.
export function programStatuses() {
  const out = [];
  for (const p of panes.values()) {
    const records = p.records.filter((r) => !p.seen.has(sig(r)));
    if (records.length) out.push({ termId: p.termId, name: p.name, host: p.host, records });
  }
  return out;
}
