// Chat status bar + busy state. The bar and the Send/Stop button reflect the
// `current` conversation only; setBusy also drives the anchor chip's badge and
// live-activity label so background conversations stay legible.
import { div } from "./dom.js";
import { getCurrent } from "./convs.js";
import { badge, activityLabel } from "./notify.js";
import {
  runCount,
  runSummary,
  shellSummary,
  taskSummary,
  settleRuns,
  toggleRunningPop,
  closeRunningPop,
} from "./running.js";
import { asStatus } from "./a11y.js";

const statusEl = document.getElementById("chat-status");
// idle → working → error, driven entirely by the stream rather than by a click.
asStatus(statusEl);
const sendBtn = document.getElementById("chat-send");

statusEl.addEventListener("click", () => {
  if (statusEl.classList.contains("clickable")) toggleRunningPop();
});

export function applyStatusBar() {
  const current = getCurrent();
  const st = current?.status;
  // The bar names the one running tool, or counts them and defers the detail
  // to the popover. Background shells keep it alive past the turn's end.
  const n = current ? runCount(current) : 0;
  statusEl.classList.toggle("clickable", n > 0);
  if (!n) closeRunningPop();
  if (!st) {
    statusEl.className = "";
    statusEl.textContent = "idle";
    return;
  }
  // Idle-but-working: shells and background tasks both outlive the turn.
  const shells = current
    ? [shellSummary(current), taskSummary(current)].filter(Boolean).join(" · ") || null
    : null;
  if (st.working) {
    const secs = Math.max(0, Math.round((Date.now() - current.busyStart) / 1000));
    statusEl.className = "working clickable";
    statusEl.textContent = "";
    statusEl.appendChild(div("spinner"));
    statusEl.appendChild(
      document.createTextNode(
        `${runSummary(current) || current.currentAction || "working"} · ${secs}s`
      )
    );
    statusEl.appendChild(div("hint", "esc to stop"));
  } else if (shells) {
    statusEl.className = "shells clickable";
    statusEl.textContent = "";
    statusEl.appendChild(div("run-dot shell"));
    statusEl.appendChild(document.createTextNode(shells));
  } else {
    statusEl.className = st.cls || "";
    statusEl.textContent = st.text ?? "";
  }
}

export function setStatus(conv, text, cls = "") {
  conv.status = { text, cls, working: false };
  if (conv === getCurrent()) applyStatusBar();
}

export function refreshSendButton() {
  if (getCurrent()?.busy) {
    sendBtn.textContent = "Stop";
    sendBtn.classList.add("stop");
  } else {
    sendBtn.textContent = "Send";
    sendBtn.classList.remove("stop");
  }
  sendBtn.disabled = false;
}

export function setBusy(conv, b) {
  conv.busy = b;
  if (b) {
    conv.busyStart = Date.now();
    conv.status = { working: true };
    badge(conv, "working");
    activityLabel(conv, conv.currentAction || "working");
  } else {
    conv.currentAction = "";
    conv.status = { text: "ready", cls: "ok" };
    activityLabel(conv, null);
    settleRuns(conv);
  }
  // The conversation's tab shows whether it's working, current or not.
  window.dispatchEvent(new Event("chat-tabs-changed"));
  if (conv === getCurrent()) {
    applyStatusBar();
    refreshSendButton();
  }
}
