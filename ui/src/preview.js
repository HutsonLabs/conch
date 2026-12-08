// Read-only viewers for the files CodeMirror can't hold — the other half of
// the "editor can't show this" story (editor.js recoverFailedOpen owns the
// other half, the hand-off to the OS).
//
// The views, in the order the editor reaches for them:
//   image     png/jpg/gif/webp/… — the webview already decodes these
//   media     mp4/webm/mp3/wav/… — same, through <video>/<audio>
//   notebook  .ipynb, rendered from its JSON with the app's markdown +
//             highlighter, so a notebook reads instead of showing raw cells
//   transcript  a Claude Code session log (~/.claude/projects/…/*.jsonl),
//             its turns drawn as a conversation by claudeLogView.js; the
//             toggle shows the raw JSON, read-only too (readOnlyPath)
//   drawing   .excalidraw, in excali-rust's <excali-editor>
//             (excalidrawEditor.js, ui/vendor/excali) — a drawing you edit,
//             and the only drawing view there is: when the module fails to
//             load the pane says why and the header's toggle opens the JSON
//   hex       the last resort: a classic 16-byte-per-line dump, which beats
//             an error for anything the machine can't open either
//
// Every decode but the drawings is the webview's own, which is why the app's
// install size barely moves for any of it; the exception is the drawing
// editor, whose vendored release (ui/vendor/excali, scripts/vendor-excali.sh) is 4.8 MB
// on disk, fonts included, and loads only when a drawing opens. That also sets the
// platform floor honestly: WKWebView plays H.264/AAC out of the box, while
// WebKitGTK depends on the system's GStreamer plugins, so a video that plays
// on macOS may show a broken player on Linux. The hand-off to the OS is the
// answer there, and every preview offers it.
//
// PDFs are deliberately NOT previewed in the GUI: macOS opens them in Preview
// (or whatever owns the type) and Linux does the same through xdg-open. Only
// the browser build previews them, where the browser's own viewer is real.
//
// No invoke() here on purpose: the editor fetches the bytes and hands them
// over, so this module stays DOM-only and testable without a transport.
import { div, el, mkBtn } from "./dom.js";
import { humanSize } from "./treeMeta.js";
import { renderMarkdown } from "./markdown.js";
import { highlightInto } from "./codeBlocks.js";
import { isClaudeLog } from "./claudeLog.js";
import { renderClaudeLog } from "./claudeLogView.js";
import { branchAction, branchSpecOfLog } from "./claudeBranch.js";
// The drawing editor is loaded on demand too (excalidrawEditor.js imports its
// ~1.5 MB module the first time a drawing opens).
// Loaded on demand: the bpmn-js bundle is 586 KB, and most sessions never open
// a .bpmn file. renderPreview awaits it only on that branch.

// Extension (lowercase, no dot) -> the view that handles it, and the MIME the
// Blob needs. The webview sniffs most containers itself, but a Blob with no
// type makes the image and video elements refuse the object URL outright.
const TYPES = {
  png: ["image", "image/png"],
  apng: ["image", "image/apng"],
  jpg: ["image", "image/jpeg"],
  jpeg: ["image", "image/jpeg"],
  gif: ["image", "image/gif"],
  webp: ["image", "image/webp"],
  avif: ["image", "image/avif"],
  bmp: ["image", "image/bmp"],
  ico: ["image", "image/x-icon"],
  tif: ["image", "image/tiff"],
  tiff: ["image", "image/tiff"],
  heic: ["image", "image/heic"],
  mp4: ["media", "video/mp4"],
  m4v: ["media", "video/mp4"],
  mov: ["media", "video/quicktime"],
  webm: ["media", "video/webm"],
  ogv: ["media", "video/ogg"],
  mp3: ["media", "audio/mpeg"],
  m4a: ["media", "audio/mp4"],
  wav: ["media", "audio/wav"],
  flac: ["media", "audio/flac"],
  ogg: ["media", "audio/ogg"],
  oga: ["media", "audio/ogg"],
  aac: ["media", "audio/aac"],
  ipynb: ["notebook", "application/json"],
  pdf: ["pdf", "application/pdf"],
  // Source first, like HTML: markdown is prose you edit. It has no
  // header toggle either (MARKDOWN_EXTS below) — the editor renders it as
  // you type it, so the rendered document is a chord away rather than a
  // button. The entry stays for that view: renderMarkdown is the same
  // (XSS-safe) renderer notebooks and LSP hovers already use.
  md: ["markdown", "text/markdown"],
  markdown: ["markdown", "text/markdown"],
  mdx: ["markdown", "text/markdown"],
  // Also source first, and the one view that is not ours to draw: the page
  // renders in a sandboxed iframe, its scripts running (switching a page to
  // the viewer is the asking). See htmlSrcdoc/renderHtml below for what that
  // sandbox does and doesn't allow.
  html: ["html", "text/html"],
  htm: ["html", "text/html"],
  // A real editor, not a viewer: bpmn-js is framework-free, so the modeller
  // itself runs here (bpmnView.js). Diagram first, XML behind the toggle —
  // the diagram is where the work happens.
  bpmn: ["bpmn", "application/xml"],
  // A drawing, in the editor — see excalidrawEditor.js. Like a notebook it's
  // really JSON, so the header's toggle flips it to its source; unlike a
  // notebook the rendered side is the one you want first.
  excalidraw: ["drawing", "application/json"],
  // Picture first, like a drawing (TEXT_BACKED): opening a logo means wanting
  // to see it (#13). The header's toggle flips to the markup, and a jump to a
  // position in the file (a search hit, a definition) opens the markup
  // directly — see opensAsSource.
  svg: ["image", "image/svg+xml"],
};

/// Types with a viewer that are still *source*: the editor wins by default and
/// previewKind never routes to them on its own.
const SOURCE_FIRST = new Set(["md", "markdown", "mdx", "html", "htm"]);

/// The other direction: viewers whose file is really text, so the toggle has a
/// source side to show. These open rendered and flip to their source on request.
const TEXT_BACKED = new Set(["ipynb", "excalidraw", "bpmn", "svg"]);

/// A rendered-first file that still opens as source when the caller names a
/// position in it: the position is in the markup, and an image has no caret.
/// Only SVG — a notebook or a drawing keeps its own view either way.
export const opensAsSource = (path) => extOf(path) === "svg";

const extOf = (path) => {
  const base = String(path ?? "").split(/[\\/]/).pop().toLowerCase();
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1) : "";
};

/// The view a type's table entry names.
const viewFor = (ext) => TYPES[ext]?.[0] ?? null;

/// Which viewer owns `path`, or null when the editor should just read it as
/// text. `gui` false (a browser client) claims PDFs too — see the header.
export function previewKind(path, { gui = true } = {}) {
  if (isClaudeLog(path)) return "transcript"; // by where it lives, not its extension
  const ext = extOf(path);
  if (SOURCE_FIRST.has(ext)) return null; // opens as code; the toggle renders it
  const kind = viewFor(ext);
  if (!kind) return null;
  if (kind === "pdf" && gui) return null; // the OS owns it; editor.js hands off
  return kind;
}

/// The extensions the markdown view reads. Source-first like HTML, but unlike
/// HTML the header's toggle does NOT offer them: the editor already draws the
/// document — headings sized, lists hung, tables laid out — so a button that
/// swaps the buffer for a read-only copy of what is on screen is one control
/// too many. ⌘⌥M still asks for the rendered document (editorKeymap.js →
/// editor.js showMarkdownPreview), and the "markdown" view is what it gets.
const MARKDOWN_EXTS = new Set(["md", "markdown", "mdx"]);

/// Does `path` read as markdown? editor.js asks before forcing the view that
/// dualView deliberately won't name.
export const isMarkdown = (path) => MARKDOWN_EXTS.has(extOf(path));

/// The viewer a path can be *toggled* into, for the ones that read two ways:
/// an SVG as markup or as the image it draws, a notebook as JSON or as cells.
/// null when the file only has one sensible view — or, for markdown, when the
/// view exists but the header doesn't offer it. editor.js's header toggle
/// flips the open tab between them in place.
export function dualView(path) {
  if (isClaudeLog(path)) return "transcript";
  const ext = extOf(path);
  if (MARKDOWN_EXTS.has(ext)) return null; // rendered by chord only, never by the toggle
  if (!SOURCE_FIRST.has(ext) && !TEXT_BACKED.has(ext)) return null;
  return viewFor(ext);
}

/// Types the desktop build never opens itself, however capable the webview
/// might be: the machine has a real application for these and the user asked
/// for it. PDFs go to Preview on macOS and to whatever mimeapps.list names on
/// Linux. The browser build previews them instead — see previewKind.
export const osOwns = (path) => extOf(path) === "pdf";

/// The Blob type for `path`. "" when unknown — the browser then sniffs, which
/// is right for the hex view's fallback download.
export const mimeFor = (path) => TYPES[extOf(path)]?.[1] ?? "";

/// True when the editor should never even attempt a text read of `path`.
/// Notebooks are text, but reading one into CodeMirror shows JSON noise, so
/// they route to the preview like the binary formats do.
export const isPreviewable = (path, opts) => previewKind(path, opts) !== null;

/// Views whose payload is text rather than bytes. editor.js reads this to pick
/// fs_read_text over fs_read_bytes — a notebook, a scene, a document and a
/// page are all text that happens to render.
const TEXT_VIEWS = new Set(["notebook", "drawing", "markdown", "html", "bpmn", "transcript"]);
export const readsText = (view) => TEXT_VIEWS.has(view);

/// Files the editor never writes, from either side of the toggle: a session
/// log is the CLI's record of what happened, so its raw JSON opens read-only
/// too (editor.js buildFileState).
export const readOnlyPath = (path) => isClaudeLog(path);

/// What the header toggle calls a view, in a sentence that reads "Show ___".
/// No markdown row: the toggle never sees a markdown tab any more (dualView
/// returns null for one), and a label nothing can print is a label that drifts.
const VIEW_LABELS = {
  image: "the image",
  notebook: "the rendered notebook",
  drawing: "the drawing",
  html: "the rendered page",
  bpmn: "the diagram",
  transcript: "the transcript",
};
export const viewLabel = (view) => VIEW_LABELS[view] ?? "the rendered view";

// --- HTML ------------------------------------------------------------------
//
// A local page renders in an iframe, and the iframe is sandboxed: no
// same-origin, no forms, no top navigation, no popups. Scripts run: a page
// only reaches the viewer because the reader switched it there (html is
// source first), and a page drawn by script — a mockup, a report — is blank
// without them; the header's button stops them. That is the whole security
// model, and it is the webview's to enforce rather than
// ours — this module never tries to strip <script> tags, because a regex over
// someone's markup is a guarantee that fails quietly the first time it meets
// an attribute it didn't expect.
//
// The one thing the sandbox can't do is resolve `<img src="logo.png">`: a
// srcdoc document has an opaque origin and no URL to be relative *to*. So a
// <base> pointing at the file's own directory (served by the `hutasset:`
// scheme, scoped to that directory — see assets.rs) goes in first, unless the
// page already declares one, in which case its author has answered the
// question and we leave it alone.

const HAS_BASE = /<base\b[^>]*\bhref\s*=/i;
const HEAD_OPEN = /<head\b[^>]*>/i;
const HTML_OPEN = /<html\b[^>]*>/i;

const attr = (s) => String(s ?? "")
  .replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/// The `hutasset:` URL for the directory holding `path`, or null when there
/// isn't one we can serve (a relative path, or no path at all). `host` is the
/// machine the path is on, as asset_grant_dir answered it: `localhost` for
/// this one, `r<n>` for an SSH server. The scheme handler only serves files
/// under a directory the editor granted there (assets.rs).
///
/// In a browser (th web) the grant answers `web:<key>` instead, and the base
/// is the web server's `/hutasset/<key>/` beside the page's own `/ws` (`at`
/// is the app page's location, for the test): the key already names the
/// directory, so the path doesn't go in the URL.
export function assetBase(path, host = "localhost", at = globalThis.location) {
  const p = String(path ?? "");
  if (!p.startsWith("/")) return null; // absolute paths only; see the test
  if (String(host).startsWith("web:")) {
    if (!at?.origin) return null;
    // The same rule as tauri.js wsUrl: under a base path `/hut` is `/hut/`.
    const dir = at.pathname.endsWith("/") ? at.pathname : at.pathname + "/";
    return new URL(`hutasset/${encodeURIComponent(host.slice(4))}/`, at.origin + dir).href;
  }
  const dir = p.slice(0, p.lastIndexOf("/") + 1);
  // encodeURI leaves "/" alone but escapes spaces and "#", which would
  // otherwise truncate the URL at a fragment.
  return `hutasset://${host}${encodeURI(dir).replace(/#/g, "%23")}`;
}

// The Linux app's WebKitGTK hangs — the whole window, not just the frame —
// compositing a previewed page's `backdrop-filter` on its DMA-BUF (GPU)
// renderer: any blur radius, with or without animation (2026-10-15, the iOS
// mockup). Its fallbacks (WEBKIT_DISABLE_DMABUF_RENDERER, ..._COMPOSITING_MODE)
// stop the hang but leave the app's transparent window unpainted, so the
// preview gives up the blur instead: the page's glass shows as its tint.
// !important beats every rule a page writes without it.
const NO_BACKDROP =
  "<style>*,*::before,*::after{-webkit-backdrop-filter:none!important;backdrop-filter:none!important}</style>";
const USES_BACKDROP = /backdrop-filter/i;

/// True in the Linux app (html.round: Tauri on Linux, index.html's head
/// script), the one webview that hangs on a previewed page's backdrop-filter.
const hangsOnBackdrop = () => !!globalThis.document?.documentElement.classList.contains("round");

/// `text` ready for an iframe's srcdoc: a <base href> injected when there is
/// one and the page has none of its own, and with `flatBackdrop`, the page's
/// backdrop-filter switched off (NO_BACKDROP).
export function htmlSrcdoc(text, baseHref, { flatBackdrop = false } = {}) {
  const src = String(text ?? "");
  const tag = (baseHref && !HAS_BASE.test(src) ? `<base href="${attr(baseHref)}">` : "") + (flatBackdrop ? NO_BACKDROP : "");
  if (!tag) return src;
  const head = HEAD_OPEN.exec(src);
  // Top of <head>, so every relative URL below it resolves.
  if (head) return src.slice(0, head.index + head[0].length) + tag + src.slice(head.index + head[0].length);
  const html = HTML_OPEN.exec(src);
  if (html) return src.slice(0, html.index + html[0].length) + `<head>${tag}</head>` + src.slice(html.index + html[0].length);
  // No <html> either: a fragment, which the webview will wrap for us anyway.
  return `<head>${tag}</head>${src}`;
}

/// Draw the page in a sandboxed frame. Returns a teardown, like the canvas —
/// an iframe left in a closed tab keeps a document (and any timers a reader
/// let run) alive.
///
/// The sandbox is the guarantee: `allow-scripts` but never
/// `allow-same-origin`. Those two together would hand the page the app's own
/// origin, which is the one combination that makes a sandbox decorative — so
/// scripts run in an opaque origin, with no way to reach this app, or (once
/// stopped) not at all.
function renderHtml(body, tab, payload, onActions) {
  const frame = el("iframe", "html-frame");
  frame.setAttribute("referrerpolicy", "no-referrer");
  let scripts = true;

  const paint = () => {
    // Set before the document is: sandbox is read when the frame navigates.
    frame.setAttribute("sandbox", scripts ? "allow-scripts" : "");
    // No grant (a browser, which can't load the scheme, or one that failed)
    // means no base: the page renders bare rather than pretending a broken
    // image is the author's fault.
    const base = payload.assetHost ? assetBase(tab.path, payload.assetHost) : null;
    const text = payload.text ?? "";
    const flat = hangsOnBackdrop() && USES_BACKDROP.test(text);
    frame.srcdoc = htmlSrcdoc(text, base, { flatBackdrop: flat });
    // The sandbox's state is the button's own (pressed = running), so the
    // header says it once rather than twice; the note is kept only for what
    // the button can't say — that a remote page renders without its assets.
    onActions([
      {
        id: "html-scripts",
        icon: "scripts",
        title: scripts
          ? "Scripts are running, in a frame with no access to this app — click to stop them"
          : "Run this page's scripts, in a frame with no access to this app",
        run: () => {
          scripts = !scripts;
          paint(); // re-navigates the frame, which is what applies the new sandbox
        },
        toggle: true,
        on: scripts,
      },
      ...(tab.conn && !base
        ? [{ id: "html-note", kind: "status", text: "no assets — the page renders without its files" }]
        : []),
      ...(flat ? [{ id: "html-blur-note", kind: "status", text: "blur off — this page's backdrop-filter hangs Linux's webview" }] : []),
    ]);
  };

  body.appendChild(frame);
  paint();

  return () => {
    frame.removeAttribute("srcdoc");
    frame.remove();
  };
}

// --- Hex dump -------------------------------------------------------------

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
/// How much of a binary the dump renders. 64 KB is 4096 rows — enough to read
/// a header or a magic number, and past what anyone scrolls by hand.
export const HEX_LIMIT = 64 * 1024;

/// `00000010  7f 45 4c 46 02 01 01 00  00 00 00 00 00 00 00 00  |.ELF...........|`
/// — the xxd layout, byte offsets in hex, printable ASCII on the right.
export function hexDump(bytes, limit = HEX_LIMIT) {
  const n = Math.min(bytes.length, limit);
  const rows = [];
  for (let off = 0; off < n; off += 16) {
    const row = bytes.subarray(off, Math.min(off + 16, n));
    let hex = "";
    let text = "";
    for (let i = 0; i < 16; i++) {
      hex += i < row.length ? `${HEX[row[i]]} ` : "   ";
      if (i === 7) hex += " ";
      if (i < row.length) text += row[i] >= 0x20 && row[i] < 0x7f ? String.fromCharCode(row[i]) : ".";
    }
    rows.push(`${off.toString(16).padStart(8, "0")}  ${hex} |${text}|`);
  }
  return rows.join("\n");
}

// --- Notebook -------------------------------------------------------------

/// Notebook `source` fields are either a string or an array of lines.
const joinSource = (s) => (Array.isArray(s) ? s.join("") : String(s ?? ""));

// Tracebacks arrive with the terminal's own color escapes in them; the pane
// isn't a terminal, so they come out as text.
const ANSI = /\[[0-9;]*[A-Za-z]/g;

/// Render a parsed .ipynb into `host`. Unknown cell types and output shapes
/// are skipped rather than guessed at — a notebook from a kernel we've never
/// seen still shows its markdown and code.
export function renderNotebook(host, nb) {
  const lang = nb?.metadata?.kernelspec?.language ??
    nb?.metadata?.language_info?.name ?? "python";
  for (const cell of nb?.cells ?? []) {
    const source = joinSource(cell.source);
    if (cell.cell_type === "markdown") {
      const box = div("nb-cell nb-md");
      renderMarkdown(box, source);
      host.appendChild(box);
      continue;
    }
    if (cell.cell_type !== "code") continue;
    const box = div("nb-cell nb-code");
    const n = cell.execution_count;
    box.appendChild(div("nb-gutter", n == null ? "[ ]" : `[${n}]`));
    const code = div("nb-source");
    highlightInto(code, source, lang);
    box.appendChild(code);
    host.appendChild(box);
    for (const out of cell.outputs ?? []) renderOutput(host, out);
  }
  if (!host.childElementCount) host.appendChild(div("preview-note", "This notebook has no cells."));
}

function renderOutput(host, out) {
  const box = div("nb-out");
  const text = (s) => box.appendChild(el("pre", "nb-text", joinSource(s).replace(ANSI, "")));
  if (out.output_type === "stream") text(out.text);
  else if (out.output_type === "error") text((out.traceback ?? []).join("\n"));
  else if (out.output_type === "execute_result" || out.output_type === "display_data") {
    const data = out.data ?? {};
    // Images first: a plot's text/plain is "<Figure size 640x480>", which is
    // nobody's idea of the output.
    const img = ["image/png", "image/jpeg", "image/gif"].find((m) => data[m]);
    if (img) {
      const e = el("img", "nb-img");
      e.src = `data:${img};base64,${joinSource(data[img]).replace(/\s+/g, "")}`;
      box.appendChild(e);
    } else if (data["text/plain"]) text(data["text/plain"]);
  }
  if (box.childElementCount) host.appendChild(box);
}

// --- The pane ------------------------------------------------------------

/// Paint one preview into `host`, replacing whatever was there.
///
/// `tab` is the preview tab ({path, title, view}); `payload` is what the
/// editor fetched: {bytes} for image/media/hex/pdf, {text} for a notebook.
/// `actions` are the caller's own contributions to the pane header — the
/// caller owns them because what's on offer depends on the anchor and the
/// platform (a remote file has no local app to open it with).
///
/// There is no bar here any more: the caller's actions and whatever the view
/// contributes go to `hooks.actions(list)`, which seats them in the pane
/// header (viewActions.js). The pane's header already names the file, so a
/// preview no longer repeats it.
///
/// Returns a cleanup function: object URLs are revoked when the preview is
/// replaced, so a session spent clicking through images doesn't hold every
/// one of them in memory.
export function renderPreview(host, tab, payload, actions = [], hooks = {}) {
  host.textContent = "";
  // The caller's actions come first and stay put; a view republishes its own
  // (a zoom level, a save state) as often as it likes.
  const publish = hooks.actions ?? (() => {});
  const onActions = (own = []) => publish([...actions, ...own]);
  onActions();

  const body = div("preview-body");
  host.appendChild(body);

  let url = null;
  // A view that holds observers and listeners hands back its own teardown (a
  // closed .excalidraw tab must drop its editor and its theme listener).
  let disposeView = null;
  const objectUrl = () => {
    url ??= URL.createObjectURL(new Blob([payload.bytes], { type: mimeFor(tab.path) }));
    return url;
  };

  if (payload?.error) {
    body.appendChild(div("preview-note", payload.error));
  } else if (tab.view === "image") {
    const img = el("img", "preview-img");
    img.src = objectUrl();
    img.alt = tab.title;
    // A decode failure is the honest "we can't open this" — say so rather
    // than leave a broken-image glyph in the pane.
    img.addEventListener("error", () => {
      img.remove();
      body.appendChild(div("preview-note", "This image can't be displayed here."));
    });
    body.appendChild(img);
  } else if (tab.view === "media") {
    const audio = mimeFor(tab.path).startsWith("audio/");
    const m = el(audio ? "audio" : "video", "preview-media");
    m.src = objectUrl();
    m.controls = true;
    m.addEventListener("error", () => {
      m.remove();
      body.appendChild(div(
        "preview-note",
        "This format can't be played here — open it in the default app instead.",
      ));
    });
    body.appendChild(m);
  } else if (tab.view === "pdf") {
    // Browser build only (the GUI hands PDFs to the OS). An <object> shows its
    // children when the browser has no viewer, which is exactly the fallback.
    const o = el("object", "preview-pdf");
    o.type = "application/pdf";
    o.data = objectUrl();
    o.appendChild(div("preview-note", "This browser can't display PDFs."));
    const open = mkBtn("Open in a new tab", "modal-btn", () => window.open(objectUrl(), "_blank"));
    o.appendChild(open);
    body.appendChild(o);
  } else if (tab.view === "notebook") {
    try {
      renderNotebook(body, JSON.parse(payload.text));
    } catch {
      body.appendChild(div("preview-note", "This notebook's JSON couldn't be parsed."));
    }
  } else if (tab.view === "markdown") {
    // The same renderer notebooks and LSP hovers use, so a fence highlights
    // with the real grammar and nothing reaches the DOM as markup.
    const doc = div("preview-doc");
    renderMarkdown(doc, payload.text ?? "");
    body.appendChild(doc);
  } else if (tab.view === "transcript") {
    // Read-only like the markdown view: no save hook. payload.turn opens it
    // at a search hit; the view's reveal goes to hooks.transcript for the
    // next one. The header's one action of its own is "Branch in new tab"
    // (claudeBranch.js): a new claude process, `--resume <id>
    // --fork-session`, started by hooks.branch — this log is only read.
    disposeView = renderClaudeLog(body, payload.text ?? "", {
      turn: payload.turn ?? null,
      truncated: payload.truncated ?? null,
      onReady: (live) => {
        hooks.transcript?.(live);
        if (hooks.branch) onActions([branchAction(branchSpecOfLog(tab.path, live.log), hooks.branch)]);
      },
    });
  } else if (tab.view === "html") {
    body.classList.add("preview-fill");
    disposeView = renderHtml(body, tab, payload, onActions);
  } else if (tab.view === "bpmn") {
    // An editable view (the drawing is the other), so it needs a way back to disk — hooks.save
    // comes from editor.js, which owns the transport (this module has no
    // invoke() by design).
    body.classList.add("preview-fill");
    const mount = div("bpmn-host");
    body.appendChild(mount);
    let live = null;
    let gone = false;
    import("./bpmnView.js")
      .then(({ renderBpmn }) => {
        if (gone) return;
        live = renderBpmn(mount, payload.text ?? "", { onSave: hooks.save, onActions });
      })
      .catch((e) => {
        if (!gone) mount.appendChild(div("preview-note", `The BPMN editor failed to load: ${e}`));
      });
    disposeView = () => {
      gone = true;
      live?.();
      live = null;
    };
  } else if (tab.view === "drawing") {
    // Editable, like bpmn: hooks.save is editor.js's fs_write_text, through
    // the tab's drawingDoc.js (dirty state, conflicts). hooks.dirty and
    // hooks.ready let editor.js paint the unsaved dot and reach the live view
    // from the conflict bar and ⌘S; payload.unsaved says the text is a kept
    // draft, not the file. There is no other drawing view: when the module
    // won't load, the pane says why and the header's toggle still opens the
    // JSON.
    body.classList.add("preview-fill");
    let live = null;
    let gone = false;
    import("./excalidrawEditor.js")
      .then(({ renderDrawing }) => {
        if (gone) return;
        live = renderDrawing(body, payload.text ?? "", {
          onSave: hooks.save,
          onDirty: hooks.dirty,
          onReady: hooks.ready,
          library: hooks.library,
          unsaved: !!payload.unsaved,
          onActions,
        });
      })
      .catch((e) => {
        if (!gone) body.appendChild(div("preview-note", `The drawing editor failed to load: ${e?.message ?? e}`));
      });
    disposeView = () => {
      gone = true;
      live?.();
      live = null;
    };
  } else {
    const bytes = payload.bytes;
    body.appendChild(el("pre", "preview-hex", hexDump(bytes)));
    if (bytes.length > HEX_LIMIT) {
      body.appendChild(div(
        "preview-note",
        `Showing the first ${humanSize(HEX_LIMIT)} of ${humanSize(bytes.length)}.`,
      ));
    }
  }

  return () => {
    if (url) URL.revokeObjectURL(url);
    disposeView?.();
    disposeView = null;
  };
}
