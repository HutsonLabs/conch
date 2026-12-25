# Conch's Claude Code mods

A Claude Code plugin marketplace named `conch`: the mods below, each a plugin whose
hooks are one TypeScript module (`hooks/hooks.json` → `hooks/register.tsx`).
Inside a Conch pane they talk to Conch through the `conch` CLI; anywhere else
the Conch parts stay quiet and the rest still works.

| Mod | What it does |
| --- | --- |
| `conch-status-bridge` | Tells Conch what this pane's Claude is doing (`conch status working\|blocked\|done\|error`, with `--kind permission\|question`; blocked too while another mod's pane waits on the person, collision-guard's Allow / Deny), a tinted status band (state · current tool · elapsed), a `conch ● working` status line, and a Turn timeline pane (`/timeline`) that opens as a turn starts. |
| `conch-pane-mentions` | `@pane:<name>` attaches another Conch pane's screen (`conch read`) to the prompt: each pane has a unique name (its title, then its folder, then its id's tail), autocomplete from `conch panes --json`, a chip as the mention is typed and after it is sent, and a live preview pane that opens on send (`/pane-preview` lists the panes, `/pane-preview <name>` shows one). |
| `conch-process-dock` | A backgrounded dev server (`npm run dev &`, `run_in_background`) runs as a managed process instead, named for what it runs (`dev`, `http.server :8765`): its log pane opens as it is taken over, ready detection, a chip row with Restart / Stop, pid and uptime, a status line entry, and `dock_start` / `dock_wait` / `dock_log` / `dock_stop` tools (`/dock`). A reload of the mod ends the processes it held (Claude Code's rule for `$.process.open`); the new load starts again what was up. |
| `conch-collision-guard` | Journals every edit to `~/.conch/mods/edits.jsonl` under the session's title; an edit to a file another session changed in the last 30 minutes waits for Allow / Deny on an amber band, with the other session's change in a pane (or, where none fits, the engine's question and the diff a line to a row); the band then says what was decided. A background session no one watches pauses the edit once and says so. |
| `conch-cache-keeper` | A meter band: context used, the 5-hour and weekly limits (a window the engine doesn't report is left out), the prompt cache's countdown (seconds under ten minutes; a 1-hour cache too), and a toast before it goes cold; `/cache-keeper` (`/meters`) opens a Usage pane. |
| `conch-touch-map` | Every file the session read, edited or created (Bash's plain reads and writes too: `cat f`, `> f`, `>> f`, `tee f`, `sed -i … f`), each with its last action, in a pane that opens at the first file (`/touched`), and `R n · E n · C n` above the prompt. |
| `conch-secret-shield` | Denies shell commands that would print a secret into the transcript (`kit secret get X` uncaptured, `cat .env`, `printenv`), masks credentials in tool output; a red band on a deny, a toast on a mask, a status line count, `/shield` log. |
| `conch-detach` | `/detach` hands the conversation to a detached Conch agent that resumes it (`conch agent run --resume <session>`; a handoff brief via `--prompt-file` where conch is older) and opens a pane that follows its output; Open shows it in a new Conch pane, Follow here. |
| `conch-kit-guard` | What kit's guard says about git and jj in a jj repo, shown: a git write (or a jj command that would open an editor) is denied with kit's own reason, the deny row offering the jj command to Use (into the prompt), Copy or Dismiss, and the guard's pane opening on a deny. The rules are kit's alone: the mod asks `kit hook guard --explain` about a command that names git or jj, and lists `--rules` in `/kit-guard`; where kit is too old to say, or in a subagent (whose folder a mod isn't told), kit's own hook decides as ever. Also a session banner of kit machines, secret names and the repo's jj change that folds to a line after a moment or at the first prompt. A no-op where kit is not installed. |
| `conch-kit-desk` | Off until turned on. kit beside the chat: a new `kit trace` pin is announced with Work on this, which puts it in the prompt to read and send; landings (`kit merge`, the stop hooks' too), `kit release`, `kit verify` and `kit run` show a row while they go and for half a minute after (`kit jobs`); `/kit-desk` opens a pane of pins, jobs and what the session has to work with (release, trace, and the machines and secret names unless `conch-kit-guard` shows them). A reply over kit's length cap is folded where it stands, with Show all, and Claude is not asked to write it again; kit still saves it to `.responses/`. A no-op where kit is not installed, and in `claude -p`. |
| `conch-handoff` | Off until turned on. Hands a long conversation to a fresh chat with nobody asked: from 300k tokens (or 60% of the window, if that is first) no new subagent starts and the turn may end; a turn still running at 75% is ended between two steps. Claude then writes a handoff, the mod checks it, adds what it counted (messages, files touched, skills, links, tools, running subagents), saves it to `~/.conch/mods/handoff/<project>/` (kept 14 days), starts a fresh chat in the same pane and sends it there. Running subagents move along and report to the new chat. It repeats until `/handoff off`; `/handoff` says where it stands, `/handoff now` does one at once. The numbers are the plugin's options (`start_tokens`, `start_percent`, `latest_percent`, `keep_days`). Only in a terminal session. |
| `conch-chat` | Off until turned on. The session as a chat in Conch's window: a Chat / Terminal switch in the top bar, the conversation (Markdown, tool calls with their diffs), a prompt box with `/command` and `@file` completion, Stop, and Claude's questions. Permissions are answered in the terminal. In `claude agents` too, for the session a tab has open. The terminal keeps running underneath. Draws nothing in the terminal itself. |

Panes a mod opens by itself (the timeline on a turn, the dock on a takeover,
the touch map on its first file, the guard on a deny) are opened unasked:
Claude Code places them from 144 columns (110 once the person has opened that
pane), and narrower they wait undrawn while the band carries the news. One
the person closed stays closed for the session; its command opens it again,
asked, at any width, and brings it to the front (`focus`). Panes the person
asks for (the preview on a prompt with `@pane:`, the follow pane after
`/detach`) open at any width.

## In Conch's sidebar

While a Conch window that has the card sidebar shows the session's pane, each
mod's card there (ui/src/claudeModsBar.js) stands in for what it draws in the
terminal: its rows above the prompt, its status line entry and the panes it
opens by itself are left out. Only the drawing moves; denies, masking, the
journal, handoffs and tools work the same, and a command typed for a pane
(`/timeline`, `/touched`, `/dock`…) still opens it.

Each mod holds `conch mod link <mod>` open for its session
(`shared/sidebar.ts`): reports go in as JSON lines, and out come whether a card
stands in for it (`shown`) and the card's buttons (`act`). The host's
conch-server, or the app for its own machine's panes, connects to those links
(src-tauri/crates/conch-server/src/mods.rs; the messages and the rule are
hut-proto's `mods.rs`), so it works for local panes, over SSH and in `conch
web`. The terminal has the mod back whenever no window shows its card: outside
Conch, with an older Conch at either end, and when the window or its connection goes, at once
where the connection ends and within 15 seconds where it just goes quiet.

On an iPad the button and the sidebar are the Mac's, closed until asked for. On
a phone the Claude button is on the session screen, under ⋯, and opens a sheet
with Chat / Terminal, Mods settings and the cards (ui/src/mobileMods.js); Settings ›
Claude mods there switches a connected server's mods. The cards stand in for the
terminal only while that screen is up, and an edit collision-guard holds opens
the sheet by itself.

A session in `claude agents` runs under Claude Code's own daemon, in no pane.
Its mods link by its job instead (`conch mod link <mod> --job <id>`, once
`conch panes --json` says `jobs: 1`), and one of them writes a dim
`conch:<job id>` at the start of the session's status line. The page reads it
off the pane that has the session open (ui/src/claudeJob.js) and shows that
session's cards; on the list of agents it says to open one. `conch-detach` has
no card there: the session is detached already. Settings › Claude mods can also
turn the agent view off on a host (Claude Code's `disableAgentView`).

An edit collision-guard holds is answered where the person is: on the card
(which opens the sidebar if it was closed), moving to the terminal's pane if the
window goes and back when it returns. After 15 minutes on a card the terminal
asks as well, since the engine lets a tool call's hook wait on anything else for
only 20. A narrow terminal's question is Claude Code's own dialog, which only
the terminal can answer; the card then says so.

A report carries no secret's value: every text in it goes through
`$.session.redact` first, a screen attached with `@pane:` is counted and never
sent, and kit's secrets are a number.

## The chat view

`conch-chat` has no card. While a tab shows its session as a chat
(ui/src/claudeChat.js), the mod reports the conversation over the same link;
until then its report is one short line. It opens on the terminal, and stays
there until the person picks Chat.

- **Rows** come from `$.session.messages`, credentials taken out of each whole
  text before it is cut. The view says how far it has come, and only later rows
  are sent, so a long chat costs its last lines. Streaming text goes out word by
  whole word, at most every 400 ms. Earlier rows and cut text come when asked for.
- **A prompt** is typed into the pane by Conch, so it is the person's own: the
  mod says the prompt box is empty with nothing over it, the text goes in as one
  paste, the mod sees the box hold exactly that, and only then comes Enter. With
  a draft in the terminal, a dialog up, or shell mode on, nothing is typed and
  the chat says why. (History search and the ctrl+o transcript look like an idle
  prompt to a mod; the second look is what catches them.)
- **A question** (AskUserQuestion) is asked in the chat while every view of the
  pane is a chat, for up to 15 minutes; otherwise, and when that ends, Claude
  Code's own dialog asks. **A permission** is answered in the terminal.
- **A background session** (`claude agents`) has its chat in the tab that has it
  open. That tab can move to another session under a prompt being typed, so the
  page checks which one it shows before the paste and again before Enter, and a
  draft never follows to another session. The list of agents has no chat.
- **In the terminal only:** other dialogs (`/config`, `/resume`), pasted images,
  `!` commands, a panel a command draws, and subagents' own
  conversations. Thinking shows only where Claude Code gives a mod its text:
  2.1.355 hands over the kept block empty.

## Panes and names

The pane a session runs in is the one `conch panes --json` marks `here` (the
pane whose shell is an ancestor of the `conch` process), not the pane id in the
environment: a daemon or background job a pane started inherits that id, and
must not retitle that pane's tab or claim its name (`shared/conch.ts`; status
updates pass `conch status --here`, which refuses another pane's). An older
conch that lists no shells is taken at the environment's word.

`conch agent run` is conch-server's too (a hidden verb beside the pane
verbs): the same spawn as the app's CLI (`hut_core::agents`, `claude` from
PATH, `~/.conch/agents/<id>/`), so `/detach` works in any Conch pane, on the
Mac and on a remote host, without the app's CLI on PATH.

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
same folder in its binary (crates/conch-server/build.rs) and does the same on
every host it runs shells on, when its daemon starts, so a Claude session in a
pane on a remote host gets the mods from that host's Claude Code. A mod turned
off on a host stays off there across restarts and upgrades
(`~/.conch/claude-mods.json`). In Claude Code terms:

```sh
claude plugin marketplace add ~/.conch/claude-mods
claude plugin install conch-status-bridge@conch   # one per enabled mod
```

A marketplace that is a folder is read in place, so a new copy reaches running
sessions at `/reload-plugins`. The copy gives every mod the Conch version it
came with (`plugin.json` and `marketplace.json`; the `0.1.0` in this folder is
only the source's), so `claude plugin list` says which release a mod is from.

The mods reach Conch through the `conch` command in the pane's shell (`conch
panes`, `conch mod link`): holders put `~/.conch/bin` first on its PATH, where
conch-server's daemon links `conch` to itself and the app links it to its own
binary when nothing working is there. The newest version on the host keeps the
link: an older client's server may take it, and the newer one takes it back. A
mod that finds a `conch` without `mod link` asks again every 30 seconds.

They stay separate plugins rather than one: Claude Code gives each plugin one row
above the prompt, one status line and one on/off switch, and each mod draws its
own row and has its own switch in Settings › Claude mods.

By hand, from a checkout: `claude --plugin-dir claude-mods/plugins/<mod>`
(repeat the flag for several), or the two commands above with this folder.

## Developing

`shared/` holds the files every mod carries a copy of (`.devkit.toml`
`[[copy]]`): edit them there. `$` may be handed to a function by name only, so
the helpers are functions, and a mod's callbacks close over `session.start`'s.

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
