// What the transcript withholds — and how it owns up to it.
//
// Two silent losses used to live in the render path: big tool results and
// permission details were hard-truncated with no indicator, and tool_result
// image blocks were filtered out entirely. The pure functions here (clipPlan,
// toolResultParts — pinned by ui/test/clip.test.js) decide what shows and what
// waits; setClippedText is the one DOM piece, rendering the head plus a muted
// "show all" expander that holds the full text in its closure — never in the
// DOM — until asked.
import { el, mkBtn } from "./dom.js";

/// Default clip for a tool result's raw text (stream.js).
export const TOOL_RESULT_CLIP = 4000;
/// Default clip for a permission card's detail (permCard.js).
export const PERM_DETAIL_CLIP = 2000;

/// Decide how much of `text` renders up front: { head, hidden } where `head`
/// is what to show and `hidden` is how many characters wait behind the
/// expander (0 = nothing withheld, show it all).
export function clipPlan(text, limit) {
  const s = String(text ?? "");
  if (s.length <= limit) return { head: s, hidden: 0 };
  return { head: s.slice(0, limit), hidden: s.length - limit };
}

/// Split a tool_result's content into what the transcript can render: the
/// joined text blocks, plus every base64 image block as a ready-to-use data
/// URI. String content is all text; anything malformed is skipped, not thrown.
export function toolResultParts(content) {
  if (typeof content === "string") return { text: content, images: [] };
  if (!Array.isArray(content)) return { text: "", images: [] };
  const texts = [];
  const images = [];
  for (const b of content) {
    if (!b || typeof b !== "object") continue;
    if (b.type === "text" && typeof b.text === "string") {
      texts.push(b.text);
    } else if (b.type === "image") {
      const src = imageDataUri(b.source);
      if (src) images.push({ src, mediaType: b.source.media_type });
    } else if (b.type === "search_result") {
      texts.push(searchResultText(b));
    }
  }
  return { text: texts.join("\n"), images };
}

/// A search_result block, flattened to text. Web-search tools return their
/// citations this way — title and source wrapping their own array of text
/// blocks — and skipping the type (as every non-text/image block used to be)
/// rendered the whole result blank. Headed with its source so a citation
/// still says where it came from.
function searchResultText(b) {
  const head = [b.title, b.source].filter((s) => typeof s === "string" && s).join(" — ");
  const body = Array.isArray(b.content)
    ? b.content
        .filter((c) => c?.type === "text" && typeof c.text === "string")
        .map((c) => c.text)
        .join("\n")
    : "";
  return [head, body].filter(Boolean).join("\n");
}

// A data URI for a base64 image source, or null when the block isn't one we
// can safely inline. The media type must actually be an image/* token — the
// data URI lands in an image element's src attribute, so nothing else may pass.
function imageDataUri(source) {
  if (source?.type !== "base64") return null;
  if (typeof source.data !== "string" || !source.data) return null;
  if (!/^image\/[\w.+-]+$/.test(source.media_type ?? "")) return null;
  return `data:${source.media_type};base64,${source.data}`;
}

/// Render `text` into `node` under the clip plan: the head as a plain text
/// node, then — only when something was withheld — a muted expander that swaps
/// in the full text on demand. The full text lives in this closure, so a
/// 200k-character result costs the DOM nothing until the user asks for it.
/// Children appended after this call (result images) survive the expansion.
export function setClippedText(node, text, limit) {
  const { head, hidden } = clipPlan(text, limit);
  node.textContent = "";
  const tn = document.createTextNode(head);
  node.appendChild(tn);
  if (!hidden) return;
  const btn = mkBtn(`… show ${hidden.toLocaleString()} more characters`, "clip-more", () => {
    tn.data = String(text ?? "");
    btn.remove();
  });
  node.appendChild(btn);
}

/// An inline result image: constrained by CSS, click to view full size in a
/// lightbox overlay (click anywhere or Escape closes it).
export function resultImage({ src, mediaType }) {
  const img = el("img", "tool-img");
  img.src = src;
  img.alt = `tool result image (${mediaType})`;
  img.title = "Click to view full size";
  img.addEventListener("click", () => openImageOverlay(src, img.alt));
  return img;
}

function openImageOverlay(src, alt) {
  const overlay = el("div", "img-overlay");
  const img = el("img");
  img.src = src;
  img.alt = alt;
  overlay.appendChild(img);
  const close = () => {
    overlay.remove();
    document.removeEventListener("keydown", onKey, true);
  };
  const onKey = (e) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    close();
  };
  overlay.addEventListener("click", close);
  document.addEventListener("keydown", onKey, true);
  document.body.appendChild(overlay);
}
