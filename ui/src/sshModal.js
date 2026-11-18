// The "Connect over SSH…" modal.
//
// Auth here is key-only — there is no password path into an anchor, by design.
// The modal's job is to make that succeed on the first try, so it's built as a
// deterministic self-correcting loop rather than a form that reports an error:
//
//   probe → exactly one named cause → exactly one fix → probe again
//
// The backend's `ssh_probe` returns a tagged diagnosis (see `Diagnosis` in
// src-tauri/src/ssh.rs), so each state below maps to one cause and one button.
// Nothing here guesses at a cause by inspecting an error string, and the anchor
// is only created once a probe actually succeeds.
//
// The single exception to key-only is `authRejected`: proving who we are to a
// host that has never seen our key needs some other credential. That's the
// one-time password field — used for exactly one `authorized_keys` append and
// then discarded, never stored, never reused for the connection itself.
import { invoke } from "./tauri.js";
import { isMacHere } from "./platform.js";
import { copyText } from "./clipboard.js";
import { div, el, mkBtn } from "./dom.js";
import { confirmDialog } from "./toast.js";
import { asDialog } from "./a11y.js";
import { hostName, mountConnectStages, remoteStatus } from "./remoteUi.js";
import { incidentMessage } from "./remoteIncident.js";
import { remoteKey, retryIfDown } from "./remoteStatus.js";
import { mountTailnetToggle } from "./tailnetToggle.js";

// How long a new workspace's dialog waits for the backend's first connect
// report before closing: a backend that never reports one (the legacy SSH
// arms) has no stages to show, and the probe already proved the connection.
const FIRST_REPORT_MS = 3000;

// Resolves to { host, user, port, path, name } once a probe succeeds — `path`
// being the server's home directory, where the folder picker (serverPicker.js)
// starts, and `name`, when one was typed, what this device is to call it
// (anchors.js nameServer) — or null if the user backs out. Only one modal exists at a time.
// `onClose` runs once the modal is gone, however it closed.
//
// Resolving doesn't close it: the caller creates the workspace, whose server
// connect (proxy, download, install, handshake) only starts then, and the
// modal stays up walking Zed's stages for it — closing once it's connected,
// or showing the failed stage and why (follow).
//
// `anchor` switches the modal from "create a workspace" to "check this
// workspace's connection": the fields start filled in and a successful probe no
// longer resolves-and-closes, because there is nothing to hand back — the
// anchor already exists. Resolves null in that mode.
export function openSshModal({ anchor = null, onClose = null } = {}) {
  return new Promise((resolve) => new SshModal(resolve, anchor, onClose).open());
}

class SshModal {
  constructor(done, anchor = null, onClose = null) {
    this.onClose = onClose;
    // Once: a new connect resolves before the modal closes (follow).
    this.done = (value) => {
      if (this.settled) return;
      this.settled = true;
      done(value);
    };
    this.anchor = anchor;
    this.busy = false;
    // Set by the last probe; the fix actions read the resolved identity (which
    // key, which user) out of it rather than re-deriving it from the fields.
    this.probe = null;
  }

  open() {
    this.overlay = div("modal-overlay");
    this.panel = div("modal ssh-modal");
    this.overlay.appendChild(this.panel);

    this.panel.appendChild(
      el("h2", "modal-title", this.anchor ? "Remote server connection" : "Connect to a remote server"),
    );
    // The workspace is a remote server; SSH is only how term.hut reaches it,
    // and the one place the dialog names it — with what it reads.
    this.panel.appendChild(div("ssh-hint", "Connects over SSH using your ~/.ssh keys and config"));
    this.buildForm();
    // Checking an existing workspace: whether this device also reaches the
    // host over Tailscale (#66). Off unless turned on here.
    if (this.anchor?.connection) mountTailnetToggle(this.panel, this.anchor.connection, { invoke });

    // Where the probe result renders. Separate from the form so a re-probe
    // never disturbs what the user typed.
    this.result = div("ssh-result");
    this.panel.appendChild(this.result);

    // How far term.hut's server connect to this host got — Zed's stages, live
    // from the remote store — since a probe here only checks the SSH side.
    // An existing workspace shows its own from the start; a new connect
    // shows the typed host's once a probe has named it (showStages), and
    // follows its first connect once the workspace exists (follow).
    this.stages = div("ssh-stages");
    this.panel.appendChild(this.stages);
    if (this.anchor?.connection) this.showStages(this.anchor.connection);

    const actions = div("modal-actions");
    this.cancelBtn = mkBtn("Cancel", "modal-btn", () => this.close(null));
    this.connectBtn = mkBtn("Connect", "modal-btn primary", () => this.runProbe());
    actions.append(this.cancelBtn, this.connectBtn);
    this.panel.appendChild(actions);

    // Escape closes; a click on the backdrop (never inside the panel) does too.
    // A confirm dialog opened from a fix sits on top of this one and owns the
    // keyboard while it's up — otherwise Escape there would close both.
    this.onKey = (e) => {
      if (document.querySelector(".confirm-overlay")) return;
      if (e.key === "Escape") {
        e.stopPropagation();
        this.close(null);
      } else if (e.key === "Enter" && !this.busy && !this.following && e.target.tagName === "INPUT") {
        e.preventDefault();
        // Enter inside a fix's own input runs that fix, not a bare re-probe.
        (this.enterAction || (() => this.runProbe()))();
      }
    };
    this.overlay.addEventListener("mousedown", (e) => {
      if (e.target === this.overlay) this.close(null);
    });
    document.addEventListener("keydown", this.onKey, true);

    document.body.appendChild(this.overlay);
    this.releaseDialog = asDialog(this.overlay, this.panel);
    this.hostInput.focus();
    this.loadConfigHosts();
  }

  buildForm() {
    const form = div("ssh-form");
    // An existing workspace already knows where it lives; retyping it would
    // only be a chance to check the *wrong* host.
    const c = this.anchor?.connection ?? {};
    // Host carries the user@host shorthand people paste out of habit; it's
    // split apart on probe so the field never silently means two things.
    this.hostInput = this.field(form, "Host", "alias, host, or user@host", c.host ?? "");
    this.hostInput.setAttribute("list", "ssh-config-hosts");
    this.hostList = el("datalist");
    this.hostList.id = "ssh-config-hosts";
    form.appendChild(this.hostList);

    this.userInput = this.field(form, "User", "from ~/.ssh/config", c.user ?? "");
    this.portInput = this.field(form, "Port", "22", c.port ? String(c.port) : "");
    // A new server's name on this device. Kept apart from the descriptor
    // (conn()), which is passed verbatim as its projects' connection; a saved
    // one is renamed from the server menu.
    if (!this.anchor) this.nameInput = this.field(form, "Name", "optional", "");
    this.panel.appendChild(form);
  }

  field(form, label, placeholder, value) {
    const row = div("ssh-field");
    row.appendChild(el("label", null, label));
    const input = el("input");
    input.type = "text";
    input.placeholder = placeholder;
    input.value = value;
    input.spellcheck = false;
    input.autocapitalize = "off";
    row.appendChild(input);
    form.appendChild(row);
    return input;
  }

  // Offer the Host aliases already in ~/.ssh/config — for most connections
  // that's the whole form, since the backend resolves user/port/key from there.
  async loadConfigHosts() {
    try {
      for (const h of await invoke("ssh_config_hosts")) {
        const opt = el("option");
        opt.value = h;
        this.hostList.appendChild(opt);
      }
    } catch {
      // Autocomplete is a nicety; typing the host by hand works regardless.
    }
  }

  // The connection descriptor as currently typed. `user@host` in the host field
  // wins over an empty user field.
  conn() {
    let host = this.hostInput.value.trim();
    let user = this.userInput.value.trim();
    const at = host.indexOf("@");
    if (at > 0) {
      if (!user) user = host.slice(0, at);
      host = host.slice(at + 1);
    }
    const port = Number(this.portInput.value.trim());
    return {
      host,
      ...(user ? { user } : {}),
      ...(Number.isFinite(port) && port > 0 ? { port } : {}),
    };
  }

  // --- The loop ---

  // One probe, then render whatever it found. `trustHostKey` is only ever true
  // as the direct result of the user clicking Trust on a shown fingerprint.
  async runProbe(trustHostKey = false) {
    const conn = this.conn();
    if (!conn.host) {
      this.hostInput.focus();
      return this.showError("Enter a host to connect to.");
    }
    this.setBusy(true, "Connecting…");
    try {
      this.probe = await invoke("ssh_probe", { conn, trustHostKey });
    } catch (e) {
      this.setBusy(false);
      return this.showError(String(e));
    }
    this.setBusy(false);
    // A new connect: the stages of the host as typed — the descriptor the
    // workspace is opened with, and so the one the backend reports on —
    // else, while that has none, of the host the probe resolved it to (its
    // real user and port), where an earlier workspace may have reported.
    if (!this.anchor) {
      const p = this.probe;
      this.showStages(conn, { host: p.hostname, ...(p.user ? { user: p.user } : {}), ...(p.port ? { port: p.port } : {}) });
    }
    this.render();
  }

  // (Re)point the stage list at `conn` (or `alt`, while `conn` has nothing).
  // Nothing is drawn for a host the backend has never reported a connect for.
  showStages(conn, alt = null) {
    this.unmountStages?.();
    this.unmountStages = mountConnectStages(this.stages, conn, alt);
  }

  // The workspace for `conn` now exists: stay up through its server connect,
  // as Zed's connection modal does. The form is done with; Cancel becomes
  // Close (the workspace stays either way). Closes by itself once connected;
  // a failure shows the failed stage and the incident's headline and detail,
  // and waits for the user. A backend that reports nothing within
  // FIRST_REPORT_MS has no stages to show, and the modal closes.
  follow(conn) {
    this.following = true;
    for (const input of this.panel.querySelectorAll(".ssh-form input")) input.disabled = true;
    this.connectBtn.hidden = true;
    this.cancelBtn.textContent = "Close";
    this.showStages(conn);
    const key = remoteKey(conn);
    const incident = div("ssh-incident");
    this.stages.after(incident);
    const onEntry = (entry) => {
      if (entry?.state === "connected") return this.close(null);
      incident.replaceChildren();
      if (entry?.state !== "disconnected" || !entry.error) return;
      const msg = incidentMessage(entry.error, { host: hostName(conn) });
      incident.appendChild(this.note("bad", msg.headline, msg.detail));
    };
    const quiet = setTimeout(() => this.close(null), FIRST_REPORT_MS);
    const unsubscribe = remoteStatus.subscribe((k, entry) => {
      if (k !== key) return;
      clearTimeout(quiet);
      onEntry(entry);
    });
    this.unfollow = () => {
      clearTimeout(quiet);
      unsubscribe();
    };
    // Already up: a workspace on this host was connected before this one.
    if (remoteStatus.get(conn)?.state === "connected") this.close(null);
  }

  // Run a fix, then immediately re-probe — the step that closes the loop. The
  // fix's own failure is shown in place and the loop stays where it was, so a
  // wrong passphrase re-renders the passphrase field rather than starting over.
  async runFix(label, fn) {
    this.setBusy(true, label);
    try {
      await fn();
    } catch (e) {
      this.setBusy(false);
      this.render();
      return this.showError(String(e), true);
    }
    this.setBusy(false);
    await this.runProbe();
  }

  render() {
    this.result.replaceChildren();
    // Buttons and the Enter binding belong to the state being replaced.
    this.fixButtons = [];
    this.enterAction = null;
    const p = this.probe;
    if (!p) return;

    // Always show how the input was interpreted — a wrong user or an
    // unexpected key from ~/.ssh/config is visible here without a failure.
    const idents = p.identities.length ? p.identities.join(", ") : "no key files found";
    const summary = div(
      "ssh-summary",
      `${p.user}@${p.hostname}:${p.port} · ${idents}` + (p.fromConfig ? " · via ~/.ssh/config" : ""),
    );
    this.result.appendChild(summary);

    const d = p.diagnosis;
    const state = this[`state_${d.kind}`];
    if (state) state.call(this, d);
    else this.showError(`Unexpected result: ${d.kind}`);
  }

  // --- One method per diagnosis: cause, then the single fix for it ---

  // Resolve the server's home before closing: it is where the folder picker
  // starts, and asking for it is the new server's first command, so its
  // server connect starts here while the modal can still show the stages.
  async state_ok(d) {
    this.result.appendChild(this.note("ok", `Connected using ${d.method}.`));
    // SSH works now (a key added, a host key trusted): a workspace on this
    // host whose connect failed waits for a Retry, so run it. Awaited, so a
    // new server's home lookup below rides the fresh connect rather than
    // getting the old failure back.
    await retryIfDown(this.anchor?.connection ?? this.conn(), { invoke, store: remoteStatus });
    // Checking an existing workspace: nothing to resolve and nothing to hand
    // back, so the note above is the whole answer and the modal stays open.
    if (this.anchor) return;
    const conn = this.conn();
    this.setBusy(true, "Finding home folder…");
    let path;
    try {
      path = await invoke("ssh_realpath", { conn, path: "~" });
    } catch (e) {
      this.setBusy(false);
      return this.showError(`Can't open the home folder on ${conn.host}: ${e}`, true);
    }
    this.setBusy(false);
    const name = this.nameInput?.value.trim();
    this.done({ ...conn, path, ...(name ? { name } : {}) });
    this.follow(conn);
  }

  state_tcp(d) {
    this.result.appendChild(
      this.note("bad", `Couldn't reach ${this.probe.hostname}:${this.probe.port}.`, d.detail),
    );
    this.hostInput.focus();
  }

  state_hostKeyUnknown(d) {
    this.result.appendChild(
      this.note(
        "warn",
        "This host isn't in your known_hosts yet.",
        `Fingerprint: ${d.fingerprint}\nTrust it only if that matches the host you expect.`,
      ),
    );
    this.fix("Trust and connect", () => this.runProbe(true));
  }

  state_hostKeyChanged(d) {
    // Deliberately the one state with no one-click fix. A changed host key is
    // either a rebuilt server or a machine-in-the-middle, and we can't tell
    // which — so the user confirms, and the old key is removed explicitly.
    this.result.appendChild(
      this.note(
        "bad",
        "This host's key has CHANGED.",
        `Now offering: ${d.fingerprint}\n` +
          "That happens when a server is rebuilt — but it's also what an " +
          "intercepted connection looks like. Verify the new fingerprint out " +
          "of band before continuing.",
      ),
    );
    this.fix("Remove the old key and retry", async () => {
      const ok = await confirmDialog({
        title: `Remove the saved host key for ${this.probe.hostname}?`,
        body: "Only do this once you've verified the new fingerprint out of band.",
        confirmLabel: "Remove key",
        danger: true,
      });
      if (!ok) return;
      await this.runFix("Removing old host key…", () =>
        invoke("ssh_forget_host_key", { hostname: this.probe.hostname, port: this.probe.port }),
      );
    });
  }

  state_noIdentities() {
    this.result.appendChild(
      this.note(
        "warn",
        isMacHere ? "No SSH key found on this Mac." : "No SSH key found on this machine.",
        "One ed25519 key gets created in ~/.ssh.",
      ),
    );
    this.fix("Generate a key", () => this.runFix("Generating key…", () => invoke("ssh_keygen")));
  }

  state_keyEncrypted(d) {
    this.result.appendChild(
      this.note(
        "warn",
        `${d.path} is locked.`,
        isMacHere
          ? "Unlocking adds it to ssh-agent and saves it in your Keychain, so this " +
            "is a one-time step for every future connection."
          : "Unlocking adds it to ssh-agent, which keeps it until you sign out.",
      ),
    );
    const pass = this.secretField("Passphrase for this key");
    this.fix("Unlock key", () => {
      if (!pass.value) return pass.focus();
      const passphrase = pass.value;
      pass.value = "";
      return this.runFix("Unlocking key…", () => invoke("ssh_agent_add", { path: d.path, passphrase }));
    });
  }

  state_authRejected(d) {
    const identity = d.tried[0] || this.probe.identities[0];
    this.result.appendChild(
      this.note(
        "warn",
        `${this.probe.hostname} doesn't recognize your key.`,
        `Tried: ${d.tried.join(", ")}\n` +
          `It needs ${identity}.pub in ~/.ssh/authorized_keys on the host.`,
      ),
    );

    if (d.offersPassword) {
      // The one and only password in this app. It authenticates a single
      // throwaway connection whose entire purpose is appending the public key,
      // then goes out of scope. It is never persisted and never becomes the
      // anchor's credential — the anchor reconnects with the key.
      const pw = this.secretField(`Password for ${this.probe.user}@${this.probe.hostname}`);
      this.result.appendChild(
        div("ssh-hint", "Used once to install your key, then discarded. Not saved."),
      );
      this.fix("Install key and connect", () => {
        if (!pw.value) return pw.focus();
        const password = pw.value;
        pw.value = "";
        return this.runFix("Installing key…", async () => {
          const pubkey = await invoke("ssh_pubkey", { path: identity });
          await invoke("ssh_install_key", { conn: this.conn(), password, pubkey });
        });
      });
    } else {
      this.result.appendChild(
        div("ssh-hint", "This host doesn't accept passwords, so the key has to be added by hand."),
      );
    }

    // Always available, and the only route when password auth is off: copy the
    // public key and paste it into the host's authorized_keys yourself.
    this.fix("Copy public key", async () => {
      try {
        const pubkey = await invoke("ssh_pubkey", { path: identity });
        await copyText(pubkey);
        this.showError("Public key copied — append it to ~/.ssh/authorized_keys on the host.", true);
      } catch (e) {
        this.showError(String(e), true);
      }
    });
  }

  // --- Rendering helpers ---

  // A cause block: headline plus optional detail. `tone` drives the accent
  // stripe (ok / warn / bad).
  note(tone, title, detail) {
    const box = div(`ssh-note ssh-${tone}`);
    box.appendChild(div("ssh-note-title", title));
    if (detail) box.appendChild(div("ssh-note-detail", detail));
    return box;
  }

  // The single fix button for the current state. Also becomes what Enter does
  // while a fix's own input has focus.
  fix(label, run) {
    const btn = mkBtn(label, "modal-btn fix", () => run());
    this.result.appendChild(btn);
    // The first fix in a state is the primary one, so Enter runs that rather
    // than a secondary like "Copy public key".
    if (!this.enterAction) this.enterAction = run;
    this.fixButtons.push(btn);
    return btn;
  }

  // A password/passphrase input. Never given a name or autocomplete hint, so
  // no password manager or webview autofill tries to persist it.
  secretField(label) {
    const row = div("ssh-field secret");
    row.appendChild(el("label", null, label));
    const input = el("input");
    input.type = "password";
    input.autocomplete = "off";
    row.appendChild(input);
    this.result.appendChild(row);
    setTimeout(() => input.focus(), 0);
    return input;
  }

  showError(msg, keep) {
    if (!keep) this.result.replaceChildren();
    this.result.appendChild(this.note("bad", msg));
  }

  setBusy(busy, label) {
    this.busy = busy;
    this.connectBtn.disabled = busy;
    this.connectBtn.textContent = busy ? label || "Working…" : "Connect";
    for (const b of this.fixButtons || []) b.disabled = busy;
  }

  close(value) {
    if (this.closed) return;
    this.closed = true;
    this.unfollow?.();
    this.unmountStages?.();
    document.removeEventListener("keydown", this.onKey, true);
    this.releaseDialog?.();
    this.overlay.remove();
    this.done(value);
    this.onClose?.();
  }
}
