#!/usr/bin/env bash
# Tests for the conch-server release plumbing (docs/plans/remote-server.md,
# F2.1/F2.2). Run by src-tauri/tests/release_server.rs.
#
#   scripts/test-release-server.sh --no-build   static checks, seconds
#   scripts/test-release-server.sh              also builds all three targets
#
# The full run drives scripts/build-conch-server.sh into a temp dir, the way
# release.sh does before the app build, and checks what it produced:
#
#   - one conch-server-{channel}-{version}-{target}.gz per target, each passing
#     `gunzip -t`;
#   - the linux binaries are static ELF executables of the right arch, so they
#     run on any glibc or musl host (Alpine included);
#   - the darwin binary runs here and `version` prints the release version;
#   - the manifest names those files and its sha256 / binary_sha256 are the
#     hashes of the .gz files and of the binaries inside them;
#   - --channel nightly renames the assets and the manifest's channel;
#   - --manifest keeps the build from touching the committed
#     src-tauri/conch-server-manifest.json;
#   - no binary contains this machine's $HOME: the build remaps the checkout
#     and the cargo registry paths rustc embeds in panic locations and debug
#     info (--remap-path-prefix), so a release doesn't publish the builder's
#     user name and directory layout.
#
# The build script's interface, as these tests pin it:
#
#   scripts/build-conch-server.sh --out DIR [--manifest FILE] [--channel stable|nightly]
#
# DIR receives the three .gz files; FILE (default
# src-tauri/conch-server-manifest.json) receives the manifest; the channel
# defaults to stable; the version is conch-server's Cargo.toml version. A bad
# argument exits non-zero with a message and builds nothing.
#
# The static checks cover the rest of F2.1/F2.2 at grep level: release.sh
# builds the server before the app and forwards the channel, the release workflow
# commits the manifest, and publish-release.sh uploads the .gz files and the
# manifest. (No CI job runs the HUT_SSH_IT=1 suites since remote-it was
# discontinued in af806348; run them by hand.) publish-release.sh's asset
# verification is run for real against a
# scratch repo: it must refuse a manifest for another version, a missing or
# tampered .gz, and a tag whose committed manifest isn't the one it checked,
# all before any network call.
#
# Prints one `ok` / `not ok` line per check and exits non-zero if any failed.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BUILD="$ROOT/scripts/build-conch-server.sh"
PUBLISH="$ROOT/scripts/publish-release.sh"
RELEASE="$ROOT/scripts/release.sh"
COMMITTED="$ROOT/src-tauri/conch-server-manifest.json"
TARGETS=(x86_64-unknown-linux-musl aarch64-unknown-linux-musl aarch64-apple-darwin)
VERSION="$(sed -n 's/^version = "\(.*\)"$/\1/p' "$ROOT/src-tauri/crates/conch-server/Cargo.toml" | head -1)"

BUILD_IT=1
[[ "${1:-}" == "--no-build" ]] && BUILD_IT=0

FAILED=0
ok()     { echo "ok - $1"; }
not_ok() { echo "not ok - $1"; FAILED=$((FAILED + 1)); }
check()  { local name="$1"; shift; if "$@"; then ok "$name"; else not_ok "$name"; fi; }

SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/hut-release-test.XXXXXX")"
trap 'rm -rf "$SCRATCH"' EXIT

sha256() { shasum -a 256 "$1" | cut -d' ' -f1; }

# --- static checks ------------------------------------------------------------

check "build-conch-server.sh exists and is executable" test -x "$BUILD"
check "conch-server version is readable from Cargo.toml" test -n "$VERSION"

# release.sh must build the server (and so write the manifest) before
# `cargo tauri build` embeds it.
release_builds_server_first() {
  local server app
  server="$(grep -n 'build-conch-server\.sh' "$RELEASE" | grep -v '^[0-9]*:[[:space:]]*#' | head -1 | cut -d: -f1)"
  app="$(grep -n 'cargo tauri build' "$RELEASE" | grep -v '^[0-9]*:[[:space:]]*#' | head -1 | cut -d: -f1)"
  [[ -n "$server" && -n "$app" && "$server" -lt "$app" ]]
}
check "release.sh runs build-conch-server.sh before cargo tauri build" release_builds_server_first

check "publish-release.sh uploads the conch-server .gz assets" \
  bash -c 'grep -v "^[[:space:]]*#" "$1" | grep -Eq "conch-server-[^[:space:]]*\.gz"' _ "$PUBLISH"
check "publish-release.sh uploads conch-server-manifest.json" \
  bash -c 'grep -v "^[[:space:]]*#" "$1" | grep -q "conch-server-manifest\.json"' _ "$PUBLISH"
# The server assets must go into the same upload list as the dmg.
check "publish-release.sh adds the server assets to ASSETS" \
  bash -c 'grep -v "^[[:space:]]*#" "$1" | grep -E "ASSETS\+?=" | grep -q "conch-server\|HUT_SERVER\|SERVER"' _ "$PUBLISH"

# Argument validation: fails fast, writes nothing, and says why. Only
# meaningful once the script exists, so these fail with it rather than pass
# vacuously on "command not found".
rejects() {
  local name="$1"; shift
  if [[ ! -x "$BUILD" ]]; then not_ok "$name (no build script)"; return; fi
  local err status
  err="$("$BUILD" "$@" 2>&1 >/dev/null)"
  status=$?
  if [[ $status -ne 0 && -n "$err" && -z "$(ls -A "$SCRATCH/unused" 2>/dev/null)" ]]; then ok "$name"; else
    not_ok "$name (exit $status, stderr: ${err:-<empty>})"
  fi
}
rejects "build-conch-server.sh rejects an unknown channel" --out "$SCRATCH/unused" --manifest "$SCRATCH/unused.json" --channel beta
rejects "build-conch-server.sh rejects a missing --out" --manifest "$SCRATCH/unused.json"
rejects "build-conch-server.sh rejects an unknown flag" --out "$SCRATCH/unused" --manifest "$SCRATCH/unused.json" --bogus
check "rejected runs wrote no manifest" test ! -e "$SCRATCH/unused.json"

# A --manifest whose directory doesn't exist is an argument error too, and is
# caught before the multi-minute cross build. PATH is cut down so that a
# script that goes on to the build stops at its tool checks instead, with a
# message that doesn't name the manifest.
rejects_bad_manifest_dir() {
  [[ -x "$BUILD" ]] || return 1
  local dir="$SCRATCH/no-such-dir" err
  if err="$(PATH=/usr/bin:/bin "$BUILD" --out "$SCRATCH/unused" --manifest "$dir/m.json" 2>&1 >/dev/null)"; then
    return 1
  fi
  [[ "$err" == *"$dir"* && -z "$(ls -A "$SCRATCH/unused" 2>/dev/null)" ]]
}
check "build-conch-server.sh rejects a --manifest in a missing directory before building" rejects_bad_manifest_dir

# The build remaps $HOME-rooted source paths (the checkout, ~/.cargo and
# ~/.rustup) out of the binaries; the full build below checks the result.
check "build-conch-server.sh builds with --remap-path-prefix" \
  bash -c 'grep -v "^[[:space:]]*#" "$1" | grep -q -- "--remap-path-prefix"' _ "$BUILD"

# The remap goes in CARGO_ENCODED_RUSTFLAGS, which makes cargo ignore
# RUSTFLAGS: flags a CI or release environment passes that way must be folded
# in, not silently dropped. Stub cargo, cargo-zigbuild and rustup record the
# flags the build would run with, then stop it.
keeps_rustflags() {
  [[ -x "$BUILD" ]] || return 1
  local stub="$SCRATCH/stub-bin" seen="$SCRATCH/stub-rustflags" flags
  mkdir -p "$stub"
  printf '#!/bin/sh\nexit 0\n' > "$stub/cargo-zigbuild"
  printf '#!/bin/sh\nprintf "%%s\\n" %s\n' "${TARGETS[*]}" > "$stub/rustup"
  printf '#!/bin/sh\nprintf "%%s" "$CARGO_ENCODED_RUSTFLAGS" > "%s"\nexit 1\n' "$seen" > "$stub/cargo"
  chmod +x "$stub"/*
  rm -f "$seen"
  PATH="$stub:/usr/bin:/bin" RUSTFLAGS="-C target-feature=+crt-static  -Dwarnings" \
    "$BUILD" --out "$SCRATCH/stub-out" --manifest "$SCRATCH/stub.json" >/dev/null 2>&1
  [[ -f "$seen" ]] || return 1
  flags="$(tr '\037' '\n' < "$seen")"
  [[ "$flags" == *$'-C\ntarget-feature=+crt-static\n-Dwarnings\n'* && "$flags" == *--remap-path-prefix* ]]
}
check "build-conch-server.sh keeps RUSTFLAGS alongside the remap" keeps_rustflags

# release.sh passes the channel through, and the release workflow commits the
# manifest release.sh rewrote, so the tag embeds the hashes of the assets it
# publishes (.workflows/release.yml runs scripts/ci/commit-release.sh).
check "release.sh forwards CONCH_SERVER_CHANNEL as --channel" \
  bash -c 'grep -v "^[[:space:]]*#" "$1" | grep "build-conch-server\.sh" | grep -q -- "--channel[[:space:]]*\"\${CONCH_SERVER_CHANNEL"' _ "$RELEASE"
check "release.sh still reads HUT_SERVER_CHANNEL, the old name" \
  bash -c 'grep -v "^[[:space:]]*#" "$1" | grep "build-conch-server\.sh" | grep -q "HUT_SERVER_CHANNEL:-stable"' _ "$RELEASE"
check "release.sh takes --step hut-server as --step conch-server (for one release)" \
  bash -c 'grep -v "^[[:space:]]*#" "$1" | grep -q "STEP=conch-server"' _ "$RELEASE"
check "release.yml commits src-tauri/conch-server-manifest.json" \
  bash -c 'grep -v "^[[:space:]]*#" "$1" | grep -q "scripts/ci/commit-release\.sh" &&
           grep -v "^[[:space:]]*#" "$2" | grep -q "src-tauri/conch-server-manifest\.json"' \
  _ "$ROOT/.workflows/release.yml" "$ROOT/scripts/ci/commit-release.sh"

# --- the Homebrew cask step (scripts/ci/brew-cask.sh) -------------------------
# Both release workflows run it in a macos job after publish. A stub kit on
# PATH records its arguments: an old kit (no `kit brew`: usage and exit 2, as
# devkit's bin/kit answers an unknown subcommand) is a warning and exit 0;
# a kit with `kit brew` gets the sync, and its failure fails the step.
BREW_CASK="$ROOT/scripts/ci/brew-cask.sh"
for wf in release finish-release; do
  check "$wf.yml runs scripts/ci/brew-cask.sh in a macos job after publish" \
    awk '
      /^  [A-Za-z0-9_-]+:[[:space:]]*$/ { job = 0; mac = 0; after = 0 }
      /^  brew:[[:space:]]*$/           { job = 1 }
      job && /runs-on: macos/           { mac = 1 }
      job && /needs:.*publish/          { after = 1 }
      job && mac && after && /run: scripts\/ci\/brew-cask\.sh "\$VERSION"/ { found = 1 }
      END                               { exit !found }
    ' "$ROOT/.workflows/$wf.yml"
done
brew_stub() {  # $1: old|ok|fail
  local bin="$SCRATCH/brew-$1"
  mkdir -p "$bin"
  case "$1" in
    old)  printf '#!/bin/sh\necho "kit: usage" >&2\nexit 2\n' > "$bin/kit" ;;
    ok)   printf '#!/bin/sh\n[ "$2" = --help ] && exit 0\necho "$@" > "%s/args"\n' "$bin" > "$bin/kit" ;;
    fail) printf '#!/bin/sh\n[ "$2" = --help ] && exit 0\nexit 3\n' > "$bin/kit" ;;
  esac
  chmod +x "$bin/kit"
  echo "$bin"
}
brew_skips_an_old_kit() {
  local bin out; bin="$(brew_stub old)"
  out="$(PATH="$bin:/usr/bin:/bin" HOME="$SCRATCH" "$BREW_CASK" 26.12.11 2>&1)" && [[ "$out" == *"::warning::"*"kit brew"* ]]
}
brew_runs_the_sync() {
  local bin; bin="$(brew_stub ok)"
  PATH="$bin:/usr/bin:/bin" HOME="$SCRATCH" "$BREW_CASK" v26.12.11 >/dev/null 2>&1 &&
    [[ "$(cat "$bin/args")" == "brew sync hl-conch --expect 26.12.11 --wait 900 --push --if-tapped" ]]
}
brew_fails_with_the_sync() {
  local bin; bin="$(brew_stub fail)"
  ! PATH="$bin:/usr/bin:/bin" HOME="$SCRATCH" "$BREW_CASK" 26.12.11 >/dev/null 2>&1
}
brew_fails_without_kit() {
  ! PATH="/usr/bin:/bin" HOME="$SCRATCH" "$BREW_CASK" 26.12.11 >/dev/null 2>&1
}
brew_rejects_a_bad_version() {
  local bin; bin="$(brew_stub ok)"; rm -f "$bin/args"
  ! PATH="$bin:/usr/bin:/bin" HOME="$SCRATCH" "$BREW_CASK" latest >/dev/null 2>&1 && [[ ! -e "$bin/args" ]]
}
check "brew-cask.sh warns and exits 0 when kit has no brew subcommand" brew_skips_an_old_kit
check "brew-cask.sh runs kit brew sync hl-conch for the version, without its v" brew_runs_the_sync
check "brew-cask.sh fails when kit brew sync fails" brew_fails_with_the_sync
check "brew-cask.sh fails when kit is missing" brew_fails_without_kit
check "brew-cask.sh rejects a malformed version before running kit" brew_rejects_a_bad_version

# --- publish-release.sh refuses assets it can't vouch for ----------------------
# Each case copies publish-release.sh into a scratch repo (it resolves ROOT
# from its own location) with a staged dmg, updater tarball and the three .gz
# assets, and a release commit tagged v$PV. origin is an empty local bare
# repo, so a run whose checks all pass stops at "tag not on origin" without
# touching the network: that message is how the happy case shows it got past
# verification, and every refusal must come before it.
PV=26.9.99
publish_fixture() {
  local root="$1" t
  mkdir -p "$root/scripts" "$root/releases" "$root/src-tauri"
  cp "$PUBLISH" "$root/scripts/publish-release.sh"
  # The runner guard refuses every Mac but the M4 mini; the scratch copy
  # checks publish-release.sh's own logic, so it gets a no-op in its place
  # (release_readiness's every_release_entry_point_is_runner_only pins the
  # real one).
  mkdir -p "$root/scripts/lib"
  echo "# stub: the scratch copy may run anywhere" > "$root/scripts/lib/runner-only.sh"
  cp "$ROOT/scripts/latest-json-linux.sh" "$root/scripts/latest-json-linux.sh"
  # What publish-release.sh runs on latest.json before it goes up (every
  # URL it names answers; the fixture's curl stub answers them).
  cp "$ROOT/scripts/latest-json-check.sh" "$root/scripts/latest-json-check.sh"
  # The install scripts, published under their names and their old ones.
  mkdir -p "$root/scripts/wsl"
  cp "$ROOT/scripts/conch-install.sh" "$root/scripts/"
  cp "$ROOT"/scripts/wsl/conch-wsl.* "$root/scripts/wsl/"
  touch "$root/releases/Conch_${PV}.dmg" "$root/releases/Conch_${PV}.app.tar.gz" \
        "$root/releases/Conch_${PV}.app.tar.gz.sig"
  # A release ships the Linux packages too, and publish-release.sh refuses
  # one without them (and their updater signatures).
  local pair f
  for pair in amd64:x86_64 arm64:aarch64; do
    for f in "conch_${PV}_${pair%%:*}.deb" "conch-${PV}-1.${pair##*:}.rpm"; do
      echo staged > "$root/releases/$f"
      echo staged > "$root/releases/$f.sig"
    done
  done
  local entries=()
  for t in "${TARGETS[@]}"; do
    local gz="$root/releases/conch-server-stable-$PV-$t.gz"
    printf 'conch-server %s\n' "$t" | gzip -9 -n > "$gz"
    entries+=("$(jq -n --arg t "$t" --arg n "$(basename "$gz")" --arg s "$(sha256 "$gz")" \
      '{target: $t, name: $n, sha256: $s, binary_sha256: ("0" * 64)}')")
  done
  jq -n --arg v "$PV" --argjson a "$(printf '%s\n' "${entries[@]}" | jq -s .)" \
    '{version: $v, channel: "stable", assets: $a}' > "$root/src-tauri/conch-server-manifest.json"
  git init -q "$root" && git init -q --bare "$root.origin.git"
  git -C "$root" remote add origin "$root.origin.git"
  (cd "$root" && recommit "release $PV")
}

# Commit everything in the fixture repo and (re)point the release tag at it.
recommit() {
  git add -A
  git -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false commit -q --allow-empty -m "$1"
  git tag -f "v$PV" >/dev/null
}

# publish_case NAME EXPECT SETUP: build a fixture, run SETUP in it, run
# publish-release.sh, and pass if it exits non-zero with stderr containing
# EXPECT (and, for a refusal, not having reached the origin check).
publish_case() {
  local name="$1" expect="$2" setup="$3" root="$SCRATCH/publish-$4"
  publish_fixture "$root" >/dev/null 2>&1 || { not_ok "$name (fixture)"; return; }
  (cd "$root" && eval "$setup") || { not_ok "$name (setup)"; return; }
  local err status
  err="$(GITHUB_TOKEN=unused "$root/scripts/publish-release.sh" "$PV" 2>&1 >/dev/null </dev/null)"
  status=$?
  if [[ $status -ne 0 && "$err" == *"$expect"* ]] \
     && { [[ "$expect" == "not on origin" ]] || [[ "$err" != *"not on origin"* ]]; }; then
    ok "$name"
  else
    not_ok "$name (exit $status, stderr: ${err:-<empty>})"
  fi
}

M=src-tauri/conch-server-manifest.json
publish_case "publish-release.sh accepts matching assets (reaches the origin check)" \
  "not on origin" ":" happy
publish_case "publish-release.sh refuses a manifest for another version" \
  "not for $PV" "jq '.version = \"26.9.98\"' $M > m && mv m $M && recommit wrong-version" wrong-version
publish_case "publish-release.sh refuses a missing .gz" \
  "conch-server-stable-$PV-aarch64-unknown-linux-musl.gz" \
  "rm releases/conch-server-stable-$PV-aarch64-unknown-linux-musl.gz" missing-gz
publish_case "publish-release.sh refuses a .gz whose sha256 is not the manifest's" \
  "conch-server-stable-$PV-x86_64-unknown-linux-musl.gz" \
  "printf tampered | gzip -n > releases/conch-server-stable-$PV-x86_64-unknown-linux-musl.gz" tampered-gz
# The linux debs are built from the tag, so they embed the tag's manifest: a
# release commit that left the manifest out ships stale hashes even though the
# working tree matches the assets.
publish_case "publish-release.sh refuses when the tag's manifest is not the one checked" \
  "v$PV" \
  "jq '.assets[0].binary_sha256 = (\"1\" * 64)' $M > m && mv m $M" stale-tag

# --- a hand-cut publish updates the Homebrew cask itself -----------------------
# The fixture above, with the tag pushed to its origin, scripts/ci/brew-cask.sh
# beside the copy, and stubs on PATH: a curl that answers the GitHub API calls
# a publish makes (the tag exists, release 7, no assets yet, published at
# .../tag/v$PV; anything else fails, as a missing .sig does) and the kit
# brew_stub records. No SPACES_TOKEN and a scratch HOME, so the Spaces half is
# skipped. Outside CI a publish ends with `kit brew sync`; in CI ($CI or
# $GITHUB_ACTIONS) the workflows' brew job does it, and --dry-run never does.
handcut_curl() {
  local bin="$1"
  cat > "$bin/curl" <<EOF
#!/bin/sh
for a; do url="\$a"; done
case "\$url" in
  */git/ref/tags/v$PV)       echo '{}' ;;
  */releases\?per_page=100)  echo '[{"tag_name": "v$PV", "id": 7, "created_at": "t"}]' ;;
  */releases/7/assets)       echo '[]' ;;
  */releases/7)              echo '{"draft": false, "html_url": "https://github.com/x/releases/tag/v$PV"}' ;;
  https://uploads.github.com/*) echo '{"name": "f", "size": 1}' ;;
  # latest-json-check.sh's one-byte GET of each URL latest.json names.
  https://hutsonlabs.com/conch/releases/download/v$PV/*) ;;
  *)                         exit 22 ;;
esac
EOF
  chmod +x "$bin/curl"
}
# handcut_publish KIT [ENV...] [-- ARGS...]: run the fixture's publish with the
# KIT stub (ok|fail) and the given environment. Sets HANDCUT_STATUS (its exit),
# HANDCUT_OUT (its output file) and HANDCUT_ARGS (what kit was run with).
handcut_publish() {
  local kind="$1" root bin; shift
  root="$SCRATCH/handcut-$kind-$RANDOM"
  publish_fixture "$root" >/dev/null 2>&1 || return 1
  mkdir -p "$root/scripts/ci" && cp "$BREW_CASK" "$root/scripts/ci/brew-cask.sh"
  git -C "$root" push -q origin "v$PV" >/dev/null 2>&1 || return 1
  bin="$(brew_stub "$kind")"; rm -f "$bin/args"
  HANDCUT_ARGS=""
  handcut_curl "$bin"
  local envs=() args=()
  while [[ $# -gt 0 && "$1" != -- ]]; do envs+=("$1"); shift; done
  [[ "${1:-}" == -- ]] && shift
  args=("$@")
  env -u CI -u GITHUB_ACTIONS -u SPACES_TOKEN PATH="$bin:/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin" \
    HOME="$root.home" GITHUB_TOKEN=unused ${envs[@]+"${envs[@]}"} \
    "$root/scripts/publish-release.sh" ${args[@]+"${args[@]}"} "$PV" >"$root.out" 2>&1 </dev/null
  HANDCUT_STATUS=$?
  HANDCUT_OUT="$root.out"
  [[ -e "$bin/args" ]] && HANDCUT_ARGS="$(cat "$bin/args")"
  return 0
}
handcut_runs_brew() {
  handcut_publish ok || return 1
  [[ $HANDCUT_STATUS -eq 0 && "$HANDCUT_ARGS" == "brew sync hl-conch --expect $PV --wait 900 --push --if-tapped" ]] \
    || { cat "$HANDCUT_OUT" >&2; return 1; }
}
handcut_skips_brew_in_ci() {
  local v
  for v in CI=true GITHUB_ACTIONS=true; do
    handcut_publish ok "$v" || return 1
    [[ $HANDCUT_STATUS -eq 0 && -z "$HANDCUT_ARGS" ]] || { cat "$HANDCUT_OUT" >&2; return 1; }
  done
}
handcut_dry_run_skips_brew() {
  handcut_publish ok -- --dry-run || return 1
  if [[ $HANDCUT_STATUS -ne 0 || -n "$HANDCUT_ARGS" ]] || ! grep -q "dry run" "$HANDCUT_OUT"; then
    cat "$HANDCUT_OUT" >&2; return 1
  fi
}
handcut_fails_with_brew() {
  handcut_publish fail || return 1
  if [[ $HANDCUT_STATUS -eq 0 ]] || ! grep -q "was not updated" "$HANDCUT_OUT"; then
    cat "$HANDCUT_OUT" >&2; return 1
  fi
}
check "a hand-cut publish-release.sh ends with kit brew sync hl-conch" handcut_runs_brew
check "publish-release.sh leaves the cask to the brew job in CI (\$CI, \$GITHUB_ACTIONS)" handcut_skips_brew_in_ci
check "publish-release.sh --dry-run doesn't touch the cask" handcut_dry_run_skips_brew
check "a hand-cut publish fails, saying so, when the cask update fails" handcut_fails_with_brew

if [[ $BUILD_IT -eq 0 ]]; then
  echo "# --no-build: skipped the cross build"
  [[ $FAILED -eq 0 ]] || { echo "# $FAILED check(s) failed"; exit 1; }
  exit 0
fi

# --- full build ---------------------------------------------------------------

COMMITTED_BEFORE="$(sha256 "$COMMITTED" 2>/dev/null || echo missing)"

# Build one channel into $SCRATCH/<channel> and check every artifact.
build_and_check() {
  local channel="$1" out="$SCRATCH/$1" manifest="$SCRATCH/$1-manifest.json"
  mkdir -p "$out"
  if ! "$BUILD" --out "$out" --manifest "$manifest" ${2:+--channel "$2"}; then
    not_ok "[$channel] build-conch-server.sh exits zero"
    return
  fi
  ok "[$channel] build-conch-server.sh exits zero"

  local expected=() t
  for t in "${TARGETS[@]}"; do expected+=("conch-server-$channel-$VERSION-$t.gz"); done
  check "[$channel] out dir holds exactly the three .gz assets" \
    bash -c 'diff <(ls -1 "$1" | sort) <(printf "%s\n" "${@:2}" | sort)' _ "$out" "${expected[@]}"

  check "[$channel] manifest was written" test -s "$manifest"
  check "[$channel] manifest version is $VERSION" \
    bash -c '[[ "$(jq -r .version "$1")" == "$2" ]]' _ "$manifest" "$VERSION"
  check "[$channel] manifest channel is $channel" \
    bash -c '[[ "$(jq -r .channel "$1")" == "$2" ]]' _ "$manifest" "$channel"
  check "[$channel] manifest lists three assets" \
    bash -c '[[ "$(jq ".assets | length" "$1")" == 3 ]]' _ "$manifest"

  for t in "${TARGETS[@]}"; do
    local gz="$out/conch-server-$channel-$VERSION-$t.gz" bin="$SCRATCH/$channel-$t.bin"
    [[ -f "$gz" ]] || { not_ok "[$channel] $t: .gz exists"; continue; }
    check "[$channel] $t: gunzip -t passes" gunzip -t "$gz"
    gunzip -c "$gz" > "$bin" 2>/dev/null && chmod +x "$bin"

    local desc; desc="$(file -b "$bin")"
    case "$t" in
      x86_64-unknown-linux-musl)
        check "[$channel] $t: static x86-64 ELF executable ($desc)" \
          bash -c '[[ "$1" == ELF\ 64-bit*x86-64* && "$1" =~ static(ally|-pie)\ linked ]]' _ "$desc" ;;
      aarch64-unknown-linux-musl)
        check "[$channel] $t: static aarch64 ELF executable ($desc)" \
          bash -c '[[ "$1" == ELF\ 64-bit*aarch64* && "$1" =~ static(ally|-pie)\ linked ]]' _ "$desc" ;;
      aarch64-apple-darwin)
        check "[$channel] $t: arm64 Mach-O executable ($desc)" \
          bash -c '[[ "$1" == Mach-O\ 64-bit*executable*arm64* ]]' _ "$desc"
        check "[$channel] $t: \`version\` prints $VERSION" \
          bash -c '[[ "$("$1" version)" == "$2" ]]' _ "$bin" "$VERSION" ;;
    esac

    check "[$channel] $t: binary contains no \$HOME path" \
      bash -c '! LC_ALL=C grep -q -a -F -- "$2" "$1"' _ "$bin" "$HOME"

    local entry
    entry="$(jq -c --arg t "$t" '[.assets[] | select(.target == $t)]' "$manifest")"
    check "[$channel] $t: manifest has exactly one entry" \
      bash -c '[[ "$(jq length <<<"$1")" == 1 ]]' _ "$entry"
    check "[$channel] $t: manifest name is the .gz file name" \
      bash -c '[[ "$(jq -r ".[0].name" <<<"$1")" == "$2" ]]' _ "$entry" "$(basename "$gz")"
    check "[$channel] $t: manifest sha256 is the .gz's" \
      bash -c '[[ "$(jq -r ".[0].sha256" <<<"$1")" == "$2" ]]' _ "$entry" "$(sha256 "$gz")"
    check "[$channel] $t: manifest binary_sha256 is the binary's" \
      bash -c '[[ "$(jq -r ".[0].binary_sha256" <<<"$1")" == "$2" ]]' _ "$entry" "$(sha256 "$bin")"
  done
}

build_and_check stable
build_and_check nightly nightly

check "--manifest left the committed manifest untouched" \
  test "$(sha256 "$COMMITTED" 2>/dev/null || echo missing)" == "$COMMITTED_BEFORE"

[[ $FAILED -eq 0 ]] || { echo "# $FAILED check(s) failed"; exit 1; }
echo "# all checks passed"
