// Open in term.hut from Spaces: the termhut://clone link, from the browser
// to a checkout on this computer, opened (docs/plans/spaces-open.md,
// "term.hut").
//
// The backend queues each link it is handed (src-tauri/src/spaces_link.rs,
// like a Finder open: the event is a nudge, the queue is the truth) and
// refuses one whose forge isn't https. Here, a forge's first link asks once
// whether to open from it, and then one small panel walks the steps
// (spacesLink.js LINK_STEPS):
//
//   key      ~/.ssh/id_ed25519, made if missing (spaces_key), handed to
//            Spaces with the ticket (spaces_redeem), which answers the
//            repository, the launch and the user
//   folder   the native folder picker, every time, starting where the last
//            one for this forge was chosen (spaces_start_folder)
//   clone    clone into the folder, or open the checkout already there, and
//            carry out the launch on a clean tree (spaces_clone)
//   open     anchor the folder as File › Open does, and for edit_file open
//            the file at its line
//
// A failed step shows the server's words and Retry, which picks up at that
// step: the ticket is spent once Spaces answers, so a later step's Retry
// never redeems it again.
import { invoke, listen } from "./tauri.js";
import { div, el, mkBtn } from "./dom.js";
import { toast, confirmDialog } from "./toast.js";
import { asDialog } from "./a11y.js";
import { anchorFolder, anchorsSettled, isTrustedForge, trustForge } from "./anchors.js";
import { openInEditor } from "./editor.js";
import {
  LINK_STEPS, stepRows, panelTitle, pickerTitle, forgeHost, trustQuestion, lastFolder, rememberFolder,
  openTarget, dirtyNote,
} from "./spacesLink.js";

/// Desktop only: the link came from this machine's browser.
export function initSpacesLink({ showTerminal } = {}) {
  if (!window.__TAURI__) return;
  if (showTerminal) revealTerminal = showTerminal;
  listen("spaces://clone", drain);
  drain();
}

// One launch at a time: a second link waits for the first panel to close.
let running = Promise.resolve();

async function drain() {
  let items;
  try {
    items = await invoke("take_pending_spaces_links");
  } catch (e) {
    console.error("take_pending_spaces_links failed", e);
    return;
  }
  for (const item of items) {
    // A line link (#25) goes at once: it never waits behind a clone panel.
    if (item.pane) {
      goToLine(item);
      continue;
    }
    running = running.then(() => (item.error ? toast(item.error, "err", 8000) : openFromSpaces(item)));
  }
  await running;
}

/// termhut://pane/<id>?line=<n> (lineLinks.js): the backend has put the
/// window up; bring the terminal forward and the pane's line into view.
/// Dynamic import: terminals.js reaches this module's imports in turn.
let revealTerminal = () => {};
async function goToLine({ pane, line }) {
  const { revealLine } = await import("./terminals.js");
  revealTerminal();
  const how = revealLine(pane, line);
  if (how === false) toast("That terminal isn't open in this workspace.", "err", 6000);
  else if (how === "trimmed") toast(`Line ${line} has scrolled out of the scrollback — showing the top.`, "info", 6000);
  else if (how === "past") toast(`That terminal hasn't reached line ${line} yet — showing the bottom.`, "info", 6000);
}

/// Ask about a forge the first time, then walk the steps.
async function openFromSpaces({ forge, ticket }) {
  if (!isTrustedForge(forge)) {
    const ok = await confirmDialog({
      title: trustQuestion(forge),
      body: `term.hut will add this computer's key to your account at ${forgeHost(forge)} and clone repositories from it to this computer.`,
      confirmLabel: "Open",
    });
    if (!ok) return;
    await trustForge(forge);
  }
  await new LinkPanel(forge, ticket).run();
}

class LinkPanel {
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
    this.panel = div("modal ssh-modal spaces-link");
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
      while (this.at < LINK_STEPS.length) {
        if (this.closed) return;
        this.paint();
        await this[`step_${LINK_STEPS[this.at].id}`]();
        this.at += 1;
      }
    } catch (e) {
      if (this.closed) return;
      this.paint(true);
      const box = div("ssh-note ssh-bad");
      box.appendChild(div("ssh-note-title", `${LINK_STEPS[this.at].label} failed`));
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
    if (this.ctx.resp) return; // redeemed already: the ticket is spent
    this.ctx.key ??= await invoke("spaces_key");
    this.ctx.resp = await invoke("spaces_redeem", {
      forge: this.forge,
      ticket: this.ticket,
      publicKey: this.ctx.key?.publicKey ?? null,
      device: this.ctx.key?.device ?? null,
    });
    this.title.textContent = panelTitle(this.ctx.resp.repo);
  }

  async step_folder() {
    const { repo } = this.ctx.resp;
    const defaultPath = await invoke("spaces_start_folder", {
      last: lastFolder(localStorage, this.forge),
      owner: repo.owner,
    });
    const picked = await window.__TAURI__.dialog.open({
      directory: true,
      multiple: false,
      title: pickerTitle(repo),
      defaultPath,
    });
    if (!picked || typeof picked !== "string") throw "No folder chosen.";
    rememberFolder(localStorage, this.forge, picked);
    this.ctx.chosen = picked;
  }

  async step_clone() {
    const { chosen, resp } = this.ctx;
    this.ctx.result = await invoke("spaces_clone", { chosen, resp, keySent: !!resp.key });
  }

  async step_open() {
    const { resp, result } = this.ctx;
    const target = openTarget(resp.launch, result.root);
    await anchorFolder(target.folder);
    if (result.dirty) toast(dirtyNote(target.folder), "info", 8000);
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
