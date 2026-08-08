# Web-mode term.hut (`hut web`) in a container. The image installs the
# released Linux deb from the public GitHub mirror rather than building from
# source — the deb is the shipped artifact, and a source build here would
# duplicate .github/workflows/release-linux.yml for 25 minutes of cargo.
#
#   docker build --build-arg VERSION=26.8.19 -t ghcr.io/hutsonlabs/term.hut .
#
# `hut web` runs the full Tauri app headless; on Linux GTK still insists on a
# display, so the entrypoint boots an Xvfb and points DISPLAY at it. No window
# is ever created — the framebuffer exists purely to satisfy gtk_init.
FROM debian:bookworm-slim

# Version of the release to install, e.g. 26.8.19 (no leading v).
ARG VERSION
RUN test -n "$VERSION" || { echo "--build-arg VERSION=<x.y.z> is required" >&2; exit 1; }

ADD https://github.com/HutsonLabs/term.hut-releases/releases/download/v${VERSION}/term.hut_${VERSION}_amd64.deb /tmp/term.hut.deb
RUN apt-get update -qq \
    && apt-get install -y -qq --no-install-recommends \
        /tmp/term.hut.deb xvfb ca-certificates zsh curl unzip git \
    && rm -rf /var/lib/apt/lists/* /tmp/term.hut.deb \
    && term-hut install-cli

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
RUN curl -fsSL https://bun.sh/install | bash \
    && curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=/usr/local/bin sh \
    && UV_TOOL_DIR=/opt/uv-tools UV_TOOL_BIN_DIR=/usr/local/bin uv tool install pyright \
    && mkdir -p /opt/claude \
    && HOME=/opt/claude bash -c 'curl -fsSL https://claude.ai/install.sh | bash' \
    && ln -s /opt/claude/.local/bin/claude /usr/local/bin/claude \
    && chmod -R a+rX /opt/claude /opt/uv-tools
ENV DISABLE_AUTOUPDATER=1

# The browser terminal is a real shell in this container; a dedicated user
# keeps it out of root and gives ~ a stable mount point for state
# (~/.term.hut/web holds the token and state.json). The X11 socket dir must
# pre-exist: non-root Xvfb can't create it (it survives on the abstract
# socket, but logs an ERROR line on every boot).
RUN useradd -m -s /bin/zsh hut && install -d -m 1777 /tmp/.X11-unix
USER hut
WORKDIR /home/hut
# pty_spawn reads $SHELL (falling back to /bin/zsh), and docker sets no SHELL.
ENV SHELL=/bin/zsh

COPY --chmod=755 entrypoint.sh /usr/local/bin/entrypoint.sh

EXPOSE 6767 6768
VOLUME /home/hut

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
