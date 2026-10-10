// "Open folder on a server": the remote counterpart of the OS folder picker
// (owner request 2026-09-26, Zed's remote project picker). The server is
// already known — it was logged into once, through the connect dialog — so
// nothing here asks for a host: the picker opens on the server's home and
// offers, before anything is typed, the projects already open there and the
// git repositories it found (home's folders, and one level into the usual
// checkout roots like ~/code; servers.js discoveryPlan). Typing completes
// paths live against the server's own listing.
//
// Resolves to the chosen folder's absolute path on the server, or null.
import { invoke } from "./tauri.js";
import { div, el, mkBtn } from "./dom.js";
import { asDialog } from "./a11y.js";
import { isMobile } from "./platform.js";
import { remoteStatus, hostName } from "./remoteUi.js";
import { connLabel, connKey } from "./anchors.js";
import { serverMark, paintMark } from "./serverUi.js";
import {
  DISCOVERY_CAP,
  discoveryPlan,
  matchDirs,
  splitTyped,
  tildePath,
} from "./servers.js";

// Discovery runs once per server per launch: key -> { home, repos, done, subs }.
const discovered = new Map();

const FOLDER_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" viewBox="0 0 24 24" aria-hidden="true">' +
  '<path fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" ' +
  'd="M5 4h4l3 3h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2" /></svg>';

const listDir = (conn, path) =>
  invoke("fs_list", { path, conn, includeIgnored: true })
    .then((r) => r?.entries ?? [])
    .catch(() => []);

/// Find the git repositories on `conn` (see the header), a few folders at a
/// time; each one found is pushed to the entry's subscribers as it lands.
function discover(conn, home) {
  const key = connKey(conn);
  if (discovered.has(key)) return discovered.get(key);
  const entry = { home, repos: [], done: false, subs: new Set() };
  discovered.set(key, entry);
  (async () => {
    const plan = discoveryPlan(home, await listDir(conn, home));
    const nested = await Promise.all(
      plan.roots.map(async (root) =>
        (await listDir(conn, root)).filter((e) => e.isDir && !e.name.startsWith(".")).map((e) => `${root}/${e.name}`)),
    );
    const queue = [...nested.flat(), ...plan.direct].slice(0, DISCOVERY_CAP);
    const lane = async () => {
      for (let path; (path = queue.shift()); ) {
        const st = await invoke("git_status", { path, conn }).catch(() => null);
        if (!st?.branch) continue;
        entry.repos.push({ path, branch: st.branch });
        for (const fn of entry.subs) fn();
      }
    };
    await Promise.all(Array.from({ length: 4 }, lane));
    entry.done = true;
    for (const fn of entry.subs) fn();
  })().catch(() => {
    entry.done = true;
  });
  return entry;
}

/// Open the picker on `conn`. `home` is the server's home when the caller
/// already has it (the connect dialog just resolved it); `open` is the paths
/// of projects already open on the server.
export function openServerPicker(conn, { home = null, open = [], onConnection = null } = {}) {
  return new Promise((resolve) => new ServerPicker(conn, home, open, onConnection, resolve).mount());
}

class ServerPicker {
  constructor(conn, home, open, onConnection, done) {
    Object.assign(this, { conn, home, open, onConnection, done });
    this.rows = []; // { path, name, tag, tagClass } in display order
    this.sel = 0;
    this.listed = { dir: null, entries: [] };
  }

  mount() {
    this.overlay = div("modal-overlay");
    this.panel = div("modal server-picker");
    this.overlay.appendChild(this.panel);

    const head = div("sp-head");
    // The phone has no Escape and the sheet leaves only a sliver of scrim to
    // tap, so it gets the Cancel every other mobile sheet leads with.
    if (isMobile) head.appendChild(mkBtn("Cancel", "m-btn sm sp-cancel", () => this.close(null)));
    this.mark = serverMark();
    head.appendChild(this.mark);
    head.appendChild(el("span", "sp-host", hostName(this.conn)));
    head.appendChild(el("span", "sp-user", connLabel(this.conn)));
    this.stateEl = el("span", "sp-state");
    head.appendChild(this.stateEl);
    this.panel.appendChild(head);

    this.input = el("input", "sp-input");
    this.input.type = "text";
    this.input.spellcheck = false;
    this.input.autocapitalize = "off";
    this.input.setAttribute("aria-label", `Folder on ${hostName(this.conn)}`);
    this.input.value = "~/";
    this.panel.appendChild(this.input);

    this.note = div("sp-note");
    this.panel.appendChild(this.note);
    this.list = div("sp-list");
    this.list.setAttribute("role", "listbox");
    this.panel.appendChild(this.list);

    const foot = div("sp-foot");
    for (const [k, what] of [["↵", "open"], ["⇥", "complete"], ["⌘↵", "open typed path"]]) {
      const hint = el("span");
      hint.appendChild(el("kbd", null, k));
      hint.appendChild(document.createTextNode(` ${what}`));
      foot.appendChild(hint);
    }
    this.panel.appendChild(foot);

    this.input.addEventListener("input", () => this.refresh());
    this.onKey = (e) => this.key(e);
    this.panel.addEventListener("keydown", this.onKey);
    this.overlay.addEventListener("mousedown", (e) => {
      if (e.target === this.overlay) this.close(null);
    });
    this.unsubscribe = remoteStatus.subscribe((k) => {
      if (k === connKey(this.conn)) this.paintState();
    });
    document.body.appendChild(this.overlay);
    this.releaseDialog = asDialog(this.overlay, this.panel, { label: `Open folder on ${hostName(this.conn)}` });
    this.paintState();
    this.input.focus();
    this.start();
  }

  paintState() {
    const s = paintMark(this.mark, this.conn);
    this.stateEl.textContent = s.label;
    this.stateEl.dataset.tone = s.tone;
    this.stateEl.title = s.tooltip;
  }

  // The first command on a server is what connects it, so the home lookup
  // doubles as the connect; a failure is shown with the way to fix it.
  async start() {
    if (!this.home) {
      this.showNote("Connecting…");
      try {
        this.home = await invoke("ssh_realpath", { conn: this.conn, path: "~" });
      } catch (e) {
        return this.showNote(`Can't reach ${hostName(this.conn)}: ${e}`, true);
      }
    }
    if (this.closed) return;
    this.showNote("");
    this.disc = discover(this.conn, this.home);
    this.onFound = () => this.render();
    this.disc.subs.add(this.onFound);
    this.refresh();
  }

  showNote(text, failed = false) {
    this.note.replaceChildren();
    this.note.hidden = !text;
    if (!text) return;
    this.note.appendChild(el("span", failed ? "sp-err" : null, text));
    if (failed && this.onConnection) {
      this.note.appendChild(mkBtn("Connection…", "modal-btn", () => {
        this.close(null);
        this.onConnection(this.conn);
      }));
    }
  }

  /// Re-list for what's typed: a new directory is fetched, the same one is
  /// only re-filtered.
  async refresh() {
    if (!this.home) return;
    const { dir } = splitTyped(this.input.value, this.home);
    if (this.listed.dir !== dir) {
      this.listed = { dir, entries: [] };
      const entries = await listDir(this.conn, dir);
      if (this.listed.dir !== dir || this.closed) return; // typed on meanwhile
      this.listed.entries = entries;
    }
    this.sel = 0;
    this.render();
  }

  /// At home with nothing typed, what's already open and what discovery
  /// found lead; the folders in the typed directory follow (or stand alone
  /// once a name is being typed).
  render() {
    if (!this.home || this.closed) return;
    const { dir, prefix } = splitTyped(this.input.value, this.home);
    const atHome = !prefix && dir === this.home.replace(/\/+$/, "");
    const sections = [];
    if (atHome) {
      const openRows = this.open.map((path) => this.row(path, "open", "tag-open"));
      if (openRows.length) sections.push(["Open on this server", openRows]);
      const repos = (this.disc?.repos ?? [])
        .filter((r) => !this.open.includes(r.path))
        .sort((a, b) => a.path.localeCompare(b.path))
        .map((r) => this.row(r.path, r.branch, "tag-git"));
      const label = this.disc?.done ? "Projects found" : "Finding projects…";
      if (repos.length || !this.disc?.done) sections.push([label, repos]);
    }
    const base = dir === "/" ? "" : dir;
    const here = matchDirs(this.listed.entries, prefix).map((n) => this.row(`${base}/${n}`, "", ""));
    sections.push([`In ${tildePath(dir, this.home)}`, here]);

    this.rows = sections.flatMap(([, rows]) => rows);
    this.sel = Math.min(this.sel, Math.max(0, this.rows.length - 1));
    this.list.replaceChildren();
    let i = 0;
    for (const [title, rows] of sections) {
      this.list.appendChild(div("sp-sect", title));
      for (const r of rows) this.list.appendChild(this.rowEl(r, i++));
    }
    if (!this.rows.length) this.list.appendChild(div("sp-empty", "No folders match — ⌘↵ opens the typed path"));
  }

  row(path, tag, tagClass) {
    return { path, name: path.split("/").pop() || path, tag, tagClass };
  }

  rowEl(r, i) {
    const row = div("sp-row" + (i === this.sel ? " sel" : ""));
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", String(i === this.sel));
    const icon = el("span", "sp-icon");
    icon.innerHTML = FOLDER_SVG;
    row.append(icon, el("span", "sp-name", r.name), el("span", "sp-path", tildePath(r.path, this.home)));
    if (r.tag) row.appendChild(el("span", `sp-tag ${r.tagClass}`, r.tag));
    row.addEventListener("mousemove", () => {
      if (this.sel === i) return;
      this.sel = i;
      for (const [j, n] of [...this.list.querySelectorAll(".sp-row")].entries()) {
        n.classList.toggle("sel", j === i);
        n.setAttribute("aria-selected", String(j === i));
      }
    });
    row.addEventListener("click", () => this.choose(r.path));
    return row;
  }

  key(e) {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      return this.close(null);
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!this.rows.length) return;
      const n = this.rows.length;
      this.sel = (this.sel + (e.key === "ArrowDown" ? 1 : n - 1)) % n;
      this.render();
      this.list.querySelector(".sp-row.sel")?.scrollIntoView({ block: "nearest" });
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      const r = this.rows[this.sel];
      if (!r) return;
      this.input.value = tildePath(r.path, this.home) + "/";
      this.refresh();
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      const r = this.rows[this.sel];
      if (e.metaKey || e.ctrlKey || !r) this.choose(this.input.value.trim() || "~");
      else this.choose(r.path);
    }
  }

  // Resolved on the server before it's handed back: a typed `~`, a relative
  // path or a typo becomes an absolute path that exists, or an error here
  // while the picker is still open to fix it.
  async choose(path) {
    if (this.busy) return;
    this.busy = true;
    this.showNote("Opening…");
    try {
      const real = await invoke("ssh_realpath", { conn: this.conn, path });
      this.close(real);
    } catch (e) {
      this.busy = false;
      this.showNote(`Can't open ${path}: ${e}`, true);
    }
  }

  close(value) {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe?.();
    if (this.onFound) this.disc?.subs.delete(this.onFound);
    this.releaseDialog?.();
    this.overlay.remove();
    this.done(value);
  }
}
