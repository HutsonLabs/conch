// The peer pairing wizard.
//
// Pairing swaps a copied bearer token for two pinned device certificates, and
// the only thing between that and a machine-in-the-middle is a person reading
// six words off one screen and finding them on another. Everything here is
// arranged around that one act: the words are the largest thing in the modal,
// the instruction to compare them is above the buttons rather than after them,
// and saying no is the focused, one-key answer.
//
// The flow is a straight line with one hard stop:
//
//   can-pair gate → probe → six-word approval → paired
//
// The gate is not advisory. SSH is both the bootstrap channel and the permanent
// fallback (docs/plans/peer-pairing.md, "Trust model"): by the time an anchor
// has a live SSH connection, ssh.rs has already checked known_hosts and
// authenticated with a key, and *that* is what makes the fingerprint exchange
// worth anything. With no SSH connection there is no trust root to bootstrap
// from, so there is no "pair anyway" button — only a way back to the SSH modal.
//
// Structure follows sshModal.js: one overlay + panel, a body that each step
// replaces in place, and a fixed action row at the bottom.
import { invoke } from "./tauri.js";
import { div, el, mkBtn } from "./dom.js";
import { asDialog, announce } from "./a11y.js";
import { toast } from "./toast.js";

/// Said out loud and shown in the gate. One constant because sshModal.js hides
/// its own entry point on the same condition — the two must agree on what the
/// requirement actually is.
export const GATE_MESSAGE =
  "Pairing requires a working SSH connection to this workspace.";

/// Why a peer is running degraded, spelled out wherever the badge appears.
/// Degraded means the two daemons disagreed on protocol version or capabilities
/// and fell back to the SSH path — everything still works, just without the
/// direct encrypted link, and the fix is on the *other* machine.
export const DEGRADED_TIP =
  "Running over the SSH fallback: this machine and that one are on different " +
  "term.hut versions. Update the other machine to restore the direct link.";

/// How a peer's transport reads, as a badge. Shared by the settings list and
/// the workspace switcher so the two surfaces can't drift on what "degraded"
/// means — the word is a security-relevant claim about which transport your
/// files are moving over, and it has to say the same thing in both places.
/// Returns null for "nothing to say".
export function peerBadge(peer) {
  if (!peer) return null;
  if (peer.degraded) {
    return { label: "degraded", cls: "peer-badge degraded", title: DEGRADED_TIP };
  }
  if (!peer.online) {
    return {
      label: "offline",
      cls: "peer-badge offline",
      title: "Not seen on this network right now. Work still goes over SSH.",
    };
  }
  return {
    label: "direct",
    cls: "peer-badge online",
    title: "Paired and reachable — encrypted direct link, both certificates pinned.",
  };
}

/// Open the wizard for one anchor. Resolves true only if the pair completed.
/// Resolves false for every other ending, including a reject — so callers can
/// treat "did not pair" as one case.
export function openPeerPair(anchor) {
  return new Promise((resolve) => new PeerPairModal(anchor, resolve).open());
}

class PeerPairModal {
  constructor(anchor, done) {
    this.anchor = anchor;
    this.done = done;
    // True while a peer_confirm answer is on the wire. The answer cannot be
    // retracted once sent, so while it is in flight every further input — the
    // second click of a double-click (which lands on whatever occupies the
    // button's position by then), Escape, the backdrop — is a no-op, and the
    // wizard resolves with what the backend actually did.
    this.busy = false;
    // Set once close() has run. Every async step checks it on resume: a step
    // that resolves after the modal is gone must not paint into detached DOM,
    // and an offer that arrives late must be declined, not stranded.
    this.closed = false;
    // Set once peer_begin has an offer open on both machines. While it is set,
    // *any* exit from this modal has to answer the offer — see close().
    this.offer = null;
  }

  open() {
    ensurePeerStyles();
    this.overlay = div("modal-overlay");
    this.panel = div("modal peer-modal");
    this.overlay.appendChild(this.panel);

    this.panel.appendChild(el("h2", "modal-title", "Pair this workstation"));
    this.body = div("peer-body");
    this.panel.appendChild(this.body);

    this.actions = div("modal-actions");
    this.panel.appendChild(this.actions);

    // Escape closes, and a backdrop click closes — but neither may leave a
    // half-open offer behind, so both go through close(), which rejects it.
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
    this.runGate();
  }

  // --- The straight line ---

  /// The hard stop. `peer_can_pair` is true only while the anchor has a live
  /// SSH connection, so this is asked every time the wizard opens rather than
  /// cached from whatever was true when the entry point was rendered.
  async runGate() {
    this.step("Checking the SSH connection…");
    let ok = false;
    try {
      ok = await invoke("peer_can_pair", { anchorId: this.anchor?.id });
    } catch (e) {
      if (this.closed) return;
      // A gate that failed to answer is a gate that did not open. Erring
      // toward "cannot pair" is the only safe direction here.
      return this.blocked(String(e));
    }
    if (this.closed) return;
    if (!ok) return this.blocked(null);
    this.runProbe();
  }

  /// The one dead end in the wizard. No retry-in-place: fixing SSH is the SSH
  /// modal's whole job and it is a self-correcting loop, so hand the user to it
  /// rather than growing a second, worse copy of it here.
  blocked(detail) {
    this.body.replaceChildren();
    this.body.appendChild(this.note("bad", GATE_MESSAGE, detail));
    this.body.appendChild(
      div(
        "peer-hint",
        "The SSH connection is what proves who the other machine is before any " +
          "key is pinned. Get it working there, then pair from here.",
      ),
    );
    announce(GATE_MESSAGE, true);
    const fix = mkBtn("Set up SSH…", "modal-btn primary", () => {
      // Imported lazily: sshModal.js opens this wizard, so a static import
      // would close a cycle between the two modules. Hand over the anchor:
      // this is "fix this workspace's connection", so the SSH modal opens in
      // its repair mode with the fields already carrying where the workspace
      // lives — not the create-a-new-workspace form, whose result would have
      // no taker here anyway.
      this.close(false);
      import("./sshModal.js").then((m) => m.openSshModal({ anchor: this.anchor }));
    });
    this.setActions([mkBtn("Close", "modal-btn", () => this.close(false)), fix], fix);
  }

  /// What we can learn about the other daemon before anyone commits to
  /// anything. Shown before the offer opens, because peer_begin puts a prompt
  /// on the *other* machine's screen — the user should know who they are about
  /// to interrupt.
  async runProbe() {
    this.step("Looking for the paired daemon…");
    try {
      this.probe = await invoke("peer_probe", { anchorId: this.anchor?.id });
    } catch (e) {
      if (this.closed) return;
      return this.failed(String(e));
    }
    if (this.closed) return;
    const p = this.probe ?? {};
    this.body.replaceChildren();
    this.body.appendChild(
      this.note(
        "ok",
        `Found term.hut on ${p.hostname ?? "the remote host"}.`,
        [
          p.version ? `Version: ${p.version}` : null,
          p.port ? `Port: ${p.port}` : null,
          p.fingerprint ? `Device fingerprint: ${p.fingerprint}` : null,
        ]
          .filter(Boolean)
          .join("\n"),
      ),
    );
    this.body.appendChild(
      div(
        "peer-hint",
        "Pairing shows six words here and the same six words on that machine. " +
          "Someone needs to be at that keyboard to compare them with you.",
      ),
    );
    const go = mkBtn("Show the words", "modal-btn primary", () => this.runBegin());
    this.setActions([mkBtn("Cancel", "modal-btn", () => this.close(false)), go], go);
  }

  async runBegin() {
    this.step("Opening the offer on both machines…");
    let offer;
    try {
      offer = await invoke("peer_begin", { anchorId: this.anchor?.id });
    } catch (e) {
      if (this.closed) return;
      return this.failed(String(e));
    }
    // The user may have cancelled while the invoke was in flight. The offer is
    // real regardless — it holds a prompt on the other machine's screen — so a
    // wizard that has already closed declines it here, the one place that
    // knows it exists. close() ran before `this.offer` was assigned, so this
    // is the only decline that will ever be sent for it.
    if (this.closed) return this.declineOffer(offer);
    this.offer = offer;
    this.renderSas();
  }

  /// The step the whole feature rests on.
  ///
  /// The words come first and biggest, the instruction that they must match
  /// sits directly under them, and the fingerprints — which nobody compares by
  /// eye and which a MITM can forge into looking plausible — are demoted to a
  /// footnote. Reject is the focused, accented button: a user who mashes Enter
  /// or Escape must land on "no", because "yes" is the answer that pins a key.
  renderSas() {
    const o = this.offer ?? {};
    const words = Array.isArray(o.sas) ? o.sas : [];
    this.body.replaceChildren();

    const host = o.remoteHostname ?? this.probe?.hostname ?? "the other machine";
    this.body.appendChild(div("peer-lead", `Compare these six words with ${host}.`));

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

    // A version-skewed pair still pairs, but it will run over the SSH fallback
    // from the first command. The approval screen is where that has to be
    // said — discovering it later reads as "pairing is broken".
    if (o.degraded) {
      const note = div(
        "peer-degraded-note",
        `This pair will run over the SSH fallback${
          o.degradationReason ? ` (${o.degradationReason})` : ""
        }. Pairing still pins the keys; the direct link starts working once both machines run the same term.hut.`,
      );
      this.body.appendChild(note);
    }

    // Present, but deliberately small and last: they are evidence for a later
    // audit, not something a human verifies in the moment.
    const fps = [
      o.localFingerprint ? `this Mac: ${o.localFingerprint}` : null,
      o.remoteFingerprint ? `${host}: ${o.remoteFingerprint}` : null,
    ].filter(Boolean);
    if (fps.length) this.body.appendChild(div("peer-fp", fps.join("\n")));

    // Screen-reader users get no benefit from the type size, so the words are
    // read out with the same instruction the sighted layout carries.
    announce(`Compare these six words with ${host}: ${words.join(", ")}`, true);

    const reject = mkBtn("They don't match", "modal-btn primary", () => this.confirm(false));
    const approve = mkBtn("They match — pair", "modal-btn peer-approve", () => this.confirm(true));
    // Approve last in the DOM but *not* focused: the reading order still ends
    // on the affirmative where a user expects it, while the keyboard default
    // stays on the safe answer.
    this.setActions([reject, approve], reject);
  }

  async confirm(approved) {
    // One answer per offer. The second click of a double-click lands on
    // whatever occupies the button's position after the first one repaints —
    // possibly a different button — so re-entry is refused here rather than
    // trusted to the action row having been cleared in time.
    if (this.busy || this.closed || !this.offer) return;
    this.busy = true;
    const offerId = this.offer.offerId;
    // The fingerprint the six words covered, kept before the offer is dropped:
    // it is what the anchor gets bound to on success.
    const fingerprint = this.offer.remoteFingerprint ?? this.probe?.fingerprint;
    this.offer = null; // answered exactly once, whatever happens next
    this.step(approved ? "Pairing…" : "Rejecting…");
    // No Cancel while the answer is on the wire: it was sent the moment the
    // user clicked, and a button that cannot actually retract it would only
    // let the wizard resolve with a lie.
    this.setActions([]);
    let res;
    try {
      res = await invoke("peer_confirm", { offerId, approved });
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
      // Approved here, but the offer did not complete — the other side said no,
      // or it timed out. Say which way it failed rather than "error".
      return this.failed(
        `${this.probe?.hostname ?? "The other machine"} did not complete the pairing.`,
      );
    }
    // Remember which workstation this workspace was paired with, keyed on the
    // fingerprint the six words just covered. Lazily imported for the same
    // reason as sshModal above — anchors.js renders this module's badge.
    // Fire-and-forget: the pairing itself is done and stored on the backend,
    // and the binding is only how the chip labels itself.
    if (fingerprint && this.anchor?.id) {
      import("./anchors.js")
        .then((m) => m.bindAnchorPeer(this.anchor.id, fingerprint))
        .catch(() => {});
    }
    toast(`Paired with ${this.probe?.hostname ?? "the other machine"}`, "ok");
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

  /// Same cause block as the SSH modal, so the two read as one flow — the user
  /// arrives here straight out of that one.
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

  /// Every exit runs through here, including Escape and the backdrop, because
  /// an offer left open holds a prompt on the other machine's screen. Closing
  /// the window *is* declining, and it is sent as one.
  ///
  /// Idempotent: the wizard resolves exactly once, and a second exit — from
  /// any path — changes nothing. While a confirm answer is on the wire the
  /// exit is refused instead, so the wizard stays up to report what the
  /// backend actually did (see confirm()).
  close(paired) {
    if (this.closed || this.busy) return;
    this.closed = true;
    this.declineOffer(this.offer);
    this.offer = null;
    document.removeEventListener("keydown", this.onKey, true);
    this.releaseDialog?.();
    this.overlay.remove();
    this.done(!!paired);
  }

  /// Fire-and-forget decline of an open offer. One code path for both callers
  /// — close() for an offer the wizard holds, runBegin() for one that resolved
  /// after the wizard was gone — so an offer is declined exactly once by
  /// whichever of them ends up owning it.
  declineOffer(offer) {
    if (!offer?.offerId) return;
    invoke("peer_confirm", { offerId: offer.offerId, approved: false }).catch(() => {});
  }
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
  /* Paired-workstation rows (settingsModal.js) and the chip marker
     (anchors.js) share one badge vocabulary. */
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
  /* The switcher's transport marker. Same shape as .aconn's "ssh" pill, in a
     different color, because "which wire is this workspace on" is exactly the
     distinction it has to carry. */
  .anchor-chip .aconn.peer { background: var(--green); }
  .anchor-chip .aconn.peer.degraded { background: var(--yellow); }
  .anchor-chip .aconn.peer.offline { background: var(--surface); color: var(--subtext); }
  `;
}
