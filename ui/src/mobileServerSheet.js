// The iPhone's Add server sheet (design/iphone/add-server.html A–D): add a
// server, edit one, or check why one won't connect, in one large-detent sheet
// (mobileSheet.js, F6). The fields read through hostForm.js; the connect is
// the desktop dialog's probe loop (sshModal.js) — probe, one named cause, one
// fix, probe again — so trust on first use, a changed host key refused, and
// the password used once to install this device's key all behave exactly as
// they do on the Mac. The words and the four stages are addServerModel.js's.
//
//   A  the form; one full-width Connect at the bottom, off until it's valid
//   B  connecting, in four stages ("Step 2 of 4"); Cancel the only control
//   C  one named failure with its one fix (the host key changed), or any
//      other probe answer with its fixes
//   D  ready: how long it took, the facts, the projects found; Open <name>
//
// The iPad (html.ipad) keeps the drawer it had (IpadServerSheet, below).
//
// On D, a project tapped opens that project (its Sessions, pushed through
// the router), and Open <name> its projects (the Projects tab, where they're
// filed under the server); then it resolves null, since there is nothing left
// for the caller to show. Without the router (setServerSheetNav: the phone's
// shell sets it), or for an edited server however it closes, it resolves to
// the descriptor to show; else null.
import { invoke } from "./tauri.js";
import { isPhone } from "./platform.js";
import { asDialog } from "./a11y.js";
import { div, el, mkBtn } from "./dom.js";
import { copyText } from "./clipboard.js";
import { confirmDialog, toast } from "./toast.js";
import { sheet, menu } from "./mobileSheet.js";
import { connKey, saveServer, replaceServer, serverName, nameServer, allAnchors, anchorRemote, addRemoteProjects, anchorsSnapshot } from "./anchors.js";
import { isThisMac, offersThisMac } from "./thisMac.js";
import { openThisMacSheet, thisMacKnown, thisMacStatus } from "./thisMacSheet.js";
import { remoteStatus, connectProgress, hostName, mountConnectStages } from "./remoteUi.js";
import { stageRows } from "./connectStages.js";
import { incidentMessage } from "./remoteIncident.js";
import { remoteKey, retryIfDown } from "./remoteStatus.js";
import { emptyForm, formFromServer, parseForm, probeView, autoFix, serverAddress } from "./hostForm.js";
import { ensureDeviceKey } from "./deviceKey.js";
import { tailnetNote } from "./tailnetToggle.js";
import { deviceName } from "./mobileStore.js";
import { ICONS } from "./mobileIcons.js";
import { NOT_CONNECTED } from "./mobileStates.js";
import { discoveryPlan, DISCOVERY_CAP } from "./servers.js";
import { formView, defaultName, stageView, hostKeyView, readyView, projectRows } from "./addServerModel.js";
import { switchTab, popTo } from "./mobileNav.js";

// The router's ctx (mobileUi.js), for Ready's project rows and Open <name>.
let navCtx = null;
/// Give the sheet the router: `ctx` with `nav`, `setNav` and `push`.
export function setServerSheetNav(ctx) {
  navCtx = ctx ?? null;
}

const BOLT =
  '<svg class="mi" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M13.2 2.4 4.6 13.1c-.4.5 0 1.2.6 1.2h5.6l-1.4 7.1c-.1.7.7 1.1 1.2.5l8.6-10.7c.4-.5 0-1.2-.6-1.2H13l1.4-7.1c.1-.7-.8-1.1-1.2-.5Z"/></svg>';

/// Open the sheet. `server`: the saved descriptor to edit or check (null: a
/// new server). `check`: open it already probing.
/// This Mac has a sheet of its own (thisMacSheet.js), which Add server starts
/// with where the app runs on one that isn't saved yet.
export function openServerSheet({ server = null, check = false } = {}) {
  if (isThisMac(server)) return openThisMacSheet();
  const form = () => openForm({ server, check });
  if (server) return form();
  const start = (status) =>
    offersThisMac(status, anchorsSnapshot().servers) ? openThisMacSheet({ another: form }) : form();
  const known = thisMacKnown();
  return known ? start(known) : thisMacStatus().then(start);
}

function openForm({ server, check }) {
  const Sheet = isPhone ? ServerSheet : IpadServerSheet;
  return new Promise((resolve) => new Sheet(server, check, resolve).open());
}

/// Share the device's public key (the system share sheet when the webview
/// has one, else the clipboard). Shared with the device-key page.
export async function shareKey(pubkey) {
  if (navigator.share) {
    try {
      await navigator.share({ title: "Conch key", text: pubkey });
      return;
    } catch (e) {
      if (e?.name === "AbortError") return;
    }
  }
  if (await copyText(pubkey)) toast("Key copied", "ok");
}

let seq = 0;
/// The device as the mockups name its key: "iPhone" ("this iPhone" without "this").
const device = () => deviceName().replace(/^this /, "");

class ServerSheet {
  constructor(server, check, done) {
    this.server = server;
    this.check = check;
    this.form = server ? formFromServer(server, serverName(server)) : emptyForm();
    this.initial = JSON.stringify(this.form);
    this.resolve = done;
    this.value = null;
    this.view = null;
    this.touched = new Set();
    this.probe = null;
    this.busy = false;
    this.closed = false;
  }

  open() {
    this.h = sheet({
      title: this.server ? hostName(this.server) : "Add server",
      detent: "large",
      toolbar: "close",
      dirty: () => this.view === "form" && this.changed(),
      onClose: () => this.finish(),
    });
    const box = this.h.el;
    box.classList.add("m-add-server");
    this.xBtn = box.querySelector(".m-sheet-head .m-sheet-btn.x");
    this.xBtn.setAttribute("aria-label", "Cancel");
    this.trail = this.xBtn.parentElement.lastElementChild;
    this.foot = div("m-as-foot");
    box.append(this.foot);
    this.live = div("sr-only m-as-live");
    this.live.setAttribute("aria-live", "polite");
    box.append(this.live);
    this.showForm();
    if (this.check) this.connect();
  }

  changed() {
    return JSON.stringify(this.form) !== this.initial || !!this.pwIn?.value;
  }

  /// The sheet's head for a view: × (Cancel) or nothing on the left, ✓
  /// (Done) or nothing on the right.
  head({ x = true, done = false } = {}) {
    this.xBtn.style.visibility = x ? "" : "hidden";
    this.xBtn.toggleAttribute("aria-hidden", !x);
    this.xBtn.tabIndex = x ? 0 : -1;
    const ghost = el("span", "m-sheet-ghost");
    ghost.setAttribute("aria-hidden", "true");
    let trail = ghost;
    if (done) {
      trail = mkBtn("", "m-sheet-btn glass done-glass", () => this.close());
      trail.type = "button";
      trail.setAttribute("aria-label", "Done");
      trail.innerHTML = ICONS.check;
    }
    this.trail.replaceWith(trail);
    this.trail = trail;
  }

  /// Replace the body and the foot; label the dialog for the view.
  paint(view, label, body, foot) {
    this.view = view;
    this.h.el.dataset.view = view;
    this.h.el.setAttribute("aria-label", label);
    this.h.el.removeAttribute("aria-labelledby");
    this.h.body.replaceChildren(...body);
    this.h.body.scrollTop = 0;
    this.foot.replaceChildren(...foot);
  }

  name(conn = this.conn) {
    return this.form.name.trim() || (this.server && serverName(this.server)) || defaultName(conn?.host ?? this.form.host);
  }

  // --- A: the form -----------------------------------------------------------

  showForm(error = null) {
    this.head({ x: true });
    const out = [];
    if (error) out.push(failCard("error", error));
    const fields = div("m-as-list");
    this.inputs = {};
    this.errEls = {};
    for (const [key, label, ph, type] of [
      ["host", "Host", "box.tail9c2.ts.net", "url"],
      ["user", "User", "from the server", "text"],
      ["port", "Port", "22", "port"],
      ["name", "Name", "", "text"],
    ]) fields.append(...this.field(key, label, ph, type));
    const s1 = div("m-as-section");
    s1.append(fields, foot("m-as-foot-note", null));
    s1.lastChild.append("Paste ", el("span", "mono", "user@host:port"), " into Host and it's split for you. On Tailscale, the MagicDNS name works.");
    out.push(s1);

    const s2 = div("m-as-section");
    const h = el("h3", "m-as-section-head", "Sign in with");
    h.id = `m-as-signin-${++seq}`;
    const group = div("m-as-list");
    group.setAttribute("role", "radiogroup");
    group.setAttribute("aria-labelledby", h.id);
    this.authRows = {};
    for (const [id, title, sub] of [
      ["key", `${device()}'s key`, `Made on ${deviceName()} · it never leaves it`],
      ["password", "Password, once", `Installs ${device()}'s key, then forgets the password`],
    ]) {
      const r = mkBtn("", "m-as-radio m-radio-row", () => this.setAuth(id));
      r.type = "button";
      r.setAttribute("role", "radio");
      const dot = el("i", "m-as-dot");
      dot.setAttribute("aria-hidden", "true");
      const tx = el("span", "m-as-tx");
      tx.append(el("span", "m-as-title", title), el("span", "m-as-meta", sub));
      r.append(dot, tx);
      group.append(r);
      this.authRows[id] = r;
    }
    this.pwRow = div("m-as-row");
    const pl = el("label", null, "Password");
    this.pwIn = this.input("password", "used once, never saved");
    this.pwIn.id = `m-as-pw-${++seq}`;
    pl.htmlFor = this.pwIn.id;
    this.pwIn.setAttribute("aria-label", "Password");
    this.pwIn.enterKeyHint = "go";
    this.pwIn.addEventListener("input", () => this.refresh());
    this.pwIn.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      this.connect();
    });
    this.pwRow.append(pl, this.pwIn);
    group.append(this.pwRow);
    this.signNote = foot("m-as-foot-note", "");
    s2.append(h, group, this.signNote);
    out.push(s2);

    this.connectBtn = mkBtn("", "m-as-btn primary", () => this.connect());
    this.connectBtn.type = "button";
    this.connectBtn.setAttribute("aria-label", "Connect");
    this.connectBtn.innerHTML = BOLT;
    this.connectBtn.append("Connect");
    this.paint("form", this.server ? hostName(this.server) : "Add server", out, [this.connectBtn]);
    this.setAuth(this.form.auth);
  }

  input(type, placeholder) {
    const i = el("input", "m-as-in");
    i.type = type;
    i.placeholder = placeholder;
    i.spellcheck = false;
    i.autocapitalize = "off";
    i.autocomplete = "off";
    i.setAttribute("autocorrect", "off");
    return i;
  }

  /// A form row (its label beside the value) and the line under it that
  /// says what's wrong, in words.
  field(key, label, placeholder, type) {
    const row = div("m-as-row");
    row.dataset.field = key;
    const i = this.input(type === "url" ? "url" : "text", placeholder);
    i.id = `m-as-${key}-${++seq}`;
    if (type === "port") i.inputMode = "numeric";
    if (key === "host" || key === "user" || key === "port") i.classList.add("mono");
    i.value = this.form[key] ?? "";
    i.setAttribute("aria-label", label);
    i.enterKeyHint = key === "name" ? "go" : "next";
    const lab = el("label", null, label);
    lab.htmlFor = i.id;
    row.append(lab, i);
    if (key === "name") row.append(el("span", "m-as-hint", "Optional"));
    const err = div("m-as-err");
    err.id = `${i.id}-err`;
    err.hidden = true;
    i.setAttribute("aria-describedby", err.id);
    i.addEventListener("input", () => {
      this.form[key] = i.value;
      this.refresh();
    });
    i.addEventListener("blur", () => {
      if (!i.value.trim() && key !== "host") return;
      this.touched.add(key);
      this.refresh();
    });
    i.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      const order = ["host", "user", "port", "name"];
      const next = order[order.indexOf(key) + 1];
      if (next) this.inputs[next].focus();
      else this.connect();
    });
    this.inputs[key] = i;
    this.errEls[key] = err;
    return [row, err];
  }

  setAuth(id) {
    this.form.auth = id;
    for (const [k, r] of Object.entries(this.authRows)) {
      r.classList.toggle("on", k === id);
      r.setAttribute("aria-checked", String(k === id));
    }
    this.pwRow.hidden = id !== "password";
    // Back to the key: a password typed for the other choice is dropped.
    if (id !== "password") this.pwIn.value = "";
    this.refresh();
  }

  /// Connect on or off, the errors under their rows, the Name placeholder
  /// and the sign-in note from what's typed.
  refresh(showAll = false) {
    if (this.view !== "form") return null;
    const v = formView(this.form, { touched: [...this.touched], showAll, password: this.pwIn?.value ?? "" });
    for (const [key, err] of Object.entries(this.errEls)) {
      const msg = v.errors[key] ?? "";
      err.textContent = msg;
      err.hidden = !msg;
      err.previousElementSibling.classList.toggle("bad", !!msg);
      this.inputs[key].setAttribute("aria-invalid", String(!!msg));
    }
    this.connectBtn.disabled = !v.canConnect || this.busy;
    const guess = defaultName(this.form.host);
    this.inputs.name.placeholder = guess || "optional";
    const who = this.form.name.trim() || guess || "the server";
    this.signNote.textContent =
      `If ${who} doesn't know ${deviceName()}'s key yet, you'll be asked for its password once, or shown the key to add yourself.`;
    return v;
  }

  // --- the loop ------------------------------------------------------------

  async connect(trustHostKey = false) {
    if (this.busy || this.closed) return;
    let conn = this.conn;
    if (this.view === "form" || !conn) {
      const v = this.refresh(true) ?? formView(this.form, { showAll: true });
      if (!v.canConnect) return;
      conn = v.conn;
      this.password = this.pwIn?.value ?? "";
    }
    this.conn = conn;
    this.t0 ??= performance.now();
    this.showStages({ probing: true });
    this.busy = true;
    try {
      this.probe = await invoke("ssh_probe", { conn, trustHostKey });
    } catch (e) {
      this.busy = false;
      if (!this.closed) this.showForm(String(e));
      return;
    }
    this.busy = false;
    if (this.closed) return;
    const auto = autoFix(this.probe, { auth: this.form.auth, password: this.password });
    if (auto) return this.runFix(auto);
    const v = probeView(this.probe, { device: deviceName() });
    if (v.done) return this.connected();
    if (this.probe?.diagnosis?.kind === "hostKeyChanged") return this.showHostKey();
    this.showProblem(v);
  }

  /// Run a step with its words in the live region and the buttons off.
  async step(label, fn) {
    this.busy = true;
    this.say(label);
    for (const b of this.h.el.querySelectorAll("[data-fix]")) b.disabled = true;
    try {
      await fn();
      return true;
    } catch (e) {
      if (!this.closed) this.showProblem(probeView(this.probe, { device: deviceName() }), String(e));
      return false;
    } finally {
      this.busy = false;
    }
  }

  say(text) {
    this.live.textContent = text || "";
    const sub = this.h.el.querySelector(".m-as-stage small"); // the first stage
    if (sub && text && this.view === "stages") sub.textContent = text;
  }

  async runFix(id) {
    const p = this.probe;
    const conn = this.conn;
    switch (id) {
      case "retry":
        return this.connect();
      case "trust":
        return this.connect(true);
      case "forgetHostKey": {
        const btn = this.foot.querySelector('[data-fix="forgetHostKey"]') ?? this.h.el;
        const pick = await menu(btn, [
          { label: "Remove the old key", sub: "Only once you've checked the new fingerprint on the server itself.", role: "destructive", ok: true },
          { label: "Cancel" },
        ], { label: `Remove the saved key for ${p.hostname}?` }).closed;
        if (!pick?.ok || this.closed) return;
        if (await this.step("Removing the old key…", () =>
          invoke("ssh_forget_host_key", { hostname: p.hostname, port: p.port }))) await this.connect();
        return;
      }
      case "keygen":
        if (await this.step("Creating the key…", () => ensureDeviceKey(invoke))) await this.connect();
        return;
      case "unlock": {
        const passphrase = this.secret?.value;
        if (!passphrase) return this.secret?.focus();
        this.secret.value = "";
        if (await this.step("Unlocking…", () =>
          invoke("ssh_agent_add", { path: p.diagnosis.path, passphrase }))) await this.connect();
        return;
      }
      case "installKey": {
        const password = this.secret?.value || this.password || this.pwIn?.value;
        if (!password) return this.secret?.focus();
        // Used once: cleared from every field before the call goes out.
        if (this.secret) this.secret.value = "";
        if (this.pwIn) this.pwIn.value = "";
        this.password = "";
        this.form.auth = "key";
        if (await this.step("Installing the key…", async () => {
          const { pubkey } = await ensureDeviceKey(invoke);
          await invoke("ssh_install_key", { conn, password, pubkey });
        })) await this.connect();
        return;
      }
      // No way in with this device's key: the server's Tailscale listener at
      // the host as typed. Kept only if something answers there; else the
      // reason, and nothing is left behind.
      case "tailnet": {
        let st;
        if (!(await this.step("Trying Tailscale…", async () => {
          st = await invoke("remote_tailnet", { conn, on: true, name: conn.host });
        }))) return;
        if (st?.check?.ok) {
          this.method = "tailnet";
          return this.connected();
        }
        await invoke("remote_tailnet", { conn, on: false, forgetOnly: true }).catch(() => {});
        const n = tailnetNote(st);
        return this.showProblem(probeView(this.probe, { device: deviceName() }), n?.title ?? "Tailscale didn't answer.");
      }
      case "copyKey":
      case "shareKey": {
        let pubkey;
        try {
          pubkey = (await ensureDeviceKey(invoke)).pubkey;
        } catch (e) {
          return this.showProblem(probeView(this.probe, { device: deviceName() }), String(e));
        }
        if (id === "shareKey") return shareKey(pubkey);
        if (await copyText(pubkey)) toast("Key copied: add it to ~/.ssh/authorized_keys on the server", "ok");
        return;
      }
    }
  }

  // --- B: connecting, in stages ------------------------------------------------

  /// The server being added, as a header card: its name, its state as shape
  /// and word, its address.
  who(state) {
    const card = div("m-as-who");
    const tile = el("span", "m-as-tile");
    tile.setAttribute("aria-hidden", "true");
    tile.innerHTML = ICONS.server;
    const id = el("span", "m-as-id");
    const b = el("b", null, this.name());
    const st = el("span", `m-state ${state.tone}`);
    const g = el("i", `m-glyph ${state.glyph}`);
    g.setAttribute("aria-hidden", "true");
    st.append(g, state.word);
    b.append(" ", st);
    id.append(b, el("small", null, serverAddress(this.conn)));
    card.append(tile, id);
    return card;
  }

  /// The stages card from the connect's reports (`probing`: the probe itself
  /// is the first stage, under way).
  stagesCard() {
    let rows;
    if (this.saved) {
      const p = connectProgress(this.conn);
      rows = stageRows(p.seen, p);
      // Nothing reported yet: the probe already signed in.
      if (!p.seen.length && !p.done && !p.error) {
        rows = rows.map((r) => (r.id === "connecting" || r.id === "authenticating" ? { ...r, state: "done" } : r));
      }
      this.failed = p.error ?? null;
      this.installed = p.seen.some((s) => s === "downloading_server" || s === "uploading_server" || s === "installing");
    } else {
      rows = stageRows(["connecting"]);
    }
    const v = stageView(rows, {
      name: this.name(), device: device(), first: !this.server, method: this.method,
      finished: this.found != null, found: this.found?.length ?? 0,
    });
    const card = div("m-as-stages");
    card.setAttribute("role", "status");
    card.setAttribute("aria-live", "polite");
    card.append(el("h3", null, v.title), el("p", "m-as-sub", v.sub));
    for (const s of v.stages) {
      const row = div(`m-as-stage ${s.state}`);
      row.dataset.stage = s.id;
      row.dataset.state = s.state;
      const lead = el("span", "m-as-lead");
      const g = el("i", `m-glyph lg ${s.glyph}`);
      g.setAttribute("aria-hidden", "true");
      lead.append(g);
      const tx = el("span", "m-as-tx");
      tx.append(el("b", null, s.label));
      if (s.detail) tx.append(el("small", null, s.detail));
      row.append(lead, tx);
      card.append(row);
    }
    return card;
  }

  showStages({ probing = false } = {}) {
    const stages = this.stagesCard();
    const failed = !!this.failed && !probing;
    const state = failed ? NOT_CONNECTED_ERR : { glyph: "working", tone: "working", word: "Connecting" };
    const body = [this.who(state), stages];
    if (failed) {
      const msg = incidentMessage(this.failed, { host: hostName(this.conn) });
      body.push(failCard("error", msg.headline, msg.detail));
    }
    // A report while it works: only the cards change, so focus stays put.
    if (this.view === "stages" && this.stagesFailed === failed) {
      this.h.body.replaceChildren(...body);
      return;
    }
    this.stagesFailed = failed;
    this.head({ x: false });
    let foot;
    if (failed) {
      const again = mkBtn("Try again", "m-as-btn primary", () => this.retry());
      again.type = "button";
      foot = [again, altBtn("Close", () => this.close())];
    } else {
      const cancel = mkBtn("Cancel", "m-as-btn glass", () => this.close());
      cancel.type = "button";
      foot = [cancel];
    }
    this.paint("stages", `${this.server ? hostName(this.server) : "Add server"}, connecting`, body, foot);
  }

  async retry() {
    this.failed = null;
    await retryIfDown(this.conn, { invoke, store: remoteStatus });
    this.showStages();
    invoke("ssh_realpath", { conn: this.conn, path: "~" }).then((h) => (this.home = h)).catch(() => {});
  }

  /// SSH works: save the server (under its new address, when edited), start
  /// its server connect, and stay up through it — the four stages — then
  /// look for its projects and say it's ready. A failure shows the stage
  /// that failed and why, and waits.
  async connected() {
    const conn = this.conn;
    if (this.server && connKey(this.server) !== connKey(conn)) await replaceServer(this.server, conn);
    else saveServer(conn);
    // replaceServer carried the old name over; what was typed wins.
    nameServer(conn, this.form.name);
    if (this.server) this.value = conn;
    this.saved = true;
    this.h.setDirty(false);
    await retryIfDown(conn, { invoke, store: remoteStatus });
    if (this.closed) return;
    this.showStages();
    const key = remoteKey(conn);
    this.unfollow = remoteStatus.subscribe((k) => {
      if (k !== key || this.closed || this.view !== "stages") return;
      this.follow();
    });
    // The server's home is its first command: asking for it starts the
    // connect the stages follow (and proves the server answers).
    invoke("ssh_realpath", { conn, path: "~" }).then((h) => {
      this.home = h;
      if (!this.closed) this.follow();
    }).catch(() => {});
    this.follow();
  }

  follow() {
    if (this.closed || this.view !== "stages") return;
    const entry = remoteStatus.get(this.conn);
    this.showStages();
    if (entry?.state === "connected" && this.home && !this.finding) this.findProjects();
  }

  /// The projects on the server: the ones already open there, then the git
  /// repositories in its home and one level into the usual checkout roots
  /// (servers.js discoveryPlan, as the folder picker finds them).
  async findProjects() {
    this.finding = true;
    const conn = this.conn;
    const home = this.home;
    const list = (path) => invoke("fs_list", { path, conn, includeIgnored: true }).then((r) => r?.entries ?? []).catch(() => []);
    const repos = [];
    try {
      const plan = discoveryPlan(home, await list(home));
      const nested = await Promise.all(plan.roots.map(async (root) =>
        (await list(root)).filter((e) => e.isDir && !e.name.startsWith(".")).map((e) => `${root}/${e.name}`)));
      const queue = [...nested.flat(), ...plan.direct].slice(0, DISCOVERY_CAP);
      const lane = async () => {
        for (let path; (path = queue.shift()); ) {
          const st = await invoke("git_status", { path, conn }).catch(() => null);
          if (st?.branch) repos.push({ path, branch: st.branch });
        }
      };
      await Promise.all(Array.from({ length: 4 }, lane));
    } catch {
      // Nothing found is still ready.
    }
    if (this.closed) return;
    const open = allAnchors().filter((a) => a.connection && connKey(a.connection) === connKey(conn) && !a.parentId);
    const order = new Map(repos.map((r, i) => [r.path, i]));
    repos.sort((a, b) => order.get(a.path) - order.get(b.path));
    this.found = projectRows({ home, open, repos });
    // "They're already in Projects too" (add-server D): filed under the
    // server in one save, none of them opened.
    if (this.found.length) addRemoteProjects(conn, this.found.map((p) => p.path)).catch(() => {});
    this.facts = await invoke("host_facts", { conn }).catch(() => null);
    if (this.closed) return;
    this.showReady();
  }

  // --- C: one named failure, one fix ------------------------------------------

  showHostKey() {
    this.head({ x: true });
    const v = hostKeyView(this.probe, { name: this.name() });
    const card = div("m-as-fail");
    card.setAttribute("role", "alert");
    const head = div("m-as-fail-head");
    const g = el("i", "m-glyph error");
    g.setAttribute("aria-hidden", "true");
    const h3 = el("h3", null, v.title);
    h3.append(el("small", null, v.stopped));
    head.append(g, h3);
    card.append(head, el("p", null, v.why));
    const fps = div("m-as-fps");
    for (const f of v.prints) {
      const r = div(f.was ? "was" : "");
      r.append(el("span", null, f.label), el("code", null, f.print));
      fps.append(r);
    }
    card.append(fps);
    const check = div("m-as-check");
    check.append(el("b", null, v.check));
    const cmd = div("m-as-cmd");
    const copy = mkBtn("", "m-as-copy", async () => {
      if (await copyText(v.command)) toast("Command copied", "ok");
    });
    copy.type = "button";
    copy.setAttribute("aria-label", "Copy command");
    copy.innerHTML = ICONS.copy;
    cmd.append(el("span", null, v.command), copy);
    check.append(cmd);
    card.append(check);
    const fix = mkBtn(v.fix.label, "m-as-btn danger", () => this.runFix(v.fix.id));
    fix.type = "button";
    fix.dataset.fix = v.fix.id;
    this.paint("hostkey", `${this.server ? hostName(this.server) : "Add server"}, not connected: ${v.title}`,
      [this.who(NOT_CONNECTED_ERR), card], [fix, altBtn(v.alt, () => this.close())]);
  }

  /// Any other probe answer (hostForm.js probeView): its cause, the secret
  /// it needs, its fixes; the first one at the bottom. `extra`: a step that
  /// failed, in words.
  showProblem(v, extra = null) {
    this.head({ x: true });
    const tone = v.tone === "bad" ? "error" : "waiting";
    const card = failCard(tone, v.title, v.detail);
    if (extra) card.append(el("p", "m-as-extra", extra));
    this.secret = null;
    if (v.secret) {
      const row = div("m-as-row m-as-secret");
      const i = this.input("password", v.secret === "password" ? "used once, never saved" : "");
      i.id = `m-as-secret-${++seq}`;
      const label = v.secret === "password" ? `Password for ${this.probe.user}@${this.probe.hostname}` : "Passphrase for this key";
      const lab = el("label", null, v.secret === "password" ? "Password" : "Passphrase");
      lab.htmlFor = i.id;
      i.setAttribute("aria-label", label);
      i.enterKeyHint = "go";
      i.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" || !v.fixes[0]) return;
        e.preventDefault();
        this.runFix(v.fixes[0].id);
      });
      row.append(lab, i);
      card.append(row);
      this.secret = i;
    }
    const more = v.fixes.slice(1);
    if (more.length) {
      const row = div("m-as-fixes");
      for (const fix of more) {
        const b = mkBtn(fix.label, "m-as-btn small", () => this.runFix(fix.id));
        b.type = "button";
        b.dataset.fix = fix.id;
        row.append(b);
      }
      card.append(row);
    }
    const foot = [];
    if (v.fixes[0]) {
      const f = v.fixes[0];
      const b = mkBtn(f.label, `m-as-btn ${f.danger ? "danger" : "primary"}`, () => this.runFix(f.id));
      b.type = "button";
      b.dataset.fix = f.id;
      foot.push(b);
    }
    foot.push(altBtn("Edit details", () => this.showForm()));
    this.paint("problem", `${this.server ? hostName(this.server) : "Add server"}, not connected: ${v.title}`,
      [this.who(tone === "error" ? NOT_CONNECTED_ERR : NOT_CONNECTED), card], foot);
  }

  // --- D: ready ----------------------------------------------------------------

  showReady() {
    this.head({ x: false, done: true });
    const name = this.name();
    const v = readyView({
      name, device: device(), ms: performance.now() - (this.t0 ?? performance.now()),
      installed: this.installed, projects: this.found.length, method: this.method,
    });
    const hero = div("m-as-hero");
    hero.setAttribute("role", "status");
    const mark = el("span", "m-as-mark");
    mark.setAttribute("aria-hidden", "true");
    mark.append(el("i", "m-glyph done"));
    hero.append(mark, el("h3", null, v.title), el("p", null, v.text));

    const facts = div("m-as-list");
    facts.append(kv("Address", serverAddress(this.conn), true));
    const os = [this.facts?.os, this.facts?.distro].filter(Boolean).join(" ");
    if (os) facts.append(kv("Server", `conch-server · ${os}`));
    const s1 = div("m-as-section");
    s1.append(facts);

    const s2 = div("m-as-section");
    s2.append(el("h3", "m-as-section-head", v.found));
    if (this.found.length) {
      const list = div("m-as-list");
      for (const p of this.found) {
        const r = mkBtn("", "m-as-project", () => this.openProject(p));
        r.type = "button";
        const lead = el("span", "m-as-tile sm");
        lead.setAttribute("aria-hidden", "true");
        lead.innerHTML = ICONS.folder;
        const tx = el("span", "m-as-tx");
        const meta = el("span", "m-as-meta");
        meta.append(el("span", "mono", p.shown));
        if (p.branch) meta.append(el("span", "sep", " · "), el("span", "mono", p.branch));
        tx.append(el("span", "m-as-title", p.name), meta);
        r.append(lead, tx);
        r.setAttribute("aria-label", `${p.name}, ${p.shown}${p.branch ? `, on ${p.branch}` : ""}`);
        list.append(r);
      }
      s2.append(list);
    }
    // Open <name>: its projects, on the Projects tab (add-server D note 4).
    const openBtn = mkBtn(v.open, "m-as-btn primary", () => {
      if (!navCtx) {
        this.value = this.conn;
        return this.close();
      }
      this.value = null;
      this.close();
      navCtx.setNav(popTo(switchTab(navCtx.nav, "projects"), 0));
    });
    openBtn.type = "button";
    this.paint("ready", v.title, [hero, s1, s2], [openBtn]);
    this.say(v.title);
  }

  /// A project found: it opens, its Sessions pushed through the router.
  async openProject(p) {
    const id = await anchorRemote(this.conn, p.path);
    this.value = navCtx && id ? null : this.conn;
    this.close();
    if (navCtx && id) navCtx.push({ view: "project", id, seg: "sessions" });
  }

  // --- closing -------------------------------------------------------------------

  close() {
    if (!this.closed) this.h.close();
  }

  /// The sheet closed, however it closed.
  finish() {
    if (this.closed) return;
    this.closed = true;
    this.unfollow?.();
    this.resolve(this.value);
  }
}

/// An error-toned "Not connected" (a failure was named).
const NOT_CONNECTED_ERR = { ...NOT_CONNECTED, glyph: "error", tone: "error" };

function foot(cls, text) {
  return el("p", cls, text);
}

function altBtn(label, run) {
  const b = mkBtn(label, "m-as-alt", run);
  b.type = "button";
  return b;
}

/// A named failure (or a warning): the glyph, the cause, what it means.
function failCard(tone, title, detail = "") {
  const card = div(`m-as-fail ${tone}`);
  card.setAttribute("role", "alert");
  const head = div("m-as-fail-head");
  const g = el("i", `m-glyph ${tone === "error" ? "error" : "waiting"}`);
  g.setAttribute("aria-hidden", "true");
  head.append(g, el("h3", null, title));
  card.append(head);
  if (detail) card.append(el("p", null, detail));
  return card;
}

function kv(label, value, mono = false) {
  const r = div("m-as-kv");
  r.append(el("span", "m-as-title", label), el("span", `m-as-val${mono ? " mono" : ""}`, value));
  return r;
}

// --- the iPad: the drawer it has always had ----------------------------------
//
// The iPad keeps its shell unchanged (design/plans/iphone-redesign.md §1):
// its server drawer is the one the phone had before the redesign, styled by
// mobile.css's :is(html.mobile, html.ipad) rules. Only html.mobile gets the
// sheet above.

// How long the drawer waits for the backend's first connect report before
// closing on its own (the probe already proved SSH works).
const IPAD_FIRST_REPORT_MS = 3000;

class IpadServerSheet {
  constructor(server, check, done) {
    this.server = server;
    this.check = check;
    this.form = server ? formFromServer(server, serverName(server)) : emptyForm();
    this.resolve = done;
    this.busy = false;
    this.probe = null;
  }

  open() {
    // The same full-screen solid drawer as every other (docs/mockups/ios 11),
    // with × and a tinted ✓ instead of Cancel and Connect.
    this.overlay = div("m-scrim");
    this.sheet = div("m-drawer m-server-sheet");
    this.sheet.setAttribute("role", "dialog");
    this.sheet.setAttribute("aria-label", this.server ? "Server" : "New server");
    this.overlay.appendChild(this.sheet);
    this.sheet.appendChild(div("m-grab"));

    const bar = div("m-shbar");
    this.cancelBtn = ipadCircle("x", "Cancel", () => this.close(null));
    this.connectBtn = ipadCircle("check", "Connect", () => this.connect());
    this.connectBtn.classList.add("tint");
    bar.append(this.cancelBtn, div("m-sht", this.server ? hostName(this.server) : "New server"), this.connectBtn);
    this.sheet.appendChild(bar);
    this.busyEl = div("m-busy");
    this.busyEl.setAttribute("aria-live", "polite");
    this.sheet.appendChild(this.busyEl);

    const body = div("m-dbody");
    this.sheet.appendChild(body);
    const form = div("m-form");
    body.appendChild(form);
    const fields = div("m-list");
    form.appendChild(fields);
    this.hostIn = this.field(fields, "Host", "host", "build-box.tail9c2.ts.net", { type: "url" });
    this.userIn = this.field(fields, "User", "user", "from the server");
    this.portIn = this.field(fields, "Port", "port", "22", { type: "number" });
    this.nameIn = this.field(fields, "Name", "name", "optional");
    this.errs = div("m-errs");
    form.appendChild(this.errs);

    form.appendChild(div("m-sh", "Sign in"));
    const auth = div("m-list");
    this.authRows = {};
    for (const [id, title, sub] of [
      ["key", `${ipadCapital(deviceName())}'s key`, "Made on this device · never leaves it"],
      ["password", "Password, once", `Installs ${deviceName()}'s key, then forgets it`],
    ]) {
      const r = mkBtn("", "m-cell m-radio-row flat", () => this.setAuth(id));
      r.setAttribute("role", "radio");
      r.appendChild(div("m-radio"));
      const tx = div("m-tx");
      tx.appendChild(el("span", "m-tx-title", title));
      if (sub) tx.appendChild(el("small", null, sub));
      r.appendChild(tx);
      auth.appendChild(r);
      this.authRows[id] = r;
    }
    this.pwField = div("m-fcell");
    this.pwField.appendChild(el("label", null, "Password"));
    this.pwIn = this.input("password", "used once, never saved");
    this.pwIn.setAttribute("aria-label", "Password");
    this.pwField.appendChild(this.pwIn);
    auth.appendChild(this.pwField);
    form.appendChild(auth);
    this.setAuth(this.form.auth);

    this.result = div("m-result");
    this.result.setAttribute("aria-live", "polite");
    body.appendChild(this.result);
    // Connecting stays in the drawer: the stages replace the form.
    this.stages = div("m-stages");
    body.appendChild(this.stages);

    this.onKey = (e) => {
      if (document.querySelector(".confirm-overlay")) return;
      if (e.key === "Escape") {
        e.stopPropagation();
        this.close(null);
      } else if (e.key === "Enter" && e.target.tagName === "INPUT" && !this.busy) {
        e.preventDefault();
        (this.enterAction ?? (() => this.connect()))();
      }
    };
    document.addEventListener("keydown", this.onKey, true);
    this.overlay.addEventListener("mousedown", (e) => {
      if (e.target === this.overlay) this.close(null);
    });
    document.body.appendChild(this.overlay);
    this.release = asDialog(this.overlay, this.sheet);
    if (this.check) this.connect();
    else if (!this.server) this.hostIn.focus();
  }

  input(type, placeholder, { mono = false } = {}) {
    const i = el("input", "m-inp" + (mono ? " mono" : ""));
    i.type = type;
    i.placeholder = placeholder;
    i.spellcheck = false;
    i.autocapitalize = "off";
    i.autocomplete = "off";
    i.setAttribute("autocorrect", "off");
    if (type === "number") i.inputMode = "numeric";
    return i;
  }

  /// A form row: its label on the left, the value on the right.
  field(parent, label, key, placeholder, { type = "text" } = {}) {
    const f = div("m-fcell");
    f.dataset.field = key;
    const lab = el("label", null, label);
    f.appendChild(lab);
    const i = this.input(type === "number" ? "text" : type, placeholder);
    if (type === "number") i.inputMode = "numeric";
    i.value = this.form[key] ?? "";
    i.setAttribute("aria-label", label);
    i.addEventListener("input", () => {
      this.form[key] = i.value;
      f.classList.remove("bad");
      this.errs?.querySelector(`[data-for="${key}"]`)?.remove();
    });
    f.appendChild(i);
    parent.appendChild(f);
    return i;
  }

  setAuth(id) {
    this.form.auth = id;
    for (const [k, r] of Object.entries(this.authRows)) {
      r.classList.toggle("on", k === id);
      r.setAttribute("aria-checked", String(k === id));
    }
    this.pwField.hidden = id !== "password";
  }

  /// The fields, read; marks the bad ones. Null while any is wrong.
  readConn() {
    const { conn, errors } = parseForm(this.form);
    this.errs.replaceChildren();
    for (const [key, input] of [["host", this.hostIn], ["user", this.userIn], ["port", this.portIn]]) {
      input.parentElement.classList.toggle("bad", !!errors[key]);
      if (!errors[key]) continue;
      const e = div("m-err", errors[key]);
      e.dataset.for = key;
      this.errs.appendChild(e);
    }
    return conn;
  }

  // --- the loop ------------------------------------------------------------

  async connect(trustHostKey = false) {
    const conn = this.readConn();
    if (!conn) return;
    this.conn = conn;
    this.setBusy(true, "Connecting…");
    try {
      this.probe = await invoke("ssh_probe", { conn, trustHostKey });
    } catch (e) {
      this.setBusy(false);
      return this.note("bad", String(e));
    }
    this.setBusy(false);
    const auto = autoFix(this.probe, { auth: this.form.auth, password: this.pwIn.value });
    if (auto) return this.runFix(auto);
    this.render();
  }

  render() {
    this.result.replaceChildren();
    this.enterAction = null;
    this.fixButtons = [];
    const v = probeView(this.probe, { device: deviceName() });
    if (v.done) return this.connected(v);
    const box = this.note(v.tone, v.title, v.detail);
    if (v.secret) {
      const f = div("m-field");
      f.appendChild(el("label", null, v.secret === "password"
        ? `Password for ${this.probe.user}@${this.probe.hostname}`
        : "Passphrase for this key"));
      this.secret = this.input("password", v.secret === "password" ? "used once, never saved" : "");
      if (v.secret === "password" && this.pwIn.value) this.secret.value = this.pwIn.value;
      f.appendChild(this.secret);
      box.appendChild(f);
    } else {
      this.secret = null;
    }
    const row = div("m-btnrow");
    v.fixes.forEach((fix, i) => {
      const b = mkBtn(fix.label, "m-btn" + (i === 0 ? (fix.danger ? " danger" : " primary") : ""), () => this.runFix(fix.id));
      b.dataset.fix = fix.id;
      row.appendChild(b);
      this.fixButtons.push(b);
      if (i === 0) this.enterAction = () => this.runFix(fix.id);
    });
    box.appendChild(row);
    this.secret?.focus();
  }

  async runFix(id) {
    const p = this.probe;
    const conn = this.conn;
    const step = async (label, fn) => {
      this.setBusy(true, label);
      try {
        await fn();
      } catch (e) {
        this.setBusy(false);
        this.render();
        this.note("bad", String(e));
        return false;
      }
      this.setBusy(false);
      return true;
    };
    switch (id) {
      case "retry":
        return this.connect();
      case "trust":
        return this.connect(true);
      case "forgetHostKey": {
        const ok = await confirmDialog({
          title: `Remove the saved key for ${p.hostname}?`,
          body: "Only once you've checked the new fingerprint on the server itself.",
          confirmLabel: "Remove key",
          danger: true,
        });
        if (!ok) return;
        if (await step("Removing old key…", () =>
          invoke("ssh_forget_host_key", { hostname: p.hostname, port: p.port }))) await this.connect();
        return;
      }
      case "keygen":
        if (await step("Creating key…", () => ensureDeviceKey(invoke))) await this.connect();
        return;
      case "unlock": {
        const passphrase = this.secret?.value;
        if (!passphrase) return this.secret?.focus();
        this.secret.value = "";
        if (await step("Unlocking…", () =>
          invoke("ssh_agent_add", { path: p.diagnosis.path, passphrase }))) await this.connect();
        return;
      }
      case "installKey": {
        const password = this.secret?.value || this.pwIn.value;
        if (!password) return (this.secret ?? this.pwIn).focus();
        // Used once: cleared from both fields before the call goes out.
        if (this.secret) this.secret.value = "";
        this.pwIn.value = "";
        this.setAuth("key");
        if (await step("Installing key…", async () => {
          const { pubkey } = await ensureDeviceKey(invoke);
          await invoke("ssh_install_key", { conn, password, pubkey });
        })) await this.connect();
        return;
      }
      // No way in with this device's key: the server's Tailscale listener
      // at the host as typed. Kept only if something answers there; else
      // the reason (most often: nothing listens while no Mac that started
      // the server is connected to it), and nothing is left behind.
      case "tailnet": {
        let st;
        if (!(await step("Trying Tailscale…", async () => {
          st = await invoke("remote_tailnet", { conn, on: true, name: conn.host });
        }))) return;
        if (st?.check?.ok) return this.connected({ title: tailnetNote(st).title });
        await invoke("remote_tailnet", { conn, on: false, forgetOnly: true }).catch(() => {});
        const n = tailnetNote(st);
        return this.note(n?.tone ?? "bad", n?.title ?? "Tailscale didn't answer.", n?.detail);
      }
      case "copyKey":
      case "shareKey": {
        let pubkey;
        try {
          pubkey = (await ensureDeviceKey(invoke)).pubkey;
        } catch (e) {
          return this.note("bad", String(e));
        }
        if (id === "shareKey") return shareKey(pubkey);
        if (await copyText(pubkey)) toast("Key copied: add it to ~/.ssh/authorized_keys on the server", "ok");
        return;
      }
    }
  }

  /// SSH works: save the server (under its new address, when edited), start
  /// its server connect, and stay up through it — Zed's stages — closing once
  /// it's connected. A failure shows the failed stage and why, and waits.
  async connected(v) {
    const conn = this.conn;
    this.note("ok", v.title);
    if (this.server && connKey(this.server) !== connKey(conn)) await replaceServer(this.server, conn);
    else saveServer(conn);
    // replaceServer carried the old name over; what was typed wins.
    nameServer(conn, this.nameIn.value);
    await retryIfDown(conn, { invoke, store: remoteStatus });
    for (const i of this.sheet.querySelectorAll("input")) i.disabled = true;
    this.connectBtn.hidden = true;
    this.cancelBtn.setAttribute("aria-label", "Close");
    this.sheet.classList.add("connecting");
    this.resolve(conn);
    this.unmount = mountConnectStages(this.stages, conn);
    const incident = div("m-incident");
    this.stages.after(incident);
    const quiet = setTimeout(() => this.close(conn), IPAD_FIRST_REPORT_MS);
    const key = remoteKey(conn);
    const unsubscribe = remoteStatus.subscribe((k, entry) => {
      if (k !== key) return;
      clearTimeout(quiet);
      if (entry?.state === "connected") return this.close(conn);
      incident.replaceChildren();
      if (entry?.state === "disconnected" && entry.error) {
        const msg = incidentMessage(entry.error, { host: hostName(conn) });
        incident.appendChild(this.noteEl("bad", msg.headline, msg.detail));
      }
    });
    this.unfollow = () => {
      clearTimeout(quiet);
      unsubscribe();
    };
    if (remoteStatus.get(conn)?.state === "connected") return this.close(conn);
    // The server's home is its first command: asking for it starts the
    // connect the stages follow (and proves the server answers).
    invoke("ssh_realpath", { conn, path: "~" }).catch(() => {});
  }

  noteEl(tone, title, detail) {
    const box = div(`m-note ${tone}`);
    box.appendChild(div("m-note-title", title));
    if (detail) box.appendChild(div("m-note-detail", detail));
    return box;
  }

  note(tone, title, detail) {
    const box = this.noteEl(tone, title, detail);
    this.result.appendChild(box);
    return box;
  }

  setBusy(busy, label) {
    this.busy = busy;
    this.connectBtn.disabled = busy;
    this.connectBtn.setAttribute("aria-busy", String(busy));
    this.busyEl.textContent = busy ? label || "Working…" : "";
    for (const b of this.fixButtons ?? []) b.disabled = busy;
  }

  close(value) {
    if (this.closed) return;
    this.closed = true;
    this.unfollow?.();
    this.unmount?.();
    document.removeEventListener("keydown", this.onKey, true);
    this.release?.();
    this.overlay.remove();
    this.resolve(value);
  }
}

/// A glass circle in the drawer's bar: × or ✓.
function ipadCircle(icon, label, run) {
  const b = mkBtn("", "m-gc soft", run);
  b.innerHTML = ICONS[icon];
  b.setAttribute("aria-label", label);
  return b;
}

function ipadCapital(s) {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}
