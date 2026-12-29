#!/bin/sh
# Install jj in a Linux CI container (as root, needs curl or wget): kit's suite lands work through it. The
# version and the archives' sha256 are the ones Conch installs, read from src-tauri/src/jj_install.rs.
#
#   scripts/ci/install-jj.sh [DIR]    # default /usr/local/bin
set -eu
dir=${1:-/usr/local/bin}
pins=$(dirname "$0")/../../src-tauri/src/jj_install.rs
version=$(sed -n 's/^pub const VERSION: &str = "\(.*\)";/\1/p' "$pins")
triple=$(uname -m)-unknown-linux-musl
sha=$(tr -d '\n' < "$pins" | sed -n "s/.*\"$triple\", *\"\([0-9a-f]\{64\}\)\".*/\1/p")
[ -n "$version" ] && [ -n "$sha" ] || { echo "install-jj: no pin for $triple in $pins" >&2; exit 1; }
url=https://github.com/jj-vcs/jj/releases/download/v$version/jj-v$version-$triple.tar.gz
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
if command -v curl >/dev/null; then curl -fsSL --retry 3 -o "$tmp/jj.tgz" "$url"; else wget -qO "$tmp/jj.tgz" "$url"; fi
echo "$sha  $tmp/jj.tgz" | sha256sum -c - >/dev/null
tar -xzf "$tmp/jj.tgz" -C "$tmp"
install -m 755 "$tmp/jj" "$dir/jj"
"$dir/jj" --version
