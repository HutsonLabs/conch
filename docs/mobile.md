# term.hut mobile — spec (draft)

Mockups: [docs/mockups/mobile/index.html](mockups/mobile/index.html). Open it in a browser.

## What it is

A phone and tablet **client** for a `th web` host you already run: your Mac,
a Linux box, or the container. The phone runs no shells, PTYs or agents of
its own. It is one more device arriving "from another device", which
PRODUCT.md already promises: the directory is the contract, and the app is a
viewer, not the owner.

## Jobs, in priority order

1. **See what's waiting on you.** Open the app and the fleet is the home
   screen, with *waiting on you* first, showing the pending tool and command.
2. **Unblock it in the live TUI.** Jump to the tmux pane where that session's
   `claude` TUI is running and answer the prompt there.
3. **Read what an agent changed.** Agent change review as a unified diff.
4. **Run a quick command.** A shell in the project's tmux session, plus a
   compose line.
5. *(Stretch)* Read code, with LSP hover, definition and references, and make a
   small edit.

## Non-goals

- **Push notifications, badges outside the app, background alerts.** OS
  alerts were removed on 09-26 and declined again on 10-08. Opening the app
  is the attention model.
- **Approve, deny, stop or delete agent buttons.** The desktop palette only
  finds and opens agents, and mobile does the same. A prompt is answered by
  typing into the real TUI.
- Running anything on the device, and offline mode beyond a cached last-seen
  fleet.
- Writing substantial code, a split editor, or the drawing and BPMN editors
  (they open as read-only previews).

## Proposed stack

| Layer | Choice | Notes |
|---|---|---|
| Phase 0 client | The PWA that `th web` already serves, plus a `html.mobile` layout | `ui/manifest.webmanifest` and the touch icons ship today. No store, no new toolchain. |
| Phase 1 client | **Tauri 2 mobile** (iOS 17+, Android 10+) wrapping the same `ui/` | Same Rust and JS toolchain, still no bundler. Rust side: plugins only, no PTY, no `hut-core` agents code. |
| Transport | The existing `th web` WS protocol | `ui/src/tauri.js` already shims `invoke`/`listen` over one socket. The app is a "browser-mode" client: native IPC isn't used for backend calls. |
| Terminal | xterm.js + an HTML key row + a compose line | The key row is HTML, not a native `inputAccessoryView`, so the PWA gets it too. |
| Editor / diff | CodeMirror 6 (read-only default) + `excerptView.js` | Unified diff only. |
| Native plugins | `barcode-scanner`, `biometric`, `deep-link`, `haptics` (official Tauri 2), plus a small Keychain/Keystore plugin | Stronghold is overkill for one token per host. |
| Reachability | Tailscale (`tailscale serve` for HTTPS), or `--tls-cert`/`--tls-key` | Document it; don't build a relay. |

### Why this and not…

- **Native Swift + SwiftTerm (and Kotlin + Termux's view).** This gives the
  best soft-keyboard terminal, but it means a second and third UI codebase,
  and every desktop feature (fleet states, review, blocks) would be built
  again. Revisit only if Phase 0 shows xterm.js input on iOS can't be made
  acceptable.
- **React Native / Flutter.** These add a toolchain the repo deliberately
  doesn't have, and the terminal would still be xterm.js in a webview.
- **"Just use Blink/Termius + `tmux -L hut attach`."** That works today, and
  it's the baseline to beat. It gets jobs 2 and 4, but not the fleet, the
  review or the files.
- **PWA only, forever.** iOS evicts standalone PWAs' storage, can't keep a
  socket alive in the background, and has no camera-to-QR flow or Keychain.
  That's fine for learning, not for shipping.

## Server-side work (`th web`)

1. **`th web pair [--name]`** prints a QR code (and a `termhut://pair?…`
   deep link) containing the URL, a one-time token that expires in 5 minutes,
   and the TLS cert's SHA-256 fingerprint.
2. **Per-device tokens.** Today there is one token (`load_or_mint_token`). Pairing
   exchanges the one-time token for a named device token stored hashed
   server-side. `th web devices` lists them and `th web revoke <name>` revokes
   one. The browser-cookie flow keeps working unchanged.
3. **Refuse to pair an exposed `--no-token` server.** If the bind isn't
   loopback, `th web pair` fails and says why. The always-on daemon currently
   runs `--no-token`, so pairing a phone means restarting it with a token.
4. **tmux size policy.** Web clients that declare `mobile` in their hello attach
   with `attach -f ignore-size` (tmux ≥ 3.2), so the desktop's panes never
   reflow to 46 columns. A per-pane "fit to phone" toggle reattaches without
   the flag. Remote anchors need the same flag in `remote_attach_cmd`.
5. **Agent → pane mapping.** "Open TUI" needs to know which tmux window, if
   any, is running a given session. This means recording the session id
   against the pane when a TUI is spawned from the palette, and falling back
   to `claude --resume` otherwise.
6. **Fleet change events.** Desktop polls when the palette opens. The phone's
   home screen needs a `fleet://changed` broadcast (debounced, driven by the
   agent-dir mtimes the fleet code already reads) so it doesn't poll.
7. **Longer client grace for mobile.** `GRACE_SECS` is 60. iOS suspends a
   backgrounded app within seconds, so a mobile client's shells and tree
   watchers need a longer grace (say 15 min). The replay ring already makes
   the resume lossless, up to its size.

## Client work (`ui/`)

- `html.mobile` is set from `pointer: coarse` together with a narrow viewport,
  or forced by the native shell. Layout: a bottom tab bar
  (Fleet · Terminal · Review · Files), a host pill in place of the titlebar,
  and sheets instead of popovers and modals.
- New modules (pure logic in its own module with `ui/test` tests, as usual):
  `mobileShell.js` (tabs, routing, back stack), `keyRow.js` (sticky Ctrl/Alt,
  repeat on hold), `composeLine.js`, `mobileFleet.js` (grouping and sorting of
  the existing fleet entries), and `pairing.js`.
- xterm's textarea gets `autocorrect=off autocapitalize=off spellcheck=false`,
  pinch changes font size, and in `ignore-size` mode horizontal pan is on.
- With a hardware keyboard (iPad) the key row hides and `keys.js` works as-is.
- Fonts: the Maple Mono webfont is bundled. User fonts aren't available on
  the device.

## Phases

| Phase | Scope | Exit criterion |
|---|---|---|
| 0 | `html.mobile` layout in the PWA. Fleet, terminal with key row and compose line, `ignore-size`, longer grace. | The owner uses it from a phone for a week over Tailscale. |
| 1 | Tauri mobile shell for iOS. Pairing plus per-device tokens, Keychain, Face ID, Review tab, agent → pane jump. | TestFlight build; pair, unblock and review end to end. |
| 2 | Files tab (read-only + LSP), iPad sidebar layout, Android build. | — |

## Open questions

1. **Distribution.** TestFlight-only, or the App Store? An app that connects to
   your own server is routine (Blink, Termius), but review wants a demo host.
   The public ghcr container could serve as one.
2. **Android in Phase 1 or 2?** Tauri builds it nearly for free, but it needs a
   test device and a Play account.
3. **Should "Open TUI" ever start a second process?** For an *unattended*
   (cron) agent stalled on a prompt there is no TUI to jump to, and resuming
   would leave the stalled process waiting (README, "waiting on you"). The
   draft position is to show the pending ask, offer nothing that pretends to
   answer it, and leave this as it is on desktop.
4. **License.** PolyForm Noncommercial applies to the app binary too. Is a
   store listing compatible with how commercial users are meant to get a
   license?
