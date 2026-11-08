// "Also allow over Tailscale" (#66): one host's switch in the Connection…
// dialog (sshModal.js) and the phone's server sheet (mobileServerSheet.js).
//
// The backend's `remote_tailnet {conn, on?, name?, port?, check?}` owns it
// (src-tauri/src/remote/tailnet.rs): turning it on runs `hut-server tailnet
// on` on the host and keeps the host's tailnet address; this device's
// session then tries that address before its usual connection, and falls
// back to it. Off is the default: no answer yet, or a failed one, reads as
// off. Nothing here stores anything.
//
// `TailnetToggle` is the logic, DOM-free so bun can test it: it calls the
// backend and hands `render` what to show, `{ checked, busy, note }`, where
// `note` is `{ tone, title, detail? }` (the dialog's ssh-note tones) or
// null. `mountTailnetToggle` is the checkbox row that draws it.
import { div, el } from "./dom.js";

/// What the dialog says about a `remote_tailnet` answer.
export function tailnetNote(state) {
  if (state?.error) return { tone: "bad", title: "Couldn't change it.", detail: state.error };
  if (!state?.on) return null;
  const at = `${state.name}:${state.port}`;
  const who = state.owner ? `Only ${state.owner}'s Tailscale devices are let in.` : undefined;
  const c = state.check;
  if (!c) return { tone: "ok", title: `Also reached over Tailscale at ${at}.`, detail: who };
  if (c.ok) return { tone: "ok", title: `Reached over Tailscale at ${at}.`, detail: who };
  // Reachable or not, nothing answering is the usual case while no window
  // that started the host's server is connected: say so plainly.
  if (!c.reachable) {
    return {
      tone: "warn",
      title: `On, but nothing answers at ${at} right now.`,
      detail: `${c.text}\nThe host only listens while a term.hut that connects to it the usual way is connected.`,
    };
  }
  return { tone: "bad", title: `${at} turned this device away.`, detail: c.text };
}

export class TailnetToggle {
  /// `invoke`: the backend call; `conn`: the host; `render(view)`: draw.
  constructor({ invoke, conn, render }) {
    this.invoke = invoke;
    this.conn = conn;
    this.render = render;
    this.state = { on: false };
    this.busy = false;
    this.draw();
  }

  view() {
    return { checked: !!this.state.on, busy: this.busy, note: tailnetNote(this.state) };
  }

  draw() {
    this.render(this.view());
  }

  /// Read this device's setting for the host, checking the listener when on.
  async load() {
    try {
      // An app or browser without the command answers nothing: off.
      this.state = (await this.invoke("remote_tailnet", { conn: this.conn, check: true })) ?? { on: false };
    } catch {
      this.state = { on: false };
    }
    this.draw();
  }

  /// Turn it on (`name`/`port`: by hand, where the host can't be asked) or
  /// off. A failure leaves it as it was, with the reason.
  async set(on, { name, port } = {}) {
    if (this.busy) return;
    const was = this.state;
    this.busy = true;
    this.state = { ...was, on };
    this.draw();
    try {
      const args = { conn: this.conn, on, ...(name ? { name } : {}), ...(port ? { port } : {}) };
      this.state = (await this.invoke("remote_tailnet", args)) ?? { ...was, check: undefined };
    } catch (e) {
      this.state = { ...was, check: undefined, error: String(e) };
    }
    this.busy = false;
    this.draw();
  }
}

/// The checkbox row (and its note) for `conn`, appended to `parent`.
export function mountTailnetToggle(parent, conn, { invoke }) {
  const row = div("ssh-field tailnet-toggle");
  const label = el("label");
  const box = el("input");
  box.type = "checkbox";
  label.append(box, document.createTextNode(" Also allow over Tailscale"));
  row.appendChild(label);
  const noteBox = div("tailnet-note");
  parent.append(row, noteBox);
  const toggle = new TailnetToggle({
    invoke,
    conn,
    render: ({ checked, busy, note }) => {
      box.checked = checked;
      box.disabled = busy;
      noteBox.replaceChildren();
      if (busy) noteBox.appendChild(div("ssh-hint", checked ? "Turning it on…" : "Turning it off…"));
      else if (note) {
        const n = div(`ssh-note ssh-${note.tone}`);
        n.appendChild(div("ssh-note-title", note.title));
        if (note.detail) n.appendChild(div("ssh-note-detail", note.detail));
        noteBox.appendChild(n);
      }
    },
  });
  box.addEventListener("change", () => toggle.set(box.checked));
  toggle.load();
  return toggle;
}
