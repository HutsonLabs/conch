// The docked todo strip (#8): the CURRENT todo list, pinned just above the
// chat status bar instead of scrolling away with the transcript.
//
// TodoWrite already renders as a live checklist inline (stream.js renderTodos),
// and that card stays exactly as it is — it is the honest record of what the
// list looked like at that point in the turn, and a resumed transcript reads
// wrong without it. What the inline card cannot do is stay on screen: three
// tool calls later it is a screen and a half up, and "what is Claude actually
// working on" is the one question a reader asks continuously. So the strip is
// a *promotion* of the same data, not a replacement: one line — the in-progress
// item plus "3/7" — expanding to the whole checklist on click.
//
// Three rules the strip lives by:
//   · It shows the CURRENT conversation only. Conversations are switchable and
//     background ones keep working (convs.js); a background agent's todos
//     leaking into the visible strip would be a lie about what is on screen.
//     Every entry point is guarded on the conversation's log being mounted,
//     which is true for exactly one conversation at a time.
//   · It is live. Todos are noted from the same parseable input delta the
//     inline card re-draws from, so the two can never disagree.
//   · It is off until it can't be noise: no todo list, no strip, and no
//     affordance for one either (TODO_MIN_ITEMS below).
//
// The progress arithmetic is pure and pinned by ui/test/todoStrip.test.js; DOM
// construction is the second half of the file, mirroring focusFold.js.
import { div, el, CHECK_SVG } from "./dom.js";
import { isChromeOpen, setChromeOpen } from "./chatChrome.js";
import { setPressed } from "./a11y.js";

// --- Pure model ------------------------------------------------------------

/// How many items a list needs before the strip is offered at all. One todo is
/// not a plan, it's a sentence — the model emits single-item lists for trivial
/// work, and docking a permanent widget for it is exactly the clutter this
/// feature is supposed to avoid.
export const TODO_MIN_ITEMS = 2;

/// The text one item shows. An in-progress item prefers `activeForm` ("Wiring
/// the rail") over `content` ("Wire the rail") — same choice renderTodos makes,
/// and the reason the strip's headline reads as a status rather than an order.
export function todoItemText(t) {
  const s = t?.status === "in_progress" ? (t?.activeForm ?? t?.content) : t?.content;
  return String(s ?? "").trim();
}

/// The identity of an item across TodoWrite updates. `content`, not
/// `activeForm`: the latter changes with status, the former is what the model
/// keeps stable from one call to the next. It is what the click-through
/// anchors are keyed by, so a wrong choice here scrolls the reader somewhere
/// arbitrary — hence: never the index either, since items get reordered.
export const todoKey = (t) => String(t?.content ?? "").trim();

/// Is there enough of a list to bother docking? Deliberately counts items, not
/// progress: a 2-item list is still worth a strip, an empty one never is.
export const todoStripAvailable = (todos) =>
  Array.isArray(todos) && todos.length >= TODO_MIN_ITEMS;

/// Overall progress plus the one item worth putting on the collapsed line.
///
/// The headline is the in-progress item when there is one; when there isn't —
/// between two TodoWrite calls, or before work starts — it falls back to the
/// next pending item, because "what's next" is the only other useful answer.
/// A finished list has neither, and says so through `allDone`.
export function todoProgress(todos) {
  const list = Array.isArray(todos) ? todos : [];
  const total = list.length;
  const done = list.filter((t) => t?.status === "completed").length;
  let activeIndex = list.findIndex((t) => t?.status === "in_progress");
  let state = "in_progress";
  if (activeIndex < 0) {
    activeIndex = list.findIndex((t) => (t?.status ?? "pending") === "pending");
    state = "pending";
  }
  if (activeIndex < 0) state = "completed";
  return {
    total,
    done,
    label: `${done}/${total}`,
    activeIndex,
    active: activeIndex >= 0 ? todoItemText(list[activeIndex]) : null,
    // The headline's own status, so the caller can style "doing this now"
    // differently from "up next" without re-deriving it.
    state,
    allDone: total > 0 && done === total,
  };
}

/// Which items still need a transcript anchor: everything that has left
/// "pending" and isn't already anchored to something still on screen.
///
/// `anchored` is the set of keys whose recorded element is still connected —
/// the caller re-checks that rather than trusting the map, because a log clear
/// (re-attach, resume) destroys every anchor while the todo list itself lives
/// on, and a stale anchor scrolls nowhere. Pending items are skipped on
/// purpose: nothing has happened for them yet, so there is no message to point
/// at and guessing one would be the fragile plumbing this feature refuses.
export function newlyTracked(anchored, todos) {
  const have = anchored instanceof Set ? anchored : new Set(anchored ?? []);
  const out = [];
  for (const t of Array.isArray(todos) ? todos : []) {
    const key = todoKey(t);
    if (!key || have.has(key) || out.includes(key)) continue;
    if ((t?.status ?? "pending") === "pending") continue;
    out.push(key);
  }
  return out;
}

// --- DOM -------------------------------------------------------------------
// Elements are looked up lazily rather than at module load: the pure half
// above is imported by ui/test with no document in sight.

let stripEl = null;
let btnEl = null;
const strip = () => (stripEl ??= document.getElementById("todo-strip"));
const btn = () => (btnEl ??= document.getElementById("chat-todo-btn"));

// The conversation the strip is currently painting, so the toggle button knows
// what it is toggling without reaching back into convs.js (which would make
// this module part of an import cycle for no gain).
let shown = null;

/// Record a TodoWrite update on its conversation, with the element the work
/// for each newly-started item hangs off — the tool run that started it. That
/// is the whole of the click-through link, and it costs one Map write per
/// item per update: the reader clicks "Wire the rail" and lands on the moment
/// the list said Claude had started wiring the rail.
///
/// `anchorEl` may be null (transcript replay renders chips, not runs, and the
/// chip is a fine anchor too — the caller passes whichever it has).
export function noteTodos(conv, todos, anchorEl = null) {
  if (!conv || !Array.isArray(todos)) return;
  conv.todos = todos;
  const anchors = (conv.todoAnchors ??= new Map());
  // Live anchors only: a cleared log leaves detached elements behind, and
  // re-anchoring them on the next update is how a replayed session gets its
  // click-through back.
  const live = new Set();
  for (const [k, v] of anchors) {
    if (v?.isConnected) live.add(k);
    else anchors.delete(k);
  }
  if (anchorEl) {
    for (const key of newlyTracked(live, todos)) anchors.set(key, anchorEl);
  }
  refreshTodoStrip(conv);
}

/// Forget a conversation's todos. Called where the transcript stops being the
/// same conversation (a new session, a resume of a different one) — not on a
/// re-attach, where the very same session is about to replay the very same
/// list and blanking the strip would just make it flicker.
export function resetTodos(conv) {
  if (!conv) return;
  conv.todos = null;
  conv.todoAnchors?.clear();
  refreshTodoStrip(conv);
}

// Scroll the transcript to where an item's work happened. Silent when the
// anchor is gone (log cleared, turn rewound away) — the item simply isn't a
// link then, and says so by not being one (see the .linked class below).
function jumpTo(anchorEl) {
  if (!anchorEl?.isConnected) return;
  anchorEl.scrollIntoView({ block: "center", behavior: "smooth" });
  // A brief highlight, because a smooth scroll into the middle of a long
  // transcript otherwise leaves the reader hunting for what moved.
  anchorEl.classList.add("todo-jumped");
  setTimeout(() => anchorEl.classList.remove("todo-jumped"), 1200);
}

function renderList(conv, todos, listEl) {
  listEl.textContent = "";
  const anchors = conv.todoAnchors;
  for (const t of todos) {
    const item = div("todo-item " + (t?.status ?? "pending"));
    const mark = div("todo-mark");
    if (t?.status === "completed") mark.innerHTML = CHECK_SVG;
    item.appendChild(mark);
    item.appendChild(div("todo-text", todoItemText(t)));
    const anchor = anchors?.get(todoKey(t));
    if (anchor?.isConnected) {
      item.classList.add("linked");
      item.setAttribute("role", "button");
      item.tabIndex = 0;
      item.title = "Scroll to where this happened";
      item.addEventListener("click", () => jumpTo(anchor));
      item.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          jumpTo(anchor);
        }
      });
    }
    listEl.appendChild(item);
  }
}

function buildStrip(el0) {
  const head = document.createElement("button");
  head.className = "todo-strip-head";
  head.type = "button";
  head.setAttribute("aria-expanded", "false");
  head.appendChild(el("span", "ts-chevron", "▸"));
  head.appendChild(el("span", "ts-dot"));
  head.appendChild(el("span", "ts-active", ""));
  head.appendChild(el("span", "ts-count", ""));
  const list = div("todo-strip-list");
  head.addEventListener("click", () => {
    if (!shown) return;
    setChromeOpen(shown, "todoOpen", !isChromeOpen(shown, "todoOpen"));
    refreshTodoStrip(shown);
  });
  el0.append(head, list);
  return { head, list };
}

/// Repaint the strip (and its toggle button) for `conv`. A no-op for any
/// conversation that isn't the one on screen: `logEl.isConnected` is true for
/// exactly the mounted conversation, so a background agent's TodoWrite can
/// never repaint the visible strip.
export function refreshTodoStrip(conv) {
  const el0 = strip();
  const b = btn();
  if (!el0 || !b) return;
  if (!conv || !conv.logEl?.isConnected) return;
  shown = conv;
  const todos = Array.isArray(conv.todos) ? conv.todos : [];
  const avail = todoStripAvailable(todos);
  const p = todoProgress(todos);
  // Threshold first: with no list there is no strip AND no button offering
  // one, which is what keeps a fresh window looking exactly as it does today.
  b.hidden = !avail;
  b.querySelector(".tcount").textContent = p.label;
  b.classList.toggle("all-done", p.allDone);
  const open = avail && isChromeOpen(conv, "todo");
  setPressed(b, open);
  // The tooltip names what the click will do, not what the button is.
  b.title = open ? "Hide the docked todo list" : "Dock the todo list";
  b.setAttribute("aria-label", b.title);
  el0.hidden = !open;
  if (!open) return;
  const parts = el0.__todoParts ??= buildStrip(el0);
  const expanded = isChromeOpen(conv, "todoOpen");
  el0.classList.toggle("expanded", expanded);
  parts.head.setAttribute("aria-expanded", String(expanded));
  parts.head.querySelector(".ts-active").textContent =
    p.allDone ? "All todos complete" : (p.active ?? "No item in progress");
  parts.head.querySelector(".ts-count").textContent = p.label;
  el0.dataset.state = p.allDone ? "done" : p.state;
  // The checklist is only built while it's on screen — a collapsed strip on a
  // 30-item list should cost one line of text, not thirty rows of DOM.
  if (expanded) renderList(conv, todos, parts.list);
  else parts.list.textContent = "";
}

/// Wire the context-row toggle. Called once from initClaudePanel.
export function initTodoStrip() {
  const b = btn();
  if (!b) return;
  b.addEventListener("click", () => {
    if (!shown) return;
    setChromeOpen(shown, "todo", !isChromeOpen(shown, "todo"));
    refreshTodoStrip(shown);
  });
}
