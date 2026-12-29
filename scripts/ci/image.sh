#!/usr/bin/env bash
# CI (.workflows/image.yml): the release's container image, docker/Dockerfile
# (Conch's web mode in a container, installed from the release's own deb),
# for linux/amd64 and linux/arm64, each built natively on its own runner and
# pushed by digest, then joined into one multi-arch image tagged <ID> and
# latest in every registry:
#
#   <Repos host>/hutsonlabs/conch      this instance's registry, the package
#                                      `kit spaces release-check` waits on
#                                      (registry :latest == <ID>; it finds
#                                      the packages linked to this repo whose
#                                      name has the repo's, conch, in it)
#   <Repos host>/hutsonlabs/term.hut   the same image under its name before
#                                      the rename, for pulls that still say it
#   ghcr.io/hutsonlabs/conch           the public images (GHCR_IMAGES
#   ghcr.io/hutsonlabs/term.hut        overrides the list), when GHCR_TOKEN
#                                      is set; without it they are skipped
#                                      with a warning
#
#   scripts/ci/image.sh login          registry credentials into $DOCKER_CONFIG
#   scripts/ci/image.sh build ARCH     build linux/ARCH (amd64|arm64) and push
#                                      it by digest to every image; prints the
#                                      digest (digest= to $GITHUB_OUTPUT)
#   scripts/ci/image.sh merge DIGEST...  the multi-arch image from the per-arch
#                                      digests, tagged <ID> and latest in every
#                                      image, then checks each :latest is <ID>
#   scripts/ci/image.sh link           links the Repos packages to this repo,
#                                      which is how release-check finds them
#
# Env: VERSION (the release ID; its tag v<ID> must be released: the Dockerfile
# downloads conch_<ID>_<arch>.deb from hutsonlabs.com/conch);
# REGISTRY_TOKEN, a Repos token that can write packages (REGISTRY_USER, its
# login, default the run's actor); GHCR_TOKEN, a GitHub classic token with
# write:packages (GHCR_USER, default hutsonphd, as Tesser's).
#
# Credentials live in a per-job DOCKER_CONFIG ($RUNNER_TEMP/docker), never the
# runner's. No provenance or SBOM attestations: they would record the private
# source in the public images. org.opencontainers.image.version=<ID> is stamped
# on each image's config and on the multi-arch index.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
err() { echo "::error::$*" >&2; exit 1; }

: "${VERSION:?VERSION (the release ID) is not set}"
[[ "$VERSION" =~ ^[0-9]{6}\.[0-9]+\.[0-9]+$ ]] || err "VERSION '$VERSION' is not a release ID (YYMMDD.HHMM.N)"
SERVER="${GITHUB_SERVER_URL:-https://repos.hutson.cloud}"
HOST="${SERVER#*://}"; HOST="${HOST%/}"
REPO="${GITHUB_REPOSITORY:-HutsonLabs/conch}"
OWNER="${REPO%%/*}"
# The package release-check waits on first, then its name before the rename.
PACKAGES=(conch term.hut)
LOCAL_IMAGES=()
for p in "${PACKAGES[@]}"; do LOCAL_IMAGES+=("$HOST/$(tr '[:upper:]' '[:lower:]' <<<"$OWNER")/$p"); done
read -r -a GHCR <<<"${GHCR_IMAGES:-ghcr.io/hutsonlabs/conch ghcr.io/hutsonlabs/term.hut}"
export DOCKER_CONFIG="${DOCKER_CONFIG:-${RUNNER_TEMP:-${TMPDIR:-/tmp}}/docker}"

# The images this job pushes: the local ones always, ghcr's once logged in.
images() {
  printf '%s\n' "${LOCAL_IMAGES[@]}"
  if [[ -f "$DOCKER_CONFIG/config.json" ]] && jq -e '.auths["ghcr.io"]' "$DOCKER_CONFIG/config.json" >/dev/null; then
    printf '%s\n' "${GHCR[@]}"
  fi
}

TITLE="Conch"
DESCRIPTION="Conch (formerly term.hut) in web mode: a local, agent-aware terminal served to the browser"

case "${1:-}" in
  login)
    [[ -n "${REGISTRY_TOKEN:-}" ]] || err "the REGISTRY_TOKEN secret is not set: ${LOCAL_IMAGES[*]} can't be pushed"
    mkdir -p "$DOCKER_CONFIG"
    auth="$(printf '%s:%s' "${REGISTRY_USER:-${GITHUB_ACTOR:-}}" "$REGISTRY_TOKEN" | base64 | tr -d '\n')"
    jq -n --arg h "$HOST" --arg a "$auth" '{auths: {($h): {auth: $a}}}' > "$DOCKER_CONFIG/config.json"
    if [[ -n "${GHCR_TOKEN:-}" ]]; then
      auth="$(printf '%s:%s' "${GHCR_USER:-hutsonphd}" "$GHCR_TOKEN" | base64 | tr -d '\n')"
      jq --arg a "$auth" '.auths["ghcr.io"] = {auth: $a}' "$DOCKER_CONFIG/config.json" > "$DOCKER_CONFIG/config.json.new"
      mv "$DOCKER_CONFIG/config.json.new" "$DOCKER_CONFIG/config.json"
    else
      echo "::warning::the GHCR_TOKEN secret is not set: ${GHCR[*]} are not published"
    fi
    chmod 600 "$DOCKER_CONFIG/config.json"
    echo "pushing to: $(images | tr '\n' ' ')"
    ;;

  build)
    ARCH="${2:?usage: scripts/ci/image.sh build amd64|arm64}"
    [[ "$ARCH" == amd64 || "$ARCH" == arm64 ]] || err "arch '$ARCH' is not amd64 or arm64"
    [[ -f "$DOCKER_CONFIG/config.json" ]] || err "no registry credentials: run scripts/ci/image.sh login first"
    docker buildx version
    # A push by digest needs a docker-container builder. One per arch, kept on the runner between builds,
    # so a release makes only the layers that hold Conch: the rest took the amd64 runner's slow disk
    # minutes each time. $DOCKER_CONFIG, where buildx lists its builders, is the job's own; `create` with
    # the same name takes up the container and cache that are there. Host network: containers on the
    # engine's own network resolve this instance through public DNS (as Tesser's).
    BUILDER="conch-image-$ARCH"
    builder() {
      docker buildx inspect "$BUILDER" >/dev/null 2>&1 \
        || docker buildx create --name "$BUILDER" --driver docker-container --driver-opt network=host >/dev/null
      docker buildx inspect --bootstrap "$BUILDER" >/dev/null
    }
    builder || { echo "::warning::builder $BUILDER doesn't start; making it again"; docker buildx rm "$BUILDER" || true; builder; }
    META="$(mktemp)"
    names="$(images | paste -sd, -)"
    # Up to three times: a failed download or push costs only its own step, as the layers before it are kept.
    for try in 1 2 3; do
      docker buildx build --builder "$BUILDER" --network host \
        --platform "linux/$ARCH" \
        --build-arg VERSION="$VERSION" \
        --build-arg TOOLS_DATE="$(date -u +%F)" \
        --label "org.opencontainers.image.version=$VERSION" \
        --provenance=false --sbom=false \
        --metadata-file "$META" \
        --output "type=image,\"name=$names\",push-by-digest=true,name-canonical=true,push=true" \
        "$ROOT/docker" && break
      [[ $try -lt 3 ]] || err "linux/$ARCH didn't build in $try tries"
      echo "::warning::linux/$ARCH: try $try failed; trying again in $((try * 15)) s"
      sleep $((try * 15))
    done
    docker buildx prune --builder "$BUILDER" -f --max-used-space 8gb >/dev/null || echo "::warning::couldn't trim $BUILDER's cache"
    DIGEST="$(jq -r '."containerimage.digest" // empty' "$META")"
    [[ "$DIGEST" == sha256:* ]] || err "buildx reported no digest for linux/$ARCH"
    [[ -z "${GITHUB_OUTPUT:-}" ]] || echo "digest=$DIGEST" >> "$GITHUB_OUTPUT"
    echo "linux/$ARCH: $DIGEST, pushed by digest to $names"
    ;;

  merge)
    shift
    [[ $# -gt 0 ]] || err "usage: scripts/ci/image.sh merge DIGEST..."
    for d in "$@"; do [[ "$d" == sha256:* ]] || err "'$d' is not a digest (did an arch job fail?)"; done
    digest() { docker buildx imagetools inspect "$1" --format '{{json .Manifest}}' | jq -r .digest; }
    while read -r img; do
      srcs=()
      for d in "$@"; do srcs+=("$img@$d"); done
      docker buildx imagetools create \
        --annotation "index:org.opencontainers.image.title=$TITLE" \
        --annotation "index:org.opencontainers.image.description=$DESCRIPTION" \
        --annotation "index:org.opencontainers.image.version=$VERSION" \
        --annotation "index:org.opencontainers.image.source=https://github.com/HutsonLabs/conch" \
        --annotation "index:org.opencontainers.image.url=https://hutsonlabs.com/conch" \
        --annotation "index:org.opencontainers.image.licenses=PolyForm-Noncommercial-1.0.0" \
        -t "$img:$VERSION" -t "$img:latest" "${srcs[@]}"
      want="$(digest "$img:$VERSION")"
      got="$(digest "$img:latest")"
      [[ -n "$want" && "$want" == "$got" ]] || err "$img:latest is $got, not $VERSION ($want)"
      echo "$img:$VERSION = :latest ($want), linux/amd64 + linux/arm64"
    done < <(images)
    ;;

  link)
    [[ -n "${REGISTRY_TOKEN:-}" ]] || err "the REGISTRY_TOKEN secret is not set"
    API="$SERVER/api/v1"
    AUTH=(-H "Authorization: token $REGISTRY_TOKEN")
    lower() { tr '[:upper:]' '[:lower:]' <<<"$1"; }
    for PACKAGE in "${PACKAGES[@]}"; do
      linked="$(curl -sSf "${AUTH[@]}" "$API/packages/$OWNER/container/$PACKAGE/$VERSION" | jq -r '.repository.full_name // empty')" \
        || err "the registry has no $HOST/$(lower "$OWNER")/$PACKAGE:$VERSION"
      if [[ "$(lower "$linked")" == "$(lower "$REPO")" ]]; then
        echo "package $PACKAGE is linked to $REPO"
      elif curl -sSf -X POST "${AUTH[@]}" "$API/packages/$OWNER/container/$PACKAGE/-/link/${REPO#*/}" >/dev/null; then
        echo "package $PACKAGE linked to $REPO (was ${linked:-none})"
      elif [[ "$PACKAGE" == "${PACKAGES[0]}" ]]; then
        err "couldn't link package $PACKAGE to $REPO (was ${linked:-none}); kit spaces release-check only sees linked packages"
      else
        echo "::warning::couldn't link package $PACKAGE to $REPO (was ${linked:-none}); it is pushed all the same"
      fi
    done
    ;;

  *)
    sed -n 's/^#   scripts/scripts/p' "$0" >&2
    exit 2 ;;
esac
