// Language-server state, pure: the table of servers the editor knows, what
// the status-bar chip says about the one a file needs, the reducer that folds
// the backend's `lsp://status` events into that, the install policy, and the
// poll that waits for an install to land. No DOM, no Tauri — lsp.js (the
// requests and the hint bar) and lspStatusUi.js (the chip) import from here,
// and bun pins the rules.
//
// Why a chip at all: with nothing on screen, a completion that doesn't come
// looks the same whether no server is installed, one is still indexing, or
// it crashed a minute ago — and the user's only move is to guess. The chip is
// the one word that separates those (Nielsen's first heuristic; anything past
// a second needs feedback), and the click on it is the fix for each.
//
// Install policy (the hint bar's, moved here so both surfaces share it): brew
// is the primary route where there is a brew; when a server is also an npm
// package that `bun x` can run by name, bun already installed means nothing
// to install. npm/npx is never suggested. clangd and sourcekit-lsp ship with
// the Xcode toolchain on a Mac, so there their fix is `xcode-select
// --install`, never `brew install llvm`. A bunx package whose binary is NOT
// its package name (pyright → pyright-langserver, the vscode-langservers
// bundle) can't be run through `bun x`; it gets a global `bun install -g`,
// and the backend finds the binary wherever bun put it (hut_core::toolpath
// asks bun, and reads the same login environment the install ran in).
//
// No Homebrew is not a dead end, and not a reason to install one: on a
// Linux host (or a Mac without brew) every server has a `portable` route
// that needs no sudo and no package manager — the toolchain's own installer
// where the server belongs to one (rustup, `go install`), else the
// project's release build for this OS and CPU (uname, at run time, so one
// recipe serves arm64 and x86_64), unpacked under ~/.local and linked into
// ~/.local/bin; npm-packaged servers get bun from bun.sh's installer (into
// ~/.bun) and then the package. Each is one `sh -c '…'` line: the same text
// runs unattended through the backend and pasted into whatever shell the
// user's terminal is (fish included), and says what's missing when a
// prerequisite (Go, Zig, a JDK) isn't there.
//
// Remote (ssh) workspaces are not a lesser mode: their server runs on the
// host (lsp.rs spawns it over the connection), so the chip reports the same
// kinds for them. What differs is keyed by host — the launch key, and the
// probe cache — and the tooltip names the host.
import { hostKey } from "./hostPaths.js";

export const BREW_INSTALL =
  '/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"';

// A portable recipe as a step: one `sh -c` line. The recipes are written
// without single quotes so this quoting is the only one they need.
const sh = (lines) => `sh -c '${lines.join("; ")}'`;

// A tool the recipe can't do without, named with where to get it.
const need = (bin, what) =>
  `command -v ${bin} >/dev/null 2>&1 || { echo "${what}" >&2; exit 1; }`;

// Unpack a release archive into ~/.local/share/<name> and put a launcher
// for its binary in ~/.local/bin (a wrapper, not a link: these servers find
// their own files relative to where they really live). `fetch` leaves the
// unpacked tree in "$t"; `inner` is the tree's path to the directory that
// holds bin/.
const unpackTo = (name, bin, fetch, inner = "") => [
  `d="$HOME/.local/share/${name}"`,
  `t=$(mktemp -d)`,
  `${fetch} || exit 1`,
  `rm -rf "$d" && mkdir -p "$HOME/.local/share" "$HOME/.local/bin" && mv "$t"${inner} "$d" || exit 1`,
  `printf "#!/bin/sh\\nexec \\"%s/${bin}\\" \\"\\$@\\"\\n" "$d" > "$HOME/.local/bin/${name}"`,
  `chmod +x "$d/${bin}" "$HOME/.local/bin/${name}" && rm -rf "$t" && echo "installed ${name} in $d"`,
];

// The latest GitHub release asset matching `pattern` (a grep -o regex).
const ghAsset = (repo, pattern) =>
  `u=$(curl -fsSL https://api.github.com/repos/${repo}/releases/latest | grep -o "https://github.com/${repo}/releases/download/[^\\"]*${pattern}" | head -n 1)`;

// bun, from bun.sh's own installer (into $BUN_INSTALL or ~/.bun, no sudo),
// when there isn't one — and on PATH for the step after it.
export const BUN_BOOTSTRAP = [
  // Fetched first, then run: piping curl straight into bash runs an empty
  // script "successfully" when the download fails.
  `command -v bun >/dev/null 2>&1 || { s=$(curl -fsSL https://bun.sh/install) || { echo "could not download the bun installer from https://bun.sh/install" >&2; exit 1; }; printf "%s\\n" "$s" | bash || exit 1; PATH="\${BUN_INSTALL:-$HOME/.bun}/bin:$PATH"; }`,
];

export const PORTABLE = {
  // rustup's own component when rustup manages this Rust (it matches the
  // toolchain); else the release build, gnu or musl as the libc is.
  rust: sh([
    `if command -v rustup >/dev/null 2>&1; then exec rustup component add rust-analyzer; fi`,
    `case "$(uname -s)-$(uname -m)" in Linux-x86_64) t=x86_64-unknown-linux-gnu; ldd --version 2>&1 | grep -qi musl && t=x86_64-unknown-linux-musl;; Linux-aarch64|Linux-arm64) t=aarch64-unknown-linux-gnu;; Darwin-x86_64) t=x86_64-apple-darwin;; Darwin-arm64) t=aarch64-apple-darwin;; *) echo "no rust-analyzer build for $(uname -sm)" >&2; exit 1;; esac`,
    `mkdir -p "$HOME/.local/bin" && curl -fsSL "https://github.com/rust-lang/rust-analyzer/releases/latest/download/rust-analyzer-$t.gz" | gunzip > "$HOME/.local/bin/rust-analyzer.part" && chmod +x "$HOME/.local/bin/rust-analyzer.part" && mv "$HOME/.local/bin/rust-analyzer.part" "$HOME/.local/bin/rust-analyzer" && echo "installed rust-analyzer in $HOME/.local/bin"`,
  ]),
  // gopls is built by the Go it serves; `go install` puts it in GOBIN or
  // GOPATH/bin, which the backend searches.
  go: sh([
    need("go", "gopls needs Go on PATH: install it from https://go.dev/dl"),
    `exec go install golang.org/x/tools/gopls@latest`,
  ]),
  // jdtls's launcher is a Python script, and it needs Java 21+.
  java: sh([
    need("java", "jdtls needs a JDK (21 or newer) on PATH"),
    `v=$(java -version 2>&1 | grep -o "version \\"[0-9]*" | grep -o "[0-9]*$")`,
    `[ "\${v:-0}" -ge 21 ] || { echo "jdtls needs Java 21 or newer (found \${v:-none})" >&2; exit 1; }`,
    need("python3", "jdtls needs python3 on PATH (its launcher is a Python script)"),
    ...unpackTo("jdtls", "bin/jdtls",
      `curl -fsSL https://download.eclipse.org/jdtls/snapshots/jdt-language-server-latest.tar.gz | tar -xzf - -C "$t"`),
  ]),
  // zls must match the Zig it serves: zigtools' own index picks the build.
  zig: sh([
    need("zig", "zls needs Zig on PATH: install it from https://ziglang.org/download"),
    `case "$(uname -s)" in Darwin) o=macos;; *) o=linux;; esac`,
    `case "$(uname -m)" in arm64|aarch64) a=aarch64;; x86_64|amd64) a=x86_64;; *) a=$(uname -m);; esac`,
    // The index gives each build's sha256 beside its URL; checked, since
    // the tarball comes from a different host than the index.
    `j=$(curl -fsSL "https://releases.zigtools.org/v1/zls/select-version?zig_version=$(zig version)&compatibility=only-runtime" | tr "," "\\n" | grep -A1 "\\"$a-$o\\":")`,
    `u=$(printf "%s\\n" "$j" | grep -o "https://[^\\"]*" | head -n 1)`,
    `s=$(printf "%s\\n" "$j" | grep -o "[0-9a-f]\\{64\\}" | head -n 1)`,
    `[ -n "$u" ] || { echo "no zls build for zig $(zig version) on $a-$o" >&2; exit 1; }`,
    `t=$(mktemp -d)`,
    `curl -fsSL -o "$t/zls.tar.xz" "$u" || exit 1`,
    `h=$( (sha256sum "$t/zls.tar.xz" 2>/dev/null || shasum -a 256 "$t/zls.tar.xz") | cut -d" " -f1)`,
    `[ -z "$s" ] || [ "$h" = "$s" ] || { echo "zls download failed its checksum ($h, expected $s)" >&2; exit 1; }`,
    `mkdir -p "$HOME/.local/bin" && tar -xJf "$t/zls.tar.xz" -C "$HOME/.local/bin" zls && rm -rf "$t" && echo "installed zls in $HOME/.local/bin"`,
  ]),
  lua: sh([
    `case "$(uname -s)" in Darwin) o=darwin;; *) o=linux;; esac`,
    `case "$(uname -m)" in arm64|aarch64) a=arm64;; x86_64|amd64) a=x64;; *) echo "no lua-language-server build for $(uname -m)" >&2; exit 1;; esac`,
    ghAsset("LuaLS/lua-language-server", "-$o-$a\\.tar\\.gz"),
    `[ -n "$u" ] || { echo "no lua-language-server download found for $o-$a" >&2; exit 1; }`,
    ...unpackTo("lua-language-server", "bin/lua-language-server", `curl -fsSL "$u" | tar -xzf - -C "$t"`),
  ]),
  // Off a Mac, clangd isn't the Xcode toolchain's: the LLVM project's
  // release build, which exists for x86_64 Linux only.
  cpp: sh([
    `[ "$(uname -s)-$(uname -m)" = Linux-x86_64 ] || { echo "no prebuilt clangd for $(uname -sm): install it with the package manager (apt install clangd, dnf install clang-tools-extra)" >&2; exit 1; }`,
    ghAsset("clangd/clangd", "/clangd-linux-[0-9.]*\\.zip"),
    `[ -n "$u" ] || { echo "no clangd download found" >&2; exit 1; }`,
    ...unpackTo("clangd", "bin/clangd",
      `curl -fsSL -o "$t/clangd.zip" "$u" && { if command -v unzip >/dev/null 2>&1; then unzip -q "$t/clangd.zip" -d "$t"; else python3 -m zipfile -e "$t/clangd.zip" "$t"; fi; } && rm -f "$t/clangd.zip"`,
      "/clangd_*"),
  ]),
};

// bin: what to probe for (xcrun: prefix = the Xcode toolchain on a Mac, the
// plain name on PATH anywhere else); args: how
// to launch it in stdio mode. bunLaunch: fallback launch through an installed
// bun for npm-packaged servers whose binary name equals the package name
// (that's what `bun x` can resolve). pkg: the npm package, when it differs
// from the name — what `bun install -g` needs. jdtls also needs a JDK, hence
// the two-package brew formula.
export const SERVERS = [
  { id: "rust", exts: ["rs"], name: "rust-analyzer", bin: "rust-analyzer",
    brew: "brew install rust-analyzer", portable: PORTABLE.rust },
  { id: "go", exts: ["go"], name: "gopls", bin: "gopls",
    brew: "brew install gopls", portable: PORTABLE.go },
  { id: "java", exts: ["java"], name: "jdtls", bin: "jdtls",
    brew: "brew install openjdk jdtls", portable: PORTABLE.java },
  { id: "zig", exts: ["zig"], name: "zls", bin: "zls",
    brew: "brew install zls", portable: PORTABLE.zig },
  { id: "lua", exts: ["lua"], name: "lua-language-server", bin: "lua-language-server",
    brew: "brew install lua-language-server", portable: PORTABLE.lua },
  { id: "python", exts: ["py", "pyi"], name: "pyright", bin: "pyright-langserver",
    args: ["--stdio"], brew: "brew install pyright", bunx: true },
  { id: "ts", exts: ["ts", "tsx", "js", "jsx", "mjs", "cjs"],
    // typescript@5 beside it: the server drives classic tsserver, which the
    // TypeScript 7 package no longer ships, and a project without its own
    // typescript falls back to the one installed next to the server.
    name: "typescript-language-server", bin: "typescript-language-server",
    pkg: "typescript-language-server typescript@5",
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
    pkg: "vscode-langservers-extracted",
    bin: "vscode-html-language-server", args: ["--stdio"], bunx: true,
    launchBins: { html: "vscode-html-language-server", css: "vscode-css-language-server",
      json: "vscode-json-language-server" } },
  { id: "cpp", exts: ["c", "h", "cc", "cpp", "cxx", "hpp", "m", "mm"],
    name: "clangd", bin: "xcrun:clangd", xcode: true, portable: PORTABLE.cpp },
  { id: "swift", exts: ["swift"], name: "sourcekit-lsp", bin: "xcrun:sourcekit-lsp", xcode: true },
];

// LSP textDocument languageId per extension.
export const LANG_ID = {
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

/// The extension a server is picked by: lowercased, empty for none.
export function extOf(path) {
  const s = String(path ?? "");
  const slash = s.lastIndexOf("/");
  const dot = s.lastIndexOf(".");
  return dot > slash ? s.slice(dot + 1).toLowerCase() : "";
}

export function serverForExt(ext, servers = SERVERS) {
  return servers.find((s) => s.exts.includes(ext)) ?? null;
}

/// The workspace root a file's server runs under — editor.js's rule: the
/// anchor when the file is inside it, else the file's own directory.
export function rootFor(path, anchor) {
  const p = String(path ?? "");
  if (anchor && p.startsWith(anchor + "/")) return anchor;
  return p.slice(0, p.lastIndexOf("/"));
}

/// How to launch `server` for a file with `ext`: the binary when it's there
/// (the per-extension one for the web bundle), else through bun when the
/// server has a bun launch and bun is installed, else null. The same
/// resolution lsp.js makes before every request, so the chip's key is the
/// request path's key.
export function launchFor(server, ext, { hasBin, hasBun }) {
  if (!server) return null;
  const bin = server.launchBins?.[ext] ?? server.bin;
  if (hasBin) return [bin, ...(server.args ?? [])];
  if (server.bunLaunch && hasBun) return server.bunLaunch;
  return null;
}

/// What a connection adds to a per-host key: the ssh pool key (user@host:port,
/// as hostPaths.js renders it and ssh.rs's SshConn::key() does), nothing for
/// local.
export function connTag(conn) {
  if (!conn) return "";
  return hostKey(conn);
}

/// The backend's map key for a spawned server: `${command}@${root}` locally,
/// `${command}@${user}@${host}:${port}:${root}` over ssh — lsp.rs server_key,
/// character for character, since the chip matches `lsp://status` events
/// by it.
export function launchKey(cmd, root, conn = null) {
  const tag = conn?.host ? connTag(conn) : "";
  return `${cmd.join(" ")}@${tag ? `${tag}:` : ""}${root}`;
}

/// Which language servers each open document was synced to, so closing its
/// tab can close it on each of them (`lsp_close`) and on no other host: a
/// host's conch-server gives a restarted daemon back only the documents still
/// open. A document is `path` on `conn` (the same path on two hosts is two
/// documents); `take` answers its servers, each `{ root, cmd, conn }` once,
/// and forgets them.
export function createOpenDocs() {
  const docs = new Map(); // `${connTag}\n${path}` -> Map(launch key -> { root, cmd, conn })
  const docKey = (path, conn) => `${connTag(conn)}\n${path}`;
  return {
    note(path, { root, cmd, conn = null }) {
      const key = docKey(path, conn);
      if (!docs.has(key)) docs.set(key, new Map());
      docs.get(key).set(launchKey(cmd, root, conn), { root, cmd, conn });
    },
    take(path, conn = null) {
      const key = docKey(path, conn);
      const servers = [...(docs.get(key)?.values() ?? [])];
      docs.delete(key);
      return servers;
    },
  };
}

/// One "is this binary installed" answer per (host, name) for the run: a
/// probe is a round trip — an ssh exec, on a remote — and the answer only
/// changes when something gets installed, which is what probeFresh is for.
/// `fetch(names, conn)` is the backend call (lsp.js wires it to nav_probe /
/// lsp_install_probe); the cache never sees a name it already holds unless asked.
export function createProbeCache(fetch) {
  const cache = new Map(); // `${connTag}|${name}` -> bool
  const keyOf = (conn, n) => `${connTag(conn)}|${n}`;
  return {
    async probe(names, conn = null) {
      const missing = names.filter((n) => !cache.has(keyOf(conn, n)));
      if (missing.length) {
        // A reply that isn't a list (a host that answered nothing) is a
        // "no" for each name, not a crash in every caller.
        const got = await fetch(missing, conn);
        missing.forEach((n, i) => cache.set(keyOf(conn, n), !!got?.[i]));
      }
      return names.map((n) => cache.get(keyOf(conn, n)));
    },
    async probeFresh(names, conn = null) {
      const got = await fetch(names, conn);
      names.forEach((n, i) => cache.set(keyOf(conn, n), !!got?.[i]));
      return names.map((n) => cache.get(keyOf(conn, n)));
    },
  };
}

/// Can this server be started at all on this machine.
export function runnable(server, { hasBin, hasBun }) {
  return !!server && (!!hasBin || (!!server.bunLaunch && !!hasBun));
}

// --- The reducer ------------------------------------------------------------
//
// Phases: idle (nothing spawned, or we haven't looked), starting (spawned,
// handshake pending), ready, exited (it was gone before we ever saw it run),
// failed (spawn/handshake error, or a crash — `detail` says which),
// installing (the one-click install is running and being polled).

export const IDLE = Object.freeze({ phase: "idle", detail: null });

const at = (phase, detail = null) => ({ phase, detail });

/// Fold one event into the state. Events: { type: "status", state, detail }
/// straight from lsp://status (or lsp_status's answer); { type: "install" }
/// when the install command has been sent; { type: "probe", found } per
/// poll; { type: "install-timeout" }; { type: "restart" } when the user asks
/// for one — optimistic, the backend's own `starting` follows.
export function nextState(prev, event) {
  const s = prev ?? IDLE;
  if (!event) return s;
  switch (event.type) {
    case "status": {
      // An install owns the chip until it's over: the old server (killed, or
      // one that never got going) may still report meanwhile.
      if (s.phase === "installing") return s;
      switch (event.state) {
        case "starting": return at("starting");
        case "ready": return at("ready");
        case "failed": return at("failed", event.detail ?? null);
        case "exited":
          // Gone while we were relying on it: that's a crash. Gone before we
          // ever asked anything of it is just a fact to start over from.
          return s.phase === "ready" || s.phase === "starting"
            ? at("failed", "crashed")
            : at("exited");
        default: return s;
      }
    }
    case "install": return at("installing");
    case "probe": return s.phase === "installing" && event.found ? at("idle") : s;
    case "install-timeout": return at("idle", "install timed out — the binary never appeared");
    case "restart": return at("starting");
    default: return s;
  }
}

/// The spinner is for waits the user can feel — not for a server that was
/// ready before the chip finished painting.
export function spinnerDue(kind, sinceMs) {
  return (kind === "starting" || kind === "installing") && sinceMs >= 1000;
}

// --- statusFor ----------------------------------------------------------------

/// What the chip shows for `path`. `probe(name)` answers "is this binary
/// installed" for a server's bin and for "bun" — on the file's own host;
/// `serverState` is the reducer's state for this file's launch key (null
/// before the first answer); `remote` is the host's label when the file is
/// on an ssh workspace, and only the tooltip reads it: the server runs there
/// and reports the same kinds, and the label stays the same width.
/// Returns { kind, label, title, action?, server? }.
export function statusFor({ path, servers = SERVERS, probe, serverState, enabled = true, remote = null }) {
  if (!path) return { kind: "none", label: "", title: "No file open" };
  if (!enabled) {
    return { kind: "disabled", label: "servers off",
      title: "Language servers are switched off — click to turn them on" };
  }
  const ext = extOf(path);
  const server = serverForExt(ext, servers);
  if (!server) {
    return { kind: "unsupported", label: "no server",
      title: ext ? `No language server known for .${ext} files` : "No language server for this file" };
  }
  const s = serverStatus(server, probe, serverState);
  if (remote) s.title += ` (on ${remote})`;
  return s;
}

function serverStatus(server, probe, serverState) {
  const phase = serverState?.phase ?? "idle";
  if (phase === "installing") {
    return { kind: "installing", label: `${server.name}: installing…`, server,
      title: `Installing ${server.name} in the terminal — the server starts when it lands` };
  }
  const can = runnable(server, { hasBin: !!probe?.(server.bin), hasBun: !!probe?.("bun") });
  if (!can) {
    return { kind: "missing", label: `${server.name}: not installed`, server, action: "install",
      title: serverState?.detail
        ? `${server.name} isn't installed (${serverState.detail}) — click to install`
        : `${server.name} isn't installed — click to install it` };
  }
  switch (phase) {
    case "ready":
      return { kind: "ready", label: `${server.name} ✓`, server,
        title: `${server.name} is running for this workspace` };
    case "failed": {
      const crashed = serverState.detail === "crashed";
      return { kind: "failed", label: `${server.name}: ${crashed ? "crashed" : "failed"}`,
        server, action: "restart",
        title: crashed
          ? `${server.name} exited on its own — click to restart it`
          : `${server.name} failed: ${serverState.detail ?? "unknown error"} — click to restart` };
    }
    default:
      // idle / starting / exited: the chip's owner starts it on open, so
      // every one of these is "on its way".
      return { kind: "starting", label: `${server.name}: starting…`, server,
        title: `${server.name} is starting` };
  }
}

// --- Install policy -------------------------------------------------------------

const globalBunInstall = (s) => `bun install -g ${s.pkg ?? s.name}`;

/// bun (from its own installer when missing) and then the package, as one
/// portable step: what an npm-packaged server needs where there's no brew.
const bunPortable = (s) => sh([...BUN_BOOTSTRAP, `exec bun install -g ${s.pkg ?? s.name}`]);

/// The ordered shell steps that make `server` runnable, for the one-click
/// install; empty when nothing needs doing (or nothing can be done here).
/// Each step depends on the one before, so installCommand chains them with
/// &&. `mac` is whether the host is a Mac (the `os:macos` probe): the Xcode
/// servers are the toolchain's there and a download anywhere else.
export function installPlan(server, { hasBrew, hasBun, mac = true }) {
  if (!server) return [];
  if (server.xcode) {
    if (mac) return ["xcode-select --install"];
    return server.portable ? [server.portable] : [];
  }
  if (server.bunLaunch && hasBun) return []; // bun x runs it on demand
  if (server.brew && hasBrew) return [server.brew];
  if (server.bunx && hasBun) return [globalBunInstall(server)];
  // The npm-only bundle with a brew to get bun from.
  if (server.bunx && hasBrew) return ["brew install bun", globalBunInstall(server)];
  // No brew: the no-sudo route, never the Homebrew installer.
  if (server.portable) return [server.portable];
  if (server.bunx) return [bunPortable(server)];
  if (server.brew) return [BREW_INSTALL, server.brew];
  return [];
}

/// The alternatives the hint bar offers as paste-able snippets, in display
/// order — the brew route beside the bun route, since either gets there,
/// and the no-Homebrew route where there's no brew. [{ cmd, label? }],
/// label when the command needs a word of explanation.
export function installOptions(server, { hasBrew, hasBun, mac = true }) {
  if (!server) return [];
  if (server.xcode) {
    if (mac) return [{ cmd: "xcode-select --install" }];
    return server.portable ? [{ cmd: server.portable, label: `download ${server.name} to ~/.local` }] : [];
  }
  if (server.bunLaunch && hasBun) return []; // bun x runs it on demand
  const out = [];
  if (server.brew && hasBrew) out.push({ cmd: server.brew });
  if (server.bunx && !hasBun) {
    // One bun covers every npm-packaged server via bunx, no per-server step.
    if (hasBrew) out.push({ cmd: "brew install bun", label: "brew install bun (runs it via bunx)" });
    else out.push({ cmd: bunPortable(server), label: `install bun, then ${server.name}` });
  } else if (server.bunx && hasBun && !server.bunLaunch) {
    out.push({ cmd: globalBunInstall(server) });
  }
  if (!hasBrew && server.portable) {
    out.push({ cmd: server.portable, label: `install ${server.name} without Homebrew` });
  }
  // Homebrew itself only where it's the platform's usual answer.
  if (!hasBrew && mac && server.brew) out.push({ cmd: BREW_INSTALL, label: "install Homebrew first" });
  return out;
}

/// One shell line for the plan: && so a failed step stops the rest.
export function installCommand(steps) {
  return (steps ?? []).join(" && ");
}

// --- pollUntil --------------------------------------------------------------------

/// Call `probe` now and every `every` ms until it answers true (→ true) or
/// `max` ms have passed (→ false). `now`/`wait` are injectable so the
/// ten-minute ceiling can be tested in a blink; `cancelled()` stops early.
/// A probe that throws counts as a miss — a backend hiccup mid-install must
/// not abort the wait.
export async function pollUntil(probe, {
  every = 3000, max = 10 * 60 * 1000,
  now = Date.now, wait = (ms) => new Promise((r) => setTimeout(r, ms)),
  cancelled = () => false,
} = {}) {
  const start = now();
  for (;;) {
    if (cancelled()) return false;
    let hit = false;
    try { hit = !!(await probe()); } catch { hit = false; }
    if (hit) return true;
    if (cancelled()) return false;
    await wait(every);
    if (now() - start >= max) return false;
  }
}

// --- The chip's menu ---------------------------------------------------------------

/// Rows for the chip's click menu, [{ id, label }]. `installable` is whether
/// there is a plan to run (a bun-launchable server with bun already there has
/// none, and neither does an install already in flight). `workspace` is
/// whether there is an anchor to scan: "Install all for this workspace" is
/// the auto-installer's queue (lspAutoInstallUi.js) run by hand — the
/// per-server Install above it is the fallback for one server.
export function statusMenu(status, { enabled, installable, workspace = false }) {
  const rows = [];
  const server = status?.server;
  const hasServer = !!server && status.kind !== "unsupported" && status.kind !== "disabled";
  if (hasServer && status.kind === "missing" && installable) {
    rows.push({ id: "install", label: `Install ${server.name}` });
  }
  if (hasServer && workspace) {
    rows.push({ id: "install-all", label: "Install all for this workspace" });
  }
  if (hasServer && status.kind !== "missing" && status.kind !== "installing") {
    rows.push({ id: "restart", label: "Restart server" });
  }
  if (hasServer) rows.push({ id: "show-command", label: "Show install command" });
  rows.push({ id: "toggle", label: enabled ? "Disable language servers" : "Enable language servers" });
  rows.push({ id: "problems", label: "Problems (⌘⇧M)" });
  return rows;
}
