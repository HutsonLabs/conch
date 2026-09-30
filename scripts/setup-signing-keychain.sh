#!/usr/bin/env bash
#
# One-time per machine: build a dedicated code-signing keychain that release.sh
# can unlock non-interactively, so a release can be cut from a headless/SSH
# session without touching the login keychain.
#
# Why this exists: an SSH session runs in a different security session than the
# console GUI, so the login keychain reports "User interaction is not allowed"
# even while the user is logged in at the desk. A dedicated keychain with a
# known password sidesteps that entirely.
#
# It holds both secrets a release needs:
#   * the Developer ID Application identity release.sh signs with
#     (FE9B9ADD91CB67176BFE80FF725F77539D75BD96, or APPLE_SIGNING_IDENTITY
#     from .env; it is passed to `cargo tauri build --config` at build time,
#     not pinned in src-tauri/tauri.conf.json)
#   * the minisign updater key (generic password term.hut-updater-key), which
#     signs the in-place-update artifact — see docs/updates.md
#
# Prereqs (gitignored, never committed — see .signing/ in .gitignore):
#   .signing/term-hut-devid.p12   the Developer ID identity + its chain
#   .signing/updater.key          the minisign private key, one line
#   .env:
#     SIGNING_KEYCHAIN_PASSWORD=<any>     password for the keychain itself
#     SIGNING_P12_PASSWORD=<from export>  password the .p12 was exported with
#     SIGNING_P12_PATH=.signing/term-hut-devid.p12   # optional, this is default
#
# To mint the .p12 on a machine that already has the identity:
#   security export -k ~/Library/Keychains/login.keychain-db \
#     -t identities -f pkcs12 -P "<p12pw>" -o all.p12
#   (then narrow it to the one identity, or import all — release.sh picks by hash)
#
# Re-running is safe and idempotent: the keychain is rebuilt from these files.
# That is the point — keep .signing/ backed up and the machine is reproducible.
#
# Usage: scripts/setup-signing-keychain.sh
set -euo pipefail
cd "$(dirname "$0")/.."

[ -f .env ] || { echo "missing .env — signing passwords live there" >&2; exit 1; }
set -a; . ./.env; set +a

KC="$HOME/Library/Keychains/term-hut-signing.keychain-db"
P12="${SIGNING_P12_PATH:-.signing/term-hut-devid.p12}"
UPDATER_KEY_FILE="${SIGNING_UPDATER_KEY_PATH:-.signing/updater.key}"
# Keep in step with SIGNING_IDENTITY in scripts/release.sh.
PINNED="${APPLE_SIGNING_IDENTITY:-FE9B9ADD91CB67176BFE80FF725F77539D75BD96}"

[ -f "$P12" ] || { echo "missing $P12 — see the header of this script" >&2; exit 1; }
: "${SIGNING_KEYCHAIN_PASSWORD:?set SIGNING_KEYCHAIN_PASSWORD in .env}"
: "${SIGNING_P12_PASSWORD:?set SIGNING_P12_PASSWORD in .env}"

security delete-keychain "$KC" 2>/dev/null || true
security create-keychain -p "$SIGNING_KEYCHAIN_PASSWORD" "$KC"
security set-keychain-settings "$KC"                  # no auto-lock timeout
security unlock-keychain -p "$SIGNING_KEYCHAIN_PASSWORD" "$KC"

# The .p12 carries the leaf identity plus the Developer ID / WWDR intermediates,
# so this keychain can build a chain to the Apple root on its own. Without the
# intermediates a headless codesign fails "unable to build chain to self-signed
# root" (the same trap documented in iceberg's setup-signing-keychain.sh).
security import "$P12" -k "$KC" -P "$SIGNING_P12_PASSWORD" \
  -T /usr/bin/codesign -T /usr/bin/productbuild -T /usr/bin/xcodebuild

# The minisign updater key. release.sh reads it back with find-generic-password;
# -A lets it do so without a prompt (the keychain password is the real gate).
if [ -f "$UPDATER_KEY_FILE" ]; then
  # NB: add-generic-password takes the keychain as a trailing positional, not -k.
  security add-generic-password -s term.hut-updater-key -a hutson \
    -w "$(cat "$UPDATER_KEY_FILE")" -A -U "$KC"
  echo "imported updater key into $KC"
else
  echo "WARNING: $UPDATER_KEY_FILE not found — updater artifacts will not sign" >&2
fi

security set-key-partition-list -S apple-tool:,apple:,codesign: \
  -s -k "$SIGNING_KEYCHAIN_PASSWORD" "$KC" >/dev/null

# Prepend to the user search list, keeping whatever was already there.
EXISTING=$(security list-keychains -d user | tr -d '":' | xargs)
case " $EXISTING " in
  *" $KC "*) security list-keychains -d user -s $EXISTING ;;
  *)         security list-keychains -d user -s "$KC" $EXISTING ;;
esac

echo "identities now usable from this keychain:"
security find-identity -v -p codesigning "$KC"

if security find-identity -v -p codesigning "$KC" | grep -q "$PINNED"; then
  echo "==> OK: pinned identity $PINNED is present"
else
  echo "==> FAIL: release.sh signs with $PINNED but it is not in this keychain" >&2
  exit 1
fi
