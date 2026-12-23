#!/usr/bin/env bash
#
# term.hut's release ID for a commit, from git alone, so every machine and every step names a
# commit the same way (the same scheme as Tesser's scripts/version.sh):
#
#   scripts/version.sh [-C DIR] [REV]                  # ID      261215.905.122
#
# ID is YYMMDD.HHMM.N. YYMMDD.HHMM is REV's committer date (HEAD by default) in UTC, HHMM as one
# number with its leading zeros dropped (09:05 is 905, 00:07 is 7, 14:30 is 1430). N counts the
# commits reachable from REV, REV among them, whose committer date falls in the same UTC month,
# so it starts at 1 with a month's first commit and grows with each one after; it makes two
# commits of the same minute different.
#
# scripts/release.sh releases the ID of the commit it builds (main's tip): it is the version in
# tauri.conf.json, the root and every workspace crate's Cargo.toml (so CARGO_PKG_VERSION,
# conch-server's version, the updater's latest.json, About), the dmg/deb/rpm/flatpak/Arch
# packages and the release tag (with its v: v261215.905.122), and the iOS build's
# CFBundleVersion (scripts/testflight.sh; its CFBundleShortVersionString is App Store
# Connect's next marketing version, scripts/asc_beta.py --next-marketing). It is valid semver
# and sorts above every 26.M.N release before it, numerically part by part. The same commit
# always gets the same ID, so releasing a commit twice gives the same name (release.sh refuses
# an ID whose tag exists: release a new commit instead).
#
# This is the one place the ID's rule lives in term.hut. A shared version command is planned in
# kit (devkit) with the same rule; once it exists, this should defer to it.
#
# A shallow clone doesn't hold every commit of the month, so it refuses rather than count short
# (git fetch --unshallow; CI checkouts use fetch-depth: 0).

set -euo pipefail

die() { echo "version.sh: $*" >&2; exit 1; }

dir=. rev=HEAD
while [ $# -gt 0 ]; do
  case "$1" in
    -C) [ $# -ge 2 ] || die "-C needs a folder"; dir="$2"; shift ;;
    -h|--help) sed -n '2,28p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) die "unknown option '$1' (try --help)" ;;
    *) rev="$1" ;;
  esac
  shift
done

g() { git -C "$dir" "$@"; }
hash="$(g rev-parse -q --verify "$rev^{commit}" 2>/dev/null)" || die "no commit \"$rev\" in $dir"
[ "$(g rev-parse --is-shallow-repository)" = false ] \
  || die "$dir is a shallow clone, so a month's commits can't all be counted: git fetch --unshallow"

# Every date in UTC (TZ=UTC0 with format-local), whatever the committer's zone or this machine's.
read -r ymd hh mm < <(TZ=UTC0 g log -1 --format=%cd --date='format-local:%y%m%d %H %M' "$hash")
[[ "$ymd" =~ ^[0-9]{6}$ && "$hh" =~ ^[0-9]{2}$ && "$mm" =~ ^[0-9]{2}$ ]] \
  || die "can't read $rev's committer date (\"$ymd $hh $mm\")"
n="$(TZ=UTC0 g log --format=%cd --date=format-local:%y%m "$hash" | grep -cxF "${ymd:0:4}")"

printf '%s.%s.%s\n' "$ymd" "$((10#$hh * 100 + 10#$mm))" "$n"
