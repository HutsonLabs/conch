// Housekeeping surfaces (E11): the marks a run's footprint leaves on the card
// — the worktree glyph in the path slot and the yellow uncommitted chip that
// OUTLIVES the run — plus, in later issues, the broom drawer over every
// leftover worktree and branch.
//
// Standalone like sessionTree.js: everything renders from plain data (the
// Rust housekeep_footprint / housekeep_scan results), the pure helpers carry
// the logic the tests pin, and nothing here imports modules the dashboard
// epic owns.

/// Chip tooltip, exact copy (mockup 09-housekeeping.html): why the chip is
/// yellow, why it never disappears on its own.
export const DIRTY_TIP =
  "finished with uncommitted changes — never auto-cleaned; review or commit";

/// The chip's text — `+102 -38 uncommitted` — or null when there is nothing
/// uncommitted (no chip; the marks stay quiet on a clean run).
export function dirtyChipText(fp) {
  if (!isUncommitted(fp)) return null;
  return `+${fp.added ?? 0} -${fp.deleted ?? 0} uncommitted`;
}

/// The `uncommitted` filter-chip predicate: a worktree that still exists and
/// still holds changes. True after the run ends — that is the point.
export function isUncommitted(fp) {
  return !!(fp && fp.worktree && fp.exists && fp.dirty);
}

/// Worktree glyph tooltip: `worktree .claude/worktrees/<name>`.
export function worktreeTip(name) {
  return `worktree .claude/worktrees/${name}`;
}

// --- #59: the broom drawer ---------------------------------------------------
// Every leftover worktree and branch across repos and hosts (the Rust
// housekeep_scan rows), grouped and triaged. The policy in one sentence:
// safe = clean AND fully merged, pre-checked for one-click removal; clean but
// unmerged = keep or make a PR; dirty = never pre-checked, review first.

/// Shorten a home-rooted path for group labels ("/Users/x/code/y" → "~/code/y").
export function tildify(p) {
  return p ? p.replace(/^\/(?:Users|home)\/[^/]+/, "~") : "";
}

/// Stable row identity across re-renders and over the remove round-trip.
export function rowKey(row) {
  return `${row.host ?? "local"}\0${row.repo}\0${row.kind}\0${row.path ?? row.branch ?? ""}`;
}

/// Pre-check rule: safe rows start checked, dirty rows NEVER do — belt and
/// braces on top of safe already excluding dirty, so a triage bug upstream
/// still cannot pre-check an uncommitted tree.
export function preChecked(row) {
  return !!row.safe && !row.dirty;
}

/// Group rows by host+repo: local repos first (path order), then remote hosts
/// (host order, repos within). Shape: { host, repo, rows }.
export function groupLeftovers(rows) {
  const groups = new Map();
  for (const r of rows ?? []) {
    const key = `${r.host ?? ""}\0${r.repo}`;
    if (!groups.has(key)) groups.set(key, { host: r.host ?? null, repo: r.repo, rows: [] });
    groups.get(key).rows.push(r);
  }
  return [...groups.values()].sort((a, b) => {
    if (!a.host !== !b.host) return a.host ? 1 : -1; // locals first
    const h = (a.host ?? "").localeCompare(b.host ?? "");
    return h !== 0 ? h : a.repo.localeCompare(b.repo);
  });
}

/// The row's target column: `name · branch` for a worktree, the branch for a
/// stranded branch.
export function rowWhat(row) {
  if (row.kind === "wt") {
    return row.branch ? `${row.name} · ${row.branch}` : row.name;
  }
  return row.branch ?? "";
}

/// The quiet meta string — `clean · merged · 6d`, `merged · 12d`,
/// `clean · ahead 2` — or null for dirty rows (they wear the chip instead).
export function metaString(row) {
  if (row.dirty) return null;
  const parts = [];
  if (row.kind === "wt") parts.push("clean");
  if (row.merged) {
    parts.push("merged", `${row.ageDays ?? 0}d`);
  } else if ((row.ahead ?? 0) > 0) {
    parts.push(`ahead ${row.ahead}`);
  } else {
    parts.push(`${row.ageDays ?? 0}d`);
  }
  return parts.join(" · ");
}

/// The drawer chip for a dirty row (`+183 -42` — no word; the card chip owns
/// the long form).
export function drawerDirtyText(row) {
  return `+${row.added ?? 0} -${row.deleted ?? 0}`;
}

/// The row's action link: dirty → review, clean-but-unmerged → make a PR,
/// safe → none (the checkbox is the action).
export function rowLink(row) {
  if (row.dirty) return { act: "review", label: "review →" };
  if (!row.merged && (row.ahead ?? 0) > 0) return { act: "pr", label: "make PR →" };
  return null;
}

// --- #60: remove-safe --------------------------------------------------------

/// Footer line one, exact copy: what "safe" means and what removal runs.
/// (The renderer styles `safe` and the command; this is the flat text.)
export const SAFE_FOOTER_TEXT =
  "safe = clean and fully merged — removed with git worktree remove + branch delete";

/// The primary button's label: `remove 3 safe`, counting the CHECKED rows.
export function removeButtonLabel(n) {
  return `remove ${n} safe`;
}

// --- #61: the auto-clean policy line -----------------------------------------

/// Footer line two, reflecting the LIVE settings state (ui/src/settings.js
/// `hkAutoClean` / `hkAutoCleanDays` — shipped off / 7):
/// `auto-clean safe leftovers after 7 days: off · dirty ones ring the bell
/// instead — change in settings`.
export function autoCleanFooterText(policy) {
  const days = policy?.days ?? 7;
  const state = policy?.enabled ? "on" : "off";
  return (
    `auto-clean safe leftovers after ${days} days: ${state} · ` +
    "dirty ones ring the bell instead — change in settings"
  );
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/// Drawer head counts: `5 leftovers · 3 repos · 2 hosts` (local counts as one
/// host — the drawer spans machines, and "hosts" answers "how many places").
export function headCounts(rows) {
  const repos = new Set((rows ?? []).map((r) => `${r.host ?? ""}\0${r.repo}`));
  const hosts = new Set((rows ?? []).map((r) => r.host ?? ""));
  return `${plural(rows?.length ?? 0, "leftover")} · ${plural(repos.size, "repo")} · ${plural(hosts.size, "host")}`;
}

export const dirtyCount = (rows) => (rows ?? []).filter((r) => r.dirty).length;

/// What an empty sweep says. "No rows" is the common, healthy answer — a
/// blank drawer reads as broken, so it states what was swept and what counts
/// as a leftover. `repos`/`hosts` describe the sweep, not the findings.
///
/// The third case is the one worth the branch: every repo in the sweep threw.
/// No rows then means "we could not look", which is the opposite of tidy, and
/// saying "no leftover worktrees" over a sweep that never ran is the blank-box
/// lie this empty state exists to prevent. The error rows beneath say which
/// repo and why; this line only has to stop the reader trusting the silence.
export function emptyText(scan = {}) {
  const n = scan.repos ?? 0;
  const failed = scan.errors?.length ?? 0;
  if (n && failed >= n) {
    return `could not sweep ${plural(n, "repo")} on ${plural(scan.hosts ?? 1, "host")}`
      + " · this is not a clean bill of health";
  }
  const where = n
    ? `swept ${plural(n, "repo")} on ${plural(scan.hosts ?? 1, "host")}`
    : "nothing to sweep — no agent is running in a repo right now";
  return `${where} · no leftover worktrees or agent branches`;
}

/// The second line of the empty state: the scan's own definition, so "it
/// never finds anything" is answerable without reading the Rust.
export const EMPTY_SCOPE =
  "a leftover is a worktree under .claude/worktrees/ or a hut/ or claude/ " +
  "branch no worktree holds";

/// Broom-button tooltip: `Housekeeping — 5 leftovers, 1 with uncommitted
/// changes` (the dirty clause only when it applies).
export function broomTip(rows) {
  const n = rows?.length ?? 0;
  if (!n) return "Housekeeping — no leftovers";
  const d = dirtyCount(rows);
  const tail = d ? `, ${d} with uncommitted changes` : "";
  return `Housekeeping — ${plural(n, "leftover")}${tail}`;
}

// --- DOM skin ---------------------------------------------------------------

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// The Codicon-style git-branch-through mark the mockup's path slot wears.
const WT_SVG =
  '<svg viewBox="-1 -1 12 12" fill="currentColor"><path d="M8.854 7.146a.5.5 ' +
  "0 0 0-.707.707l.146.146H5.75a.75.75 0 0 1-.75-.75v-3.5a.75.75 0 0 1 " +
  ".75-.75h2.543l-.146.146a.5.5 0 0 0 .708.707l1-1a.5.5 0 0 0 0-.707l-1-1a.5" +
  ".5 0 0 0-.707.707l.146.146H5.751c-.965 0-1.75.785-1.75 1.75v1.25H.5a.5.5 " +
  "0 0 0 0 1H4v1.25c0 .965.785 1.75 1.75 1.75h2.543l-.146.146a.5.5 0 0 0 " +
  '.708.707l1-1a.5.5 0 0 0 0-.707l-1-1z" stroke="currentColor" stroke-width="0.5"/></svg>';

/// The path-slot glyph: this branch is a worktree branch, not the repo's
/// HEAD. Null when the agent isn't in a worktree.
export function renderWorktreeGlyph(fp) {
  if (!fp?.worktree) return null;
  const span = el("span", "wtg tip tb");
  span.dataset.tip = worktreeTip(fp.worktree.name);
  span.innerHTML = WT_SVG; // static markup, no interpolation
  return span;
}

/// The yellow attention chip. Null when there is nothing uncommitted; the
/// caller re-renders from a fresh footprint whenever the run's state moves
/// (the footprint itself is a read of the leftover tree, so a finished run
/// keeps its chip until someone commits or cleans).
export function renderDirtyChip(fp) {
  const text = dirtyChipText(fp);
  if (!text) return null;
  const span = el("span", "dirty tip tb", text);
  span.dataset.tip = DIRTY_TIP;
  return span;
}

// --- drawer DOM --------------------------------------------------------------

function drawerRow(row, checked, onToggle, opts) {
  const line = el("div", "hk-row");
  const cb = el("span", "cb");
  const paint = () => {
    const on = checked.has(rowKey(row));
    cb.className = on ? "cb on" : "cb";
    cb.textContent = on ? "✓" : "";
  };
  paint();
  cb.addEventListener("click", () => {
    const key = rowKey(row);
    if (checked.has(key)) checked.delete(key);
    else checked.add(key);
    paint();
    onToggle?.();
  });
  line.appendChild(cb);
  line.appendChild(el("span", "k", row.kind));
  line.appendChild(el("span", "what", rowWhat(row)));
  const meta = metaString(row);
  if (meta != null) {
    line.appendChild(el("span", "meta", meta));
  } else {
    line.appendChild(el("span", "dirty", drawerDirtyText(row)));
  }
  const link = rowLink(row);
  if (link) {
    const go = el("span", "go", link.label);
    go.addEventListener("click", () => {
      if (link.act === "review") opts?.onReview?.(row);
      else opts?.onMakePr?.(row);
    });
    line.appendChild(go);
  }
  return line;
}

/// Build the housekeeping drawer (`.hk`) from scan rows. Returns
/// { el, checked, checkedRows } — `checked` is the live Set of row keys
/// (safe rows pre-checked, dirty rows never), `checkedRows()` resolves it
/// back to rows. opts: { scan, errors, onClose, onToggle, onReview, onMakePr,
/// onRemove } — `scan` ({ repos, hosts }) and `errors` describe the sweep
/// that produced `rows`, so a zero-row drawer can say where it looked and
/// which repos it couldn't read;
/// `onRemove(rows)` receives the checked rows when the footer's primary
/// button fires — the host invokes housekeep_remove, then re-scans and
/// re-renders (results are per-row, so a stubborn leftover surfaces on its
/// own row, not as a dead batch).
export function renderDrawer(rows, opts = {}) {
  const checked = new Set((rows ?? []).filter(preChecked).map(rowKey));
  const root = el("div", "hk");

  const head = el("div", "hk-head");
  head.appendChild(el("span", "t", "housekeeping"));
  head.appendChild(el("span", "s", headCounts(rows)));
  const x = el("span", "x", "esc ✕");
  x.addEventListener("click", () => opts.onClose?.());
  head.appendChild(x);
  root.appendChild(head);

  // The remove button rides the checked set, so every toggle repaints it.
  const removeBtn = el("button", "hk-clean");
  const paintRemove = () => {
    removeBtn.textContent = removeButtonLabel(checked.size);
    removeBtn.disabled = checked.size === 0;
  };
  const onToggle = () => {
    paintRemove();
    opts.onToggle?.();
  };

  const body = el("div", "hk-body");
  // A sweep that found nothing must SAY it found nothing, and say where it
  // looked: an empty box is indistinguishable from a broken one.
  if (!(rows ?? []).length) {
    const empty = el("div", "hk-empty");
    empty.appendChild(el("div", "t", emptyText(opts.scan)));
    empty.appendChild(el("div", "s", EMPTY_SCOPE));
    body.appendChild(empty);
  }
  // Repos the sweep couldn't read at all — otherwise a host that fails every
  // git call looks exactly like a tidy one.
  for (const e of opts.errors ?? []) {
    const line = el("div", "hk-err");
    line.appendChild(el("span", "k", "error"));
    // A whole-sweep failure has no one repo to name; "the sweep" is still a
    // subject, and an empty span is not.
    const what = `${e.host ? `${e.host} ` : ""}${tildify(e.repo ?? "")}`.trim();
    line.appendChild(el("span", "what", what || "the sweep"));
    line.appendChild(el("span", "meta", e.error ?? "sweep failed"));
    body.appendChild(line);
  }
  for (const g of groupLeftovers(rows)) {
    const sect = el("div", "hk-sect");
    if (g.host) {
      sect.appendChild(el("span", "host-chip", "remote"));
      sect.appendChild(document.createTextNode(` ${g.host} ${tildify(g.repo)}`));
    } else {
      sect.textContent = tildify(g.repo);
    }
    body.appendChild(sect);
    for (const r of g.rows) body.appendChild(drawerRow(r, checked, onToggle, opts));
  }
  root.appendChild(body);

  const checkedRows = () => (rows ?? []).filter((r) => checked.has(rowKey(r)));

  const foot = el("div", "hk-foot");
  const line1 = el("div", "row");
  const legend = el("span");
  legend.appendChild(el("b", null, "safe"));
  legend.appendChild(document.createTextNode(" = clean and fully merged — removed with "));
  legend.appendChild(el("span", "chip", "git worktree remove"));
  legend.appendChild(document.createTextNode(" + branch delete"));
  line1.appendChild(legend);
  paintRemove();
  removeBtn.addEventListener("click", () => {
    if (checked.size) opts.onRemove?.(checkedRows());
  });
  line1.appendChild(removeBtn);
  foot.appendChild(line1);

  // Line two mirrors the live policy (opts.autoClean = { enabled, days },
  // read from settings by the host). Rendered even when off — OFF is the
  // shipped default, and saying so is the point.
  const line2 = el("div", "row");
  line2.appendChild(el("span", null, autoCleanFooterText(opts.autoClean)));
  foot.appendChild(line2);
  root.appendChild(foot);

  return { el: root, checked, checkedRows };
}
