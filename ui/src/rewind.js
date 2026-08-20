// Checkpoints / rewind for the chat panel (protocol notes §5). Hovering a user
// message offers "Rewind code" and "Fork and rewind"; both dry-run the
// wire-supported rewind_files control request first and show an inline confirm
// card ("N lines will be removed and M added across K files") before the real
// call. claude.js injects the two capabilities this module can't own without
// an import cycle — sending a correlated control_request and the fork flow —
// via initRewind.
import { div, mkBtn } from "./dom.js";
import { ensureTurnHeading } from "./a11y.js";
import { append } from "./convs.js";
import { rewindSummary, fileList, messageExcerpt, matchEcho, parseCommandEcho } from "./rewindProto.js";

let hooks = null; // { sendControl(conv, request), forkAt(conv, uuid, text) }

export function initRewind(h) {
  hooks = h;
}

// Composer bubbles render before the CLI assigns their uuid; the
// --replay-user-messages echo delivers it. FIFO per conversation, capped so an
// old CLI that never echoes can't grow it forever.
const ECHO_CAP = 50;

/// A user row just rendered (sent or queued) — remember it until its echo.
export function noteUserBubble(conv, el, text) {
  const pending = (conv.echoPending ??= []);
  pending.push({ el, text });
  if (pending.length > ECHO_CAP) pending.shift();
}

/// A user-message echo arrived with the CLI's uuid: pin it on the bubble it
/// confirms, which is what makes that bubble a rewind target. Slash-command
/// echoes arrive as wire tags (matchEcho normalizes them against the typed
/// pill), so the readable command — not the pseudo-XML — is what the
/// "Rewound files to …" excerpt keeps.
export function bindUserEcho(conv, uuid, text) {
  const el = matchEcho((conv.echoPending ??= []), text);
  if (el) decorateUserBubble(conv, el, uuid, parseCommandEcho(text) ?? text);
}

// The message's own text, kept off the DOM: bubble.textContent would fold the
// hover-button labels (and a queued row's tag) into the excerpt.
const bubbleText = new WeakMap();

/// Make a rendered user message a rewind target: record uuid → element (the
/// shared retraction map) and add the hover actions. Every render path lands
/// here — live sends via bindUserEcho, replayed echoes and resumed transcripts
/// directly.
export function decorateUserBubble(conv, el, uuid, text = null) {
  ensureTurnHeading(el, "You"); // rotor stop even when the uuid guard bails
  if (!uuid || el.dataset.uuid) return;
  el.dataset.uuid = uuid;
  conv.msgEls.set(uuid, el);
  if (text != null) bubbleText.set(el, text);
  const box = div("rw-actions");
  const buttons = [
    ["Rewind code", false, "Undo Claude's file edits made after this message"],
    ["Fork and rewind", true, "Undo the file edits and branch the conversation from here"],
  ].map(([label, fork, title]) => {
    const b = mkBtn(label, "rw-btn", () => openRewindCard(conv, el, uuid, fork));
    b.title = title;
    box.appendChild(b);
    return { b, title };
  });
  // Busy-state gating happens at hover time: the CLI does not process
  // rewind_files mid-turn, so the affordance disables (with a why) rather
  // than queueing a request that would stall.
  el.addEventListener("mouseenter", () => {
    const why = conv.busy
      ? "Unavailable while a turn is running"
      : !conv.started
        ? "Start or resume the session first"
        : null;
    for (const { b, title } of buttons) {
      b.disabled = !!why;
      b.title = why ?? title;
    }
  });
  el.appendChild(box);
}

// The inline confirm card, anchored under the hovered bubble. Only one per
// conversation — opening another replaces it.
async function openRewindCard(conv, bubble, uuid, fork) {
  if (!hooks || conv.busy || !conv.started) return;
  conv.rewindCard?.remove();
  const card = div("rewind-card");
  conv.rewindCard = card;
  card.appendChild(div("rw-title", fork ? "Fork and rewind" : "Rewind code"));
  const body = div("rw-body");
  body.appendChild(div("rw-sum", "checking what would change…"));
  card.appendChild(body);
  bubble.after(card);

  let res;
  try {
    res = await hooks.sendControl(conv, {
      subtype: "rewind_files",
      user_message_id: uuid,
      dry_run: true,
    });
  } catch (err) {
    res = { canRewind: false, error: String(err) };
  }
  if (conv.rewindCard !== card || !card.isConnected) return; // replaced/cleared meanwhile

  const sum = rewindSummary(res);
  body.textContent = "";
  body.appendChild(div("rw-sum" + (sum.ok ? "" : " err"), sum.text));
  if (sum.ok) {
    body.appendChild(div("rw-warn", "Rewinding does not affect files edited manually or via bash."));
    const files = fileList(res);
    if (files.length) {
      const toggle = mkBtn(`${files.length} file${files.length === 1 ? "" : "s"} ▸`, "rw-files-toggle", () => {
        const open = card.classList.toggle("files-open");
        toggle.textContent = `${files.length} file${files.length === 1 ? "" : "s"} ${open ? "▾" : "▸"}`;
      });
      body.appendChild(toggle);
      body.appendChild(div("rw-files", files.join("\n")));
    }
  }

  const actions = div("rw-actions-row");
  const close = () => {
    card.remove();
    if (conv.rewindCard === card) conv.rewindCard = null;
  };
  if (sum.ok) {
    actions.appendChild(
      mkBtn(fork ? "Fork and rewind" : "Rewind", "rw-confirm", () =>
        runRewind(conv, card, bubble, uuid, fork, close)
      )
    );
  }
  actions.appendChild(mkBtn(sum.ok ? "Cancel" : "Close", "rw-cancel", close));
  card.appendChild(actions);
}

// The confirmed action: the real (dry_run:false) request, then the sys-line —
// or, for fork-and-rewind, the fork flow claude.js injected.
async function runRewind(conv, card, bubble, uuid, fork, close) {
  // A turn can start while the card sits open (a queued message flushing);
  // the CLI won't process rewind_files mid-turn, so refuse rather than let
  // the request sit until the timeout.
  if (conv.busy) {
    append(conv, div("err-line", "cannot rewind while a turn is running — try again when it finishes"));
    close();
    return;
  }
  for (const b of card.querySelectorAll("button")) b.disabled = true;
  const note = div("rw-sum", "rewinding files…");
  card.appendChild(note);
  try {
    await hooks.sendControl(conv, {
      subtype: "rewind_files",
      user_message_id: uuid,
      dry_run: false,
    });
  } catch (err) {
    note.remove();
    append(conv, div("err-line", `rewind failed: ${err}`));
    close();
    return;
  }
  const text = bubbleText.get(bubble) ?? bubble.textContent;
  close();
  if (fork) {
    // The fork clears and rebuilds the log; the sys-lines come from the fork
    // flow itself (resumeSession), where they land in the rebuilt transcript.
    await hooks.forkAt(conv, uuid, text);
  } else {
    append(conv, div("sys-line", `Rewound files to "${messageExcerpt(text)}"`));
  }
}
