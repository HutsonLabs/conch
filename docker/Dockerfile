# Conch (formerly term.hut) in web mode (`conch web`) in a container. The
# image installs the released Linux deb from the release site
# (hutsonlabs.com/conch) rather than building from source — the deb is the
# shipped artifact, and a source build here would duplicate the release's
# linux job (.workflows/release.yml, scripts/build-linux.sh) for 25 minutes of
# cargo. The deb is conch_<ID>_<arch>.deb; a VERSION from before the rename
# has term.hut_<ID>_<arch>.deb, which the install falls back to.
#
#   docker build --build-arg VERSION=261218.1530.42 -t ghcr.io/hutsonlabs/conch .
#
# Every release publishes it for linux/amd64 and linux/arm64 (each arch's own
# deb, TARGETARCH) as ghcr.io/hutsonlabs/conch and ghcr.io/hutsonlabs/term.hut,
# tagged <ID> and latest (.workflows/image.yml, scripts/ci/image.sh).
#
# `conch web` runs the full Tauri app headless; on Linux GTK still insists on a
# display, so the entrypoint boots an Xvfb and points DISPLAY at it. No window
# is ever created — the framebuffer exists purely to satisfy gtk_init.
# trixie: jj makes agents' workspaces, and needs git 2.42 for it (bookworm has 2.39).
FROM debian:trixie-slim

# Source/license metadata ghcr reads off the manifest: `source` links the
# package page to the public source repo (README, LICENSE), `licenses` is the
# SPDX id of the PolyForm Noncommercial terms the image ships under. Version
# is stamped by the workflow (--label org.opencontainers.image.version).
LABEL org.opencontainers.image.title="Conch" \
      org.opencontainers.image.description="Conch (formerly term.hut) in web mode: a local, agent-aware terminal served to the browser" \
      org.opencontainers.image.source="https://github.com/HutsonLabs/conch" \
      org.opencontainers.image.url="https://hutsonlabs.com/conch" \
      org.opencontainers.image.vendor="Hutson Labs" \
      org.opencontainers.image.licenses="PolyForm-Noncommercial-1.0.0"

# The platform's arch, set by buildx (amd64 or arm64): the deb names' arch too.
# No default: BuildKit's platform value doesn't override a declared default,
# so `ARG TARGETARCH=amd64` made the arm64 image fetch the amd64 deb. Each RUN
# that needs it resolves ${TARGETARCH:-$(dpkg --print-architecture)}, so a
# plain `docker build` (no TARGETARCH) takes the base image's arch.
ARG TARGETARCH

# Pinned so a rebuild of an old VERSION reproduces; bump deliberately.
ARG MAPLE_VERSION=v7.9
ARG DELTA_VERSION=0.19.2
# The jj Conch installs elsewhere (.devkit.toml pins it to src-tauri/src/jj_install.rs).
ARG JJ_VERSION=0.48.0

# A terminal that can't render UTF-8 is not a terminal. C.UTF-8 is built into
# glibc, so this costs nothing and needs no `locales` package.
ENV LANG=C.UTF-8 LC_ALL=C.UTF-8

# How the build downloads (docker/fetch): give up on a hung connection soon and retry. ARGs, so they reach
# every RUN and stay out of the image; a RUN that downloads mounts the directory.
ARG CURL_HOME=/run/fetch
ARG APT_CONFIG=/run/fetch/apt.conf

# Everything down to "Conch itself" is the same for every release, so a builder that is kept
# (scripts/ci/image.sh) makes it once. TOOLS_DATE is the day, passed by image.sh: a new one makes it
# again, with that day's packages and tools.
ARG TOOLS_DATE=

# The first line is what Conch's deb depends on, here so that installing it below downloads nothing else.
#
# tmux is the multiplexer src/shells.rs promotes to (Tier 3a): with it on
# PATH, shells survive a page reload and an app restart instead of being
# respawned from a scrollback snapshot. Discovered, never required, so a
# failure here would be silent at runtime — hence the explicit version check
# (3.2 is the floor shells.rs enforces).
RUN --mount=type=bind,source=fetch,target=/run/fetch \
    apt-get update -qq \
    && apt-get install -y -qq --no-install-recommends \
        libwebkit2gtk-4.1-0 libgtk-3-0 \
        xvfb ca-certificates zsh curl unzip git tmux \
        # The shell in the browser is a real working shell, so it gets the
        # tools you'd reach for in one. Everything here is in trixie — no
        # Homebrew: on Linux that means Linuxbrew (~1.5GB and a build
        # toolchain) to obtain what apt already has, and its actual draw
        # on macOS is casks, which are meaningless headless.
        ripgrep fd-find fzf jq bat micro less tree htop rsync \
        procps openssh-client \
        # zsh completion/highlighting, sourced by /etc/zsh/zshrc below.
        zsh-autosuggestions zsh-syntax-highlighting \
    && rm -rf /var/lib/apt/lists/* \
    # Debian renames both of these around existing binaries; the names people
    # (and their muscle memory) actually type are the upstream ones.
    && ln -s /usr/bin/fdfind /usr/local/bin/fd \
    && ln -s /usr/bin/batcat /usr/local/bin/bat \
    && tmux -V | grep -Eq 'tmux (3\.[2-9]|[4-9]|next)'

# delta (the git pager): upstream's own deb, for its version. Fetched with curl rather than
# ADD, which can't run the shell that resolves the arch.
RUN --mount=type=bind,source=fetch,target=/run/fetch \
    arch="${TARGETARCH:-$(dpkg --print-architecture)}" \
    && curl -fsSL -o /tmp/git-delta.deb \
        "https://github.com/dandavison/delta/releases/download/${DELTA_VERSION}/git-delta_${DELTA_VERSION}_${arch}.deb" \
    && dpkg -i /tmp/git-delta.deb \
    && rm /tmp/git-delta.deb \
    && delta --version

# jj: worktrees Conch makes are jj workspaces. One static binary per arch.
RUN --mount=type=bind,source=fetch,target=/run/fetch \
    set -eux; \
    case "${TARGETARCH:-$(dpkg --print-architecture)}" in amd64) cpu=x86_64 ;; arm64) cpu=aarch64 ;; esac; \
    curl -fsSL -o /tmp/jj.tgz "https://github.com/jj-vcs/jj/releases/download/v${JJ_VERSION}/jj-v${JJ_VERSION}-${cpu}-unknown-linux-musl.tar.gz"; \
    tar -xzf /tmp/jj.tgz -C /usr/local/bin ./jj; \
    rm /tmp/jj.tgz; \
    jj --version

# Baked tooling, all root-owned outside /home/hut so a bind-mounted home
# can't shadow it:
# - bun: runtime for the editor's on-demand LSP servers (`bun x` launches
#   typescript/yaml/bash/vscode-langservers per ui/src/lsp.js) and a general
#   JS runtime for the terminal.
# - uv: python tooling; also installs pyright, the one bunx-less LSP the
#   editor probes for by binary name (its PyPI wrapper fetches node on first
#   use).
# - claude code: native installer (the npm package needs node); installed
#   under /opt/claude and symlinked, so self-update is disabled below.
ENV BUN_INSTALL=/usr/local
# Each installer is saved before it runs: a pipe would run what a dropped download got, then its retry.
RUN --mount=type=bind,source=fetch,target=/run/fetch \
    curl -fsSL -o /tmp/bun.sh https://bun.sh/install \
    && curl -fsSL -o /tmp/uv.sh https://astral.sh/uv/install.sh \
    && curl -fsSL -o /tmp/claude.sh https://claude.ai/install.sh \
    && bash /tmp/bun.sh \
    && UV_INSTALL_DIR=/usr/local/bin sh /tmp/uv.sh \
    && UV_TOOL_DIR=/opt/uv-tools UV_TOOL_BIN_DIR=/usr/local/bin uv tool install pyright \
    && mkdir -p /opt/claude \
    && HOME=/opt/claude bash /tmp/claude.sh \
    && rm /tmp/bun.sh /tmp/uv.sh /tmp/claude.sh \
    && ln -s /opt/claude/.local/bin/claude /usr/local/bin/claude \
    && chmod -R a+rX /opt/claude /opt/uv-tools
ENV DISABLE_AUTOUPDATER=1

# --- Fonts -------------------------------------------------------------------
#
# In web mode the page renders in a browser on someone else's machine, so the
# fonts that matter are the ones *this* container can serve. Two routes, for
# two file formats:
#
# * Maple Mono NF (.ttf) goes into a normal Linux font directory, where
#   src/fonts.rs indexes it and serves it over the userfont route — the same
#   path a macOS install takes, so the terminal gets its intended face and the
#   "install Maple Mono NF" nudge stops firing at browser users who can't act
#   on it. Only the four faces the app actually renders (USED_FACES in
#   ui/src/fontloader.js); the full release is 16 weights and ~40MB.
#
# * The UI face and the emoji font are .woff2 (docker/fonts), which the sfnt
#   parser in fonts.rs deliberately can't read — woff2 tables are
#   brotli-compressed. They ship with their own manifest instead and are served
#   verbatim from HUT_WEBFONTS_DIR (see web/mod.rs, loadBundledFonts).
#   Twemoji is the one that changes the most: a bare Debian has no color emoji
#   font at all, so without it every emoji in the terminal and the chat is a
#   box.
ENV HUT_WEBFONTS_DIR=/usr/local/share/conch/webfonts
COPY fonts/ ${HUT_WEBFONTS_DIR}/
RUN --mount=type=bind,source=fetch,target=/run/fetch \
    set -eux; \
    tmp="$(mktemp -d)"; \
    curl -fsSL -o "$tmp/maple.zip" \
      "https://github.com/subframe7536/maple-font/releases/download/${MAPLE_VERSION}/MapleMono-NF.zip"; \
    mkdir -p /usr/local/share/fonts/maple; \
    unzip -j -o "$tmp/maple.zip" \
      '*MapleMono-NF-Regular.ttf' '*MapleMono-NF-Bold.ttf' \
      '*MapleMono-NF-Italic.ttf' '*MapleMono-NF-BoldItalic.ttf' \
      -d /usr/local/share/fonts/maple; \
    rm -rf "$tmp"; \
    test "$(ls /usr/local/share/fonts/maple | wc -l)" -eq 4; \
    chmod -R a+rX /usr/local/share/fonts "${HUT_WEBFONTS_DIR}"

# --- Shell -------------------------------------------------------------------
#
# /etc/zsh/zshrc rather than ~/.zshrc on purpose: /home/hut is a VOLUME, so
# anything written there is shadowed the moment someone bind-mounts their own
# home — which is the documented way to use this image. Every interactive zsh
# reads this file first and the user's own ~/.zshrc after, so this is defaults,
# not policy.
#
# The OSC 133/7 block is the part that earns its place: it's the same snippet
# the app offers to copy when shell integration is missing (ZSH_SNIPPET in
# ui/src/terminals.js), and with it baked in the container's shell arrives with
# prompt jump, exit badges, "copy output of last command" and live cwd
# tracking already working.
COPY --chmod=644 zshrc /etc/zsh/zshrc

# git-delta is only useful once git knows about it, and /etc/gitconfig is the
# one git file a bind-mounted home can't shadow. Nothing here touches identity
# or remotes — a user's ~/.gitconfig still overrides every line.
RUN printf '%b\n' \
      '[core]' \
      '\tpager = delta' \
      '[interactive]' \
      '\tdiffFilter = delta --color-only' \
      '[delta]' \
      '\tnavigate = true' \
      '[init]' \
      '\tdefaultBranch = main' \
    > /etc/gitconfig

# The browser terminal is a real shell in this container; a dedicated user
# keeps it out of root and gives ~ a stable mount point for state
# (~/.hutsonlabs/conch/web holds the token and state.json). The X11 socket dir must
# pre-exist: non-root Xvfb can't create it (it survives on the abstract
# socket, but logs an ERROR line on every boot).
RUN useradd -m -s /bin/zsh hut && install -d -m 1777 /tmp/.X11-unix

# --- Conch itself ------------------------------------------------------------
#
# The only downloads a release makes: nothing that costs time goes below here,
# and nothing above may read VERSION.
# The release ID to install, e.g. 261218.1530.42 (no leading v).
ARG VERSION
RUN test -n "$VERSION" || { echo "--build-arg VERSION=<release ID> is required" >&2; exit 1; }
# Fetched with curl rather than ADD, so a VERSION from before the rename can
# fall back to the deb's old name. A deb that depends on more than the packages
# above gets it from apt.
RUN --mount=type=bind,source=fetch,target=/run/fetch \
    arch="${TARGETARCH:-$(dpkg --print-architecture)}" \
    && base="https://hutsonlabs.com/conch/releases/download/v${VERSION}" \
    && { curl -fsSL -o /tmp/conch.deb "$base/conch_${VERSION}_${arch}.deb" \
         || curl -fsSL -o /tmp/conch.deb "$base/term.hut_${VERSION}_${arch}.deb"; } \
    && { apt-get install -y -qq --no-install-recommends /tmp/conch.deb \
         || { apt-get update -qq && apt-get install -y -qq --no-install-recommends /tmp/conch.deb; }; } \
    && rm -rf /var/lib/apt/lists/* /tmp/conch.deb \
    && if command -v conch >/dev/null; then conch install-cli; else term-hut install-cli; fi

USER hut
WORKDIR /home/hut
# pty_spawn reads $SHELL (falling back to /bin/zsh), and docker sets no SHELL.
ENV SHELL=/bin/zsh
ENV EDITOR=micro VISUAL=micro

COPY --chmod=755 entrypoint.sh /usr/local/bin/entrypoint.sh

EXPOSE 6767
VOLUME /home/hut

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
