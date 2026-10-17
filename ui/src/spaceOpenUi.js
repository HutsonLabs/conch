// Open in term.hut from Spaces: the termhut://open link, from the browser
// to an open folder on the user's space (docs/plans/spaces-open.md,
// "term.hut").
//
// The backend queues each link it is handed (src-tauri/src/space_open.rs,
// like a Finder open: the event is a nudge, the queue is the truth) and
// refuses one whose forge isn't https. Here, a forge's first link asks once
// whether to open from it, and then one small panel walks the steps
// (spaceOpen.js SPACE_STEPS):
//
//   key      ~/.ssh/id_ed25519, made if missing (space_key)
//   start    redeem the ticket, waiting out the space's start; the backend
//            pins its host key (space_redeem), and the space is saved as a
//            server of kind "space"
//   connect  ssh_probe, then the space's home through hut-server, which
//            installs it as on any server
//   clone    clone into the workdir, or bring a clean checkout to the ref
//            (space_checkout)
//   open     anchor the folder, and for edit_file open the file at its line
//
// A failed step shows the server's words and Retry, which picks up at that
// step: the ticket is spent once the space answers, so a later step's Retry
// never redeems it again.
import { invoke, listen } from "./tauri.js";
import { div, el, mkBtn } from "./dom.js";
import { toast, confirmDialog } from "./toast.js";
import { asDialog } from "./a11y.js";
import { anchorRemote, anchorsSettled, isTrustedForge, trustForge, saveServer } from "./anchors.js";
import { openInEditor } from "./editor.js";
import {
  SPACE_STEPS, stepRows, panelTitle, forgeHost, trustQuestion, spaceConn, spaceServer, openTarget, probeFailure,
} from "./spaceOpen.js";

/// Desktop only: the link came from this machine's browser.
export function initSpaceOpen() {
  if (!window.__TAURI__) return;
  listen("space://open", drain);
  drain();
}

// One launch at a time: a second link waits for the first panel to close.
let running = Promise.resolve();

async function drain() {
  let items;
  try {
    items = await invoke("take_pending_space_links");
  } catch (e) {
    console.error("take_pending_space_links failed", e);
    return;
  }
  for (const item of items) {
    running = running.then(() => (item.error ? toast(item.error, "err", 8000) : openFromSpaces(item)));
  }
  await running;
}

/// Ask about a forge the first time, then walk the steps.
async function openFromSpaces({ forge, ticket }) {
  if (!isTrustedForge(forge)) {
    const ok = await confirmDialog({
      title: trustQuestion(forge),
      body: `term.hut will add this computer's key to your account at ${forgeHost(forge)} and open repositories on your space there.`,
      confirmLabel: "Open",
    });
    if (!ok) return;
    await trustForge(forge);
  }
  await new SpacePanel(forge, ticket).run();
}

class SpacePanel {
  constructor(forge, ticket) {
    this.forge = forge;
    this.ticket = ticket;
    this.at = 0;
    this.ctx = {};
  }

  /// Resolves once the panel is gone (opened, or closed by the user).
  run() {
    return new Promise((resolve) => {
      this.resolve = resolve;
      this.build();
      this.walk();
    });
  }

  build() {
    this.overlay = div("modal-overlay");
    this.panel = div("modal ssh-modal space-open");
    this.overlay.appendChild(this.panel);
    this.title = el("h2", "modal-title", panelTitle(null));
    this.panel.appendChild(this.title);
    this.list = el("ol", "connect-stages");
    this.list.setAttribute("aria-label", "Steps");
    this.list.setAttribute("aria-live", "polite");
    this.panel.appendChild(this.list);
    this.result = div("ssh-result");
    this.panel.appendChild(this.result);
    const actions = div("modal-actions");
    this.closeBtn = mkBtn("Cancel", "modal-btn", () => this.close());
    this.retryBtn = mkBtn("Retry", "modal-btn primary", () => this.walk());
    this.retryBtn.hidden = true;
    actions.append(this.closeBtn, this.retryBtn);
    this.panel.appendChild(actions);
    this.onKey = (e) => {
      if (e.key === "Escape" && !document.querySelector(".confirm-overlay")) {
        e.stopPropagation();
        this.close();
      }
    };
    document.addEventListener("keydown", this.onKey, true);
    document.body.appendChild(this.overlay);
    this.release = asDialog(this.overlay, this.panel);
    this.paint();
  }

  paint(failed = false) {
    this.list.replaceChildren();
    for (const row of stepRows(this.at, failed)) {
      const item = el("li", `connect-stage ${row.state}`, row.label);
      item.dataset.state = row.state;
      this.list.appendChild(item);
    }
  }

  /// Run the steps from the current one. A step that throws stops here
  /// with its words and Retry.
  async walk() {
    this.result.replaceChildren();
    this.retryBtn.hidden = true;
    this.closeBtn.textContent = "Cancel";
    try {
      while (this.at < SPACE_STEPS.length) {
        if (this.closed) return;
        this.paint();
        await this[`step_${SPACE_STEPS[this.at].id}`]();
        this.at += 1;
      }
    } catch (e) {
      if (this.closed) return;
      this.paint(true);
      const box = div("ssh-note ssh-bad");
      box.appendChild(div("ssh-note-title", `${SPACE_STEPS[this.at].label} failed`));
      box.appendChild(div("ssh-note-detail", String(e)));
      this.result.appendChild(box);
      this.retryBtn.hidden = false;
      this.closeBtn.textContent = "Close";
      this.retryBtn.focus();
      return;
    }
    this.paint();
    this.close();
  }

  async step_key() {
    this.ctx.key = await invoke("space_key");
  }

  async step_start() {
    const resp = await invoke("space_redeem", {
      forge: this.forge,
      ticket: this.ticket,
      publicKey: this.ctx.key?.publicKey ?? null,
      device: this.ctx.key?.device ?? null,
    });
    this.ctx.resp = resp;
    this.ctx.conn = spaceConn(resp.space);
    this.title.textContent = panelTitle(resp.launch);
    await saveServer(spaceServer(resp, this.forge));
  }

  async step_connect() {
    const { conn } = this.ctx;
    const probe = await invoke("ssh_probe", { conn, trustHostKey: false });
    const why = probeFailure(probe);
    if (why) throw why;
    // The first command on the space connects its hut-server (installing
    // it the first time), as the connect dialog's home lookup does.
    await invoke("ssh_realpath", { conn, path: "~" });
  }

  async step_clone() {
    const { conn, resp } = this.ctx;
    this.ctx.root = await invoke("space_checkout", {
      conn,
      workdir: resp.space.workdir,
      cloneUrl: resp.launch.clone_url,
      gitRef: resp.launch.ref ?? null,
    });
  }

  async step_open() {
    const { conn, resp, root } = this.ctx;
    const target = openTarget(resp.launch, root);
    await anchorRemote(conn, target.folder);
    if (!target.file) return;
    // The switch re-roots the editor first (see openWith.js).
    await anchorsSettled();
    await openInEditor(target.file, undefined, target.line ? { line: target.line, col: 1 } : undefined);
    window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    document.removeEventListener("keydown", this.onKey, true);
    this.release?.();
    this.overlay.remove();
    this.resolve();
  }
}
