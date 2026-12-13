# Switching a repo to kit trace

Paste the prompt below into a Claude Code session started in the repo you want to switch. It works
on any repo, on macOS (launchd) or Linux (systemd), and assumes devkit is installed there (`kit`,
Bun, the `trace-comments` skill).

What "switched" means: the pages people review (design sites, mockups, prototypes, docs sites,
internal tools) are served by `kit trace` from a `[trace]` block in `.devkit.toml`, always on
(`kit trace service install`), reachable from other machines (`host = "0.0.0.0"`), and the repo
has no trace/comment tool or page server of its own (claude/CLAUDE.md, "Pages people review…").

## The prompt

```text
Switch this repo to devkit's kit trace for every page people review, and remove any repo-local
trace/comment tool or page server. Read the `trace-comments` skill and the header of
~/code/term.hut/kit/trace/server.ts first ([trace] keys: root, mounts, routes, proxy, port, host;
window.devkitTrace = { view, root }; data-devkit-trace-pill).

1. Survey (read only), then tell me the plan in a few lines before changing anything:
   - Review pages: which dirs (design/, mockups/, site/, prototype, docs site, an internal app) and
     how they're served today (serve script / server file / Vite / Hugo; port; static roots; any
     dynamic endpoints beyond static files; a build step).
   - Existing trace/comment tools: overlay scripts (trace.js/css), /__trace endpoints, Vite trace
     plugins, trace-wait/trace-status scripts, comment agents, comments.json/events.jsonl, service
     units (launchd plists, systemd units) that run them. Grep for every reference (README,
     CLAUDE.md/AGENTS.md, package.json scripts, build scripts, eslint/.gitignore, tests, app code).
     Tell a review tool apart from product features that happen to say "comment" or "trace"
     (document comments, OpenTelemetry/Playwright traces): leave those alone.
   - .devkit.toml (exists? existing [trace]?), the integration branch (`kit main`), dirty files.
   - Ports in use (`lsof -nP -iTCP -sTCP:LISTEN` / `ss -ltn`) and the [trace] ports of the other
     repos on this machine, so the new port is unique.
   If there are no pages anyone reviews, say so and stop. If something is a judgment call (a tool
   wired into shipped code, comments that may matter, a shared/team repo), ask me first.

2. Convert, in one worktree subagent, landed with `kit merge`:
   - [trace] block: root (static dirs, in order) and mounts; or proxy = "http://127.0.0.1:PORT" over
     a server that must stay (plain HTTP, no websockets: proxy a build/preview server, not Vite HMR);
     an explicit unique `port` (without one it falls back to 12049 and collides); host = "0.0.0.0".
     Built pages: keep the build as a [[derive]], never commit the output.
   - Dynamic endpoints the old server answered move into a `routes` file
     (export default (req, ctx) => Response | undefined), and the old server goes.
   - Delete the old trace tool and every reference to it; pages that hardcoded its script lose the
     tag (kit trace injects /__trace/client.js). Device frames / app windows set window.devkitTrace.
     Behaviour keyed on the old tool (e.g. pausing a poll-reload while commenting) keys on
     window.__devkitTraceOn?.() instead.
   - Update docs that told people how to run the old server or tool.
   - Narrowest check that covers it, a meaningful commit, `kit merge`.

3. Run it, from the main checkout:
   - Stop and remove any old launchd/systemd unit that ran the old server or tool.
   - `kit trace service install`, then `kit trace status` (service running, answering on the port).
   - Migrate open comments from the old store by POSTing each to the service's /__trace/comments
     (page, view, x, y, target, text); archive stale ones and say how many.
   - Open `kit trace url`, check a page shows the Comment pill and takes a pin, delete the test pin.

4. Report: the URL, what was removed, comments migrated, anything left for me to decide.
```

## Notes

- One repo per session. In a repo shared with a team, the change lands on the local integration
  branch; pushing it is a separate decision.
- A native app's in-app overlay (SwiftUI, etc.) can't be served by kit trace; keep it.
- After switching, `kit trace watch` (see the `trace-comments` skill) picks up new pins.
