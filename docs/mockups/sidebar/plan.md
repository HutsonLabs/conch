# Shipping the glass sidebar (docs/mockups/sidebar/index.html)

The mockup is the spec. "Exactly" means: same structure, the same geometry (the
mockup's px ÷ 16 → rem, so UI scale still works), the same tokens, the same
states and the same behaviour. Where the mockup fakes something the real app can
do natively, use the native version:

- **macOS:** the window becomes transparent with the system sidebar vibrancy
  behind the webview (Tauri `macos-private-api` + window effects). The mockup's
  `.wall` *is* the desktop showing through the window, so on macOS the page paints
  no wall. The sidebar's tint, the 80% panels and the main-area veil sit over the
  real vibrancy.
- **Linux and the browser (`th web`):** there is no compositor blur to borrow, so
  paint the mockup's `.wall` (its gradients, built from the theme's tokens) behind
  everything and let `backdrop-filter` frost it, exactly as the mockup does.
- **Reduce transparency:** a new Appearance setting, defaulting to the OS
  `prefers-reduced-transparency`. It swaps every glass surface for the mockup's
  solid fallback (`data-glass="solid"`).

## What ships (from the mockup)

1. A full-height glass sidebar, flush with the window's top, left and bottom
   edges, with a hairline on its right edge as the only seam. On macOS the
   traffic lights sit in its 44px top row; the row's centre is y = 26px.
2. One toggle that lives in two places: the top-right of the open sidebar, or
   right of the traffic lights when the sidebar is closed. On Linux it is a group
   of three (toggle, search, settings): top-right of the sidebar when open, the
   window's left edge when closed, and there is no right-hand tools capsule. ⌘B
   still toggles.
3. Server › project › branch as one glass capsule left-aligned on the main
   panel's edge. It slides (transform) when the sidebar opens or closes. Each
   crumb opens its menu as a glass popover under it. The separators keep a 4px
   margin, so a crumb's hover pill never covers a chevron.
4. Right side of the titlebar: the LSP status as text, then a capsule holding
   search and settings (macOS and the browser). The Linux window controls stay at
   the far right.
5. Inside the sidebar: a Files / Changes segmented control (sliding thumb, and a
   count of dirty files on Changes). A bottom bar holds the Filter field, New and
   the ⋯ options. The tree rows use the mockup's style. Changes shows a commit
   card, Staged / Changes sections, and stage buttons on hover.
6. Peek: with the sidebar closed, hovering the left edge slides it over the
   content; the toggle pins it open.
7. Resize: default 264px, range 200–420px; double-click resets it.
8. Panels at 80% tint with a light blur (84% in light themes), with a rim and a
   hairline. Terminal and editor backgrounds go transparent so the tint shows.
9. Both appearances: the glass tokens key off `html[data-appearance]` (light uses
   Latte frost values).

Keep these ids/classes: `#main`, `#panes`, `#sidebar`, `#tree-toolbar`,
`#tree-filter-input`, `.tree-item`, `#files-toggle`, `#status-server`,
`#status-path`, `#status-git`, `#status-stats`, `#git-toggle`, `#files-view`,
`#palette-btn`, `#settings-btn`, `#win-controls(-left)`. mobile.css, the e2e
suites and other modules depend on them; move elements rather than rename them.
The phone layout (`html.mobile`) must not change.

## Team

| Lane | Owner | Scope (files) |
|---|---|---|
| A. Native window | agent, worktree | `src-tauri/Cargo.toml`, `tauri.conf.json`, `lib.rs` `main_window_config`: macOS transparent + sidebar vibrancy (follows the window's active state), traffic lights centred on y = 26 at x = 20, an `html.vibrant` flag the page can read. Linux untouched. |
| B. Shell + sidebar | agent, worktree | `ui/index.html` (titlebar/sidebar markup and their CSS), `titlebar.js`, `tree.js`, `layout.js`, `keys.js`, `dnd.js` as needed: items 1–7. |
| C. Materials | agent, worktree | `ui/index.html` (`:root` tokens, `.wall`, panel/pane CSS), terminal and editor transparency, `settings.js` and the settings UI (Reduce transparency), `themes.js` (appearance glass tokens): items 8–9 plus the wall and solid fallback. |
| D. QA | agent, after the merge | e2e for toggle homes, peek, resize clamp, crumb alignment and Linux grouping; updated existing suites; headless screenshots of the app vs the mockup at the same states; mobile e2e; Wayland screenshot rig for Linux. |
| Review | code-review (high) on the merged range + impeccable finish review vs the mockup | Findings go to fix agents with disjoint files. |
| Integration + release | lead (this session) | Merge A → C → B, resolve conflicts, run the suites, release. |

## Process

1. Lanes A, B and C run in parallel, each in its own worktree, and commit on their branch.
2. Merge order A → C → B. Run `bun test ui/test`, `bun test ui/e2e` and `cargo test`.
3. D: new and updated tests plus a screenshot comparison; fix any gaps.
4. Review: code-review high, then a design finish review against the mockup.
   Fix everything confirmed.
5. Release: `git fetch origin --tags` and rebase, push the feature commits first,
   then `CI=true scripts/release.sh <next>` (Finder isn't scriptable from this
   job), which also builds the Linux packages locally, then publish with the gh
   credential helper.

### Rules for every agent

Never `git stash`, `git reset --hard` or push. Commit only on your own branch.
Stage by path. `export CARGO_TARGET_DIR=/Users/hutson/code/term.hut/src-tauri/target`,
and run cargo only if you touched `.rs`/Cargo files. Don't edit outside your lane's
files without saying so in your report.
