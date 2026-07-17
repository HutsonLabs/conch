// Thin re-exports over the global Tauri API.
// tauri.conf.json sets `app.withGlobalTauri: true`, which exposes the JS API on
// `window.__TAURI__` — so the frontend needs no `@tauri-apps/api` npm package.
const T = window.__TAURI__;

export const invoke = T.core.invoke;
export const listen = T.event.listen;
