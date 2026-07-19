// Persists lightweight layout state — which panels are open, and the editor's
// open file + cursor — to localStorage, so the app reopens the way you left it.
//
// Deliberately NOT persisted here: the file-explorer sidebar (it always starts
// open — a product decision) and the window's size/position (handled natively
// by the Rust tauri-plugin-window-state). Terminal/Claude session continuity is
// owned by zmx and the anchors store, respectively.
const KEY = "termhut.ui.v1";

function read() {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return JSON.parse(raw);
  } catch {
    // corrupt / unavailable storage — fall through to defaults
  }
  return {};
}

let cache = read();

export function getUiState() {
  return cache;
}

export function saveUiState(patch) {
  cache = { ...cache, ...patch };
  try {
    localStorage.setItem(KEY, JSON.stringify(cache));
  } catch {
    // storage full / disabled — non-fatal, we just won't restore next launch
  }
}
