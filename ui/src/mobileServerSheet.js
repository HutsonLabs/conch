// The phone's New server drawer (docs/mockups/ios 11): add a server,
// edit one, or check why one won't connect. The fields read through
// hostForm.js; the connect is the desktop dialog's probe loop (sshModal.js) —
// probe, one named cause, one fix, probe again — so trust on first use, a
// changed host key refused, and the password used once to install this
// device's key all behave exactly as they do on the Mac.
//
// Resolves to the saved descriptor once the server is connected (or at least
// past SSH, with its server connect under way), or null when cancelled.
import { invoke } from "./tauri.js";
import { div, el, mkBtn } from "./dom.js";
import { asDialog } from "./a11y.js";
import { copyText } from "./clipboard.js";
import { confirmDialog, toast } from "./toast.js";
import { connKey, saveServer, replaceServer, serverName, nameServer } from "./anchors.js";
import { mountConnectStages, remoteStatus, hostName } from "./remoteUi.js";
import { incidentMessage } from "./remoteIncident.js";
import { remoteKey, retryIfDown } from "./remoteStatus.js";
import { emptyForm, formFromServer, parseForm, probeView, autoFix } from "./hostForm.js";
import { ensureDeviceKey } from "./deviceKey.js";
import { tailnetNote } from "./tailnetToggle.js";
import { deviceName } from "./mobileStore.js";
import { ICONS } from "./mobileIcons.js";

// How long the sheet waits for the backend's first connect report before
// closing on its own (the probe already proved SSH works).
const FIRST_REPORT_MS = 3000;

/// Open the sheet. `server`: the saved descriptor to edit or check (null: a
/// new server). `focus`: "check" opens it already probing.
export function openServerSheet({ server = null, check = false } = {}) {
  return new Promise((resolve) => new ServerSheet(server, check, resolve).open());
}

/// Share the device's public key (the system share sheet when the webview
/// has one, else the clipboard). Shared with the device-key page.
export async function shareKey(pubkey) {
  if (navigator.share) {
    try {
      await navigator.share({ title: "term.hut key", text: pubkey });
      return;
    } catch (e) {
      if (e?.name === "AbortError") return;
    }
  }
  if (await copyText(pubkey)) toast("Key copied", "ok");
}

class ServerSheet {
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
    this.cancelBtn = circle("x", "Cancel", () => this.close(null));
    this.connectBtn = circle("check", "Connect", () => this.connect());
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
      ["key", `${capital(deviceName())}'s key`, "Made on this device · never leaves it"],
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
    const quiet = setTimeout(() => this.close(conn), FIRST_REPORT_MS);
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
function circle(icon, label, run) {
  const b = mkBtn("", "m-gc soft", run);
  b.innerHTML = ICONS[icon];
  b.setAttribute("aria-label", label);
  return b;
}

function capital(s) {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}
