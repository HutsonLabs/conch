// Chat → editor links (#7, the first half): the file paths Claude names in the
// transcript open the file, at the line it named.
//
// Three sources, one destination (openInEditor):
//
//  · Prose. Claude writes `ui/src/editor.js:2197` and `src/main.rs` constantly,
//    in text and in inline code. Detection is pathDetect.js — the very matcher
//    the terminal's link provider uses, so "what counts as a path" is decided
//    in one tested place for both panes — narrowed by looksLikeFileRef, because
//    a terminal line is machine output and a chat message is prose ("and/or"
//    is not a file, and an underlined `and/or` would be the feature's first
//    bug report).
//
//  · Markdown links. The official extension teaches the model to write
//    `[editor.js:42](ui/src/editor.js#L42)` and `…#L42-L51` for ranges (the
//    string is in the shipped bundle; see handoff.js's note on the matching
//    inbound `@path#L12-40` mention form). markdown.js renders those as
//    anchors; without this they are dead — links.js opens http(s) only, by
//    design.
//
//  · Tool rows. A run already knows what it touched: stream.js stamps
//    data-path on edit tools and data-thint on everything else. Nothing new is
//    recorded here — ⌘-click just spends what is already there.
//
// Existence is checked before opening, against the WORKSPACE's filesystem
// (activeConn), not this machine's: on a remote anchor the transcript's paths
// live on the far host, and the probe and the open must agree about which host
// that is. A path that doesn't resolve says so in a toast instead of opening a
// tab onto a read error.
//
// The parsing and resolution rules are pure and live in chatRefs.js (pinned by
// ui/test/chatLinks.test.js); this module is the DOM half.
import { pathCandidates, proseRefs, parseFileHref } from "./chatRefs.js";
import { activePath, activeConn } from "./anchors.js";
import { openInEditor } from "./editor.js";
import { fileExists } from "./termLinks.js";
import { toast } from "./toast.js";

// --- DOM -------------------------------------------------------------------

/// Resolve a reference against the workspace and open it. Async because the
/// existence probe is (a cached fs_list, shared with the terminal's links).
export async function openChatPath(ref) {
  if (!ref?.path) return false;
  const conn = activeConn();
  const root = activePath();
  for (const abs of pathCandidates(ref.path, root)) {
    if (await fileExists(abs, conn)) {
      window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
      await openInEditor(
        abs,
        undefined,
        ref.line != null ? { line: ref.line, col: ref.col ?? 1 } : undefined,
      );
      return true;
    }
  }
  // Said out loud rather than swallowed: the reader clicked something that
  // looked like a link, and silence would read as a broken app rather than as
  // "the model named a file that isn't there".
  toast(`No “${ref.path}” in this workspace`, "err");
  return false;
}

// Subtrees a path in prose must not be pulled out of: fenced code blocks (a
// snippet is not a set of links, and a 300-line block would cost 300 walks),
// and anything already inside a link.
const SKIP_TAGS = /^(PRE|A|BUTTON|TEXTAREA|SVG)$/;

function skippable(node) {
  for (let p = node.parentElement; p; p = p.parentElement) {
    if (SKIP_TAGS.test(p.tagName)) return true;
    if (p.classList?.contains("chat-path")) return true;
  }
  return false;
}

/// Wrap the file paths inside `root`'s text nodes in clickable spans. Called on
/// FINAL renders only (stream.js): a streaming message re-renders from scratch
/// every frame, and decorating a half-arrived path would both cost per frame
/// and link the wrong thing (`ui/src/ed` while the rest is still arriving).
export function linkifyPaths(root) {
  if (!root) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.nodeValue && n.nodeValue.length <= 4096 && !skippable(n)) nodes.push(n);
  }
  for (const node of nodes) {
    const text = node.nodeValue;
    const refs = proseRefs(text);
    if (!refs.length) continue;
    const frag = document.createDocumentFragment();
    let at = 0;
    for (const c of refs) {
      if (c.start > at) frag.appendChild(document.createTextNode(text.slice(at, c.start)));
      const span = document.createElement("span");
      span.className = "chat-path";
      span.textContent = text.slice(c.start, c.end);
      span.dataset.path = c.path;
      if (c.line != null) span.dataset.line = String(c.line);
      if (c.col != null) span.dataset.col = String(c.col);
      span.title = "Open in the editor";
      frag.appendChild(span);
      at = c.end;
    }
    if (at < text.length) frag.appendChild(document.createTextNode(text.slice(at)));
    node.parentNode?.replaceChild(frag, node);
  }
}

/// One delegated handler for the whole log — prose spans and markdown file
/// links alike. Registered on #chat-log rather than the document so it runs
/// before links.js's document-level opener and can claim the click: an
/// anchor with a relative href would otherwise be preventDefault'ed there and
/// then dropped (openExternal is http(s)-only, by design).
export function initChatLinks() {
  const log = document.getElementById("chat-log");
  if (!log) return;
  log.addEventListener("click", (ev) => {
    const span = ev.target.closest?.(".chat-path");
    if (span) {
      ev.preventDefault();
      ev.stopPropagation();
      openChatPath({
        path: span.dataset.path,
        line: span.dataset.line ? parseInt(span.dataset.line, 10) : null,
        col: span.dataset.col ? parseInt(span.dataset.col, 10) : null,
      });
      return;
    }
    const a = ev.target.closest?.("a[href]");
    if (!a) return;
    const ref = parseFileHref(a.getAttribute("href"));
    if (!ref) return; // an http(s) link — links.js's, exactly as before
    ev.preventDefault();
    ev.stopPropagation();
    openChatPath(ref);
  });
}
