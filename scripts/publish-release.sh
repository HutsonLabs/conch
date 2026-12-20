#!/usr/bin/env bash
# Publish the staged artifacts (macOS dmg, conch-server assets, linux deb) as
# release assets on the GitHub release repo, HutsonLabs/conch, and on Spaces
# (repos.hutson.cloud/HutsonLabs/conch), the release of record. Both were
# HutsonLabs/term.hut before the rename; the hosts redirect the old name, but
# the API calls here don't follow redirects, so they name the new one.
# Run after the release commit is tagged and pushed (see scripts/release.sh):
# the release attaches to tag v<version>, which must already exist on origin.
# On GitHub the script makes the tag itself (at the release repo's
# default-branch head; it shares no history with the source) before the
# release, which it creates published but not latest; latest.json goes up
# only after every asset it names is uploaded and answers at its download URL
# (scripts/latest-json-check.sh), and only then is the release made latest —
# never leaving a draft. HUT_NO_LATEST=1 (the release workflow's mac job,
# before the linux packages exist) uploads the assets only: no latest.json,
# and the release is not made latest.
#
# Everything users fetch — the updater tarball, the dmg, the deb, and the
# conch-server binaries remote hosts download — lives on the releases repo, not
# the source repo: the updater endpoint and every published download URL point
# there, and installed clients keep fetching from it. The minisign signature
# inside latest.json is what clients trust (and the embedded manifest's hashes,
# for conch-server); GitHub is just dumb hosting.
#
# The release repo is private and releases-only (a single README commit on
# main; nothing mirrors into it), so GitHub 404s its assets for the public.
# Every URL clients use is on https://hutsonlabs.com/conch instead, whose
# Worker (in the com.hutsonlabs repo) reads this repo's releases and redirects
# each download to GitHub's signed asset URL; its paths mirror
# github.com/<repo>/releases/... . That is the product's only web address.
#
# Auth:
#   GITHUB_TOKEN  Contents: read & write on HutsonLabs/conch; falls back to
#                 the github.com entry in the macOS git credential store
#                 (populated by `gh auth setup-git`)
#   SPACES_TOKEN  write access to HutsonLabs/conch releases on Spaces
#                 (the release workflow passes its job token); falls back to
#                 ~/code/.spaces-tok (on both the M5 Max and the M4 mini);
#                 without either the Spaces half is skipped, with a warning.
#
# Usage: scripts/publish-release.sh [--dry-run] <version>   e.g. scripts/publish-release.sh 26.7.4
#
# --dry-run runs every local check a publish runs (staged artifacts, the
# manifest committed at the tag, each conch-server .gz against its hash, the tag
# on origin, checked over git), then prints each asset it would upload and the
# URL each conch-server installer downloads from, and stops: it reads no
# credential, writes no latest.json, makes no API call and uploads
# nothing. It may appear before or after the version.
#
# Outside CI ($GITHUB_ACTIONS / $CI unset) a publish ends by updating the
# Homebrew cask (scripts/ci/brew-cask.sh); in CI the workflows' brew job does.
#
# MARKETING (e.g. 27.1; release.yml's release job asks it once,
# scripts/ci/marketing.sh) is the marketing version TestFlight and the website
# show for this release. Set, latest.json gets "marketing": "27.1" beside
# "version" (the release ID, which the updater compares) and the releases are
# titled "Conch 27.1 (build <ID>)"; unset, both are as before (no field, the
# title v<ID>). The tag and every asset name keep the ID.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
source "$ROOT/scripts/lib/runner-only.sh"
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
MARKETING="${MARKETING:-}"
[[ -z "$MARKETING" || "$MARKETING" =~ ^[0-9]+(\.[0-9]+){0,2}$ ]] \
  || { echo "MARKETING '$MARKETING' must be 1-3 period-separated integers" >&2; exit 1; }
if [[ -n "$MARKETING" ]]; then TITLE="Conch $MARKETING (build $VERSION)"; else TITLE="$TAG"; fi
# The dmg and the linux debs and rpms (both arches, with their updater .sigs)
# must be staged: release.sh builds them all, and the release workflow's publish job
# downloads them from the Spaces release its mac and linux jobs filled.
# HUT_SKIP_LINUX=1 (the release workflow's mac job, before the linux jobs run)
# publishes without them. The mac files carry no arch: Apple silicon is the
# only macOS build.
#
# Every asset is named for Conch: Conch_<v>.dmg, Conch_<v>.app.tar.gz (+ .sig),
# conch_<v>_<arch>.deb, conch-<v>-1.<arch>.rpm, conch-bin-<v>-1-<arch>.pkg.tar.zst,
# conch-install.sh, conch-wsl.{cmd,ps1,sh}. Releases before the rename used
# term.hut_*, term.hut-*, term-hut-bin-*, termhut-install.sh and
# termhut-wsl.*; those stay on their releases, and the install scripts are
# published again on every release under their old names too (below).
ASSETS=("$ROOT/releases/Conch_${VERSION}.dmg")
[[ -f "${ASSETS[0]}" ]] || { echo "artifact not found: ${ASSETS[0]}" >&2; exit 1; }
# In-place-update artifacts (tauri-plugin-updater downloads these; release.sh
# stages them next to the dmg).
UPDATER="$ROOT/releases/Conch_${VERSION}.app.tar.gz"
[[ -f "$UPDATER" && -f "$UPDATER.sig" ]] || { echo "updater artifact not found: $UPDATER(.sig)" >&2; exit 1; }
ASSETS+=("$UPDATER" "$UPDATER.sig")
# conch-server: the three .gz assets release.sh cross-built and staged, and
# the manifest it committed. Installers on remote hosts download the .gz files
# from here by the name the manifest gives them (hut_proto::install::asset_url;
# releases through 26.12.15 named them hut-server-*, and those stay published
# under that name forever); the app checks them
# against its embedded copy of the manifest, which is uploaded alongside for
# reference. The channel is the one the manifest was built for.
#
# The copy that matters is the one committed at the tag: the linux debs are
# built from the tag and embed it. A release commit that left the manifest out
# would tag the previous release's hashes while the working tree still matched
# the assets, so the working-tree file must be the tag's, byte for byte.
SERVER_MANIFEST="$ROOT/src-tauri/conch-server-manifest.json"
git -C "$ROOT" rev-parse -q --verify "refs/tags/$TAG" >/dev/null \
  || { echo "tag $TAG not found locally — commit and tag the release first" >&2; exit 1; }
git -C "$ROOT" show "$TAG:src-tauri/conch-server-manifest.json" | cmp -s - "$SERVER_MANIFEST" \
  || { echo "src-tauri/conch-server-manifest.json differs from the one committed at $TAG — the release commit must include it" >&2; exit 1; }
[[ "$(jq -r .version "$SERVER_MANIFEST")" == "$VERSION" ]] \
  || { echo "conch-server-manifest.json is not for $VERSION — rerun release.sh" >&2; exit 1; }
SERVER_CHANNEL="$(jq -r .channel "$SERVER_MANIFEST")"
SERVER_ASSETS=()
for t in x86_64-unknown-linux-musl aarch64-unknown-linux-musl aarch64-apple-darwin; do
  GZ="$ROOT/releases/conch-server-${SERVER_CHANNEL}-${VERSION}-$t.gz"
  [[ "$(jq -r --arg t "$t" '.assets[] | select(.target == $t) | .name' "$SERVER_MANIFEST")" == "$(basename "$GZ")" ]] \
    || { echo "conch-server-manifest.json does not name $(basename "$GZ") for $t — rerun release.sh" >&2; exit 1; }
  [[ -f "$GZ" ]] || { echo "conch-server asset not found: $GZ" >&2; exit 1; }
  [[ "$(shasum -a 256 "$GZ" | cut -d' ' -f1)" == "$(jq -r --arg t "$t" '.assets[] | select(.target == $t) | .sha256' "$SERVER_MANIFEST")" ]] \
    || { echo "$GZ does not match conch-server-manifest.json — rerun release.sh" >&2; exit 1; }
  SERVER_ASSETS+=("$GZ")
done
ASSETS+=("${SERVER_ASSETS[@]}" "$SERVER_MANIFEST")
# Windows via WSL: the .cmd fetches the .ps1 and the .ps1 its .sh from
# releases/latest/download, so all three ride along on every release
# (scripts/wsl/).
ASSETS+=("$ROOT/scripts/wsl/conch-wsl.cmd" "$ROOT/scripts/wsl/conch-wsl.ps1" "$ROOT/scripts/wsl/conch-wsl.sh")
# Linux: the one-liner installer, fetched from releases/latest/download too.
ASSETS+=("$ROOT/scripts/conch-install.sh")
# The same four scripts under their names before the rename, on every
# release, forever: the one-liners already out there fetch
# releases/latest/download/termhut-install.sh and termhut-wsl.{cmd,ps1}
# (and an older termhut-wsl.ps1 its termhut-wsl.sh). Each is the current
# script byte for byte, which works under either name: it fetches only the
# conch-* names, and reads TERMHUT_VERSION / TERMHUT_WEB_ARGS as well as
# their CONCH_* names. Copied into a scratch dir so they upload under the
# old names.
LEGACY_DIR="$(mktemp -d "${TMPDIR:-/tmp}/conch-legacy.XXXXXX")"
trap 'rm -rf "$LEGACY_DIR"' EXIT
for pair in conch-install.sh:termhut-install.sh wsl/conch-wsl.cmd:termhut-wsl.cmd \
            wsl/conch-wsl.ps1:termhut-wsl.ps1 wsl/conch-wsl.sh:termhut-wsl.sh; do
  [[ -s "$ROOT/scripts/${pair%%:*}" ]] || { echo "scripts/${pair%%:*} not found" >&2; exit 1; }
  cp "$ROOT/scripts/${pair%%:*}" "$LEGACY_DIR/${pair##*:}"
  ASSETS+=("$LEGACY_DIR/${pair##*:}")
done
if [[ -z "${HUT_SKIP_LINUX:-}" ]]; then
  for pair in amd64:x86_64 arm64:aarch64; do
    for f in "conch_${VERSION}_${pair%%:*}.deb" "conch-${VERSION}-1.${pair##*:}.rpm"; do
      for g in "$ROOT/releases/$f" "$ROOT/releases/$f.sig"; do
        [[ -s "$g" ]] || { echo "linux artifact not found: $g — run scripts/build-linux.sh $VERSION" >&2; exit 1; }
        ASSETS+=("$g")
      done
    done
  done
  # The Arch packages (scripts/build-arch.sh, amd64 hosts only): a CI release
  # always has them; a hand-cut release from the mini has none unless they
  # were built on 10.0.0.2 and copied into releases/.
  for a in x86_64 aarch64; do
    g="$ROOT/releases/conch-bin-$VERSION-1-$a.pkg.tar.zst"
    if [[ -s "$g" ]]; then
      # An Arch install updates itself from it, so it ships signed.
      [[ -s "$g.sig" ]] || { echo "$(basename "$g").sig not staged — scripts/build-arch.sh signs it" >&2; exit 1; }
      ASSETS+=("$g" "$g.sig")
    else echo "warning: $(basename "$g") not staged — Arch installs of $VERSION fail (scripts/build-arch.sh $VERSION)" >&2; fi
  done
fi

git -C "$ROOT" ls-remote --exit-code --tags origin "$TAG" >/dev/null \
  || { echo "tag $TAG not on origin — push before publishing" >&2; exit 1; }

# The app's updater endpoint (https://hutsonlabs.com/conch/latest.json,
# served by the site's Worker from this repo's latest release) points here.
GH_REPO="HutsonLabs/conch"
SITE="https://hutsonlabs.com/conch"
DOWNLOADS="$SITE/releases/download/$TAG"
SPACES="${SPACES_URL:-https://repos.hutson.cloud}"
SPACES_REPO="HutsonLabs/conch"

# --- dry run: what a publish would upload -----------------------------------
# The installer URLs are built as hut_proto::install::download_url builds
# them, so this is the list to check a published release against.
if [[ -n "$DRY_RUN" ]]; then
  echo "==> dry run: $TAG passes every check; a publish would title it \"$TITLE\" and upload to $GH_REPO and $SPACES/$SPACES_REPO:"
  for f in "${ASSETS[@]}"; do echo "    $(basename "$f")"; done
  echo "    latest.json (generated at publish time)"
  echo "==> conch-server installers download:"
  for gz in "${SERVER_ASSETS[@]}"; do echo "    $DOWNLOADS/$(basename "$gz")"; done
  exit 0
fi

# --- publish to the GitHub release repo ----------------------------------------
GH_TOKEN="${GITHUB_TOKEN:-$(printf 'protocol=https\nhost=github.com\n' | git credential fill | sed -n 's/^password=//p')}"
GH_AUTH=(-H "Authorization: token $GH_TOKEN")
GH_API="https://api.github.com/repos/$GH_REPO"

LATEST="$ROOT/releases/latest.json"
# "marketing" only with MARKETING: the updater reads version, pub_date and
# platforms and ignores the rest; the site shows marketing (27.1) as the
# version and version (the ID) as the build.
jq -n \
  --arg version "$VERSION" \
  --arg marketing "$MARKETING" \
  --arg pub_date "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --arg sig "$(cat "$UPDATER.sig")" \
  --arg url "$DOWNLOADS/$(basename "$UPDATER")" \
  '{version: $version} + (if $marketing == "" then {} else {marketing: $marketing} end)
   + {pub_date: $pub_date, platforms: {"darwin-aarch64": {signature: $sig, url: $url}}}' > "$LATEST"
# The packages' entries, from the .sigs staged next to them (or, for a
# HUT_SKIP_LINUX publish, any already on the release).
"$ROOT/scripts/latest-json-linux.sh" "$VERSION" "$LATEST" "$ROOT/releases"

# The tag first, made explicitly. Left to the release create, a tag GitHub
# can't cut (a token without Contents: write) silently becomes an untagged
# draft, which the Worker never serves: 26.12.7 and 26.12.8 shipped that way.
# The release repo shares no history with the source, so the tag goes on its
# default-branch head — only the assets matter. Nothing mirrors into it, so
# a tag made here stays.
if curl -sf "${GH_AUTH[@]}" "$GH_API/git/ref/tags/$TAG" >/dev/null; then
  echo "==> tag $TAG exists on $GH_REPO"
else
  GH_BRANCH="$(curl -sf "${GH_AUTH[@]}" "$GH_API" | jq -r '.default_branch // empty')"
  [[ -n "$GH_BRANCH" ]] || { echo "can't read $GH_REPO (bad GITHUB_TOKEN?)" >&2; exit 1; }
  GH_HEAD="$(curl -sf "${GH_AUTH[@]}" "$GH_API/git/ref/heads/$GH_BRANCH" | jq -r '.object.sha // empty')"
  [[ -n "$GH_HEAD" ]] || { echo "can't read $GH_REPO's $GH_BRANCH head" >&2; exit 1; }
  # No -f: on failure the response body says why.
  GH_RESP="$(curl -s -w '\n%{http_code}' "${GH_AUTH[@]}" -H 'Content-Type: application/json' \
    -d "$(jq -n --arg ref "refs/tags/$TAG" --arg sha "$GH_HEAD" '{ref: $ref, sha: $sha}')" \
    "$GH_API/git/refs")"
  GH_CODE="$(tail -n 1 <<<"$GH_RESP")"
  if [[ "$GH_CODE" == 201 ]]; then
    echo "==> created tag $TAG on $GH_REPO at $GH_BRANCH ($GH_HEAD)"
  elif curl -sf "${GH_AUTH[@]}" "$GH_API/git/ref/tags/$TAG" >/dev/null; then
    # Already there (422), e.g. made by a concurrent run: as good as made.
    echo "==> tag $TAG exists on $GH_REPO"
  else
    echo "creating tag $TAG on $GH_REPO failed (HTTP $GH_CODE):" >&2
    sed '$d' <<<"$GH_RESP" >&2
    echo "hint: GITHUB_TOKEN (CI: secrets.RELEASES_TOKEN) needs Contents: read & write on $GH_REPO" >&2
    exit 1
  fi
fi

# Get-or-create, so a re-run (or the release workflow's publish job) reuses it.
# Created published but not latest (make_latest "false"): the Worker serves
# the latest release's latest.json and downloads, so a release made latest
# before its assets and latest.json are up 404s every update client (261220.1605.231's
# was latest from 16:12:03, its latest.json up at 16:12:25). The final PATCH
# below makes it latest, once latest.json is up.
# Looked up in the release list, not /releases/tags/$TAG: that skips drafts,
# so a release left as a draft would get a duplicate on every re-run.
GH_REL_ID="$(curl -sf "${GH_AUTH[@]}" "$GH_API/releases?per_page=100" \
  | jq -r --arg t "$TAG" '[.[] | select(.tag_name == $t)] | sort_by(.created_at) | last | .id // empty')"
if [[ -z "$GH_REL_ID" ]]; then
  GH_REL_ID="$(curl -sf "${GH_AUTH[@]}" -H 'Content-Type: application/json' \
    -d "$(jq -nc --arg t "$TAG" --arg n "$TITLE" '{tag_name: $t, name: $n, draft: false, make_latest: "false"}')" \
    "$GH_API/releases" | jq -r '.id // empty')"
  [[ -n "$GH_REL_ID" ]] || { echo "creating release $TAG on $GH_REPO failed" >&2; exit 1; }
  echo "==> created release $TAG (id $GH_REL_ID)"
else
  echo "==> release $TAG exists (id $GH_REL_ID)"
fi

# Name every download in the release body. Written on every run
# (idempotent), so a re-publish repairs a body that was created empty.
# A plain quoted string, not a heredoc: /bin/bash on macOS is 3.2, whose
# command-substitution parser mis-reads a heredoc inside $( ) and chokes on the
# first apostrophe.
GH_BODY="${MARKETING:+**Conch $MARKETING** (build $VERSION).

}### Downloads

- **macOS** (Apple silicon) — \`Conch_${VERSION}.dmg\`
- **Linux, any of the below** — \`curl -fsSL $SITE/releases/latest/download/conch-install.sh | sh\`
- **Linux deb** (Debian 12+ / Ubuntu 22.04+) — \`conch_${VERSION}_amd64.deb\`, \`conch_${VERSION}_arm64.deb\`
- **Linux rpm** (Fedora, openSUSE Tumbleweed) — \`conch-${VERSION}-1.x86_64.rpm\`, \`conch-${VERSION}-1.aarch64.rpm\`
  (\`sudo dnf install ./conch-${VERSION}-1.x86_64.rpm\`)
- **Arch, Omarchy** — \`conch-bin-${VERSION}-1-x86_64.pkg.tar.zst\`, \`conch-bin-${VERSION}-1-aarch64.pkg.tar.zst\`
  (\`sudo pacman -U ./conch-bin-${VERSION}-1-x86_64.pkg.tar.zst\`)
- **Windows** (via WSL 2) — download and run \`conch-wsl.cmd\`, or in PowerShell:
  \`& ([scriptblock]::Create((irm $SITE/releases/latest/download/conch-wsl.ps1)))\`

The packages replace term.hut's (term-hut, term-hut-bin) when installed over them.
The in-place updater fetches \`latest.json\`, the signed \`.app.tar.gz\` and the packages'
\`.sig\` files from this release; none of those is meant to be downloaded by hand, nor are
\`termhut-install.sh\` and \`termhut-wsl.*\`, the install scripts under their old names.

Licensed under the [PolyForm Noncommercial License 1.0.0](https://repos.hutson.cloud/HutsonLabs/conch/src/branch/main/LICENSE) —
free for personal, research, educational, and nonprofit use; commercial use needs a license from Hutson Labs."
curl -sf "${GH_AUTH[@]}" -X PATCH -H 'Content-Type: application/json' \
  -d "$(jq -n --arg body "$GH_BODY" --arg n "$TITLE" '{name: $n, body: $body}')" \
  "$GH_API/releases/$GH_REL_ID" >/dev/null \
  && echo "==> release \"$TITLE\": notes written"

GH_ASSETS="$(curl -s "${GH_AUTH[@]}" "$GH_API/releases/$GH_REL_ID/assets")"
# Uploads $1, replacing a same-named latest.json (its pub_date changes on
# every run) and skipping any other asset already there.
gh_upload() {
  local f="$1" NAME EXISTING_ID
  NAME="$(basename "$f")"
  EXISTING_ID="$(jq -r --arg n "$NAME" '.[] | select(.name == $n) | .id' <<<"$GH_ASSETS")"
  if [[ -n "$EXISTING_ID" ]]; then
    if [[ "$NAME" == "latest.json" ]]; then
      curl -sf "${GH_AUTH[@]}" -X DELETE "$GH_API/releases/assets/$EXISTING_ID"
    else
      echo "==> asset $NAME already uploaded — nothing to do"
      return 0
    fi
  fi
  curl -sf "${GH_AUTH[@]}" -H 'Content-Type: application/octet-stream' \
    --data-binary "@$f" \
    "https://uploads.github.com/repos/$GH_REPO/releases/$GH_REL_ID/assets?name=$NAME" \
    | jq -r '"==> github: uploaded \(.name) (\(.size) bytes)"'
}
# Every asset first; latest.json, which names some of them, only after all
# of them are up and every URL it names answers (scripts/latest-json-check.sh,
# with retries): an updater that reads it must find what it points at.
for f in "${ASSETS[@]}"; do gh_upload "$f"; done
if [[ -n "${HUT_NO_LATEST:-}" ]]; then
  # The release workflow's mac job: the dmg half only. The linux jobs add
  # the packages and its publish job writes latest.json naming every
  # platform and makes the release latest; until then the previous release
  # stays the one the Worker (and the updater) serves.
  echo "==> HUT_NO_LATEST: latest.json not uploaded and $TAG not made latest — the publish job does both"
else
  "$ROOT/scripts/latest-json-check.sh" "$LATEST"
  # pub_date is when it goes up, not when it was written.
  jq --arg d "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '.pub_date = $d' "$LATEST" > "$LATEST.tmp" && mv "$LATEST.tmp" "$LATEST"
  gh_upload "$LATEST"
fi

# Latest last, once latest.json is up: the Worker serves the latest published
# release, so a draft (or a release on the wrong tag) is invisible to the
# updater. Re-asserting the tag repairs a draft an earlier run left untagged.
# With HUT_NO_LATEST the release is left as it is (not made latest).
GH_REL="$(curl -s "${GH_AUTH[@]}" -X PATCH -H 'Content-Type: application/json' \
  -d "$(jq -nc --arg t "$TAG" --arg latest "${HUT_NO_LATEST:+keep}" \
        '{tag_name: $t, draft: false} + (if $latest == "" then {make_latest: "true"} else {} end)')" \
  "$GH_API/releases/$GH_REL_ID")"
GH_URL="$(jq -r 'if .draft == false then .html_url // empty else empty end' <<<"$GH_REL" 2>/dev/null || true)"
if [[ "$GH_URL" != */tag/"$TAG" ]]; then
  echo "publishing release $TAG (id $GH_REL_ID) on $GH_REPO failed — it is not live:" >&2
  printf '%s\n' "$GH_REL" >&2
  exit 1
fi
echo "==> published $GH_URL"

# --- Spaces: the release of record ------------------------------------------
# Next to the source, with the same assets and notes. Nothing serves from it;
# a lost GitHub release repo is rebuilt from here.
if [[ -n "${SPACES_TOKEN:-}" || -r "$HOME/code/.spaces-tok" ]]; then
  BODY_FILE="$(mktemp)"
  printf '%s\n' "$GH_BODY" > "$BODY_FILE"
  # latest.json last, as on GitHub; not at all with HUT_NO_LATEST.
  SPACES_FILES=("${ASSETS[@]}")
  [[ -n "${HUT_NO_LATEST:-}" ]] || SPACES_FILES+=("$LATEST")
  "$ROOT/scripts/spaces-release.sh" upload --body-file "$BODY_FILE" --name "$TITLE" "$TAG" "${SPACES_FILES[@]}"
  rm -f "$BODY_FILE"
else
  echo "warning: SPACES_TOKEN not set and no ~/code/.spaces-tok — skipping the Spaces release" >&2
fi
echo "==> $SITE/download (the Worker caches the latest release for up to 5 minutes)"

# --- the Homebrew cask hl-conch ----------------------------------------------
# In CI the workflows' brew job runs scripts/ci/brew-cask.sh after this one;
# a hand-cut publish runs it here. It waits for the download above to serve
# $VERSION, so it can take several minutes. The release is live either way:
# a failure here leaves only the cask behind, and rerunning the script
# catches it up.
if [[ -z "${GITHUB_ACTIONS:-}${CI:-}" ]]; then
  echo "==> updating the Homebrew cask hl-conch (scripts/ci/brew-cask.sh $VERSION)"
  "$ROOT/scripts/ci/brew-cask.sh" "$VERSION" || {
    status=$?
    echo "$TAG is published, but the Homebrew cask hl-conch was not updated — rerun scripts/ci/brew-cask.sh $VERSION" >&2
    exit "$status"
  }
fi
