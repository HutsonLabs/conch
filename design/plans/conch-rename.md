# Conch — icons everywhere, and the rename (term.hut → Conch, th → conch, hut-server → conch-server)

The plan a lead session follows to (1) put the Conch icons from
[design/conch-appicon.html](../conch-appicon.html) on every surface that still shows the old
`>_` artwork, in both this repo and hutsonlabs.com (`~/code/com.hutsonlabs`), and (2) rename the
product, the CLI and the remote server without breaking a single existing install, remote host,
crontab, saved link or updater.

Inputs: [design/conch-appicon.html](../conch-appicon.html) (the 12 icons, Midnight default),
`src-tauri/icons/conch/*.icon` + `variants.json`, `scripts/conch-icons.py`,
`scripts/render-app-icons.sh`, `design/assets/conch-appicons/*.png`,
`src-tauri/icons/conch/conch-outline.svg`; commit 67af2aea (the macOS picker); `.devkit.toml`;
the precedents already in the code for renames (`LEGACY_CLI_PATH` in `src-tauri/src/cli.rs:1722`,
`tidy_legacy_home` `cli.rs:839`, `LEGACY_SERVER_DIR` `crates/hut-proto/src/install.rs:32`).

Counts below exclude `.worktrees .jj .git node_modules target dist .scratch .responses`.
This repo: `term.hut` ≈1,020 hits / 263 files, `termhut` ≈365 / 96, `hut-server` ≈1,190 / 251,
`hut_server` ≈184 / 52, CLI `th` ≈650 / 129 (most are comments, tests and docs).
Site: ≈88 files, almost all under `site/termhut/`, `design/termhut/`, `worker/`, `redirects/`.

---

## 0. Rules

1. **Compatibility is permanent where clients we can't update are involved.** Installed apps poll
   `https://hutsonlabs.com/termhut/latest.json`; remote hosts hold `hut-server-*` binaries with live
   shells; crontabs say `th agent run`; dotfiles test `TERM_PROGRAM`; Docker users have a
   `termhut-home` volume. Every one of those keeps working forever (or until a stated sunset).
2. **Read old, write new.** Every path, key, env var, scheme and name gets: new name written, old name
   still read/accepted, one-shot move at startup where it's safe (the `tidy_legacy_home` pattern).
3. **Renames land in slices that each ship green**, in the order below. Icons first (no risk), the
   visible name next, then CLI, server, storage, packaging, site, and finally the cleanup release.
4. **`hut`-prefixed internals are out of scope** (`hut_core::`, `HUT_PANE`, `hut_sh_*` pane IDs,
   `hutasset:`, `/__hut/stop`, `hut-hook`, `hut-tap`, `/tmp/hut-<uid>`). They're invisible or would
   orphan live holders for no user benefit. Listed in §10 for a later decision.
5. Historical design files stay as they are: `design/editor-names-r2.md`,
   `design/pull-guard.html`, `responses/`. (The icon atlas was the exception: it is now
   `design/conch-icon-atlas.html`, regenerated from ui/ by `scripts/conch-icon-atlas.ts`.)

## 1. Decisions to make before slice 3 (recommendations first)

| # | Decision | Recommendation | Why |
|---|---|---|---|
| D1 | macOS bundle ID `com.hutsonlabs.termhut` | **Keep.** Invisible to users. | Changing it orphans `~/Library/Application Support/com.hutsonlabs.termhut` (ssh keys, app-icon), all WebKit localStorage (every UI setting and layout), TCC grants, Keychain items; in-place update across IDs is fragile. |
| D2 | iOS bundle ID | **Keep.** Change only the display name. | A new ID is a new App Store Connect app, new TestFlight group, and loses the device key + known_hosts. |
| D3 | Flatpak app ID `com.hutsonlabs.termhut` | Keep for now; revisit with Flathub. | A new ID is a parallel install needing `end-of-life-rebase`. |
| D4 | Helper signing IDs `.termhut.hold`, `.termhut.kit` | **Keep.** | TCC grants are keyed on them (`scripts/release.sh:177`). |
| D5 | Rust crates `hut-proto/core/client/server/kit` | Keep crate names; rename only the **binary** `hut-server` → `conch-server` (and the package `term-hut` → `conch`, which renames the Linux binary). | ~1,000 `use hut_*` lines of churn for zero user value. Optional later. |
| D6 | GitHub repo `HutsonLabs/term.hut` | Rename to `HutsonLabs/conch` in the last slice. GitHub redirects the old name (API + git). | Release mirror, worker `repo:`, LICENSE notice, Spaces. |
| D7 | `.app` name `term.hut.app` → `Conch.app` | Change `productName`; ship a one-time relaunch-from-new-path step (§6.3). | The Tauri updater replaces the bundle in place, so an upgraded install would stay `term.hut.app` without it. **Needs a spike.** |
| D8 | Site path | **`https://hutsonlabs.com/conch` is the product's only web address** (owner decision, 2026-12-18). The `/termhut` pages go away. `/termhut/{latest.json,release.json,download,releases/*}` keep answering on the same handler (no redirect hop), **unlisted**, only for apps already installed (≤ 26.12.15) and their install one-liners; nothing in the new app, its scripts or its docs uses or mentions them. | Installed updaters and old install scripts must not depend on redirects; new builds must not depend on a path we want gone. |
| D9 | Site paths | Canonical `https://hutsonlabs.com/conch/*`. **No `conch.hutsonlabs.com`.** `termhut.hutsonlabs.com` is **retired, with no redirect** (owner decision, 2026-12-18). | Since 2026-12-13 the site is one Worker (`hutsonlabs-com`) serving `hutsonlabs.com/<p>/`; the old product subdomains exist only as 301s on `hutsonlabs-redirects`. |
| D10 | Package names | deb/rpm `conch` (Replaces/Conflicts/Provides `term.hut`), AUR `conch-bin` (provides/conflicts `term-hut`), cask `hl-conch` (`hl-termhut` via tap migration). | Avoid side-by-side installs. |
| D11 | Docker image + volume | Publish `ghcr.io/hutsonlabs/conch` **and** keep pushing `…/term.hut`; compose service `conch`; **volume name stays `termhut-home`**. | Renaming the volume loses users' data. |
| D12 | Sunset for compat aliases (old env vars, `termhut://` generation, `release.sh` step alias) | ≥ 2 minor releases and ≥ 6 months. The `th` alias, `/termhut/latest.json` and old release assets: forever. | |

---

## 2. Slice 1 — Conch icons on every remaining surface (no rename yet)

Today only macOS is Conch (bundle `.icon`, Dock alternates `src-tauri/icons/app-icons/`, Settings
tiles `ui/icons/app-icons/`). Everything else still has the old `>_` artwork (commits 0fa721da,
240855ad, 68be84a6).

| Surface | Path | Today |
|---|---|---|
| macOS bundle + Dock picker | `src-tauri/icons/conch/*.icon`, `icons/app-icons/` | **Conch** |
| Base PNG (Linux deb, iOS config, fallback) | `src-tauri/icons/icon.png` | old |
| macOS legacy / Windows | `icon.icns`, `icon.ico` | old |
| Sized PNGs | `32x32`…`128x128@2x`, `Square*Logo`, `StoreLogo` | old |
| Android | `src-tauri/icons/android/mipmap-*`, bg `#fff` | old |
| iOS AppIcon | `src-tauri/gen/apple/Assets.xcassets/AppIcon.appiconset/` (18 PNGs) | old |
| iOS alternate icons | none | — |
| Flatpak/deb hicolor | from `icon.png` | old |
| Web favicons | `ui/favicon.svg`, `ui/icons/{favicon-32,apple-touch-icon,icon-192,icon-512,maskable-192,maskable-512}.png`, `icon-full.svg` | old |
| OG card | `ui/icons/og.svg/png` | old + "term.hut" wordmark |
| About dialog | `ui/src/about.js:35` → `icons/icon-192.png` | old |

### 2.1 Masters
- Extend `scripts/render-app-icons.sh` to export `midnight.icon` at **1024** as: macOS rendition
  (rounded tile — desktop, favicons), iOS rendition (`--platform iOS`, full-bleed, opaque — iOS,
  maskable), and a flat Default rendition for Linux/Windows/Android. Commit to
  `src-tauri/icons/conch/masters/`.

### 2.2 Desktop fallbacks (Linux, Windows, Android, legacy macOS)
- `cargo tauri icon src-tauri/icons/conch/masters/midnight-1024.png -o src-tauri/icons` → regenerates
  `icon.png`, `.icns`, `.ico`, sized/Square PNGs, `android/`.
- `android/values/ic_launcher_background.xml`: `#fff` → Midnight ground (from `variants.json`).
- Flatpak/deb pick up `icon.png` (`flatpak/com.hutsonlabs.termhut.yml:99-100`); verify with
  `scripts/build-flatpak.sh`.
- Keep `bundle.icon` order in `tauri.conf.json` so macOS still prefers `conch/midnight.icon`.

### 2.3 iOS primary icon
- Add `midnight.icon` to the Xcode project as an Icon Composer icon (via
  `src-tauri/gen/apple/project.yml`) so iOS renders real Dark/Clear/Tinted; remove the 18 PNGs in
  `AppIcon.appiconset` (fallback: one 1024 iOS master if CI's Xcode can't compile `.icon`).
- `src-tauri/tauri.ios.conf.json` lists only `icons/icon.png` — point it at the iOS master.

### 2.4 iOS icon picker (mirrors macOS)
- The 11 non-default `.icon`s as alternate icons: `ASSETCATALOG_COMPILER_ALTERNATE_APPICON_NAMES`
  (+ `ASSETCATALOG_COMPILER_INCLUDE_ALL_APPICON_ASSETS`) in `project.yml`.
- Swift plugin command `app_icon_set(id)` → `UIApplication.setAlternateIconName(id == "midnight" ? nil : id)`.
  iOS persists the choice and restyles Dark/Clear/Tinted itself — no persistence/re-apply code.
- `ui/src/appIcons.js` `appIconChoosable()`: allow `html.mobile`/`html.ipad` under Tauri.
- Tiles in `ui/src/mobileViewSettingsAppearance.js` (today a stub), styled per
  [design/iphone/settings.html](../iphone/settings.html); reuse `ui/icons/app-icons/<id>.png`.
- `ui/src/appIconSync.js`: route to the iOS command; skip the focus re-apply on iOS.
- Tests: `appIconChoosable` per platform; e2e on `/view/phone` renders 12 tiles and selects one.

### 2.5 Web UI (`ui/`, also served by `conch web`)
- Redraw `ui/favicon.svg`, `ui/icons/icon-full.svg` from `conch-outline.svg` on the Midnight ground;
  re-export the PNG set (maskables from the full-bleed iOS master).
- `ui/src/about.js:35`: show the chosen icon (`icons/app-icons/<appIcon || midnight>.png`).
- `ui/src/agentIcons.js:11` "plain shell" `>_` tab glyph **stays** — generic shell, not the brand.
- OG card waits for slice 2 (needs the wordmark).

### 2.6 Site icons — §8.4.

**Done when:** no icon under `src-tauri/icons`, `gen/apple/Assets.xcassets`, `ui/icons`,
`ui/favicon.svg` shows `>_`; `release_readiness.rs` green; a TestFlight build shows Midnight and the picker.

---

## 3. Slice 2 — The visible name: "Conch"

Strings only. No paths, IDs or keys change.

### 3.1 Desktop (Rust)
- `src-tauri/tauri.conf.json:3` `productName` → `Conch` (About, Hide, Dock, `.app` name — D7).
- `src-tauri/src/lib.rs`: `:1899` "Quit Conch", `:1903` app submenu, `:2206` window title,
  `:2533 :2624 :2651 :2668` update dialogs.
- `src/quick.rs:325`, `src/notch.rs:123` window titles; `src/spaces_link.rs:53,279,280`;
  `src/update_linux.rs:137`; log/stderr prefixes `crash.rs:52,98`, `hang.rs:143,169`,
  `applog.rs:55,76`, `disclaim.rs:71,75`; `config.rs:56` header; `src/web/mod.rs:791`;
  `crates/hut-core/src/notch.rs:325`, `land.rs:230`.
- `src/ide.rs:48-169`: `ideName: "Conch"` and MCP tool descriptions (shown by Claude Code `/ide`).
- `src/ssh.rs:2282`: new keys commented `conch@{os}`; existing keys untouched.
- `TERM_PROGRAM` (`lib.rs:500`, `hut-core/src/pty.rs:371`, `hut-server/src/hold.rs:501`) → `Conch`.
  Note it in release notes (dotfiles may test `term.hut`).

### 3.2 Desktop (UI)
- `ui/index.html` (`:5 :35 :40 :41 :46 :48`), `ui/quick.html:5`, `ui/notch.html:5`,
  `ui/manifest.webmanifest` `name`/`short_name`.
- `ui/src/about.js:58,70,101` (repo URL `:14,:38` waits for D6).
- `ui/src/settingsModal.js:198-199,265,481,1207,1274,1382`.
- `ui/src/keys.js:242` "About Conch" (`:248` config path waits for slice 5).
- `ui/src/startScreenModel.js:65,100` ("Welcome to Conch").
- Errors/toasts: `remoteIncident.js:33-47,178,240`, `remoteUi.js:181,285`, `serverUi.js:43`,
  `remoteStatus.js:267`, `terminals.js:112-113`, `update.js:19,48`, `kit.js:70,98`, `newAgent.js:79`,
  `spacesLink.js:157,193`, `autoLand.js:84`, `tailnetToggle.js:32`, `shellSessions.js:200`,
  `addServerModel.js:88`, `notch.js:125,131`.
- `ui/src/themes.js:217` theme author → `"Conch"` **with** `settingsModal.js:1627` accepting both.
- `ui/icons/og.svg` wordmark "Conch" + Conch glyph; re-render `og.png`.

### 3.3 iOS
- `CFBundleDisplayName = Conch` (via `project.yml`); `PRODUCT_NAME` → `Conch` and update
  `scripts/testflight.sh:181-285`, which reads the `.app`/`.ipa` name.
- Local-network prompt: `gen/apple/term-hut_iOS/Info.plist:41`, `src-tauri/Info.ios.plist:16`.
- `ui/src/mobileUi.js:772`, `mobileServerSheet.js:55` ("Conch key").
- App Store Connect name, subtitle, screenshots — user action.
- Xcode target/folder names (`term-hut_iOS`, `Sources/term-hut`): leave.

### 3.4 Linux metadata
- `flatpak/com.hutsonlabs.termhut.desktop:3` `Name=Conch`; `metainfo.xml.in:16,31`.

### 3.5 Docs
- `README.md`, `PRODUCT.md`, `docs/remote-server.md`, `docs/remote-recovery.md`, `docs/mobile.md`,
  `docs/README.md`, `kit/README.md`, `kit/docs/jj.md`, `kit/PORT.md`. Product name now; `th` and
  `hut-server` text with slices 3–4. `LICENSE:1` repo URL waits for D6.

### 3.6 Current design docs
- `design/iphone/*.html` page titles (e.g. `index.html:6,67,68`) → "Conch" — **not** the demo's
  sample project folder named "term.hut" (`design/app/demo.ts`), which follows D6.
- `design/plans/iphone-redesign.md`, `design/routes.ts`.

**Test:** a grep test in `src-tauri/tests/` failing on `term.hut` in user-facing strings under
`ui/src` and `src-tauri/src`, with an allowlist for paths, keys and legacy readers.

---

## 4. Slice 3 — CLI `th` → `conch`

- `src-tauri/src/cli.rs:14`: `name = "conch", bin_name = "conch"`, `about = "Conch — terminal workspace"`;
  both `th` and `conch` as argv[0] run the CLI.
- `install-cli`: `/usr/local/bin/conch` (macOS, deb/rpm/Arch) and `~/.local/bin/conch` (Flatpak shim,
  marker `# Conch: conch runs the Flatpak`). **Keep `th` as a second link** to the same target;
  repoint stale `th` links the way `LEGACY_CLI_PATH` handles `hut`. Settings shows both
  (`settingsModal.js:193,1267`).
- Help/output (`cli.rs:1033-1122`, `lib.rs:2823`, systemd `Description` `:1486`) → `conch web …`;
  hints `cli.rs:1908,1913` follow the Linux binary rename (slice 6).
- `th agent run`: `ui/src/newAgent.js:116` writes `conch agent run …`; `src/new_agent.rs:54` and
  `src/remote/session.rs:3719` accept **both** (users' crontabs).
- Pane CLI on remote hosts: `crates/hut-server/src/ctl.rs:96,593-601,622,779`, `main.rs:184-188`,
  `Cmd::Th`: link `~/.term-hut/bin/conch` next to `bin/th`; accept either argv[0]; clap name `conch`.
- `docker/sshd-test/stub-th.sh` → add `stub-conch.sh`, keep the old one for the compat test.
- Shell-integration prefix `__th_si_*`, build volumes `th-cargo-*`: leave.
- **Tests:** CLI as `th` and `conch`; crontab line with each prefix; remote pane CLI under both names.

## 5. Slice 4 — `hut-server` → `conch-server`

- `crates/hut-server/Cargo.toml`: `[[bin]] name = "conch-server"` (crate keeps its name, D5);
  clap `name = "conch-server", about = "Conch remote server"` (`main.rs:24`).
- Remote install (`crates/hut-proto/src/install.rs:6,169,213,325`): write
  `…/server/conch-server-{channel}-{ver}`; **find** binaries and running daemons under both prefixes;
  prune both except the running one. Add `LEGACY_SERVER_PREFIX = "hut-server-"` beside `LEGACY_SERVER_DIR`.
- SSH exec `hut-server proxy` (`src/ssh.rs:3020`, `proxy.rs:99`): exec the full path of whichever
  binary was found, so new app ↔ old server and old app ↔ new server both work until upgrade.
- Release assets `conch-server-{channel}-{ver}-{target}.gz`; manifest
  `src-tauri/conch-server-manifest.json` (`crates/hut-proto/src/manifest.rs:21`). Old apps read their
  embedded manifest and fetch old-named assets from old tags — never delete those.
  Scripts: `build-hut-server.sh` → `build-conch-server.sh`, `publish-release.sh:91-104`,
  `ci/artifacts.sh:26-28`, `release.sh:45,117` (`--step conch-server`, `hut-server` alias for one
  release), `.workflows/release.yml:181`, target dir `conch-server-release`.
- `HUT_SERVER_*` env (~98 lines; `crates/hut-server/src/lib.rs:52-110`, `src/remote/install.rs:78-87`)
  → `CONCH_SERVER_*` with old-name fallback in one helper.
- Text: `cli.rs:504`, `remote/session.rs:875,1537-1547`, `remote/holders.rs:123,125,282,285`,
  `new_agent.rs:210`; UI `addServerModel.js:45`, `connectStages.js:92-96`, `remoteUi.js:142`,
  `mobileServerSheet.js:707`, `mobileStates.js:49`.
- **Lockstep:** `ui/src/hostLayoutSync.js:50` regex matches the Rust error text in `session.rs` —
  change both together and match either wording (old servers still send the old text).
- Docs: `docs/remote-server.md`, `remote-recovery.md`, `mobile.md`, the site privacy page.
- **Tests:** docker sshd e2e — new app attaches to a host running an old `hut-server-*` daemon
  without losing a shell, upgrades it, prunes it; old app against a new host.

## 6. Slice 5 — Paths, env vars, scheme, storage keys, services

Write new, read old, one-shot move at startup when nothing live depends on it.

| Item | Old → new | Strategy |
|---|---|---|
| Config | `~/.config/term.hut/` → `~/.config/conch/` (`config.rs:316`) | Move at startup if new absent; symlink old→new for one release. Update `keys.js:248`, `configFile.js`. |
| Home root | `~/.hutsonlabs/term.hut/` (`ROOT_DIR`, `install.rs:25`) → `~/.hutsonlabs/conch/` | Local: move `web/` (the token pairs browsers and phones — must survive), `wsl/`. Remote: read both, write new. Update `.devkit.toml` "home-root" pins and `scripts/wsl/termhut-wsl.sh` in the same change. |
| App dir | `~/.term-hut/` (`APP_DIR`, `hut-core/src/history.rs:83`) → `~/.conch/` | Holds live holder binaries in `bin/`: move only with no holder running, otherwise read both. `src/agents.rs:164` rm-guard literal covers both. |
| Server state | `~/Library/Application Support/term-hut`, `$XDG_DATA_HOME/term-hut` (`paths.rs:209`, `install.rs:257`) | Live sockets (`server_state/<id>/`, `holders/<pane>.sock`). **Keep as is.** |
| Logs | `~/Library/Logs/term-hut` → `~/Library/Logs/Conch` (`crash.rs:66`) | New path; old left alone. |
| Workspace files | `*.term.hut.workspace` → `*.conch.workspace` (`src/workspace.rs:33`) | Read both forever; save uses new; register both document types. |
| URL scheme | `termhut://` → `conch://` | Register both (`tauri.conf.json` deep-link, iOS `Info.plist:28`); generate `conch://` (`ui/src/lineLinks.js:72`); parse both (`src/spaces_link.rs`). Update the Spaces "Open in" integration. |
| Env | `TERM_HUT_SHELL_INTEGRATION`, `TERM_HUT_ZDOTDIR`, `TERM_HUT_LOG`, `TERM_HUT_KIT`, `TERMHUT_PANE_ID` | Export/accept `CONCH_*`; keep exporting `TERMHUT_PANE_ID`; shell-integration scripts accept either (app and remote server can differ in version). |
| localStorage | `termhut.ui.v1(.win<n>)`, `termhut.osReduceTransparency`, `termhut.remoteBackup.v1:` | **Keep** — internal, and renaming means copy-forward for no benefit. |
| launchd | `com.qflow.termhut.web` (`cli.rs:1346`; argv0 `term.hut` `:1364`) → `com.hutsonlabs.conch.web` | `conch web install` boots out and deletes the old plist first. |
| systemd | `termhut-web.service` (`cli.rs:1436`) → `conch-web.service` | Disable + remove old, enable new. |
| WSL | task `'term.hut web (WSL)'`, `~/.local/bin/termhut-wsl` | New installer removes the old (`scripts/wsl/*.ps1:119,122`). |
| Internal | `com.hutsonlabs.termhut.netpath` queue; `…copied-from-len` xattr | Queue: rename. xattr: read both. |

### 6.3 The `.app` rename (D7 spike)
After productName changes, an updated install stays at `/Applications/term.hut.app`. Spike: on first
launch of the renamed build, if running from `term.hut.app` and no `Conch.app` exists, rename the
bundle in place, relaunch, and fix the Dock item. If it's fragile, accept the old path for upgraded
installs; fresh installs get `Conch.app`.

**Verdict (spike, 2026-12-19): fragile — not shipped. Upgraded installs keep
`/Applications/term.hut.app`; fresh installs (dmg, cask) get `Conch.app`.** D7's "one-time
relaunch-from-new-path step" is dropped. What the spike found:

- *The updater would follow a move* — not the blocker. tauri-plugin-updater 2.10.1
  (`updater.rs` `extract_path_from_executable`) takes the bundle from
  `tauri::utils::platform::current_exe()` (two `parent()`s up from `Contents/MacOS`), and its
  macOS `install_inner` unpacks the tarball with its top directory stripped
  (`entry.path().iter().skip(1)`) into that path. So an update replaces whatever bundle is
  running, under whatever name: `term.hut.app` keeps updating as `term.hut.app`, and a renamed
  bundle would keep updating as `Conch.app`.
- *No symlink bridge is possible.* Tauri's `current_exe` canonicalizes and, on macOS, **errors**
  when the exe path contains a symlink (`tauri-utils` `starting_binary.rs`, without the
  `process-relaunch-dangerous-allow-symlink-macos` feature). Leaving `term.hut.app → Conch.app`
  would make every launch through the old path (the LaunchAgent's `Program`, a CLI link that
  becomes the GUI through single-instance) fail the updater and `holders.rs` `hold_exe` (local
  panes).
- *Without a bridge, everything that embeds the bundle path dangles at once:*
  - `/usr/local/bin/{conch,th}` link to `…/term.hut.app/Contents/MacOS/term-hut`.
    `ensure_cli_symlink` repoints them only where the write is quiet; on Apple Silicon
    `/usr/local/bin` is root-owned (the settings button installed them through an admin prompt),
    so the links stay dead until the user finds Settings → CLI. Crontabs and scripts that say
    `th agent run` break silently — §0 rule 1 forbids exactly that. Asking for an admin password
    on the first launch after an update, unprompted, is worse.
  - `~/.local/bin/kit` (`kit_link_plan`) links into the bundle the same way.
  - The `conch web install-login` LaunchAgent's `Program` is `current_exe()` at install time
    (cli.rs `install_login_launchd`, part A's code): a `KeepAlive` agent whose program is gone
    respawn-fails until `conch web install-login` is run again.
  - The Dock's persistent-apps entry holds a bookmark plus `_CFURLString`; it usually follows a
    same-volume rename, but fixing it for sure means rewriting `com.apple.dock` and `killall Dock`.
- *What would have survived:* TCC and Local Network grants and the helpers' signing ids (D4) are
  keyed on the code-signing requirement (bundle id + team), not the path; LaunchServices
  re-registers the URL schemes and document types from the new path on its first launch;
  `~/Library/Application Support/com.hutsonlabs.termhut` and WebKit storage are keyed on the
  bundle id (D1). Live holders run from `~/.term-hut/bin` copies, not from the bundle.

So the rename buys a folder name in `/Applications` at the price of the CLI, the login item and
an admin prompt. Instead, every lookup is relative to the running executable and indifferent to
the bundle's name — tested under both names: `kit.rs` `candidates`, `holders.rs` `bundled_hold`,
`cli.rs` `cli_plans`/`retire_legacy_cli_symlink`/`kit_link_plan` (any `.app/Contents/MacOS/`).
Fresh-install paths: `release.sh` builds `${productName}.app` = `Conch.app` and the dmg holds it;
`testflight.sh` archives `Conch.app`; no script names `term.hut.app`. **Open for slice 6:** the
live `hl-termhut` cask in `hutsonlabs/tap` must say `app "Conch.app"` for any dmg built since
`productName` became "Conch" (slice 2) — a cask still saying `app "term.hut.app"` fails to install
it.

### 6.4 Workspace files and the link scheme — as built (slice 5, part B)

- **Workspace files** (`src/workspace.rs` `locate`/`open_doc`): a directory gets
  `conch.workspace`; `x.term.hut.workspace` is saved as its sibling `x.conch.workspace`; any other
  name is used as named. The new file is read when it exists, else the old one, which is then
  copied to the new name and **left in place** (it is the user's, and an older build on another
  machine sharing the file may still read it; nothing is ever deleted). Every save writes the new
  name; the watcher watches the new name, so a later hand edit to the old file is not seen (the
  copy prints one line saying where the document now lives). A missing `x.term.hut.workspace` is
  created as `x.conch.workspace`. Finder: one `workspace` extension entry in `Info.plist`
  covers both (LaunchServices reads the part after the last dot). Linux has no mime type for
  `.workspace`; the JSON content sniffs as `application/json`, which the desktop entry claims.
- **Link scheme**: `conch://` and `termhut://` are both registered (`tauri.conf.json`
  deep-link desktop + mobile — which also feeds the deb/rpm/AppImage desktop entry and the
  plugin's argv check on Linux —, the committed iOS `Info.plist`, and the Flatpak's own desktop
  entry, now `Exec=conch %U` (slice 6; `term-hut` before) with `x-scheme-handler/{conch,termhut}`; `launch_paths_from` turns
  the `file://` URIs `%U` brings back into paths). Both are parsed forever
  (`spaces_link.rs` `SCHEMES`, `lineLinks.js` `parseLineLink`); only `conch://` is made
  (`buildLineLink`). Tests: `cargo test --test link_schemes` (registration), `spaces_link`
  and `ui/test/lineLinks.test.js` (parsing and generation).
- **Spaces** (another repo): see the Spaces row in §8.6 — its "Open in" link has to keep sending
  `termhut://clone` until the D12 sunset (an app from before this release can't open
  `conch://`), then switch; the redeem endpoint the app posts to stays
  `api/space/v1/termhut/redeem` until Spaces also answers a `conch` path.

## 7. Slice 6 — Packaging, release, updater

- **Linux binary/package** (`src-tauri/Cargo.toml:11` `term-hut` → `conch`, lib `conch_lib`,
  `src/main.rs:6`): `/usr/bin/conch` + `/usr/bin/term-hut` symlink; `Exec=conch`,
  `StartupWMClass=conch`, Flatpak `command:`; `/usr/lib/term-hut/kit` → `/usr/lib/conch/kit`
  (`build-linux.sh:117-140`). deb/rpm `conch` with Replaces/Conflicts/Provides/Obsoletes `term.hut`.
- **Artifacts** (`release.sh:257-306`, `publish-release.sh:74-237`, `latest-json-linux.sh:33`,
  `ci/artifacts.sh`, `build-linux.sh:154`): `Conch_<v>.dmg`, `Conch_<v>.app.tar.gz(.sig)`,
  `conch_<v>_{amd64,arm64}.deb`, `conch-<v>-1.<arch>.rpm`, `conch-bin-<v>-1-<arch>.pkg.tar.zst`,
  `conch-install.sh`, `conch-wsl.{cmd,ps1,sh}`. **Also publish `termhut-install.sh` and
  `termhut-wsl.*` as thin forwarders in every release** (old one-liners use `/releases/latest/download/`).
- **Updater:** the one endpoint `https://hutsonlabs.com/conch/latest.json` (done for 27.1;
  `release_readiness.rs` `the_updater_polls_only_the_conch_site` pins it). The worker serves the
  same manifest on the unlisted `/termhut/latest.json` forever, for installed apps only. Pubkey unchanged. The Linux `latest.json` points old
  `term.hut` installs at the `conch` package.
- **Homebrew:** cask `hl-conch` (`scripts/ci/brew-cask.sh:41`, `.workflows/release.yml:335`) +
  `tap_migrations.json` for `hl-termhut`. Its `url` is
  `https://hutsonlabs.com/conch/releases/download/v#{version}/Conch_#{version}.dmg` and its livecheck
  `https://hutsonlabs.com/conch/download`, never a subdomain. The live `hl-termhut` cask in
  `hutsonlabs/tap` still uses `termhut.hutsonlabs.com`, which stops answering when the subdomain is
  retired (D9): its `url` and livecheck `url` must move to `hutsonlabs.com/conch/...` (same asset
  names) **before** the subdomain goes (user action in the tap). The `kit brew` fixtures
  (`src-tauri/crates/hut-kit/src/ops/brew.rs`) already use `hutsonlabs.com/conch/...` (27.1).
- **Every site URL in this repo moves to `https://hutsonlabs.com/conch`** — done for 27.1, asset file
  names unchanged (the `/termhut` machine endpoints keep answering, unlisted, for shipped builds, §9):
  `src-tauri/tauri.conf.json:49` (updater, only `/conch/latest.json`),
  `hut-proto/src/install.rs:35` `RELEASES` and its tests (`tests/install_plan.rs:24`,
  `tests/recovery.rs:47`), `scripts/publish-release.sh:21-24,139-142`, `latest-json-linux.sh:24`,
  `build-flatpak.sh:21,27`, `termhut-install.sh:4,25`, `wsl/termhut-wsl.{sh:35,cmd:18,ps1:62,79}`,
  `ci/brew-cask.sh:6`, `.workflows/release.yml:37,337`, `finish-release.yml:17`,
  `packaging/aur/PKGBUILD:14,25`, `docker/Dockerfile:2,21,37`, `docs/remote-server.md:35`,
  `README.md:359,403`, `PRODUCT.md:180,187`, plus `src-tauri/src/update_linux.rs`,
  `src-tauri/src/remote/install.rs`, `scripts/ci/image.sh` and the Flatpak metainfo homepage. Check:
  `rg 'hutsonlabs\.com/termhut|termhut\.hutsonlabs'` returns nothing outside `design/` and the
  dated review notes in `responses/`.
- **AUR:** `conch-bin` (`packaging/aur/PKGBUILD:9,21`) with provides/conflicts/replaces `term-hut-bin`.
- **Flatpak:** file names stay (D3).
- **Docker:** `docker/Dockerfile:7`, `docker-compose.yml:14` — push both image names; service `conch`;
  volume stays `termhut-home`; `/usr/local/share/term.hut/webfonts` → `/usr/local/share/conch/webfonts`.
- **CI:** forge secret `TERMHUT_RELEASE_ENV` → `CONCH_RELEASE_ENV` (user action); `TERMHUT_TF_*`,
  `TERMHUT_PASSPHRASE` (`.workflows/*.yml:126,159,167,373`); runner paths `~/runners/term.hut-target`,
  `~/runners/term.hut/.env` (`ci/cargo-cache.sh:9`, `release-env.sh:15`) renamed on the runner in the
  same change. Keychain `term.hut-updater-key` and `asc_beta.py:474` bundle ID stay.
- **Scripts:** `scripts/termhut-install.sh` → `conch-install.sh`, `scripts/wsl/termhut-wsl.*` →
  `conch-wsl.*`; `TERMHUT_VERSION`, `TERMHUT_WEB_ARGS` still accepted.
- **`release_readiness.rs`:** new names, plus checks that the legacy forwarders, the legacy updater
  path and the `th` link are produced.

### 7.1 As built (slice 6, and the repo URLs of slice 8)

- **Package names.** The deb and rpm were `term-hut` (tauri kebab-cases productName "term.hut"),
  not `term.hut`; the conch packages name that: deb `Provides`/`Conflicts`/`Replaces: term-hut`,
  rpm `Provides`/`Obsoletes: term-hut` (no rpm `Conflicts`, which `Obsoletes` covers), from
  `tauri.linux.conf.json` (productName "Conch"). `build-linux.sh` stages tauri's `Conch_*` files
  lowercase and checks each package's name, its replaces/obsoletes and its three files.
- **`/usr/bin/term-hut`** is a two-line script (`exec /usr/bin/conch "$@"`,
  `src-tauri/linux/term-hut`), shipped by both packages through `bundle.linux.*.files`: tauri copies
  a `files` source, so a symlink would ship a second 50 MB binary. A relaunch after an older
  build's in-place update runs the path it started from, `/usr/bin/term-hut`; so do
  `conch-web.service` units and install-cli links written by older builds.
- **The Mac executable stays `Contents/MacOS/term-hut`** (`mainBinaryName`, in
  `tauri.macos.conf.json` only): renaming the Cargo package would otherwise rename it, and an app
  updated in place would lose `/usr/local/bin/{conch,th}`, the login item's `Program` and the
  helpers' paths.
- **iOS.** tauri-cli names the Xcode project, target and scheme after the Cargo package, so
  `gen/apple` moved with it: `conch.xcodeproj`, `conch_iOS`, `Sources/conch`. Bundle ID and
  PRODUCT_NAME unchanged. `testflight.sh` takes `term-hut_iOS` when a tag from before has it.
- **The old install-script names** are the current scripts byte for byte, uploaded under both
  names by `publish-release.sh` (not thin forwarders: an old `termhut-wsl.ps1` installs
  `termhut-wsl.sh` as the distro's `conch-wsl`, which must then be the whole script). The scripts
  fetch only `conch-*` names, fall back to the old asset names for a version from before the
  rename, and read `CONCH_VERSION`/`CONCH_WEB_ARGS` then `TERMHUT_*`.
- **Arch.** `conch-bin` provides `conch term-hut`, conflicts with and replaces `term-hut-bin`.
  pacman asks before removing a conflicting package and `--noconfirm` answers no, so this build
  and `conch-install.sh` pass `--ask 4`; an Arch install from before the rename fails its first
  in-app update with the `sudo pacman -U` to run once by hand (or rerun the installer).
- **CI.** Secrets: `CONCH_RELEASE_ENV || TERMHUT_RELEASE_ENV`; `CONCH_TF_*` then `TERMHUT_TF_*`.
  Runner paths (`scripts/ci/runner-paths.sh`): `~/runners/conch/.env` else `~/runners/term.hut/.env`,
  `~/runners/cache/conch-target` else `term.hut-target` — nothing to rename on the runner.
  The image goes to `<Repos>/hutsonlabs/{conch,term.hut}` and ghcr's two; both Repos packages are
  linked to the repo, and `kit spaces release-check` finds `conch` (it searches packages by the
  repo's name). The Homebrew job syncs `hl-conch` (`CASK=` overrides).
- **Repo.** Every `HutsonLabs/term.hut` (GitHub release repo, Spaces, LICENSE, About, image
  labels) is `HutsonLabs/conch`: the API calls in `publish-release.sh`/`spaces-*.sh` don't follow
  redirects.

## 8. Slice 7 — hutsonlabs.com (`~/code/com.hutsonlabs`)

### 8.1 Routes and redirects
- Move `site/termhut/` → `site/conch/`.
- `/termhut`, `/termhut/` and `/termhut/privacy(.html)` go away (D8); no page links to `/termhut`.
- `wrangler.jsonc:58-63` `run_worker_first`: add the six `/conch/...` patterns; **keep** the six
  `/termhut/...` patterns on the same handler (no redirect for `latest.json`, `release.json`,
  `releases/*`, `download`): unlisted compatibility endpoints for installed apps (D8).
- `worker/index.js:16,22`: `termhut.js` → `conch.js`; rows for bases `/conch` and `/termhut`;
  repo `HutsonLabs/conch` after D6.
- `worker/conch.js`: `pointHere()` regex (`:202`) adds `HutsonLabs/conch`; title `` `Conch ${tag}` ``
  (`:120`); UA `conch-website` (`:176`); comments.
- `redirects/index.js:14`: drop `termhut` from `SUBDOMAINS`; `termhut.hutsonlabs.com` is retired
  with no redirect (D9) once the `hl-termhut` cask no longer uses it (§7). **No new custom domain**.
  `redirects/index.test.js` updated. The redirects Worker is deployed by hand:
  `npx wrangler deploy -c redirects/wrangler.jsonc`.
- `README.md:111` drops `termhut.hutsonlabs.com` from the old-subdomains list.
- `.workflows/release.yml:81`: smoke `/conch/`; also assert `/termhut/latest.json` still returns
  200 JSON (installed apps).

### 8.2 Copy (`site/conch/index.html` 26 hits; `privacy.html` 9)
- Title, description, `og:title`, `og:url` (`:7,8,15,17`); wordmark and copy
  (`:195,223,226,314,373,404,448,460,492`); footer `:509`; links `:206,213,391,412,431,526,538`.
- CLI: `:364` `conch agent run`, `:394` `<code>conch</code>`, `:449` `conch web`.
- Install (lands the day slice 6 releases): `:402` `brew install --cask hutsonlabs/tap/hl-conch`;
  `:416` `conch-bin`; `:422` `curl -fsSL https://hutsonlabs.com/conch/releases/latest/download/conch-install.sh | sh`;
  `:431,440` `conch-wsl.*`; `:452` `ghcr.io/hutsonlabs/conch:latest`.
- Privacy: `:7,8,52,59,62,88,97` name; `:73,80` `conch-server`; reword `:80` (mentions
  `termhut.hutsonlabs.com`); bump "Last updated" `:57`.
- Landing: `site/index.html:105` card "Conch", `:109` "hut.server" → `conch-server`, `:278,289`
  footer links; `site/styles.css:208-221` `.card.termhut` → `.card.conch`.
- `README.md` (18 hits), `wrangler.jsonc:6`, `worker/appcast.js:4-5`, `site/.assetsignore:10-11`.
- Internal `thut-` CSS prefix (80 + 121 uses): leave.

### 8.3 Screenshots
- `scripts/termhut/` → `scripts/conch/` (`shots.js`: `$TERMHUT`, prompt `~/c/term.hut`; the
  `termhut.ui.v1` key stays per §6). Re-shoot the 7 `assets/shots/*.webp` once slice 2 ships.

### 8.4 Imagery — the Conch icons
- `site/conch/assets/favicon.svg` → Conch glyph on Midnight (same art as `ui/favicon.svg`); used at
  `index.html:10,194,487,508`, `privacy.html:9,52`.
- `apple-touch-icon` (`index.html:11`, an SVG today) → 180px PNG from the iOS master.
- **`og.png` is missing today** (only `og.svg` exists), so `og:image` is broken. Render a
  1200×630 `og.png` with the Midnight icon + "Conch".
- Landing card `site/assets/apps/termhut.svg` → `site/assets/apps/conch.webp` (Midnight Default).
- Delete the unreferenced `site/assets/apps/hut-server.svg` and `hut-server-mark.svg`.
- **New "Pick your icon" section** between `#agents` and `#install`: 12 tiles in the `.thut-card` grid
  with a Default / Dark / Clear / Tinted switcher reusing the install tabs' tablist
  (`index.html:379-384`), mirroring `design/conch-appicon.html`. Assets: a script converts the 72
  PNGs in term.hut's `design/assets/conch-appicons/` (256px, 6.7 MB) to 128/256 webp in
  `site/conch/assets/icons/`, so re-renders flow through.
- `design/marks.html:129`: leave (draft).

### 8.5 Design system
- `design/termhut/` → `design/conch/` (reference-only; `README.md:26,230`): readme, `SKILL.md`
  (`conch-design`), `SiteHeader.jsx:8-9`, the Home/Docs/Changelog/Shell/Legal kits, brand-mark and
  voice-vocabulary cards, `assets/`; fix stale facts (macOS-only, `term.hut-releases`,
  `term.hut_0.9.4_aarch64.dmg`). Regenerate `site/conch/styles.css` from it.
- **Delete `site/termhut/design/`**, an accidentally published copy served at `/termhut/design/`.
- Not the CLI, leave: HTML `<th>` (`Docs.jsx`, `content.card.html`, Provenance pages),
  `.thut-prose th`, the `th-sess`/`th-file`/… SVG classes in `site/index.html:87-102`.

### 8.6 Other repos

Swept every checkout in `~/code` (2026-12-18). Only Spaces needs real work.

| Repo | What | Change |
|---|---|---|
| **Spaces** (`~/code/repos`, `HutsonLabs/spaces`) — "Open in term.hut" | Launch link `termhut://clone?…` (`crates/core/src/platform.rs:22-24`, tests `:54`, `api-space/tests/termhut_local.rs:218`) | Keep emitting `termhut://` until the oldest supported app registers `conch://` (D12), then switch. The app parses both (§6). |
| | API `/api/space/v1/termhut/*` (`api-v1/src/handlers/termhut.rs`, `context.rs:560,606-608`, `api-space/src/lib.rs:376`); the app calls `api/space/v1/termhut/redeem` (`src-tauri/src/spaces_link.rs:337`) | Add `/api/space/v1/conch/*` aliases on the same handlers; the app calls `conch/` first and falls back to `termhut/` (older forges); keep the old routes forever (older apps). |
| | Visible strings: errors `termhut.rs:149,186`; new SSH key title `term.hut (<device>)` (`termhut.rs:252-257`, test `termhut_local.rs:245`) | "Conch is not enabled…"; `Conch (<device>)`. Existing keys keep their titles. |
| | Config `[space.termhut]`, `space.termhut.*` (`platform_config.rs:3,21-23,143,387-391`), JSON `instance.termhut` | Read `space.conch.*` first, old keys still honored; return `instance.conch` and `instance.termhut` both. |
| | Contract doc `docs/termhut-local.md` (+ this repo's copy `docs/plans/spaces-open.md`) | Rename to `conch-local.md`; "Open in Conch" / "Edit in Conch"; the "didn't open" toast links `https://hutsonlabs.com/conch/`. The SPA button isn't built yet, so it's born with the new name. |
| | Leave | Table `space_termhut_ticket`, `theme-termhut.css` and `--termhut-*` tokens, `web/assets/pocket/sample.js` demo data, design notes. |
| **hutsonlabs/tap** (Spaces, not checked out) | `Casks/hl-termhut.rb` on `termhut.hutsonlabs.com` | `Casks/hl-conch.rb` on `hutsonlabs.com/conch/...` + `tap_migrations.json` (§7). |
| **devkit** (`~/code/devkit`, frozen) | Stub README/`install.sh:2-6` point at `~/code/term.hut/kit`; frozen test fixtures | Update the stub only at the repo rename (§9) to `~/code/conch/kit`. Leave the fixtures. |
| editor, iceberg, hearth | Prose/comments only ("term.hut's …"): editor `desktop/src/{windows,menu,document}.rs`, `desktop/scripts/build.sh:53,152`, `web/shell/src/**`, `docs/*.md`; iceberg `docs/proposals/tauri-direction/`; hearth `design/topshelf.html:6` | Optional comment rename at §9. Leave editor's vendored `excali_editor.js` and historical proposals. No URLs. |
| bear, kodiak, tesser, veil, family-calendar, qaction-tui | — | Nothing. |

## 9. Slice 8 — Repo rename and cleanup

- Rename `HutsonLabs/term.hut` → `HutsonLabs/conch` (and the Spaces mirror); update
  `scripts/ci/preflight.sh:17`, `worker/index.js` `repo:`, `ui/src/about.js:14,38`, `LICENSE:1`,
  README. Local checkout `~/code/term.hut` → `~/code/conch` (devkit config, runners).
- After the D12 sunset remove: `TERM_HUT_*`/`HUT_SERVER_*` fallbacks, the `release.sh` step alias,
  `termhut://` generation (parsing stays).
- **Never remove:** the unlisted `/termhut/{latest.json,release.json,download,releases/*}` endpoints
  (installed apps ≤ 26.12.15; never linked or mentioned anywhere new), the `th` link, old release assets,
  `th agent run` acceptance, `*.term.hut.workspace` reading, the old ghcr tag, the `termhut-*`
  install forwarders.

## 10. Out of scope — later decision

`hut` names: `HUT_PANE`, `HUT_HISTORY`, `HUT_CLAUDE`, docker `HUT_PORT/TOKEN/NAME/BASE_PATH/WORKSPACE`;
pane IDs `hut_sh_*`, `hut_quick_*` (live holders); `hutasset:` and `/hutasset/`; `/__hut/stop`;
`hut-hook`, `hut-tap`; `/tmp/hut-<uid>`, `$XDG_RUNTIME_DIR/hut/`; crates `hut-*`;
localStorage `hut.mobile.*`, `hut.spaces.*`; Xcode target names; CSS prefix `thut-`.

## 11. Order and verification

| Slice | Repo | Risk | Ships |
|---|---|---|---|
| 1 Icons | term.hut | low | next release + TestFlight |
| 2 Visible name | term.hut | low (D7 spike) | same or next |
| 7a Site: icons, name, `/conch/` + aliases, redirects | com.hutsonlabs | low | with 2 |
| 3 CLI | term.hut | medium | +1 |
| 4 Server | term.hut | **high** (remote hosts) | +1, after docker e2e |
| 5 Paths/env/scheme | term.hut | **high** (live holders, tokens) | +2 |
| 6 Packaging/release | term.hut + forge + tap + AUR | medium | with 4–5 |
| 7b Site: install commands, artifact names | com.hutsonlabs | medium | same day as 6 |
| Spaces: `/conch/` API aliases, strings, config | repos | low | before 5 (the app's `conch/` call needs it, or falls back) |
| 8 Repo rename, cleanup | both | low | after sunset |

Every slice: unit suites, `ui` e2e (desktop + `/view/phone`), `release_readiness.rs`, docker sshd
remote e2e (slices 3–5), a release dry run, and an **upgrade test from the last shipped build** on the
Bear Beta test Mac (m1pro64): install old → update through the updater → check settings, layouts,
paired phone, remote shells, `th` and `conch`, a crontab agent, a deep link, a workspace file.

User actions (not doable from code): App Store Connect name and screenshots; forge secret rename;
Homebrew tap; AUR package; GitHub and Spaces repo rename; hand-deploy of `hutsonlabs-redirects`
(`npx wrangler deploy -c redirects/wrangler.jsonc`) after dropping `termhut`; moving the
`hl-termhut` cask off `termhut.hutsonlabs.com` before that. No new DNS: Conch has no subdomain, and
`termhut.hutsonlabs.com` is retired.
