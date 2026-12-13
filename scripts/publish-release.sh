#!/usr/bin/env bash
# Publish the staged artifacts (macOS dmg, hut-server assets, linux deb) as
# release assets on the release mirror, HutsonLabs/termhut.hutsonlabs.com, and
# on Spaces (spaces.hutson.cloud/HutsonLabs/term.hut), the release of record.
# Run after the release commit is tagged and pushed (see scripts/release.sh):
# the release attaches to tag v<version>, which must already exist on origin.
# On the mirror the script makes the tag itself (at the mirror's default-branch
# head; it shares no history with the source) before the release, and
# publishes the release only once every asset is up — never leaving a draft.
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
#   SPACES_TOKEN  write access to HutsonLabs/term.hut releases on Spaces
#                 (the release workflow passes its job token); falls back to
#                 ~/code/.spaces-tok (on both the M5 Max and the M4 mini);
#                 without either the Spaces half is skipped, with a warning.
#                 Also tags the site repo HutsonLabs/com.hutsonlabs.termhut,
#                 which push-mirrors to GitHub (see "The tag first" below);
#                 a token that can't write it falls back, loudly, to
#                 tagging GitHub directly
#
# Usage: scripts/publish-release.sh [--dry-run] <version>   e.g. scripts/publish-release.sh 26.7.4
#
# --dry-run runs every local check a publish runs (staged artifacts, the
# manifest committed at the tag, each hut-server .gz against its hash, the tag
# on origin, checked over git), then prints each asset it would upload and the
# URL each hut-server installer downloads from, and stops: it reads no
# credential, writes no latest.json, makes no API call and uploads
# nothing. It may appear before or after the version.
#
# Outside CI ($GITHUB_ACTIONS / $CI unset) a publish ends by updating the
# Homebrew cask (scripts/ci/brew-cask.sh); in CI the workflows' brew job does.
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
# The dmg and the linux debs and rpms (both arches, with their updater .sigs)
# must be staged: release.sh builds them all, and the release workflow's publish job
# downloads them from the Spaces release its mac and linux jobs filled.
# HUT_SKIP_LINUX=1 (the release workflow's mac job, before the linux jobs run)
# publishes without them. The mac files carry no arch: Apple silicon is the
# only macOS build.
ASSETS=("$ROOT/releases/term.hut_${VERSION}.dmg")
[[ -f "${ASSETS[0]}" ]] || { echo "artifact not found: ${ASSETS[0]}" >&2; exit 1; }
# In-place-update artifacts (tauri-plugin-updater downloads these; release.sh
# stages them next to the dmg).
UPDATER="$ROOT/releases/term.hut_${VERSION}.app.tar.gz"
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
  # The Arch packages (scripts/build-arch.sh, amd64 hosts only): a CI release
  # always has them; a hand-cut release from the mini has none unless they
  # were built on 10.0.0.2 and copied into releases/.
  for a in x86_64 aarch64; do
    g="$ROOT/releases/term-hut-bin-$VERSION-1-$a.pkg.tar.zst"
    if [[ -s "$g" ]]; then
      # An Arch install updates itself from it, so it ships signed.
      [[ -s "$g.sig" ]] || { echo "$(basename "$g").sig not staged — scripts/build-arch.sh signs it" >&2; exit 1; }
      ASSETS+=("$g" "$g.sig")
    else echo "warning: $(basename "$g") not staged — Arch installs of $VERSION fail (scripts/build-arch.sh $VERSION)" >&2; fi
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
# The packages' entries, from the .sigs staged next to them (or, for a
# HUT_SKIP_LINUX publish, any already on the release).
"$ROOT/scripts/latest-json-linux.sh" "$VERSION" "$LATEST" "$ROOT/releases"

# The tag first, made explicitly. Left to the release create, a tag GitHub
# can't cut (a token without Contents: write) silently becomes an untagged
# draft, which the Worker never serves: 26.12.7 and 26.12.8 shipped that way.
# The mirror has no matching commit history with the source, so the tag goes
# on the mirror's default-branch head — only the assets matter.
#
# The GitHub repo is itself a Forgejo push mirror of the site repo on Spaces
# (HutsonLabs/com.hutsonlabs.termhut), synced on every commit there and every
# 8h. A push mirror runs `git push --mirror`, which deletes every GitHub ref
# Spaces doesn't have: a tag made only on GitHub lasts until the next sync,
# then its release falls back to an untagged draft, releases/latest 404s and
# the Worker serves "No release yet" for /latest.json — the updater breaks
# (v26.12.7–v26.12.11 were pruned that way). So the tag is made on the Spaces
# site repo, at its main head (the same commit as GitHub's, GitHub being the
# mirror), and the mirror is synced to carry it over. Making it on GitHub
# directly is only the fallback, for a token that can't write the site repo
# (in CI, SPACES_TOKEN is the job token, scoped to term.hut).
SITE_SPACES_REPO="HutsonLabs/com.hutsonlabs.termhut"
SITE_SPACES_API="$SPACES/api/v1/repos/$SITE_SPACES_REPO"
SP_TOKEN="${SPACES_TOKEN:-}"
if [[ -z "$SP_TOKEN" && -r "$HOME/code/.spaces-tok" ]]; then
  SP_TOKEN="$(tr -d '[:space:]' < "$HOME/code/.spaces-tok")"
fi
GH_HAS_TAG=""
curl -sf "${GH_AUTH[@]}" "$GH_API/git/ref/tags/$TAG" >/dev/null && GH_HAS_TAG=1
SP_HAS_TAG=""
if [[ -z "$SP_TOKEN" ]]; then
  echo "warning: no SPACES_TOKEN and no ~/code/.spaces-tok — can't tag $SITE_SPACES_REPO on Spaces" >&2
else
  SP_AUTH=(-H "Authorization: token $SP_TOKEN")
  if curl -sf "${SP_AUTH[@]}" "$SITE_SPACES_API/tags/$TAG" >/dev/null; then
    SP_HAS_TAG=1
    echo "==> tag $TAG exists on $SPACES/$SITE_SPACES_REPO"
  else
    SP_HEAD="$(curl -sf "${SP_AUTH[@]}" "$SITE_SPACES_API/branches/main" | jq -r '.commit.id // empty' || true)"
    if [[ -z "$SP_HEAD" ]]; then
      echo "warning: can't read $SITE_SPACES_REPO's main head on Spaces (SPACES_TOKEN without access?)" >&2
    else
      # No -f: on failure the response body says why.
      SP_RESP="$(curl -s -w '\n%{http_code}' "${SP_AUTH[@]}" -H 'Content-Type: application/json' \
        -d "$(jq -n --arg t "$TAG" --arg sha "$SP_HEAD" '{tag_name: $t, target: $sha}')" \
        "$SITE_SPACES_API/tags" || true)"
      SP_CODE="$(tail -n 1 <<<"$SP_RESP")"
      if [[ "$SP_CODE" == 201 ]]; then
        SP_HAS_TAG=1
        echo "==> created tag $TAG on $SPACES/$SITE_SPACES_REPO at main ($SP_HEAD)"
      elif curl -sf "${SP_AUTH[@]}" "$SITE_SPACES_API/tags/$TAG" >/dev/null; then
        # Already there (409), e.g. made by a concurrent run: as good as made.
        SP_HAS_TAG=1
        echo "==> tag $TAG exists on $SPACES/$SITE_SPACES_REPO"
      else
        echo "warning: creating tag $TAG on $SITE_SPACES_REPO failed (HTTP $SP_CODE):" >&2
        sed '$d' <<<"$SP_RESP" >&2
      fi
    fi
  fi
  # Carry the tag over now rather than at the next 8-hourly sync, and wait
  # for it to land on GitHub.
  if [[ -n "$SP_HAS_TAG" && -z "$GH_HAS_TAG" ]]; then
    SP_RESP="$(curl -s -w '\n%{http_code}' "${SP_AUTH[@]}" -X POST "$SITE_SPACES_API/push_mirrors-sync" || true)"
    SP_CODE="$(tail -n 1 <<<"$SP_RESP")"
    if [[ "$SP_CODE" != 200 && "$SP_CODE" != 204 ]]; then
      echo "warning: syncing $SITE_SPACES_REPO's push mirror failed (HTTP $SP_CODE):" >&2
      sed '$d' <<<"$SP_RESP" >&2
    fi
    echo "==> waiting up to 60s for the mirror to carry $TAG to $GH_REPO"
    for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
      sleep 5
      if curl -sf "${GH_AUTH[@]}" "$GH_API/git/ref/tags/$TAG" >/dev/null; then
        GH_HAS_TAG=1
        echo "==> tag $TAG arrived on $GH_REPO via the mirror"
        break
      fi
    done
  fi
fi

if [[ -n "$GH_HAS_TAG" ]]; then
  echo "==> tag $TAG exists on $GH_REPO"
else
  if [[ -n "$SP_HAS_TAG" ]]; then
    echo "warning: the mirror hasn't carried $TAG to $GH_REPO yet — tagging GitHub directly" >&2
    echo "         (it's on $SITE_SPACES_REPO, so the next mirror sync keeps it)" >&2
  else
    echo "" >&2
    echo "!!! WARNING: $TAG is NOT on the Spaces site repo $SITE_SPACES_REPO." >&2
    echo "!!! Tagging $GH_REPO directly, but it is a push mirror of that repo: the next" >&2
    echo "!!! mirror sync (on any commit there, or within 8h) DELETES this tag, the release" >&2
    echo "!!! drops to an untagged draft and /latest.json breaks the updater. Fix it now:" >&2
    echo "!!!   POST $SITE_SPACES_API/tags {\"tag_name\":\"$TAG\",\"target\":<main sha>}" >&2
    echo "!!!   with a token that can write $SITE_SPACES_REPO, then re-run this publish." >&2
    echo "" >&2
  fi
  GH_BRANCH="$(curl -sf "${GH_AUTH[@]}" "$GH_API" | jq -r '.default_branch // empty')"
  [[ -n "$GH_BRANCH" ]] || { echo "can't read $GH_REPO (bad GITHUB_TOKEN?)" >&2; exit 1; }
  GH_HEAD="$(curl -sf "${GH_AUTH[@]}" "$GH_API/git/ref/heads/$GH_BRANCH" | jq -r '.object.sha // empty')"
  [[ -n "$GH_HEAD" ]] || { echo "can't read $GH_REPO's $GH_BRANCH head" >&2; exit 1; }
  # No -f: on failure the response body says why.
  GH_RESP="$(curl -s -w '\n%{http_code}' "${GH_AUTH[@]}" -H 'Content-Type: application/json' \
    -d "$(jq -n --arg ref "refs/tags/$TAG" --arg sha "$GH_HEAD" '{ref: $ref, sha: $sha}')" \
    "$GH_API/git/refs")"
  GH_CODE="$(tail -n 1 <<<"$GH_RESP")"
  if [[ "$GH_CODE" != 201 ]]; then
    echo "creating tag $TAG on $GH_REPO failed (HTTP $GH_CODE):" >&2
    sed '$d' <<<"$GH_RESP" >&2
    echo "hint: GITHUB_TOKEN (CI: secrets.RELEASES_TOKEN) needs Contents: read & write on $GH_REPO" >&2
    exit 1
  fi
  echo "==> created tag $TAG on $GH_REPO at $GH_BRANCH ($GH_HEAD)"
fi

# Get-or-create, so a re-run (or the release workflow's publish job) reuses it.
# Looked up in the release list, not /releases/tags/$TAG: that skips drafts,
# so a release left as a draft would get a duplicate on every re-run.
GH_REL_ID="$(curl -sf "${GH_AUTH[@]}" "$GH_API/releases?per_page=100" \
  | jq -r --arg t "$TAG" '[.[] | select(.tag_name == $t)] | sort_by(.created_at) | last | .id // empty')"
if [[ -z "$GH_REL_ID" ]]; then
  GH_REL_ID="$(curl -sf "${GH_AUTH[@]}" -H 'Content-Type: application/json' \
    -d "$(jq -n --arg t "$TAG" '{tag_name: $t, name: $t, draft: false}')" \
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
GH_BODY="### Downloads

- **macOS** (Apple silicon) — \`term.hut_${VERSION}.dmg\`
- **Linux, any of the below** — \`curl -fsSL $SITE/releases/latest/download/termhut-install.sh | sh\`
- **Linux deb** (Debian 12+ / Ubuntu 22.04+) — \`term.hut_${VERSION}_amd64.deb\`, \`term.hut_${VERSION}_arm64.deb\`
- **Linux rpm** (Fedora, openSUSE Tumbleweed) — \`term.hut-${VERSION}-1.x86_64.rpm\`, \`term.hut-${VERSION}-1.aarch64.rpm\`
  (\`sudo dnf install ./term.hut-${VERSION}-1.x86_64.rpm\`)
- **Arch, Omarchy** — \`term-hut-bin-${VERSION}-1-x86_64.pkg.tar.zst\`, \`term-hut-bin-${VERSION}-1-aarch64.pkg.tar.zst\`
  (\`sudo pacman -U ./term-hut-bin-${VERSION}-1-x86_64.pkg.tar.zst\`)
- **Windows** (via WSL 2) — download and run \`termhut-wsl.cmd\`, or in PowerShell:
  \`& ([scriptblock]::Create((irm $SITE/releases/latest/download/termhut-wsl.ps1)))\`

The in-place updater fetches \`latest.json\`, the signed \`.app.tar.gz\` and the debs' and rpms'
\`.sig\` files from this release; none of those is meant to be downloaded by hand.

Licensed under the [PolyForm Noncommercial License 1.0.0](https://spaces.hutson.cloud/HutsonLabs/term.hut/src/branch/main/LICENSE) —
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

# Publish last, once latest.json is up: the Worker serves the latest published
# release, so a draft (or a release on the wrong tag) is invisible to the
# updater. Re-asserting the tag repairs a draft an earlier run left untagged.
GH_REL="$(curl -s "${GH_AUTH[@]}" -X PATCH -H 'Content-Type: application/json' \
  -d "$(jq -n --arg t "$TAG" '{tag_name: $t, draft: false, make_latest: "true"}')" \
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
# a lost GitHub mirror is rebuilt from here.
if [[ -n "${SPACES_TOKEN:-}" || -r "$HOME/code/.spaces-tok" ]]; then
  BODY_FILE="$(mktemp)"
  printf '%s\n' "$GH_BODY" > "$BODY_FILE"
  "$ROOT/scripts/spaces-release.sh" upload --body-file "$BODY_FILE" "$TAG" "${ASSETS[@]}" "$LATEST"
  rm -f "$BODY_FILE"
else
  echo "warning: SPACES_TOKEN not set and no ~/code/.spaces-tok — skipping the Spaces release" >&2
fi
echo "==> $SITE/download (the Worker caches the latest release for up to 5 minutes)"

# --- the Homebrew cask hl-termhut --------------------------------------------
# In CI the workflows' brew job runs scripts/ci/brew-cask.sh after this one;
# a hand-cut publish runs it here. It waits for the download above to serve
# $VERSION, so it can take several minutes. The release is live either way:
# a failure here leaves only the cask behind, and rerunning the script
# catches it up.
if [[ -z "${GITHUB_ACTIONS:-}${CI:-}" ]]; then
  echo "==> updating the Homebrew cask hl-termhut (scripts/ci/brew-cask.sh $VERSION)"
  "$ROOT/scripts/ci/brew-cask.sh" "$VERSION" || {
    status=$?
    echo "$TAG is published, but the Homebrew cask hl-termhut was not updated — rerun scripts/ci/brew-cask.sh $VERSION" >&2
    exit "$status"
  }
fi
