// Flush before the app goes away.
//
// Desktop app: quitting (⌘Q, the Dock's Quit, logout) and the updater's
// relaunch start a round in Rust (src-tauri/src/quit.rs), which sends
// `app://before-quit` { id } to every window that joined (`quit_join`). This
// window then writes its editors' pending autosaves, takes its terminals'
// snapshots and waits for both to land, and answers `quit_ready`. Local tabs
// still holding edits on no disk (a conflict, a save that failed) get a
// prompt first: Save writes them over their files, Don't Save quits anyway,
// Cancel answers `quit_cancel` and nothing quits. While the prompt is up the
// window says `quit_hold`, which stops Rust's timeout (it is only for a page
// that hung) from quitting under the user.
//
// Phone and iPad: iOS suspends a backgrounded app and may end it without
// another word, so going to the background (`visibilitychange` → hidden, or
// `pagehide`, or the shell's `app://suspended` on a Mac) flushes the editors
// and snapshots the terminals.
//
// The effects come in through `fx` so the sequencing is testable without the
// editor, the terminals or a backend:
//   flushEditors() -> Promise         write pending autosaves, wait out writes
//   snapshot() -> Promise|void        snapshot every terminal (and settle)
//   unsaved() -> tab[]                local tabs with edits on no disk
//   save(tabs) -> Promise<tab[]>      write them; the ones still unsaved
//   ask(tabs) -> Promise<"save"|"discard"|null>  the prompt (null = Cancel)
//   invoke(cmd, args) -> Promise      the backend

export function createQuitFlush(fx) {
  let current = null; // { id, done } of the round being answered

  async function settle(step) {
    try {
      await step();
    } catch (e) {
      // A flush that fails must not keep the app from quitting: what could
      // be saved was, and the prompt below still covers unsaved tabs.
      console.error("before quit:", e);
    }
  }

  async function run(id) {
    await settle(fx.flushEditors);
    await settle(fx.snapshot);
    let unsaved = fx.unsaved();
    while (unsaved.length) {
      await fx.invoke("quit_hold", { id }).catch(() => {});
      const choice = await fx.ask(unsaved);
      if (choice === "discard") break;
      if (choice !== "save") {
        await fx.invoke("quit_cancel", { id }).catch(() => {});
        return "cancelled";
      }
      unsaved = await fx.save(unsaved);
    }
    await fx.invoke("quit_ready", { id }).catch(() => {});
    return "ready";
  }

  /// Answer round `id`. The same round asked twice gets one answer.
  function beforeQuit(id) {
    if (current?.id === id) return current.done;
    const done = run(id).finally(() => {
      if (current?.id === id) current = null;
    });
    current = { id, done };
    return done;
  }

  /// The app is going to the background (phone/iPad): save what can be
  /// saved without asking anyone. Overlapping calls share one flush.
  let backgrounding = null;
  function background() {
    if (backgrounding) return backgrounding;
    backgrounding = (async () => {
      await settle(fx.flushEditors);
      await settle(fx.snapshot);
    })().finally(() => {
      backgrounding = null;
    });
    return backgrounding;
  }

  return { beforeQuit, background };
}

/// The prompt's text for `tabs`.
export function unsavedPrompt(tabs) {
  const names = tabs.map((t) => t.title ?? t.path);
  const conflicted = tabs.some((t) => t.conflict);
  const list = names.length <= 4 ? names.join(", ") : `${names.slice(0, 4).join(", ")} and ${names.length - 4} more`;
  return {
    title: tabs.length === 1 ? "Save changes before quitting?" : `Save changes to ${tabs.length} files before quitting?`,
    body:
      `${list} ${tabs.length === 1 ? "has" : "have"} edits that aren't on disk.` +
      (conflicted ? " Saving overwrites the version changed on disk." : "") +
      " Don't Save loses them.",
  };
}

/// Wire it up: `env` = { inApp, isMobile, listen, invoke, choiceDialog,
/// doc, win } plus the fx effects above (minus ask/invoke, built here).
export function initQuitFlush(env) {
  const ask = async (tabs) =>
    env.choiceDialog({
      ...unsavedPrompt(tabs),
      choices: [
        { id: "discard", label: "Don't Save", danger: true },
        { id: "save", label: "Save" },
      ],
    });
  const q = createQuitFlush({ ...env, ask, invoke: env.invoke });
  if (env.isMobile) {
    const doc = env.doc ?? document;
    const win = env.win ?? window;
    doc.addEventListener("visibilitychange", () => {
      if (doc.visibilityState === "hidden") q.background();
    });
    win.addEventListener("pagehide", () => q.background());
    // The iPad app on a Mac: its page isn't hidden as it leaves the front.
    Promise.resolve(env.listen?.("app://suspended", () => q.background())).catch(() => {});
  } else if (env.inApp) {
    env.invoke("quit_join").catch(() => {});
    env.listen("app://before-quit", (e) => {
      const id = e.payload?.id;
      if (typeof id === "number") q.beforeQuit(id);
    });
  }
  return q;
}
