// The peer pairing wizard.
//
// Pairing swaps nothing but two device certificates, and the only thing between
// that and a machine-in-the-middle is a person reading six words off one screen
// and finding them on another. Everything here is arranged around that one act:
// the words are the largest thing in the modal, the instruction to compare them
// is above the buttons rather than after them, and saying no is the focused,
// one-key answer.
//
// The flow is a straight line with no gates:
//
//   dial (or answer a dial) → six-word approval → paired
//
// There used to be a hard stop in front of it — pairing required a live SSH
// connection to a workspace, because SSH was the channel the fingerprints rode
// on. It no longer is (see docs/plans/peer-pairing-v2.md): the words themselves
// are the authentication, derived on both machines from the keys each actually
// proved it holds. So this module talks to devices, not workspaces, and the two
// entry points below are the same screen seen from its two ends.
import { invoke } from "./tauri.js";
import { div, el, mkBtn } from "./dom.js";
import { asDialog, announce } from "./a11y.js";
import { toast } from "./toast.js";

/// Why a device is not usable right now, spelled out wherever the badge
/// appears. `degraded` means the two daemons disagreed on protocol version or
/// capabilities — nothing runs over that link until the older machine is
/// updated, which is the one action the message names.
export const DEGRADED_TIP =
  "This device is on a different term.hut version and cannot run commands for " +
  "this one. Update the older machine.";

/// How a device reads, as a badge. Shared by the settings list and the
/// workspace switcher so the two surfaces can't drift on what a word means —
/// each is a claim about whether your commands will actually run over there.
/// Returns null for "nothing to say".
export function peerBadge(peer) {
  if (!peer) return null;
  if (peer.degraded) {
    return {
      label: "needs update",
      cls: "peer-badge degraded",
      title: peer.degradedReason || DEGRADED_TIP,
    };
  }
  if (!peer.online) {
    return {
      label: "offline",
      cls: "peer-badge offline",
      title:
        "Not reachable right now — asleep, or on another network. Nothing " +
        "falls back: commands wait for the device to come back.",
    };
  }
  return {
    label: "remote",
    cls: "peer-badge online",
    title: "Paired and reachable — encrypted direct link, both certificates pinned.",
  };
}

/// Start pairing with a device at `host` (a discovered address, or one the user
/// typed for a machine on a tailnet). Resolves true only if the pair completed.
export function openPeerPair(target) {
  return new Promise((resolve) => new PeerPairModal({ target }, resolve).open());
}

/// Show a session somebody else opened against this machine. Same screen, same
/// words, arrived at without the user pressing anything — which is the only
/// difference the copy makes.
export function openPeerOffer(session) {
  return new Promise((resolve) => new PeerPairModal({ session }, resolve).open());
}

/// Subscribe to incoming pairing sessions, once, for the life of the window.
/// Also drains whatever is already open: a browser client that connects mid
/// handshake missed the event, and the other machine is standing there waiting.
export function watchPeerOffers(listen) {
  if (watching) return;
  watching = true;
  listen("peer://offer", (e) => {
    if (e?.payload?.sessionId) openPeerOffer(e.payload);
  });
  invoke("peer_sessions")
    .then((open) => (open ?? []).forEach((s) => openPeerOffer(s)))
    .catch(() => {});
}

let watching = false;

class PeerPairModal {
  constructor({ target = null, session = null }, done) {
    this.target = target;
    this.session = session;
    this.done = done;
    // True while an answer is on the wire. The answer cannot be retracted once
    // sent, so while it is in flight every further input — the second click of
    // a double-click (which lands on whatever occupies the button's position by
    // then), Escape, the backdrop — is a no-op, and the wizard resolves with
    // what the backend actually did.
    this.busy = false;
    // Set once close() has run. Every async step checks it on resume: a step
    // that resolves after the modal is gone must not paint into detached DOM,
    // and a session that opens late must be declined, not stranded.
    this.closed = false;
  }

  open() {
    ensurePeerStyles();
    this.overlay = div("modal-overlay");
    this.panel = div("modal peer-modal");
    this.overlay.appendChild(this.panel);

    this.panel.appendChild(
      el("h2", "modal-title", this.session ? "A device wants to pair" : "Pair a device"),
    );
    this.body = div("peer-body");
    this.panel.appendChild(this.body);

    this.actions = div("modal-actions");
    this.panel.appendChild(this.actions);

    // Escape closes, and a backdrop click closes — but neither may leave a
    // half-open session behind, so both go through close(), which declines it.
    this.onKey = (e) => {
      if (document.querySelector(".confirm-overlay")) return;
      if (e.key === "Escape") {
        e.stopPropagation();
        this.close(false);
      }
    };
    this.overlay.addEventListener("mousedown", (e) => {
      if (e.target === this.overlay) this.close(false);
    });
    document.addEventListener("keydown", this.onKey, true);

    document.body.appendChild(this.overlay);
    this.releaseDialog = asDialog(this.overlay, this.panel);
    this.panel.focus();
    if (this.session) this.renderSas();
    else this.runStart();
  }

  /// The initiator's one network step. A device that is not expecting anyone
  /// refuses the connection, and `peer_pair_start` says so in those words —
  /// "not accepting pairing right now" is the true and actionable version of
  /// "connection refused".
  async runStart() {
    this.step(`Reaching ${this.target?.name || this.target?.host || "the device"}…`);
    let session;
    try {
      session = await invoke("peer_pair_start", {
        host: this.target?.host,
        port: this.target?.port ?? null,
      });
    } catch (e) {
      if (this.closed) return;
      return this.failed(String(e));
    }
    // The user may have cancelled while the invoke was in flight. The session
    // is real regardless — it holds a prompt on the other machine's screen —
    // so a wizard that has already closed declines it here, the one place that
    // knows it exists.
    if (this.closed) return declineSession(session);
    this.session = session;
    this.renderSas();
  }

  /// The step the whole feature rests on.
  ///
  /// The words come first and biggest, the instruction that they must match
  /// sits directly under them, and the fingerprint — which nobody compares by
  /// eye and which a MITM can forge into looking plausible — is demoted to a
  /// footnote. Reject is the focused, accented button: a user who mashes Enter
  /// or Escape must land on "no", because "yes" is the answer that pins a key.
  renderSas() {
    const o = this.session ?? {};
    const words = Array.isArray(o.sas) ? o.sas : [];
    this.body.replaceChildren();

    const host = o.remoteName || "the other machine";
    this.body.appendChild(
      div(
        "peer-lead",
        o.initiated
          ? `Compare these six words with ${host}.`
          : `${host} is asking to pair. Compare these six words with it.`,
      ),
    );

    const grid = div("peer-sas");
    grid.setAttribute("role", "group");
    grid.setAttribute("aria-label", "Pairing words to compare");
    words.forEach((word, i) => {
      const cell = div("peer-word");
      cell.appendChild(el("span", "peer-word-n", String(i + 1)));
      cell.appendChild(el("span", "peer-word-t", word));
      grid.appendChild(cell);
    });
    this.body.appendChild(grid);

    this.body.appendChild(
      div(
        "peer-compare",
        `${host} is showing six words too. Approve only if they are the same ` +
          "words, in the same order. If they differ, someone is between you.",
      ),
    );

    this.body.appendChild(
      div(
        "peer-hint",
        "Pairing pins both devices' keys. From then on this machine can open " +
          "folders and run commands there over a direct encrypted link — no SSH " +
          "involved, and nothing falls back to it.",
      ),
    );

    // Present, but deliberately small and last: evidence for a later audit,
    // not something a human verifies in the moment.
    if (o.remoteFingerprint) {
      this.body.appendChild(div("peer-fp", `${host}: ${o.remoteFingerprint}`));
    }

    // Screen-reader users get no benefit from the type size, so the words are
    // read out with the same instruction the sighted layout carries.
    announce(`Compare these six words with ${host}: ${words.join(", ")}`, true);

    const reject = mkBtn("They don't match", "modal-btn primary", () => this.answer(false));
    const approve = mkBtn("They match — pair", "modal-btn peer-approve", () => this.answer(true));
    // Approve last in the DOM but *not* focused: the reading order still ends
    // on the affirmative where a user expects it, while the keyboard default
    // stays on the safe answer.
    this.setActions([reject, approve], reject);
  }

  async answer(approved) {
    // One answer per session. The second click of a double-click lands on
    // whatever occupies the button's position after the first one repaints —
    // possibly a different button — so re-entry is refused here rather than
    // trusted to the action row having been cleared in time.
    if (this.busy || this.closed || !this.session) return;
    this.busy = true;
    const { sessionId, remoteName } = this.session;
    this.session = null; // answered exactly once, whatever happens next
    this.step(approved ? "Waiting for the other machine…" : "Declining…");
    // No Cancel while the answer is on the wire: it was sent the moment the
    // user clicked, and a button that cannot actually retract it would only let
    // the wizard resolve with a lie.
    this.setActions([]);
    let res;
    try {
      res = await invoke("peer_pair_answer", { sessionId, approved });
    } catch (e) {
      this.busy = false;
      return this.failed(String(e));
    }
    this.busy = false;
    if (!approved) {
      // A rejected pair is a result, not an error: either the user caught a
      // mismatch or they simply backed out, and neither wants a modal to argue.
      return this.close(false);
    }
    if (!res?.paired) {
      return this.failed(res?.reason || `${remoteName || "The other machine"} did not confirm.`);
    }
    toast(`Paired with ${remoteName || "the other machine"}`, "ok");
    this.close(true);
  }

  // --- Rendering helpers (mirrors sshModal.js) ---

  /// A transient one-line state while an invoke is in flight. Clears the action
  /// row too, so nothing from the previous step stays clickable.
  step(label) {
    this.body.replaceChildren(div("peer-lead", label));
    this.setActions([mkBtn("Cancel", "modal-btn", () => this.close(false))]);
  }

  failed(msg) {
    this.body.replaceChildren(this.note("bad", "Pairing did not complete.", msg));
    const close = mkBtn("Close", "modal-btn primary", () => this.close(false));
    this.setActions([close], close);
  }

  note(tone, title, detail) {
    const box = div(`ssh-note ssh-${tone}`);
    box.appendChild(div("ssh-note-title", title));
    if (detail) box.appendChild(div("ssh-note-detail", detail));
    return box;
  }

  setActions(buttons, focus) {
    this.actions.replaceChildren(...buttons);
    focus?.focus();
  }

  /// Every exit runs through here, including Escape and the backdrop, because a
  /// session left open holds a prompt on the other machine's screen. Closing
  /// the window *is* declining, and it is sent as one.
  ///
  /// Idempotent: the wizard resolves exactly once, and a second exit — from any
  /// path — changes nothing. While an answer is on the wire the exit is refused
  /// instead, so the wizard stays up to report what the backend actually did.
  close(paired) {
    if (this.closed || this.busy) return;
    this.closed = true;
    declineSession(this.session);
    this.session = null;
    document.removeEventListener("keydown", this.onKey, true);
    this.releaseDialog?.();
    this.overlay.remove();
    this.done(!!paired);
  }
}

/// Fire-and-forget decline of an open session. One code path for both callers —
/// close() for a session the wizard holds, runStart() for one that resolved
/// after the wizard was gone — so a session is declined exactly once by
/// whichever of them ends up owning it.
function declineSession(session) {
  if (!session?.sessionId) return;
  invoke("peer_pair_answer", { sessionId: session.sessionId, approved: false }).catch(() => {});
}

// --- Presentation -----------------------------------------------------------

// The app's stylesheet lives inline in index.html, which this workstream does
// not own; injected once here so the wizard ships with its own presentation
// rather than depending on a rule someone else has to add. Same technique
// fontloader.js already uses for families it discovers at runtime. Everything
// below is expressed in the existing theme tokens, so it follows a theme
// switch like the rest of the app.
let styleEl = null;

/// Idempotent, and exported because the badge vocabulary below is worn by the
/// settings list and the workspace switcher too — each surface asks for the
/// rules the first time it needs them, so no module has to be loaded for
/// another one to paint correctly.
export function ensurePeerStyles() {
  if (styleEl) return;
  styleEl = document.head.appendChild(document.createElement("style"));
  styleEl.textContent = `
  .peer-modal { width: 30rem; }
  .peer-modal:focus { outline: none; }
  .peer-lead { font-size: 0.8125rem; color: var(--text); margin-bottom: 0.75rem; }
  .peer-hint { margin-top: 0.625rem; font-size: 0.6875rem; color: var(--subtext);
    line-height: 1.5; }
  /* The six words are the largest thing in the app on purpose: comparing them
     is the security control, so it has to out-shout every button near it. */
  .peer-sas { display: grid; grid-template-columns: repeat(3, 1fr); gap: 0.5rem;
    margin: 0.25rem 0 0.75rem; }
  .peer-word { display: flex; align-items: baseline; gap: 0.375rem;
    padding: 0.5rem 0.625rem; border-radius: 0.5rem; background: var(--surface);
    border: 1px solid var(--border); }
  .peer-word-n { font-size: 0.625rem; color: var(--subtext); }
  .peer-word-t { font: 600 1.25rem/1.15 var(--font-mono); color: var(--text);
    letter-spacing: 0.01em; word-break: break-all; }
  .peer-compare { font-size: 0.75rem; line-height: 1.5; color: var(--text-alt);
    padding: 0.5rem 0.625rem; border-radius: 0.375rem; background: var(--surface);
    border-left: 0.125rem solid var(--yellow); }
  .peer-degraded-note { margin-top: 0.625rem; font-size: 0.6875rem; line-height: 1.5;
    color: var(--yellow); padding: 0.5rem 0.625rem; border-radius: 0.375rem;
    background: var(--surface); border: 1px solid var(--yellow); }
  .peer-fp { margin-top: 0.625rem; font: 0.5625rem var(--font-mono);
    color: var(--subtext); white-space: pre-wrap; word-break: break-all; }
  /* Approve is a plain button next to an accented Reject — the visual weight
     follows the safe answer, not the affirmative one. */
  .peer-approve { border-color: var(--border); }
  /* Paired-device rows (settingsModal.js) and the chip marker (anchors.js)
     share one badge vocabulary. */
  .peer-badge { flex: none; font-size: 0.5625rem; text-transform: uppercase;
    letter-spacing: 0.06em; border-radius: 0.25rem; padding: 0.0625rem 0.25rem;
    border: 1px solid var(--border); color: var(--subtext); }
  .peer-badge.online { border-color: var(--green); color: var(--green); }
  .peer-badge.degraded { border-color: var(--yellow); color: var(--yellow); }
  .peer-row { display: flex; align-items: center; gap: 0.5rem; min-height: 1.625rem;
    margin-bottom: 0.25rem; }
  .peer-row .peer-name { flex: 1; min-width: 0; font-size: 0.75rem;
    color: var(--text-alt); overflow: hidden; text-overflow: ellipsis;
    white-space: nowrap; }
  .peer-row .peer-when { flex: none; font-size: 0.625rem; color: var(--subtext); }
  .peer-empty { font-size: 0.625rem; color: var(--subtext); line-height: 1.4; }
  /* The Pairing pane's own headings are each the first child of their block, so
     the settings pane's :first-child rule would flatten them against whatever
     sits above. */
  .peer-found .settings-section, .peer-manual .settings-section { margin-top: 0.875rem; }
  /* The rescan sits on the "Devices on this network" heading itself: the row
     is the thing that can be wrong, so the way to re-ask belongs on it. The
     button is quiet — it is a repair, not the pane's purpose. */
  .peer-section { display: flex; align-items: center; gap: 0.5rem; }
  .peer-section > span:first-child { flex: 1; min-width: 0; }
  .peer-refresh { flex: none; font-size: 0.625rem; padding: 0.0625rem 0.375rem; }
  /* Only present when something is hidden (settingsModal.js paintHidden), so
     it needs no empty-state of its own. */
  .peer-hidden { display: flex; align-items: center; gap: 0.5rem; margin-top: 0.5rem; }
  .peer-hidden .settings-hint { flex: 1; min-width: 0; margin: 0; }
  /* The typed-address field takes the control column's width, like every other
     input in settings, so the Pair button lines up with the column of buttons
     above it. */
  .peer-row .peer-addr { flex: 1; min-width: 0; width: auto; }
  /* The switcher's transport marker. Same shape as .aconn's "ssh" pill, in a
     different color, because "which wire is this workspace on" is exactly the
     distinction it has to carry — and the two are not interchangeable. */
  .anchor-chip .aconn.peer { background: var(--green); }
  .anchor-chip .aconn.peer.degraded { background: var(--yellow); }
  .anchor-chip .aconn.peer.offline { background: var(--surface); color: var(--subtext); }
  `;
}
