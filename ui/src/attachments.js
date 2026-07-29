// Pasted-image attachments for the chat composer.
// Images pasted into the composer wait here as base64 until the next send,
// shown as removable thumbnails above the textarea. On send they become
// `{type:"image", source:{type:"base64", …}}` content blocks ahead of the
// text, which is how the CLI's stream-json input format accepts images.
import { div, mkBtn } from "./dom.js";

const attachEl = document.getElementById("chat-attachments");

const IMAGE_MEDIA_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

let pendingImages = []; // {mediaType, data (raw base64), url (data URL, for thumbs)}

export const getPendingImages = () => pendingImages;

export function clearPendingImages() {
  pendingImages = [];
  renderAttachments();
}

function renderAttachments() {
  attachEl.textContent = "";
  pendingImages.forEach((im, i) => {
    const chip = div("attach-chip");
    const img = document.createElement("img");
    img.src = im.url;
    img.alt = "pasted image";
    chip.appendChild(img);
    const del = mkBtn("×", "attach-del", () => {
      pendingImages.splice(i, 1);
      renderAttachments();
    });
    del.title = "Remove image";
    chip.appendChild(del);
    attachEl.appendChild(chip);
  });
  attachEl.classList.toggle("has-items", pendingImages.length > 0);
}

function pushImage(url, mediaType) {
  pendingImages.push({ mediaType, data: url.slice(url.indexOf(",") + 1), url });
  renderAttachments();
}

// Read a pasted image file into a data URL; anything outside the API's
// supported media types (e.g. TIFF off the macOS clipboard) is re-encoded
// to PNG through a canvas.
export function addImageFile(file) {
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

// Build the stream-json content blocks for a message with pasted images
// (null for plain text — claude_send takes the bare string then).
export function buildContent(text, images) {
  if (!images.length) return null;
  return [
    ...images.map((im) => ({
      type: "image",
      source: { type: "base64", media_type: im.mediaType, data: im.data },
    })),
    ...(text ? [{ type: "text", text }] : []),
  ];
}
