#!/usr/bin/env bash
# Publish the staged artifacts (macOS dmg, hut-server assets, linux deb) as
# release assets on the release mirror, HutsonLabs/termhut.hutsonlabs.com, and
# on Spaces (spaces.hutson.cloud/HutsonLabs/term.hut), the release of record.
# Run after the release commit is tagged and pushed (see .claude/skills/release):
# the release attaches to tag v<version>, which must already exist on origin.
#
# Everything users fetch — the updater tarball, the dmg, the deb, and the
# hut-server binaries remote hosts download — lives on the releases repo, not
# the source repo: the updater endpoint and every published download URL point
# there, and installed clients keep fetching from it. The minisign signature
# inside latest.json is what clients trust (and the embedded manifest's hashes,
# for hut-server); GitHub is just dumb hosting.
#
# The mirror is private, so GitHub 404s its assets for the public. Every URL
# clients use is on https://termhut.hutsonlabs.com instead, whose Worker
# (the termhut.hutsonlabs.com repo) redirects each download to GitHub's
# signed asset URL; its paths mirror github.com/<repo>/releases/... .
#
# Auth:
#   GITHUB_TOKEN  write access to the mirror's contents; falls back to the
#                 github.com entry in the macOS git credential store
#                 (populated by `gh auth setup-git`)
#   SPACES_TOKEN  write access to HutsonLabs/term.hut releases on Spaces;
#                 without it the Spaces half is skipped, with a warning
#
# Usage: scripts/publish-release.sh [--dry-run] <version>   e.g. scripts/publish-release.sh 26.7.4
#
# --dry-run runs every local check a publish runs (staged artifacts, the
# manifest committed at the tag, each hut-server .gz against its hash, the tag
# on origin, checked over git), then prints each asset it would upload and the
# URL each hut-server installer downloads from, and stops: it reads no
# credential, writes no latest.json, makes no API call and uploads
# nothing. It may appear before or after the version.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
USAGE="usage: scripts/publish-release.sh [--dry-run] <version>"
# Arguments are parsed in full before anything runs: a misplaced or mistyped
# flag must never fall through to a real publish.
DRY_RUN=""
VERSION=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)  DRY_RUN=1 ;;
    -h|--help)  echo "$USAGE"; exit 0 ;;
    -*)         echo "$USAGE" >&2; echo "unknown option: $1" >&2; exit 1 ;;
    *)          [[ -z "$VERSION" ]] || { echo "$USAGE" >&2; echo "unexpected argument: $1" >&2; exit 1; }
                VERSION="$1" ;;
  esac
  shift
done
[[ -n "$VERSION" ]] || { echo "$USAGE" >&2; exit 1; }
TAG="v$VERSION"
# The dmg and the linux debs and rpms (both arches, with their updater .sigs)
# are built locally — release.sh runs build-linux.sh — and must be staged.
# HUT_SKIP_LINUX=1 (nightly.yml, whose linux half is release-linux.yml in CI)
# publishes without them.
ASSETS=("$ROOT/releases/term.hut_${VERSION}_aarch64.dmg")
[[ -f "${ASSETS[0]}" ]] || { echo "artifact not found: ${ASSETS[0]}" >&2; exit 1; }
# In-place-update artifacts (tauri-plugin-updater downloads these; release.sh
# stages them next to the dmg).
UPDATER="$ROOT/releases/term.hut_${VERSION}_aarch64.app.tar.gz"
[[ -f "$UPDATER" && -f "$UPDATER.sig" ]] || { echo "updater artifact not found: $UPDATER(.sig)" >&2; exit 1; }
ASSETS+=("$UPDATER" "$UPDATER.sig")
# hut-server: the three .gz assets release.sh cross-built and staged, and the
# manifest it committed. Installers on remote hosts download the .gz files
# from here by name (hut_proto::install::download_url); the app checks them
# against its embedded copy of the manifest, which is uploaded alongside for
# reference. The channel is the one the manifest was built for.
#
# The copy that matters is the one committed at the tag: the linux debs are
# built from the tag and embed it. A release commit that left the manifest out
# would tag the previous release's hashes while the working tree still matched
# the assets, so the working-tree file must be the tag's, byte for byte.
SERVER_MANIFEST="$ROOT/src-tauri/hut-server-manifest.json"
git -C "$ROOT" rev-parse -q --verify "refs/tags/$TAG" >/dev/null \
  || { echo "tag $TAG not found locally — commit and tag the release first" >&2; exit 1; }
git -C "$ROOT" show "$TAG:src-tauri/hut-server-manifest.json" | cmp -s - "$SERVER_MANIFEST" \
  || { echo "src-tauri/hut-server-manifest.json differs from the one committed at $TAG — the release commit must include it" >&2; exit 1; }
[[ "$(jq -r .version "$SERVER_MANIFEST")" == "$VERSION" ]] \
  || { echo "hut-server-manifest.json is not for $VERSION — rerun release.sh" >&2; exit 1; }
SERVER_CHANNEL="$(jq -r .channel "$SERVER_MANIFEST")"
SERVER_ASSETS=()
for t in x86_64-unknown-linux-musl aarch64-unknown-linux-musl aarch64-apple-darwin; do
  GZ="$ROOT/releases/hut-server-${SERVER_CHANNEL}-${VERSION}-$t.gz"
  [[ -f "$GZ" ]] || { echo "hut-server asset not found: $GZ" >&2; exit 1; }
  [[ "$(shasum -a 256 "$GZ" | cut -d' ' -f1)" == "$(jq -r --arg t "$t" '.assets[] | select(.target == $t) | .sha256' "$SERVER_MANIFEST")" ]] \
    || { echo "$GZ does not match hut-server-manifest.json — rerun release.sh" >&2; exit 1; }
  SERVER_ASSETS+=("$GZ")
done
ASSETS+=("${SERVER_ASSETS[@]}" "$SERVER_MANIFEST")
# Windows via WSL: the .cmd fetches the .ps1 and the .ps1 its .sh from
# releases/latest/download, so all three ride along on every release
# (scripts/wsl/).
ASSETS+=("$ROOT/scripts/wsl/termhut-wsl.cmd" "$ROOT/scripts/wsl/termhut-wsl.ps1" "$ROOT/scripts/wsl/termhut-wsl.sh")
# Linux: the one-liner installer, fetched from releases/latest/download too.
ASSETS+=("$ROOT/scripts/termhut-install.sh")
if [[ -z "${HUT_SKIP_LINUX:-}" ]]; then
  for pair in amd64:x86_64 arm64:aarch64; do
    for f in "term.hut_${VERSION}_${pair%%:*}.deb" "term.hut-${VERSION}-1.${pair##*:}.rpm"; do
      for g in "$ROOT/releases/$f" "$ROOT/releases/$f.sig"; do
        [[ -s "$g" ]] || { echo "linux artifact not found: $g — run scripts/build-linux.sh $VERSION" >&2; exit 1; }
        ASSETS+=("$g")
      done
    done
  done
fi

git -C "$ROOT" ls-remote --exit-code --tags origin "$TAG" >/dev/null \
  || { echo "tag $TAG not on origin — push before publishing" >&2; exit 1; }

# The app's updater endpoint (https://termhut.hutsonlabs.com/latest.json,
# served by the site's Worker from this repo's latest release) points here.
GH_REPO="HutsonLabs/termhut.hutsonlabs.com"
SITE="https://termhut.hutsonlabs.com"
DOWNLOADS="$SITE/releases/download/$TAG"
SPACES="${SPACES_URL:-https://spaces.hutson.cloud}"
SPACES_REPO="HutsonLabs/term.hut"

# --- dry run: what a publish would upload -----------------------------------
# The installer URLs are built as hut_proto::install::download_url builds
# them, so this is the list to check a published release against.
if [[ -n "$DRY_RUN" ]]; then
  echo "==> dry run: $TAG passes every check; a publish would upload to $GH_REPO and $SPACES/$SPACES_REPO:"
  for f in "${ASSETS[@]}"; do echo "    $(basename "$f")"; done
  echo "    latest.json (generated at publish time)"
  echo "==> hut-server installers download:"
  for gz in "${SERVER_ASSETS[@]}"; do echo "    $DOWNLOADS/$(basename "$gz")"; done
  exit 0
fi

# --- publish to the public mirror ------------------------------------------
GH_TOKEN="${GITHUB_TOKEN:-$(printf 'protocol=https\nhost=github.com\n' | git credential fill | sed -n 's/^password=//p')}"
GH_AUTH=(-H "Authorization: token $GH_TOKEN")
GH_API="https://api.github.com/repos/$GH_REPO"

LATEST="$ROOT/releases/latest.json"
jq -n \
  --arg version "$VERSION" \
  --arg pub_date "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --arg sig "$(cat "$UPDATER.sig")" \
  --arg url "$DOWNLOADS/$(basename "$UPDATER")" \
  '{version: $version, pub_date: $pub_date,
    platforms: {"darwin-aarch64": {signature: $sig, url: $url}}}' > "$LATEST"
# The packages' entries, from the .sigs staged next to them (a nightly's CI
# packages are found on the release, or added by CI when it signs them).
"$ROOT/scripts/latest-json-linux.sh" "$VERSION" "$LATEST" "$ROOT/releases"

# Get-or-create. On a nightly the CI deb job races us to the create from the
# linux side; both are get-then-create on the same tag, so whoever loses just
# finds the other's release.
GH_REL_ID="$(curl -s "${GH_AUTH[@]}" "$GH_API/releases/tags/$TAG" | jq -r '.id // empty')"
if [[ -z "$GH_REL_ID" ]]; then
  # The stub repo has no matching commit history; GitHub cuts the tag at the
  # default-branch head, which is fine — only the assets matter.
  GH_REL_ID="$(curl -sf "${GH_AUTH[@]}" -H 'Content-Type: application/json' \
    -d "{\"tag_name\":\"$TAG\",\"name\":\"$TAG\"}" "$GH_API/releases" | jq -r .id)"
  echo "==> created release $TAG (id $GH_REL_ID)"
else
  echo "==> release $TAG exists (id $GH_REL_ID)"
fi

# Name all three artifacts in the release body. The dmg and the deb are assets
# right here, but the container image lives on ghcr — without a line pointing at
# it, the release reads as if linux users only get a deb. Written on every run
# (idempotent), so a re-publish repairs a body that was created empty by
# whichever side won the race above.
# A plain quoted string, not a heredoc: /bin/bash on macOS is 3.2, whose
# command-substitution parser mis-reads a heredoc inside $( ) and chokes on the
# first apostrophe.
GH_BODY="### Downloads

- **macOS** (Apple silicon) — \`term.hut_${VERSION}_aarch64.dmg\`
- **Linux, any of the below** — \`curl -fsSL $SITE/releases/latest/download/termhut-install.sh | sh\`
- **Linux deb** (Debian 12+ / Ubuntu 22.04+) — \`term.hut_${VERSION}_amd64.deb\`, \`term.hut_${VERSION}_arm64.deb\`
- **Linux rpm** (Fedora, openSUSE Tumbleweed) — \`term.hut-${VERSION}-1.x86_64.rpm\`, \`term.hut-${VERSION}-1.aarch64.rpm\`
  (\`sudo dnf install ./term.hut-${VERSION}-1.x86_64.rpm\`)
- **Arch / Omarchy** (x86_64) — \`term-hut-bin-${VERSION}-1-x86_64.pkg.tar.zst\` (\`sudo pacman -U\` it, or use the installer above)
- **Linux Flatpak** (any distro) — \`term.hut_${VERSION}_x86_64.flatpak\`, \`term.hut_${VERSION}_aarch64.flatpak\`
  (\`flatpak install --user ./term.hut_${VERSION}_x86_64.flatpak\`)
- **Windows** (via WSL 2) — download and run \`termhut-wsl.cmd\`, or in PowerShell:
  \`& ([scriptblock]::Create((irm $SITE/releases/latest/download/termhut-wsl.ps1)))\`
- **Container** (web mode) — \`docker pull ghcr.io/hutsonlabs/term.hut:${VERSION}\`

The in-place updater fetches \`latest.json\`, the signed \`.app.tar.gz\` and the debs' and rpms'
\`.sig\` files from this release; none of those is meant to be downloaded by hand.

Licensed under the [PolyForm Noncommercial License 1.0.0](https://github.com/HutsonLabs/term.hut/blob/main/LICENSE) —
free for personal, research, educational, and nonprofit use; commercial use needs a license from Hutson Labs."
curl -sf "${GH_AUTH[@]}" -X PATCH -H 'Content-Type: application/json' \
  -d "$(jq -n --arg body "$GH_BODY" '{body: $body}')" \
  "$GH_API/releases/$GH_REL_ID" >/dev/null \
  && echo "==> release notes written"

GH_ASSETS="$(curl -s "${GH_AUTH[@]}" "$GH_API/releases/$GH_REL_ID/assets")"
for f in "${ASSETS[@]}" "$LATEST"; do
  NAME="$(basename "$f")"
  EXISTING_ID="$(jq -r --arg n "$NAME" '.[] | select(.name == $n) | .id' <<<"$GH_ASSETS")"
  if [[ -n "$EXISTING_ID" ]]; then
    # latest.json changes on re-runs (pub_date); replace rather than skip.
    if [[ "$NAME" == "latest.json" ]]; then
      curl -sf "${GH_AUTH[@]}" -X DELETE "$GH_API/releases/assets/$EXISTING_ID"
    else
      echo "==> asset $NAME already uploaded — nothing to do"
      continue
    fi
  fi
  curl -sf "${GH_AUTH[@]}" -H 'Content-Type: application/octet-stream' \
    --data-binary "@$f" \
    "https://uploads.github.com/repos/$GH_REPO/releases/$GH_REL_ID/assets?name=$NAME" \
    | jq -r '"==> github: uploaded \(.name) (\(.size) bytes)"'
done
echo "==> https://github.com/$GH_REPO/releases/tag/$TAG"

# --- Spaces: the release of record ------------------------------------------
# Next to the source, with the same assets and notes. Nothing serves from it;
# a lost GitHub mirror is rebuilt from here. Same get-or-create and skip/replace
# rules as above.
if [[ -n "${SPACES_TOKEN:-}" ]]; then
  SP_AUTH=(-H "Authorization: token $SPACES_TOKEN")
  SP_API="$SPACES/api/v1/repos/$SPACES_REPO"
  SP_REL_ID="$(curl -s "${SP_AUTH[@]}" "$SP_API/releases/tags/$TAG" | jq -r '.id // empty')"
  if [[ -z "$SP_REL_ID" ]]; then
    SP_REL_ID="$(curl -sf "${SP_AUTH[@]}" -H 'Content-Type: application/json' \
      -d "$(jq -n --arg t "$TAG" --arg b "$GH_BODY" '{tag_name: $t, name: $t, body: $b}')" \
      "$SP_API/releases" | jq -r .id)"
    echo "==> spaces: created release $TAG (id $SP_REL_ID)"
  else
    curl -sf "${SP_AUTH[@]}" -X PATCH -H 'Content-Type: application/json' \
      -d "$(jq -n --arg b "$GH_BODY" '{body: $b}')" "$SP_API/releases/$SP_REL_ID" >/dev/null
    echo "==> spaces: release $TAG exists (id $SP_REL_ID)"
  fi
  SP_ASSETS="$(curl -s "${SP_AUTH[@]}" "$SP_API/releases/$SP_REL_ID/assets")"
  for f in "${ASSETS[@]}" "$LATEST"; do
    NAME="$(basename "$f")"
    EXISTING_ID="$(jq -r --arg n "$NAME" '.[]? | select(.name == $n) | .id' <<<"$SP_ASSETS")"
    if [[ -n "$EXISTING_ID" ]]; then
      if [[ "$NAME" != "latest.json" ]]; then
        echo "==> spaces: $NAME already uploaded"
        continue
      fi
      curl -sf "${SP_AUTH[@]}" -X DELETE "$SP_API/releases/$SP_REL_ID/assets/$EXISTING_ID" >/dev/null
    fi
    curl -sf "${SP_AUTH[@]}" -H 'Content-Type: application/octet-stream' \
      --data-binary "@$f" "$SP_API/releases/$SP_REL_ID/assets?name=$NAME" \
      | jq -r '"==> spaces: uploaded \(.name) (\(.size) bytes)"'
  done
  echo "==> $SPACES/$SPACES_REPO/releases/tag/$TAG"
else
  echo "warning: SPACES_TOKEN not set — skipping the Spaces release" >&2
fi
echo "==> $SITE/download (the Worker caches the latest release for up to 5 minutes)"
