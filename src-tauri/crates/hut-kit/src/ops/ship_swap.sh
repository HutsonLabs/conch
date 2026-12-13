set -e
src=$1 dest=$2 relaunch=$3
stage="$(dirname "$dest")/.$(basename "$dest").kit-new"
rm -rf "$stage"; mkdir -p "$stage/new"
case "$src" in
  *.zip) ditto -x -k "$src" "$stage/new"; rm -f "$src" ;;
  *) ditto "$src" "$stage/new/$(basename "$src")" ;;
esac
new=$(find "$stage/new" -maxdepth 1 -name '*.app' | head -n 1)
[ -n "$new" ] || { echo "no .app in the copy" >&2; rm -rf "$stage"; exit 1; }
running() { pgrep -f "$dest/Contents/MacOS/" >/dev/null 2>&1; }
if running; then
  osascript -e "tell application \"$dest\" to quit" >/dev/null 2>&1 || true
  i=0
  while running; do
    i=$((i + 1))
    if [ $i -gt 30 ]; then pkill -f "$dest/Contents/MacOS/" || true; sleep 1; break; fi
    sleep 0.5
  done
  echo "quit the running app"
fi
[ -e "$dest" ] && mv "$dest" "$stage/old"
mv "$new" "$dest" || { [ -e "$stage/old" ] && mv "$stage/old" "$dest"; exit 1; }
rm -rf "$stage"
if xattr -p com.apple.quarantine "$dest" >/dev/null 2>&1; then
  xattr -dr com.apple.quarantine "$dest"; echo "cleared quarantine"
fi
codesign --verify --deep --strict "$dest" >/dev/null 2>&1 || echo "warning: codesign --verify failed for $dest"
if [ "$relaunch" = 1 ]; then open "$dest"; echo "reopened"; fi
