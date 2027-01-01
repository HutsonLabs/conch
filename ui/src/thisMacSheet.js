// The This Mac sheet (thisMac.js has its words): the command to run in
// Terminal, which installs conch-server and hands its answer back so the sheet connects by itself, a
// field for the line it prints should it not, and Connect. Add server opens it
// first on an iPad app running on a Mac (mobileServerSheet.js), with a way on
// to the ordinary form.
import { invoke, listen } from "./tauri.js";
import { asDialog } from "./a11y.js";
import { div, el, mkBtn } from "./dom.js";
import { copyText } from "./clipboard.js";
import { toast } from "./toast.js";
import { saveServer } from "./anchors.js";
import { remoteStatus } from "./remoteUi.js";
import { retryIfDown } from "./remoteStatus.js";
import { isIpad, isMobile } from "./platform.js";
import { THIS_MAC, thisMacConn, thisMacReady, thisMacView } from "./thisMac.js";

let known = null;
let asking = null;

/// The backend's answer: `{ available, linked, outdated, taken, host, command }`, unavailable
/// anywhere but the touch app, or `{ error }` when the app's key can't be had.
/// Asked once; the sheet's own calls refresh it, and a failure is asked again.
export function thisMacStatus() {
  asking ??= isMobile ? askStatus() : Promise.resolve((known = { available: false, linked: false }));
  return asking;
}

const askStatus = () =>
  invoke("this_mac", {}).then(
    (s) => (known = s),
    (e) => {
      asking = null;
      return (known = { available: false, linked: false, error: String(e) });
    },
  );

/// How often the open sheet asks whether the command has answered.
const POLL_MS = 1200;

/// The answer if it is in (null: ask thisMacStatus). Lets Add server open in
/// the tap that asked for it, which is what brings the keyboard up.
export const thisMacKnown = () => known;

/// Whether This Mac is set up, as far as is known here.
export const thisMacLinked = () => !!known?.linked;

/// This Mac ready to be used: true once it is set up, asking for that with
/// the sheet when it isn't. False when the sheet was dismissed.
export async function ensureThisMac() {
  await thisMacStatus();
  return thisMacLinked() || !!(await openThisMacSheet());
}

/// Open the sheet. Resolves to This Mac's descriptor once it is connected to,
/// to null when dismissed, or to what `another` (Add another server) does.
export function openThisMacSheet({ another = null } = {}) {
  return new Promise((resolve) => {
    let closed = false;
    // The Mac's dialog on the iPad, a drawer on the phone.
    const overlay = div(isIpad ? "modal-overlay" : "m-scrim");
    const sheet = div(`${isIpad ? "modal" : "m-drawer"} m-server-sheet m-this-mac`);
    sheet.setAttribute("role", "dialog");
    sheet.setAttribute("aria-label", THIS_MAC);
    overlay.appendChild(sheet);
    const close = (value) => {
      if (closed) return;
      closed = true;
      clearInterval(poll);
      document.removeEventListener("keydown", onKey, true);
      release?.();
      overlay.remove();
      resolve(value);
    };
    const onKey = (e) => {
      if (e.key !== "Escape" || document.querySelector(".confirm-overlay")) return;
      e.stopPropagation();
      close(null);
    };

    const body = div("m-dbody");
    if (isIpad) sheet.append(el("h2", "modal-title", `Connect to ${THIS_MAC}`), body);
    else {
      const bar = div("m-shbar");
      bar.append(mkBtn("Cancel", "m-btn sm", () => close(null)), div("m-sht", THIS_MAC));
      sheet.append(div("m-grab"), bar, body);
    }

    const text = el("p", "m-this-mac-text");
    const step1 = div("m-field");
    step1.appendChild(el("label", null, "Run this in Terminal"));
    const command = el("code", "m-this-mac-cmd");
    const copy = mkBtn("Copy command", isIpad ? "modal-btn" : "m-btn", async () => {
      if (await copyText(known?.command ?? "")) toast("Command copied", "ok");
    });
    step1.append(command, copy);

    const step2 = div("m-field");
    const label = el("label", null, "Or paste what it prints");
    const paste = el("textarea", "m-inp m-this-mac-paste");
    paste.id = "this-mac-paste";
    label.htmlFor = paste.id;
    paste.rows = 3;
    paste.spellcheck = false;
    paste.autocapitalize = "off";
    paste.setAttribute("autocorrect", "off");
    step2.append(label, paste);

    const result = div("m-result");
    result.setAttribute("aria-live", "polite");
    const go = mkBtn("Connect", isIpad ? "modal-btn primary" : "m-btn primary wide", () => connect());
    const other = another && mkBtn("Add another server…", isIpad ? "modal-btn m-this-mac-other" : "m-btn wide", () => close(another()));
    body.append(text, step1, step2, result);
    if (isIpad) {
      const actions = div("modal-actions");
      actions.append(...(other ? [other] : []), mkBtn("Cancel", "modal-btn", () => close(null)), go);
      sheet.appendChild(actions);
    } else body.append(go, ...(other ? [other] : []));

    let busy = false;
    const draw = () => {
      const v = thisMacView(known, paste.value);
      text.textContent = v.text;
      command.textContent = v.command;
      step1.hidden = !v.command;
      copy.disabled = !v.command;
      paste.placeholder = v.paste;
      go.disabled = busy || !v.connect;
      go.setAttribute("aria-busy", String(busy));
      go.textContent = busy ? "Connecting…" : "Connect";
    };
    paste.addEventListener("input", draw);

    async function connect() {
      if (busy) return;
      busy = true;
      result.replaceChildren();
      draw();
      try {
        const identity = paste.value.trim();
        if (identity && !(thisMacReady(known) && !wasReady)) known = await invoke("this_mac", { identity });
        const conn = thisMacConn();
        await retryIfDown(conn, { invoke, store: remoteStatus });
        // Its first command makes the connection, and proves it.
        await invoke("ssh_realpath", { conn, path: "~" });
        if (closed) return;
        saveServer(conn);
        // The terminals of No project start there now (main.js).
        window.dispatchEvent(new Event("this-mac-ready"));
        close(conn);
      } catch (e) {
        const note = div("m-note bad");
        note.append(div("m-note-title", `Couldn't connect to ${THIS_MAC}`), div("m-note-detail", String(e)));
        result.appendChild(note);
      } finally {
        busy = false;
        draw();
      }
    }

    // The command hands its answer over by itself: connect when it has
    // (`taken`), also when This Mac was set up before and it was run again.
    const wasReady = thisMacReady(known);
    let polling = false;
    const poll = setInterval(async () => {
      if (busy || polling) return;
      polling = true;
      await askStatus();
      polling = false;
      if (closed || busy) return;
      draw();
      if (known.taken || (thisMacReady(known) && !wasReady)) connect();
    }, POLL_MS);

    draw();
    thisMacStatus().then(() => !closed && draw());
    document.addEventListener("keydown", onKey, true);
    overlay.addEventListener("mousedown", (e) => {
      if (e.target === overlay) close(null);
    });
    document.body.appendChild(overlay);
    const release = asDialog(overlay, sheet);
  });
}

/// What came of an older conch-server (this_mac.rs UPDATE_EVENT): one that
/// can't update itself is set up again here; one that failed to is said.
async function onUpdate({ state, error }) {
  if (state === "failed") return toast(`This Mac: ${error}`, "err");
  if (state !== "setup" || document.querySelector(".m-this-mac")) return;
  await askStatus();
  if (known?.outdated) openThisMacSheet();
}

if (isMobile) {
  thisMacStatus();
  listen("this-mac://update", (e) => onUpdate(e.payload ?? {}));
}
