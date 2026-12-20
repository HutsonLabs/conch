# Conch's Claude Code mods

A Claude Code plugin marketplace named `conch`: nine mods, each a plugin whose
hooks are one TypeScript module (`hooks/hooks.json` → `hooks/register.tsx`).
Inside a Conch pane they talk to Conch through the `conch` CLI; anywhere else
the Conch parts stay quiet and the rest still works.

| Mod | What it does |
| --- | --- |
| `conch-status-bridge` | Tells Conch what this pane's Claude is doing (`conch status working\|blocked\|done\|error`, with `--kind permission\|question`), and a one-line status band: state · current tool · elapsed. |
| `conch-pane-mentions` | `@pane:<name>` attaches another Conch pane's screen (`conch read`) to the prompt, with autocomplete from `conch panes --json`, chips above the prompt and a live preview pane (`/pane-preview`). |
| `conch-process-dock` | A backgrounded dev server (`npm run dev &`, `run_in_background`) runs as a managed process instead: live log pane, ready detection, Restart / Stop chips, and `dock_start` / `dock_wait` / `dock_log` / `dock_stop` tools (`/dock`). |
| `conch-collision-guard` | Journals every edit to `~/.conch/mods/edits.jsonl`; an edit to a file another session changed in the last 30 minutes waits for Allow / Deny, with the other session's change in a pane. |
| `conch-cache-keeper` | A meter band: context used, the 5-hour and weekly limits, the prompt cache's warm countdown, and a toast before it goes cold; `/cache-keeper` (`/meters`) opens a Usage pane. |
| `conch-touch-map` | Every file the session read, edited or created, live in a pane (`/touched`), and `R n · E n · C n` above the prompt. |
| `conch-secret-shield` | Denies shell commands that would print a secret into the transcript (`kit secret get X` uncaptured, `cat .env`, `printenv`), masks credentials in tool output; red band on a deny, toast on a mask, `/shield` log. |
| `conch-detach` | `/detach` hands the conversation to a detached Conch agent that resumes it (`conch agent run --resume <session>`; a handoff brief via `--prompt-file` where conch is older), with Open / Follow and a pane that follows its output. |
| `conch-kit-guard` | kit's guard in-process: no git writes in a jj repo (with the jj command to use), and a session banner of kit machines and secret names that folds to a line; `/kit-guard` pane. A no-op where kit is not installed. |

`catalog.json` lists them for Conch's mod manager (name, title, description,
`defaultEnabled`).

## How Conch installs them

The app bundles this folder (Contents/Resources/claude-mods on the Mac,
/usr/lib/conch/claude-mods in the Linux packages, /app/lib/conch/claude-mods in
the Flatpak). At launch it copies it to `~/.conch/claude-mods` when the app
version changes, adds that folder as Claude Code's `conch` marketplace, and
installs once each mod `catalog.json` turns on by default; Settings › Claude
mods switches each one, on this Mac or a connected server it picks
(hut_core::claude_mods; src-tauri/src/claude_mods.rs). conch-server carries the
same folder in its binary (crates/hut-server/build.rs) and does the same on
every host it runs shells on, when its daemon starts, so a Claude session in a
pane on a remote host gets the mods from that host's Claude Code. A mod turned
off on a host stays off there across restarts and upgrades
(`~/.conch/claude-mods.json`). In Claude Code terms:

```sh
claude plugin marketplace add ~/.conch/claude-mods
claude plugin install conch-status-bridge@conch   # one per enabled mod
```

A marketplace that is a folder is read in place, so a new copy reaches running
sessions at `/reload-plugins`.

By hand, from a checkout: `claude --plugin-dir claude-mods/plugins/<mod>`
(repeat the flag for several), or the two commands above with this folder.

## Developing

Each mod's contract (`types/index.d.ts`) declares the `$.state` values it
keeps; tests are `tests/*.test.tsx`.

```sh
claude plugin validate claude-mods            # the marketplace and every mod
claude plugin validate claude-mods/plugins/<mod>
claude plugin test claude-mods/plugins/<mod>
```

`shared/conch.ts` is the one source of the Conch CLI helper; kit copies it into
each mod that drives Conch (`.devkit.toml`), since a mod imports only its own
files.
