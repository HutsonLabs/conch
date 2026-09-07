// Language-server install hints for the editor pane (#editor-hint).
//
// Policy: brew is the primary install route; when a server is also an npm
// package runnable through bunx, the bun route is shown alongside. npm/npx is
// never suggested. If bun is already installed and the server is bunx-runnable
// there is nothing to install, so no hint at all. When the prerequisite itself
// is missing, that is what gets hinted (Homebrew first, `brew install bun` for
// bun-only servers). clangd/sourcekit-lsp ship with the Xcode toolchain, so
// their fix is `xcode-select --install`, never `brew install llvm`.
//
// Snippet buttons paste the command into the terminal (no newline — the user
// presses Enter). Dismissals persist per server in ui state.
import { invoke } from "./tauri.js";
import { copyText } from "./clipboard.js";
import { getUiState, saveUiState } from "./uistate.js";
import { getSetting } from "./settings.js";
import { activeTermId } from "./terminals.js";
import { activeConn } from "./anchors.js";

const BREW_INSTALL =
  '/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"';

// bin: what to probe for (xcrun: prefix = Xcode toolchain lookup); args: how
// to launch it in stdio mode. bunLaunch: fallback launch through an installed
// bun for npm-packaged servers whose binary name equals the package name
// (that's what `bun x` can resolve). jdtls also needs a JDK, hence the
// two-package brew formula.
const SERVERS = [
  { id: "rust", exts: ["rs"], name: "rust-analyzer", bin: "rust-analyzer",
    brew: "brew install rust-analyzer" },
  { id: "go", exts: ["go"], name: "gopls", bin: "gopls",
    brew: "brew install gopls" },
  { id: "java", exts: ["java"], name: "jdtls", bin: "jdtls",
    brew: "brew install openjdk jdtls" },
  { id: "zig", exts: ["zig"], name: "zls", bin: "zls",
    brew: "brew install zls" },
  { id: "lua", exts: ["lua"], name: "lua-language-server", bin: "lua-language-server",
    brew: "brew install lua-language-server" },
  { id: "python", exts: ["py", "pyi"], name: "pyright", bin: "pyright-langserver",
    args: ["--stdio"], brew: "brew install pyright", bunx: true },
  { id: "ts", exts: ["ts", "tsx", "js", "jsx", "mjs", "cjs"],
    name: "typescript-language-server", bin: "typescript-language-server",
    args: ["--stdio"], bunLaunch: ["bun", "x", "typescript-language-server", "--stdio"],
    brew: "brew install typescript-language-server", bunx: true },
  { id: "yaml", exts: ["yaml", "yml"], name: "yaml-language-server", bin: "yaml-language-server",
    args: ["--stdio"], bunLaunch: ["bun", "x", "yaml-language-server", "--stdio"],
    brew: "brew install yaml-language-server", bunx: true },
  { id: "bash", exts: ["sh", "bash", "zsh"], name: "bash-language-server", bin: "bash-language-server",
    args: ["start"], bunLaunch: ["bun", "x", "bash-language-server", "start"],
    brew: "brew install bash-language-server", bunx: true },
  // npm-only (vscode-langservers-extracted) — bun is the whole story here.
  // One package, one binary per filetype; probing the html one stands for all.
  { id: "web", exts: ["html", "css", "json"], name: "vscode-langservers",
    bin: "vscode-html-language-server", args: ["--stdio"], bunx: true,
    launchBins: { html: "vscode-html-language-server", css: "vscode-css-language-server",
      json: "vscode-json-language-server" } },
  { id: "cpp", exts: ["c", "h", "cc", "cpp", "cxx", "hpp", "m", "mm"],
    name: "clangd", bin: "xcrun:clangd", xcode: true },
  { id: "swift", exts: ["swift"], name: "sourcekit-lsp", bin: "xcrun:sourcekit-lsp", xcode: true },
];

// LSP textDocument languageId per extension.
const LANG_ID = {
  rs: "rust", go: "go", java: "java", zig: "zig", lua: "lua",
  py: "python", pyi: "python",
  ts: "typescript", tsx: "typescriptreact", js: "javascript", jsx: "javascriptreact",
  mjs: "javascript", cjs: "javascript",
  yaml: "yaml", yml: "yaml",
  sh: "shellscript", bash: "shellscript", zsh: "shellscript",
  html: "html", css: "css", json: "json",
  c: "c", h: "c", cc: "cpp", cpp: "cpp", cxx: "cpp", hpp: "cpp",
  m: "objective-c", mm: "objective-c", swift: "swift",
};

const probeCache = new Map(); // probe name -> bool, per app run
async function probe(names) {
  const missing = names.filter((n) => !probeCache.has(n));
  if (missing.length) {
    const got = await invoke("nav_probe", { names: missing });
    missing.forEach((n, i) => probeCache.set(n, !!got[i]));
  }
  return names.map((n) => probeCache.get(n));
}

const FAIL_COOLDOWN_MS = 5 * 60 * 1000;
const failedAt = new Map(); // launch key -> last failure time, to avoid a respawn per click

/// Resolve how to launch this file's server, or null when LSP is off, the
/// anchor is remote (the server would have to run on the host — a later
/// increment), nothing runnable is installed, or the server recently failed.
async function serverFor(ext, root) {
  if (!getSetting("lspEnabled")) return null;
  if (activeConn()) return null;
  const s = SERVERS.find((x) => x.exts.includes(ext));
  const langId = LANG_ID[ext];
  if (!s || !langId) return null;
  const [haveBin, haveBun] = await probe([s.bin, "bun"]);
  const bin = s.launchBins?.[ext] ?? s.bin;
  const cmd = haveBin ? [bin, ...(s.args ?? [])]
    : s.bunLaunch && haveBun ? s.bunLaunch
    : null;
  if (!cmd) return null;
  const key = `${cmd.join(" ")}@${root}`;
  if (Date.now() - (failedAt.get(key) ?? 0) < FAIL_COOLDOWN_MS) return null;
  return { cmd, langId, key };
}

/// One position-based request through the resolved server, or null when no
/// server can run or it errors. On error the launch key is put on cooldown —
/// a dead/missing/broken server (e.g. ts-ls in a workspace without
/// typescript) must not respawn per keystroke.
async function positionRequest(command, { root, path, ext, line, character, text }) {
  const s = await serverFor(ext, root);
  if (!s) return null;
  try {
    return await invoke(command, {
      root, path, langId: s.langId, cmd: s.cmd, line, character, text,
    });
  } catch {
    failedAt.set(s.key, Date.now());
    return null;
  }
}

/// Semantic go-to-definition through the user's language server, or null when
/// no server can run / it errors / it finds nothing — the caller then falls
/// back to the text-search tier. `line`/`character` are 0-based UTF-16 (LSP's
/// default); returned hits are { path, line, character } in the same units.
export async function lspDefinition(req) {
  const hits = await positionRequest("lsp_definition", req);
  return hits?.length ? hits : null;
}

/// textDocument/hover at a position — the raw LSP Hover result, or null.
export async function lspHover(req) {
  return (await positionRequest("lsp_hover", req)) ?? null;
}

/// textDocument/completion at a position — the raw CompletionItem[] /
/// CompletionList, or null. Graceful no-op without a server: the editor's
/// other completion sources carry on alone.
export async function lspCompletion(req) {
  return (await positionRequest("lsp_completion", req)) ?? null;
}

/// textDocument/references — every use of the symbol at the position,
/// declaration included, as [{ path, line, character, endLine, endCharacter }].
/// Null when no server can run: unlike definitions there is no text-search
/// tier behind this, so the caller has to say so rather than show an empty list.
export async function lspReferences(req) {
  return (await positionRequest("lsp_references", req)) ?? null;
}

/// textDocument/signatureHelp at a position — the raw SignatureHelp, or null.
export async function lspSignatureHelp(req) {
  return (await positionRequest("lsp_signature_help", req)) ?? null;
}

/// Requests that aren't position-based go through the same server resolution
/// and the same failure cooldown, but build their own argument object.
async function serverRequest(command, { root, ext }, args) {
  const s = await serverFor(ext, root);
  if (!s) return null;
  try {
    return await invoke(command, { root, cmd: s.cmd, ...args });
  } catch {
    failedAt.set(s.key, Date.now());
    return null;
  }
}

/// textDocument/codeAction over a range — raw (CodeAction | Command)[], or
/// null. `diagnostics` is the published subset overlapping the range, which is
/// what a server keys quick fixes off; without it you get refactors only.
export async function lspCodeActions({ root, path, ext, range, diagnostics, text }) {
  const s = await serverFor(ext, root);
  if (!s) return null;
  try {
    return await invoke("lsp_code_action", {
      root, path, langId: s.langId, cmd: s.cmd, text,
      startLine: range.start.line, startCharacter: range.start.character,
      endLine: range.end.line, endCharacter: range.end.character,
      diagnostics: diagnostics ?? [],
    });
  } catch {
    failedAt.set(s.key, Date.now());
    return null;
  }
}

/// codeAction/resolve — ask the server to fill in an action's deferred `edit`.
/// Returns the resolved action, or null when the server can't (the caller then
/// falls back to whatever the unresolved action already carried).
export async function lspResolveCodeAction(req, action) {
  return await serverRequest("lsp_code_action_resolve", req, { action });
}

/// workspace/executeCommand — runs a command-only code action. Its changes
/// arrive separately, as the server's workspace/applyEdit (forwarded to the
/// webview as an `lsp://apply-edit` event), not in this reply.
export async function lspExecuteCommand(req, command, args) {
  return await serverRequest("lsp_execute_command", req, {
    command, arguments: args ?? [],
  });
}

/// textDocument/prepareRename — asked before the prompt goes up, so the
/// prompt can prefill the current name and refuse positions the server won't
/// rename.
///
/// Three outcomes, and they are genuinely different: no server at all
/// (`server: false`), a server that answered (`ok: true`, `result` per the
/// spec), and a server that errored — which for this request almost always
/// means "not implemented" rather than "broken". Rename predates
/// prepareRename, so that last case must not disable rename, and must not put
/// the launch key on cooldown either: the server is alive and answering
/// everything else.
export async function lspPrepareRename({ root, path, ext, line, character, text }) {
  const s = await serverFor(ext, root);
  if (!s) return { server: false, ok: false, result: null };
  try {
    const result = await invoke("lsp_prepare_rename", {
      root, path, langId: s.langId, cmd: s.cmd, line, character, text,
    });
    return { server: true, ok: true, result };
  } catch {
    return { server: true, ok: false, result: null };
  }
}

/// textDocument/rename — the WorkspaceEdit renaming the symbol at a position,
/// or null when no server can run or it refuses. editor.js applies it through
/// applyWorkspaceEdit, the same path a code action's edit takes.
export async function lspRename({ root, path, ext, line, character, text }, newName) {
  const s = await serverFor(ext, root);
  if (!s) return null;
  try {
    return await invoke("lsp_rename", {
      root, path, langId: s.langId, cmd: s.cmd, line, character, newName, text,
    });
  } catch {
    failedAt.set(s.key, Date.now());
    return null;
  }
}

/// textDocument/formatting — TextEdit[] for the whole buffer, or null. The
/// indentation options are the editor's own settings, so a formatted file
/// matches what the user types by hand.
export async function lspFormatting({ root, path, ext, text, tabSize, insertSpaces }) {
  const s = await serverFor(ext, root);
  if (!s) return null;
  try {
    return await invoke("lsp_formatting", {
      root, path, langId: s.langId, cmd: s.cmd, text,
      tabSize: tabSize ?? 2, insertSpaces: insertSpaces !== false,
    });
  } catch {
    failedAt.set(s.key, Date.now());
    return null;
  }
}

/// The install snippets to offer for a missing server, in display order.
function snippetsFor(s, haveBrew, haveBun) {
  if (s.xcode) return [{ cmd: "xcode-select --install" }];
  const out = [];
  if (s.brew) {
    out.push(haveBrew ? { cmd: s.brew } : { cmd: BREW_INSTALL, label: "install Homebrew first" });
  }
  if (s.bunx && !haveBun) {
    // One bun covers every npm-packaged server via bunx, no per-server step.
    if (haveBrew) out.push({ cmd: "brew install bun", label: "brew install bun (runs it via bunx)" });
    else if (!s.brew) out.push({ cmd: BREW_INSTALL, label: "install Homebrew first" });
  }
  return out;
}

let barEl = null;
function bar() {
  return (barEl ??= document.getElementById("editor-hint"));
}

export function hideLspHint() {
  if (bar()) bar().hidden = true;
}

/// Called on every file open: show (or hide) the install hint for this file's
/// language. Fire-and-forget; probes are cached so repeat opens cost nothing.
export async function updateLspHint(path) {
  const el = bar();
  if (!el) return;
  if (!getSetting("lspEnabled")) return hideLspHint(); // nothing to install for
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  const s = SERVERS.find((x) => x.exts.includes(ext));
  const dismissed = getUiState().lspHintDismissed || {};
  if (!s || dismissed[s.id]) return hideLspHint();

  const [have, haveBrew, haveBun] = await probe([s.bin, "brew", "bun"]);
  if (have) return hideLspHint();
  if (s.bunx && haveBun) return hideLspHint(); // bunx runs it on demand
  const snippets = snippetsFor(s, haveBrew, haveBun);
  if (!snippets.length) return hideLspHint();

  // The file may have changed while probing; only paint if still relevant.
  if (!s.exts.includes(path.slice(path.lastIndexOf(".") + 1).toLowerCase())) return;

  el.replaceChildren();
  const text = document.createElement("span");
  text.className = "hint-text";
  text.textContent = `${s.name} not installed — cmd-click falls back to text search`;
  el.appendChild(text);
  for (const snip of snippets) {
    const b = document.createElement("button");
    b.className = "hint-cmd";
    b.textContent = snip.label ?? snip.cmd;
    b.title = "Paste into the terminal";
    b.addEventListener("click", () => pasteToTerminal(b, snip.cmd));
    el.appendChild(b);
  }
  const close = document.createElement("button");
  close.className = "pane-btn hint-close";
  close.textContent = "✕";
  close.title = "Don't suggest again";
  close.addEventListener("click", () => {
    saveUiState({ lspHintDismissed: { ...(getUiState().lspHintDismissed || {}), [s.id]: true } });
    hideLspHint();
  });
  el.appendChild(close);
  el.hidden = false;
}

async function pasteToTerminal(btn, cmd) {
  try {
    // Into the tab that's in front — the one the user is about to look at.
    await invoke("pty_write", { termId: activeTermId(), data: cmd });
    window.dispatchEvent(new CustomEvent("show-panel", { detail: "terminal" }));
    const old = btn.textContent;
    btn.textContent = "pasted — press Enter";
    setTimeout(() => { btn.textContent = old; }, 3000);
  } catch {
    // no pty session — leave the snippet visible for manual copy
    copyText(cmd);
    btn.textContent = "copied to clipboard";
  }
}

// --- Symbol navigation (⌘⇧O, breadcrumbs) ----------------------------------
// One block at the end, so it merges cleanly beside the other LSP work
// landing in this file.

/// textDocument/documentSymbol — the file's outline as the server sent it
/// (DocumentSymbol[] or SymbolInformation[]; symbols.js normalizes both), or
/// null when no server can run or it errors. Takes the editor's doc context
/// ({ root, path, ext }, the same shape every wrapper above takes — root and
/// ext are how the server is resolved) plus the live text; a remote anchor
/// resolves to no server, and the caller falls back to the syntax tree.
export async function lspDocumentSymbols({ root, path, ext, text }) {
  const s = await serverFor(ext, root);
  if (!s) return null;
  try {
    return await invoke("lsp_document_symbols", {
      root, path, langId: s.langId, cmd: s.cmd, text,
    });
  } catch {
    failedAt.set(s.key, Date.now());
    return null;
  }
}

// --- end symbol navigation --------------------------------------------------
