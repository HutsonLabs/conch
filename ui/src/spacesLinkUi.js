// Open in term.hut from Spaces: the termhut://clone link, from the browser
// to a checkout on this computer or on a server, opened as a project there
// (docs/plans/spaces-open.md, "term.hut").
//
// The backend queues each link it is handed (src-tauri/src/spaces_link.rs,
// like a Finder open: the event is a nudge, the queue is the truth) and
// refuses one whose forge isn't https. Here, one sheet says where the clone
// goes, with defaults that usually need nothing but its one button:
//
//   Clone from <forge> onto <place> in <folder>      [Change…]
//   term.hut will add <place>'s key to your account at <forge>.  (first link)
//                                              [Cancel]  [Trust & Clone]
//
// The place is the one this forge's last clone went to, else the active
// project's (its server, or this computer), else the only server; the
// folder the last one used there, else ~/code (a server's first usual
// checkout root, servers.js DISCOVERY_ROOTS). The repository goes in
// <folder>/<name>, or a checkout of it already there is opened instead
// (spaces_link.rs clone_target). The repository can't be named before the
// button: the link carries only a ticket, and its redeem must wait for the
// place, whose key it posts. A forge's first link folds the trust question
// into the sheet rather than asking it in a dialog of its own.
//
// Change… shows every place — "This Mac" only where there is one
// (platform.js hasLocalMachine; never on the iPad) and every saved server —
// and the folder: the native picker on this computer, a typed path on a
// server (`~` is its home).
//
// The button turns the sheet into the steps (spacesLink.js LINK_STEPS):
//
//   key      this computer: ~/.ssh/id_ed25519, made if missing (spaces_key),
//            handed to Spaces with the ticket (spaces_redeem); a server: its
//            own ~/.ssh/id_ed25519 and its name, made and read on the server
//            and redeemed with (spaces_server_redeem). Spaces answers the
//            repository, the launch and the user
//   folder   the sheet's choice, confirmed
//   clone    clone into the folder, or open the checkout already there, and
//            carry out the launch on a clean tree (spaces_clone, or
//            spaces_server_clone over the server's SSH connection)
//   open     anchor the folder as File › Open does, or as a project on the
//            server (anchors.js anchorRemote), and for edit_file open the
//            file at its line
//
// A failed step shows the server's words and Retry, which picks up at that
// step: the ticket is spent once Spaces answers, so a later step's Retry
// never redeems it again.
import { invoke, listen } from "./tauri.js";
import { div, el, mkBtn } from "./dom.js";
import { toast } from "./toast.js";
import { asDialog } from "./a11y.js";
import {
  anchorFolder, anchorRemote, anchorsSettled, anchorsSnapshot, activeAnchor, isTrustedForge, trustForge, localLabel,
} from "./anchors.js";
import { openInEditor } from "./editor.js";
import { hasLocalMachine } from "./platform.js";
import { serverGroups } from "./servers.js";
import { hostKey, LOCAL_HOST } from "./hostPaths.js";
import {
  LINK_STEPS, stepRows, panelTitle, pickerTitle, lastFolder, rememberFolder, lastPlace, rememberPlace,
  clonePlaces, defaultPlace, serverFolder, sheetWords, chosenFolder, placeLabel, openTarget, dirtyNote,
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

/// One link: the sheet, then the steps, in one panel. Resolves once it is
/// gone (opened, or closed by the user). Exported for the e2e suite, which
/// hands it a link the way drain does.
export async function openFromSpaces({ forge, ticket }) {
  await new LinkPanel(forge, ticket).run();
}

/// Settle `p`, or give up with `fallback` after `ms`: a default folder is
/// worth a moment's wait, never a sheet that won't open.
const within = (p, ms, fallback) =>
  Promise.race([p.catch(() => fallback), new Promise((r) => setTimeout(() => r(fallback), ms))]);

class LinkPanel {
  constructor(forge, ticket) {
    this.forge = forge;
    this.ticket = ticket;
    this.at = 0;
    this.ctx = {};
    // Per place key: { folder, home } once its default is known, and
    // whether the field has been edited since (an edit is never replaced).
    this.folders = new Map();
    const { servers, anchors } = anchorsSnapshot();
    this.places = clonePlaces({
      local: hasLocalMachine,
      localLabel: localLabel(),
      servers: serverGroups(servers, anchors).map((g) => g.conn),
    });
    const active = activeAnchor();
    this.place = defaultPlace(this.places, {
      last: lastPlace(localStorage, forge),
      active: active ? hostKey(active.connection ?? null) : null,
    });
    this.trusted = isTrustedForge(forge);
  }

  run() {
    return new Promise((resolve) => {
      this.resolve = resolve;
      this.build();
      if (!this.place) {
        this.showError("No place to clone to", "Add a server first: every project on this device lives on one.");
        return;
      }
      this.choose(this.place);
    });
  }

  build() {
    this.overlay = div("modal-overlay");
    this.panel = div("modal ssh-modal spaces-link");
    this.overlay.appendChild(this.panel);
    this.title = el("h2", "modal-title", sheetWords({ forge: this.forge }).title);
    this.panel.appendChild(this.title);

    // The sheet: one line, Change…, the trust line on a first link.
    this.sheet = div("spaces-sheet");
    const summary = div("spaces-summary");
    this.line = div("spaces-line");
    this.changeBtn = mkBtn("Change…", "modal-btn spaces-change", () => this.showChange());
    summary.append(this.line, this.changeBtn);
    this.sheet.appendChild(summary);
    this.change = div("spaces-change-box");
    this.change.hidden = true;
    this.placeList = div("spaces-places");
    this.placeList.setAttribute("role", "radiogroup");
    this.placeList.setAttribute("aria-label", "Clone onto");
    for (const p of this.places) {
      const label = el("label", "spaces-place");
      const radio = el("input");
      radio.type = "radio";
      radio.name = "spaces-place";
      radio.value = p.key;
      radio.addEventListener("change", () => radio.checked && this.choose(p));
      label.append(radio, document.createTextNode(` ${p.label}`));
      label.dataset.place = p.key;
      this.placeList.appendChild(label);
    }
    const field = div("ssh-field spaces-folder");
    field.appendChild(el("label", null, "Folder"));
    this.folderInput = el("input");
    this.folderInput.spellcheck = false;
    this.folderInput.autocapitalize = "off";
    this.folderInput.setAttribute("aria-label", "Folder");
    this.folderInput.addEventListener("input", () => {
      const f = this.folders.get(this.place.key);
      if (f) Object.assign(f, { folder: this.folderInput.value, edited: true });
      this.paintSheet();
    });
    this.folderInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !this.primaryBtn.disabled) this.primaryBtn.click();
    });
    this.pickBtn = mkBtn("Choose…", "modal-btn", () => this.pickLocal());
    field.append(this.folderInput, this.pickBtn);
    this.change.append(this.placeList, field);
    this.sheet.appendChild(this.change);
    this.trustLine = div("spaces-trust");
    this.sheet.appendChild(this.trustLine);
    this.panel.appendChild(this.sheet);

    // The steps, once the button is pressed.
    this.list = el("ol", "connect-stages");
    this.list.setAttribute("aria-label", "Steps");
    this.list.setAttribute("aria-live", "polite");
    this.list.hidden = true;
    this.panel.appendChild(this.list);
    this.result = div("ssh-result");
    this.panel.appendChild(this.result);
    const actions = div("modal-actions");
    this.closeBtn = mkBtn("Cancel", "modal-btn", () => this.close());
    this.primaryBtn = mkBtn("Clone", "modal-btn primary spaces-go", () => this.go());
    this.retryBtn = mkBtn("Retry", "modal-btn primary", () => this.walk());
    this.retryBtn.hidden = true;
    actions.append(this.closeBtn, this.primaryBtn, this.retryBtn);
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
  }

  /// Stand the sheet on `place`, its folder the one remembered or found
  /// for it (the button waits for that, briefly).
  async choose(place) {
    this.place = place;
    for (const r of this.placeList.querySelectorAll("input")) r.checked = r.value === place.key;
    this.pickBtn.hidden = !!place.conn;
    this.folderInput.readOnly = !place.conn;
    if (!this.folders.has(place.key)) {
      this.folders.set(place.key, { folder: "", home: null, loading: true });
      this.paintSheet();
      Object.assign(this.folders.get(place.key), await this.defaultFolder(place), { loading: false });
    }
    if (this.place !== place) return; // another was chosen meanwhile
    this.folderInput.value = this.folders.get(place.key).folder;
    this.paintSheet();
    if (this.change.hidden) this.primaryBtn.focus();
  }

  /// `{ folder, home }` for `place`: the folder last used there for this
  /// forge, else this computer's picker start (spaces_start_folder) or the
  /// server's usual checkout root under its home (spacesLink.js serverFolder).
  async defaultFolder(place) {
    const last = lastFolder(localStorage, this.forge, place.key);
    if (!place.conn) {
      const folder = last ?? (await within(invoke("spaces_start_folder", { last: null, owner: "" }), 3000, "~"));
      return { folder, home: null };
    }
    const conn = place.conn;
    const home = await within(invoke("ssh_realpath", { conn, path: "~" }), 4000, null);
    if (last) return { folder: last, home };
    const entries = home
      ? await within(invoke("fs_list", { path: home, conn, includeIgnored: true }).then((r) => r?.entries ?? []), 4000, [])
      : [];
    return { folder: serverFolder(home, entries), home };
  }

  paintSheet() {
    const f = this.folders.get(this.place?.key);
    const w = sheetWords({ forge: this.forge, place: this.place, folder: f?.loading ? "" : f?.folder, trusted: this.trusted });
    this.line.textContent = w.line;
    this.trustLine.textContent = w.trust ?? "";
    this.trustLine.hidden = !w.trust;
    this.primaryBtn.textContent = w.primary;
    this.primaryBtn.disabled = !f || f.loading || !chosenFolder(f.folder);
  }

  showChange() {
    this.change.hidden = false;
    this.changeBtn.hidden = true;
    (this.place?.conn ? this.folderInput : this.placeList.querySelector("input:checked"))?.focus();
  }

  /// This computer's folder: the native picker, starting at the field's.
  async pickLocal() {
    const picked = await window.__TAURI__?.dialog?.open({
      directory: true,
      multiple: false,
      title: pickerTitle(null),
      defaultPath: this.folderInput.value || undefined,
    });
    if (!picked || typeof picked !== "string") return;
    Object.assign(this.folders.get(LOCAL_HOST), { folder: picked, edited: true });
    this.folderInput.value = picked;
    this.paintSheet();
  }

  /// The button: trust the forge if this is its first link, remember the
  /// choice for the next one, and walk the steps.
  async go() {
    const place = this.place;
    const f = this.folders.get(place.key);
    const folder = chosenFolder(f.folder, f.home);
    if (!folder) return;
    this.primaryBtn.disabled = true;
    if (!this.trusted) {
      await trustForge(this.forge);
      this.trusted = true;
    }
    rememberPlace(localStorage, this.forge, place.key);
    rememberFolder(localStorage, this.forge, f.folder.trim(), place.key);
    this.ctx.place = place;
    this.ctx.chosen = folder;
    this.sheet.hidden = true;
    this.primaryBtn.hidden = true;
    this.list.hidden = false;
    this.title.textContent = panelTitle(null);
    this.walk();
  }

  paint(failed = false) {
    this.list.replaceChildren();
    for (const row of stepRows(this.at, failed)) {
      // The folder row confirms the sheet's choice rather than asking again.
      const label = row.id === "folder" && this.ctx.chosen
        ? `${row.label} — ${this.ctx.chosen} on ${placeLabel(this.ctx.place)}`
        : row.label;
      const item = el("li", `connect-stage ${row.state}`, label);
      item.dataset.state = row.state;
      item.dataset.step = row.id;
      this.list.appendChild(item);
    }
  }

  showError(title, detail) {
    const box = div("ssh-note ssh-bad");
    box.appendChild(div("ssh-note-title", title));
    box.appendChild(div("ssh-note-detail", detail));
    this.result.appendChild(box);
    this.closeBtn.textContent = "Close";
    this.sheet.hidden = true;
    this.primaryBtn.hidden = true;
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
      this.showError(`${LINK_STEPS[this.at].label} failed`, String(e));
      this.retryBtn.hidden = false;
      this.retryBtn.focus();
      return;
    }
    this.paint();
    this.close();
  }

  async step_key() {
    if (this.ctx.resp) return; // redeemed already: the ticket is spent
    const { conn } = this.ctx.place;
    if (conn) {
      // The server's own key and name, made and read there.
      this.ctx.resp = await invoke("spaces_server_redeem", { conn, forge: this.forge, ticket: this.ticket });
    } else {
      this.ctx.key ??= await invoke("spaces_key");
      this.ctx.resp = await invoke("spaces_redeem", {
        forge: this.forge,
        ticket: this.ticket,
        publicKey: this.ctx.key?.publicKey ?? null,
        device: this.ctx.key?.device ?? null,
      });
    }
    this.title.textContent = panelTitle(this.ctx.resp.repo);
  }

  /// Chosen on the sheet already: its row (paint) says where.
  async step_folder() {}

  async step_clone() {
    const { chosen, resp, place } = this.ctx;
    this.ctx.result = place.conn
      ? await invoke("spaces_server_clone", { conn: place.conn, chosen, resp, keySent: !!resp.key })
      : await invoke("spaces_clone", { chosen, resp, keySent: !!resp.key });
  }

  async step_open() {
    const { resp, result, place } = this.ctx;
    const target = openTarget(resp.launch, result.root);
    if (place.conn) await anchorRemote(place.conn, target.folder);
    else await anchorFolder(target.folder);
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
