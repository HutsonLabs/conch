# File Explorer / File Tree — Architecture & Gap Report (2026-08-07)

Produced by a code-review sweep of the file explorer. Line references are as of
commit 9ffb193 (v26.8.21). Companion report: `2026-08-07-git-integration-review.md`.

## 1. Architecture

### Frontend (single module, 1042 lines)

`ui/src/tree.js` — the whole sidebar: file tree *and* git changed-files view
*and* commit box, all in one file.

| Concern | Location |
|---|---|
| Module doc / design rationale | `ui/src/tree.js:1-12` |
| Git status state + polling | `ui/src/tree.js:66-171` (`refreshGitStatus`, `decorateItem`, `rollUpDirStats`) |
| Git view rows / stage / discard / diff | `ui/src/tree.js:174-281` |
| Commit box (message, Claude draft, push) | `ui/src/tree.js:283-447` |
| Inline create/rename field | `ui/src/tree.js:474-528` (`inlineEdit`) |
| `reloadDir` (single-dir re-list) | `ui/src/tree.js:535-548` |
| Remote polling / fingerprint sync | `ui/src/tree.js:550-608` (`syncOpenDirs`, `dirChanged`) |
| create / rename / delete | `ui/src/tree.js:616-663` |
| Context menu | `ui/src/tree.js:677-705` |
| Keyboard nav (roving tabindex) | `ui/src/tree.js:707-791` (`onTreeKey`) |
| `renderDir` — the core render | `ui/src/tree.js:795-863` |
| `setTreeRoot` / `refreshTree` / `revealFile` | `ui/src/tree.js:867-905` |
| `initTree` — wiring, polls, fs watcher | `ui/src/tree.js:907-1042` |

Supporting modules:

- `ui/src/dnd.js` — pointer-based internal drag (`dnd.js:130-206`) + Finder
  external drops (`dnd.js:267-290`). Explicitly *not* HTML5 DnD because Tauri
  owns that channel (`dnd.js:1-18`).
- `ui/src/icons.js` — Catppuccin vscode-icons, ~535 KB fetched as JSON, gated
  behind `iconsReady` (`icons.js:25-31`).
- `ui/src/anchors.js:109` `activePath()` — the tree root is the *active
  anchor*, never the shell cwd.
- `ui/src/quickopen.js` — ⌘P palette over `fs_search` (separate surface, no
  tree involvement).
- `ui/src/ide.js:39-45` — MCP `openFile` tool → `revealFile`.
- Markup: `ui/index.html:2115-2141`; CSS: `ui/index.html:672-745`.

### Backend

Everything lives in `src-tauri/src/main.rs` (not `ide.rs`/`nav.rs`/
`workspace.rs` — those are unrelated: `nav.rs` is go-to-definition, `ide.rs` is
the MCP server).

| Command | Line | Notes |
|---|---|---|
| `fs_list` | `main.rs:620-651` | Dirs first, `truncate(500)`, per-entry `ignored` flag |
| `git_ignored` (helper) | `main.rs:656-678` | Spawns `git check-ignore --stdin -z` **per directory listing** |
| `tree_watch_for` | `main.rs:704-742` | `notify` recursive watcher; filters `.git`/`node_modules`; emits `fs://changed {root, dirs}` |
| `file_watch_for` | `main.rs:751-805` | Separate watcher for open editor buffers (`fs://file-changed`) |
| `fs_watch` / `fs_unwatch` | `main.rs:873-887` | No-op on SSH (`main.rs:857-862`) |
| `fs_create` | `main.rs:996-1013` | Never clobbers |
| `fs_rename` | `main.rs:1017-1033` | Also serves *move* (drag-drop) |
| `fs_trash` | `main.rs:1037-1070` | macOS Finder AppleScript; `rm -rf` over SSH |
| `fs_copy_in` | `main.rs:1102-1138` | Drag-in from Finder; recursive, follows symlinks |
| `fs_reveal` / `fs_open_default` | `main.rs:1164-1096` | macOS `open` / `open -R` |
| `fs_search` | `main.rs:1190-1233` | Bounded walk (20k entries, 400 hits, 30 returned) |
| Registration | `main.rs:2208-2221` | |
| Web (browser client) dispatch | `src-tauri/src/web/dispatch.rs:148-211` | Same commands over WS, per-client watchers |
| SSH arms | `ssh.rs:662-689` (`sftp_list`), `810-828` (`remote_git_ignored`), `796` (`remote_trash`) | |

### Data flow

```
anchors.js activePath() ──onAnchorChange──▶ setTreeRoot(path)   tree.js:867
   ├─ invoke fs_watch(root)                    → notify watcher (local only)
   ├─ refreshGitStatus()                       → git_changed_files + git_diff_stat
   └─ renderDir(rootEl, root)                  → fs_list (one level)
        └─ per dir row: dirContainers/dirOpeners registered, lazy renderDir on click

fs://changed {root, dirs} ──250ms debounce──▶ reloadDir(dir) for each listed dir
remote anchor: 5s poll + OSC133-"D" debounce ▶ syncOpenDirs() → fingerprint diff → reloadDir
```

## 2. Capability checklist

| Capability | Status | Evidence |
|---|---|---|
| Expand / collapse | ✅ | `tree.js:823-840`, `display:none` toggle |
| Lazy loading (per-directory) | ✅ | `renderDir` called on first expand; `children.loading ??=` `tree.js:832` |
| File watching (local) | ✅ | `notify` recursive, `main.rs:704`; consumed `tree.js:981-998` |
| File watching (remote/SSH) | ❌ → polled | `main.rs:857-862` no-op; 5 s poll `tree.js:560,1007` |
| Refresh on external change | ✅ (surgical, per-dir) | `tree.js:989-995` |
| Create file / folder | ✅ inline, toolbar + context menu | `tree.js:616-630`, `main.rs:996` |
| Rename | ✅ inline, F2 + menu | `tree.js:632-651` |
| Delete | ✅ to Trash w/ confirm | `tree.js:653-663`, `main.rs:1037` |
| Move | ✅ via drag only | `dnd.js:114-128` (`fs_rename`) |
| Copy / paste (cut/copy/paste keys) | ❌ | no clipboard ops; orphan CSS `.tree-item.cut` at `index.html:691` with zero JS users |
| Duplicate | ❌ | — |
| Drag & drop (internal move) | ✅ pointer-based, Esc cancels | `dnd.js:130-206` |
| Drag in from Finder | ✅ (copy / SFTP upload) | `dnd.js:227-244`, `main.rs:1102` |
| Drag out to Finder | ❌ deliberately | `dnd.js:16-18` |
| Multi-select drag | ❌ single row only | `dnd.js:137` captures one `src` |
| Context menu | ✅ | `tree.js:677-705` (New file/folder, Copy path, Copy relative path, Rename, Show in Finder, Open in default app, Delete) |
| Blank-area context menu | ✅ | `tree.js:1018-1027` |
| Gitignore filtering | ⚠️ dimmed, not hidden; no toggle | `main.rs:637-643`; CSS `index.html:677-680` |
| Hidden files (dotfiles) | ✅ always shown, no toggle | `fs_list` doesn't filter |
| Hardcoded exclusions | ⚠️ `.git`, `node_modules`, `.DS_Store` hardcoded in the frontend | `tree.js:809` |
| Search / filter within tree | ❌ | no filter input anywhere in `#tree-toolbar` (`index.html:2116-2125`) |
| Icons | ✅ Catppuccin file+folder, open/closed variants | `icons.js`, `tree.js:813,836` |
| Keyboard navigation | ✅ ↑↓ → ← ⏎ Home End F2, roving tabindex, ARIA tree roles | `tree.js:758-791`, documented `keys.js:172-180` |
| Type-ahead ("jump to letter") | ❌ | not in `onTreeKey` |
| Multi-select (shift/cmd click) | ❌ | `tree.js:846-859` single-target handlers only |
| Virtualization | ❌ | every row is a real DOM node |
| Git decorations (M/A/D/R/U + ±churn, dir roll-up) | ✅ | `tree.js:154-171`, `83-96` |
| Git changed-files view + commit/push/pull/stage | ✅ | `tree.js:262-281`, `388-447` |
| Persisted expansion state | ❌ deliberate | `uistate.js:16-18` says sidebar open-state not persisted |
| Reveal active editor file in tree | ❌ | only the MCP `openFile` path calls `revealFile` |
| Collapse-all / expand-all | ❌ | — |
| Sort options (type/name/modified) | ❌ fixed dirs-first, case-insensitive name | `main.rs:635` |
| File size / mtime metadata | ❌ | `fs_list` returns only `{name, isDir, ignored}` |
| Symlink indication | ❌ | SFTP resolves them (`ssh.rs:676-682`), local `is_dir()` follows; no visual marker |
| Empty state / loading skeleton | ❌ | `setTreeRoot` renders nothing when `rootPath` is null |
| Web/browser client support | ✅ | `web/dispatch.rs:148-211`, per-client watchers |

## 3. Weaknesses, gaps, performance concerns (with evidence)

### Correctness / robustness

1. **`fs_list` silently truncates at 500 entries with no signal to the user.**
   `main.rs:636` `entries.truncate(500)`. A `node_modules`-style flat directory
   just shows a random-ish alphabetical prefix; the UI never says "500 of
   4,312". Same class of bug the content search explicitly avoids with its
   `capped: true` flag (`main.rs:1243-1245`).
2. **Ignore list is hardcoded in the frontend and inconsistent with the
   backend's.** `tree.js:809` skips `.git`, `node_modules`, `.DS_Store`. The
   watcher filters `.git`/`node_modules` (`main.rs:717-720`), `fs_search` skips
   a *different* set — `.git, node_modules, target, dist, .DS_Store, .claude`
   (`main.rs:1208`), and `find_definition` uses the same six plus all dotfiles
   (`nav.rs:161,173`). Four different notions of "skip this". None is
   user-configurable.
3. **Truncation happens *before* frontend filtering.** Because
   `.git`/`node_modules` are dropped client-side at `tree.js:809` but the
   500-cap is applied server-side at `main.rs:636`, a directory near the cap
   loses real entries to make room for entries that are then thrown away.
4. **`revealFile` only finds *already-rendered* rows.** `tree.js:896-905` does
   a flat `querySelectorAll` over existing DOM — it never expands ancestor
   directories. The MCP `openFile` tool therefore returns `{revealed:false}`
   for any file inside a collapsed folder, which is the common case.
   `dirOpeners` already exists and could walk the path segments.
5. **`revealFile` searches `sidebar`, not `rootEl`** (`tree.js:897`), so it can
   match a row in the git view (`.tree-item.gitem`, `tree.js:230-231`) and
   "reveal" a row the user can't see because `#git-root` is `display:none`.
6. **`decorateItem` is also applied to git-view rows.** `refreshGitStatus`
   iterates `rootEl.querySelectorAll(".tree-item")` (`tree.js:145`) — that
   part's fine — but `gitRow` builds its own badges, so the two badge systems
   co-exist with near-identical class names.
7. **`fs_trash` is macOS-only** (`osascript` + Finder, `main.rs:1057-1064`) and
   its root guard `p.components().count() <= 2` (`main.rs:1052`) is a crude
   depth heuristic — `/Users` passes as depth 2 but `/Users/hutson` (depth 3)
   does not, so the whole home directory is trashable from a misclick.
8. **The 220 ms single-click delay on every file row** (`tree.js:846-853`)
   makes opening a file feel laggy, purely so double-click can mean
   "@-mention". Two behaviours on one gesture is also undiscoverable — nothing
   in the UI mentions it.
9. **`inlineEdit`'s blur-cancels-edit** (`tree.js:527`) discards typed text on
   any click elsewhere, with no confirmation.
10. **Move-on-drop uses `fs_rename`, which fails across filesystems.**
    `dnd.js:116` → `main.rs:1032` `std::fs::rename`. Dragging between an
    anchor and a different volume/worktree on another mount gives a raw
    `EXDEV` OS error string in a toast (`dnd.js:122`). No copy+delete fallback
    (unlike `fs_copy_in`, which does have `copy_recursive`).
11. **No conflict handling on move/copy** — `check_new_path`
    (`main.rs:964-981`) returns `"x" already exists` and stops. No
    "replace / keep both" affordance.

### Performance

12. **One `git check-ignore` subprocess spawn per directory listing.**
    `main.rs:656-671`, called on every `fs_list` (`main.rs:642`). Expanding 20
    folders = 20 process spawns; `reloadDir` on a watcher burst re-spawns
    them. On SSH it's an entire `exec` round-trip per directory
    (`ssh.rs:810-828`). A cached gitignore matcher (the `ignore` crate) would
    eliminate this entirely.
13. **No virtualization.** Every entry in every expanded folder is a live DOM
    node with two `addEventListener` closures (`tree.js:819,839/847,854`). A
    500-entry directory (the cap) × several expanded folders is thousands of
    nodes and listeners. The keyboard code compounds this: `visibleRows()`
    calls `querySelectorAll` + an `offsetParent` filter on *every single arrow
    keypress* (`tree.js:743`, used at `tree.js:761`) — forcing a full layout
    flush per key. Holding ↓ is O(n) layout per frame.
14. **`reloadDir` destroys and rebuilds an entire subtree**, dropping every
    descendant's expansion state (`tree.js:539-547` deletes all
    `dirContainers` under the path, `container.textContent = ""`). The comment
    at `tree.js:57-59` claims per-directory reload avoids "losing every
    expanded folder", but that's only true for *sibling* folders — everything
    *below* the reloaded dir collapses. A `git checkout` touching a top-level
    dir collapses everything under it.
15. **`syncOpenDirs` awaits `reloadDir` serially** (`tree.js:598`
    `for (const p of roots) await reloadDir(p)`) while the `fs_list` probes
    were parallel (`tree.js:593`) — so remote rebuilds are latency-multiplied.
16. **Change detection is `JSON.stringify` comparison of the whole listing**
    (`tree.js:583,806`). Any change anywhere in a 500-entry directory triggers
    a full subtree rebuild; there is no diff/reconcile (no keyed row
    patching).
17. **Two independent unconditional `setInterval`s** — git status every 4 s
    (`tree.js:970-973`) and remote sync every 5 s (`tree.js:1007-1010`) —
    never cleared, running for the app's lifetime. The git poll shells out to
    `git status --porcelain` *and* `git diff --numstat` every 4 seconds while
    the sidebar is open.
18. **`fs_list` is `#[tauri::command(async)]` but does blocking
    `std::fs::read_dir` + a blocking subprocess** (`main.rs:629,657-670`).
    It's on Tauri's blocking pool so it won't freeze the UI, but there is no
    cancellation: rapid anchor switching queues stale listings.
19. **Recursive `notify` watcher on the whole anchor root** (`main.rs:731`)
    with filtering done *after* events arrive (`main.rs:714-723`). On macOS
    FSEvents this means every `node_modules` write, `target/` build artifact,
    and `.git` object churn crosses the boundary before being discarded. A
    build running in the terminal pane generates continuous event traffic.
20. **`dirs.dedup()` only removes *adjacent* duplicates** (`main.rs:724`) —
    unsorted, so the payload frequently repeats the same directory many times
    per event batch.
21. **Icon data is 535 KB fetched at startup** and every row does
    `span.innerHTML = markup` (`tree.js:46-51`) — HTML parsing per row, plus
    `folderIcon` re-parses on every expand/collapse (`tree.js:836`).

### UX / product gaps

22. **No filter/search box in the tree.** The toolbar (`index.html:2116-2125`)
    has only: files/git tabs, new file, new folder, stage-all, pull. ⌘P
    quick-open (`quickopen.js`) is the only find-a-file affordance and it's a
    *modal that replaces* the tree rather than filtering it.
23. **No "reveal active file"** — the editor never tells the tree what's open.
    `openInEditor` (`editor.js:975-988`) does not touch tree.js; there is no
    reverse-highlight of the current editor tab in the sidebar, and no
    persistent "active file" styling (`.highlight` at `tree.js:901` is set
    only by the MCP tool and never cleared on navigation).
24. **No multi-select** → no bulk delete, bulk move, or multi-file @-mention.
    Every operation is single-target (`menuForItem`, `deleteEntry`,
    `moveEntry`).
25. **No copy/cut/paste and no Delete-key binding.** `onTreeKey`
    (`tree.js:764-790`) handles only ↑↓←→ Home End ⏎ F2 — no
    `Delete`/`Backspace` (delete is mouse-only), no `⌘C`/`⌘V`, no `*`
    expand-all, no type-ahead-to-jump. `keys.js:172-180` documents exactly
    this short list.
26. **Gitignored files can't be hidden**, only dimmed (`index.html:677-680`),
    and there's no toggle. Combined with the 500 cap this means an ignored
    `build/` directory can crowd out real source files.
27. **No empty/loading state.** `setTreeRoot` with a null root clears
    `#tree-root` and renders nothing (`tree.js:870-877`); during the initial
    `fs_list` the pane is blank. The `iconsReady` await at `tree.js:868`
    delays first paint of the whole tree on the icon fetch.
28. **Errors render as a tree row.** `renderDir`'s catch appends
    `el("div","tree-item", String(e))` (`tree.js:801`) — a raw Rust error
    string styled as a clickable file row.
29. **Expansion state is not persisted across restarts or anchor switches**
    (`uistate.js:16-18` — deliberate for open/closed sidebar, but expansion is
    simply never saved), so `dirContainers.clear()` at `tree.js:871` wipes it
    on every re-root.
30. **No file metadata anywhere** — no size, no mtime, no tooltip beyond git
    badges. `fs_list`'s JSON shape (`main.rs:648`) would need extending.
31. **Dead code:** `.tree-item.cut` CSS (`index.html:691-692`) with an
    explanatory comment but no JS reference — evidence a cut/paste feature was
    designed and dropped.

### Multi-client (serve-web) note

32. `fs_unwatch` (`main.rs:884`) is hardcoded to `GUI_CLIENT` and is **not**
    in the web dispatch table (`web/dispatch.rs:148-211` has `fs_watch` but no
    `fs_unwatch`) — a browser client that closes its sidebar keeps its
    recursive watcher alive until the WS disconnect grace expires
    (`tree_release_client`, `main.rs:817`).
