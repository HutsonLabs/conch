// A `window.__TAURI__` shim that delegates at call time.
//
// tauri.js captures window.__TAURI__ ONCE, at its first import, and bun's
// suite shares one module registry across test files — so whichever file
// imports tauri.js first decides the invoke every later file gets. A fixed
// stub there poisons every later file that installs its own shim (some
// replace the whole window). Installing this one instead means tauri.js's
// captured functions look up whatever shim is current on each call.
//
// Call it before the module graph under test is imported. It only fills in
// what is missing, so a file that has already installed its own shim keeps
// it.
export function installDelegatingTauri() {
  globalThis.window ??= {};
  const w = globalThis.window;
  const delegInvoke = (...a) => {
    const cur = globalThis.window?.__TAURI__?.core?.invoke;
    return cur && cur !== delegInvoke ? cur(...a) : Promise.resolve(null);
  };
  const delegListen = (...a) => {
    const cur = globalThis.window?.__TAURI__?.event?.listen;
    return cur && cur !== delegListen ? cur(...a) : Promise.resolve(() => {});
  };
  w.__TAURI__ ??= { core: { invoke: delegInvoke }, event: { listen: delegListen } };
  return w;
}
