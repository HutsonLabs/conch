# docs/

Three pages live here, because tests or the app's own help read them:

- [remote-server.md](remote-server.md): installing `hut-server`, what it
  needs from a host, and every button an incident offers.
  `src-tauri/tests/release_readiness.rs` checks it against the remedies and
  settings.
- [remote-recovery.md](remote-recovery.md): what term.hut recovers from on
  its own. `src-tauri/tests/failure_matrix.rs` reads its table and list.
- [mobile.md](mobile.md): the iOS/iPadOS app's spec, cited by section from
  the code (`"Typing"`, `"Host config"`, `"Return paths"`, …).

## Cited but removed

Design plans, mockups and notes that comments in the code still name were
removed once they shipped or were superseded. They stay in history; read one
with `git show <commit>^:<path>` (for a directory, `git ls-tree -r <commit>^
<path>`), where `<commit>` is the change that removed it:

| Path | Removed in |
| --- | --- |
| `docs/plans/remote-server.md` (the remote-server plan: phases, `T*`/`F*` items, "Zed behavior we copy exactly") | `fff7b22e` |
| `docs/plans/flatpak.md` | `fff7b22e` |
| `docs/hut-server-next.html` (holders, many clients, the layout capability) | `0237796a` |
| `docs/plans/spaces-open.md`, `docs/plans/sessions-sidebar.md`, `docs/plans/land-holders.md`, `docs/plans/agent-brief.md` | `0237796a` |
| `docs/fidelity-holder.md`, `docs/fidelity-tmux-baseline.md` | `0237796a` |
| `docs/rex-vs-termhut.html`, `docs/rex/` | `0237796a` |
| `docs/mockups/ios/`, `docs/mockups/ipad-parity/`, `docs/mockups/themes/` | `0237796a` |
| `docs/mockups/sidebar/` | `73ff21a5` |
| `docs/mockups/agent-sidebar.html` | `774ba1f4` |
| `docs/mockups/agentic-os/` | `eb69653a` |
| `docs/mockups/mobile/`, `docs/mockups/split-panels/`, `docs/mockups/improvements/` | `ea548a97` |
| `docs/detached-agents.md`, `docs/anchored-workspaces.md`, `docs/updates.md`, `docs/ssh-design.md`, `docs/claude-2.1.22x-protocol-notes.md` | `e4df9d85` |

`docs/rex/build/program-status.md` (OSC 7501) was never in this repository;
it is Rex's Program Status Protocol page.
