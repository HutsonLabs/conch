#!/bin/sh
# Install jj for a CI job, in a Linux container or on the macOS runner (needs curl or wget, and a DIR it
# can write; a DIR that has this version already is left as it is): kit's suite lands work through it. The
# version and the archives' sha256 are the ones Conch installs, read from src-tauri/src/jj_install.rs.
#
#   scripts/ci/install-jj.sh [DIR]    # default /usr/local/bin
set -eu
dir=${1:-/usr/local/bin}
pins=$(dirname "$0")/../../src-tauri/src/jj_install.rs
version=$(sed -n 's/^pub const VERSION: &str = "\(.*\)";/\1/p' "$pins")
cpu=$(uname -m)
[ "$cpu" != arm64 ] || cpu=aarch64
case $(uname -s) in
  Darwin) triple=$cpu-apple-darwin ;;
  *) triple=$cpu-unknown-linux-musl ;;
esac
sha=$(tr -d '\n' < "$pins" | sed -n "s/.*\"$triple\", *\"\([0-9a-f]\{64\}\)\".*/\1/p")
[ -n "$version" ] && [ -n "$sha" ] || { echo "install-jj: no pin for $triple in $pins" >&2; exit 1; }
case $("$dir/jj" --version 2>/dev/null || :) in "jj $version" | "jj $version-"*) "$dir/jj" --version; exit 0 ;; esac
url=https://github.com/jj-vcs/jj/releases/download/v$version/jj-v$version-$triple.tar.gz
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
if command -v curl >/dev/null; then curl -fsSL --retry 3 -o "$tmp/jj.tgz" "$url"; else wget -qO "$tmp/jj.tgz" "$url"; fi
if command -v sha256sum >/dev/null; then sum=sha256sum; else sum="shasum -a 256"; fi
echo "$sha  $tmp/jj.tgz" | $sum -c - >/dev/null
tar -xzf "$tmp/jj.tgz" -C "$tmp"
mkdir -p "$dir"
install -m 755 "$tmp/jj" "$dir/jj"
"$dir/jj" --version
