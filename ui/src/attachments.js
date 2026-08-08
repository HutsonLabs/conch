// Composer attachments: pasted/picked images, PDFs, and text-like files.
// They wait here until the next send, shown as removable chips above the
// textarea. On send they become stream-json content blocks ahead of the text
// (attachKinds.buildBlocks): images as base64 `image` blocks, PDFs as
// `document` blocks, text files inlined as `text` blocks with a filename
// header. Classification, size caps, and block building are the pure half in
// attachKinds.js; this module owns the FileReader plumbing and the chip DOM.
import { div, el, mkBtn } from "./dom.js";
import { toast } from "./toast.js";
import {
  IMAGE_MEDIA_TYPES, classifyAttachment, sizeError, buildBlocks,
} from "./attachKinds.js";

const attachEl = document.getElementById("chat-attachments");

// {kind:"image", mediaType, data (raw base64), url (data URL, for thumbs)}
// | {kind:"pdf", name, data (raw base64)}
// | {kind:"text", name, text}
let pending = [];

export const getPendingAttachments = () => pending;

export function clearPendingAttachments() {
  pending = [];
  renderAttachments();
}

function renderAttachments() {
  attachEl.textContent = "";
  pending.forEach((a, i) => {
    const chip = div("attach-chip" + (a.kind === "image" ? "" : " file"));
    if (a.kind === "image") {
      const img = document.createElement("img");
      img.src = a.url;
      img.alt = "pasted image";
      chip.appendChild(img);
    } else {
      // Text lands via textContent (dom.js el) — filenames are user input.
      chip.appendChild(el("span", "attach-kind", a.kind === "pdf" ? "PDF" : "TXT"));
      chip.appendChild(el("span", "attach-name", a.name));
      chip.title = a.name;
    }
    const del = mkBtn("×", "attach-del", () => {
      pending.splice(i, 1);
      renderAttachments();
    });
    del.title = "Remove attachment";
    chip.appendChild(del);
    attachEl.appendChild(chip);
  });
  attachEl.classList.toggle("has-items", pending.length > 0);
}

function pushImage(url, mediaType) {
  pending.push({ kind: "image", mediaType, data: url.slice(url.indexOf(",") + 1), url });
  renderAttachments();
}

// Read a pasted image file into a data URL; anything outside the API's
// supported media types (e.g. TIFF off the macOS clipboard) is re-encoded
// to PNG through a canvas.
export function addImageFile(file) {
  const err = sizeError("image", file.name || "pasted image", file.size);
  if (err) {
    toast(err, "err");
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    const url = reader.result;
    const type = file.type || "image/png";
    if (IMAGE_MEDIA_TYPES.has(type)) {
      pushImage(url, type);
      return;
    }
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      canvas.getContext("2d").drawImage(img, 0, 0);
      pushImage(canvas.toDataURL("image/png"), "image/png");
    };
    img.src = url;
  };
  reader.readAsDataURL(file);
}

/// Attach any supported file: images keep the canvas-re-encode pipeline above,
/// PDFs become base64 for a document block, text-likes are read as text.
/// Unsupported or over-cap files are refused with a visible toast — silently
/// dropping a pick is the failure mode this replaces.
export function addAttachmentFile(file) {
  const kind = classifyAttachment(file.name, file.type);
  if (!kind) {
    toast(`"${file.name}" isn't a supported attachment (images, PDFs, and text files)`, "err");
    return;
  }
  if (kind === "image") {
    addImageFile(file);
    return;
  }
  const err = sizeError(kind, file.name, file.size);
  if (err) {
    toast(err, "err");
    return;
  }
  const reader = new FileReader();
  if (kind === "pdf") {
    reader.onload = () => {
      const url = reader.result;
      pending.push({ kind: "pdf", name: file.name, data: url.slice(url.indexOf(",") + 1) });
      renderAttachments();
    };
    reader.readAsDataURL(file);
  } else {
    reader.onload = () => {
      pending.push({ kind: "text", name: file.name, text: String(reader.result) });
      renderAttachments();
    };
    reader.readAsText(file);
  }
}

/// Attach an image that arrived as raw bytes (a Finder drop, which Tauri hands
/// over as a path the Rust side reads back). Wrapping the bytes in a File
/// funnels it through the same media-type/re-encode pipeline as a paste.
export function addImageBytes(name, mediaType, bytes) {
  addImageFile(new File([bytes], name, { type: mediaType }));
}

export function handlePaste(e) {
  const items = e.clipboardData?.items;
  if (!items) return;
  let grabbed = false;
  for (const it of items) {
    if (it.kind === "file" && it.type.startsWith("image/")) {
      const f = it.getAsFile();
      if (f) {
        addImageFile(f);
        grabbed = true;
      }
    }
  }
  // Swallow the paste when we captured an image, so a text/html fallback on
  // the same clipboard (copy-image-from-browser) doesn't also dump a URL
  // into the textarea.
  if (grabbed) e.preventDefault();
}

// Build the stream-json content blocks for a message with attachments
// (null for plain text — claude_send takes the bare string then).
export const buildContent = buildBlocks;
