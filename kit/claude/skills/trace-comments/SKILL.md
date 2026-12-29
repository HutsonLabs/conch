---
name: trace-comments
description: Watch and act on pin comments left on a repo's pages with kit trace (devkit's standard comment tool). Use when the user asks to monitor, watch, check or address comments/pins on a design site, mockup, prototype or dev page, says they left comments, asks whether comments are still being watched or where the latest ones are; also to set up kit trace (or its always-on service) for a repo.
---

# Pin comments (kit trace)

People review a page by pressing C, clicking an element (the one under the pointer is outlined
and labelled with its path; ⌥↑ while writing widens to its parent) and writing. Each comment is a
pin, stored per page (path + hash) and per view (e.g. a device), in the repo's
`<git-common-dir>/devkit/trace/comments.json`, shared by every workspace.

These are the user's standing defaults. Follow them without being told again.

## Is it running? Where?

    kit trace status        # service, URLs, open / claimed / done counts, whether a watcher is alive
    kit trace url           # the URL to give the user: Tailscale first, then LAN, then local
    kit trace service install   # serve the main checkout now, at every login, restarted if it dies

"Start the design site" means `kit trace service install` (once) and then `kit trace url`: give
the user that URL, which is the Tailscale `ip:port` when the repo's `[trace]` has
`host = "0.0.0.0"`. Never start a server by hand, with `&`, or by killing a port: the service
keeps it running. If `status` says nothing answers, run `kit trace service install` again and
read its log. Ports and what is served come from `[trace]` in `.devkit.toml`; without a `[trace]`
block, add one in the same change. A one-off preview of a workspace: `kit trace serve --port $(kit port)`.

"Is it still monitoring?" / "where were the latest comments?": answer with `kit trace status`
(the watcher line) and `kit trace comments --open` (each has `page` and `view`).

## Watch

Run `kit trace watch` (one JSON line per new comment; it beats a heartbeat that `status` reads)
under the Monitor tool from inside the repo, `timeout_ms` at its maximum, and re-arm it every
time it ends, for as long as the session lasts. Never poll with `sleep`. Tell the user it's
watching and give the `kit trace url`. Then take what is already open: `kit trace comments --open`.

## Each comment: one subagent, claimed, landed, then removed

A comment looks like
`{"id":"a1b2c3","page":"/#/item/m0","view":"tv","target":"tv: play","text":"…","x":0.12,"y":0.66,"element":{…}}`.
`page` and `view` say which screen; `target` names what was clicked; `element` (selector, tag,
id, classes, text, `path` as section › blocks › element, `rect`) is the quickest way to find it in
the source. `claimed_by` is set while an agent works on it.

The parent session (you) dispatches; it doesn't edit:

1. One fresh subagent per comment (Agent tool, `isolation: "worktree"`), up to 4 at once; more
   comments wait for a free slot. Related pins on the same element can share one subagent.
2. The subagent's first command is `kit trace claim <id> --by <its name>`. If the claim fails,
   another agent has it: return without doing anything.
3. Design first. If the repo has a design site / mockup and an app, the subagent changes the
   design (the page the comment is on) and lands that. Then, as a separate follow-up subagent,
   another lands the same change in the app. A comment on the app itself goes straight to step 4.
4. In the workspace: TDD where it's code (failing test, change, green), the narrowest check,
   commit with a meaningful message, `kit merge` (lands in local main; the service serves main
   and reloads open pages). Its merged workspace is removed when it finishes; `kit prune`
   catches any left behind.
5. Only after it is in main: `kit trace done <id> --note "what changed"` (short, in the user's
   terms), then `kit trace rm <id>`. The user wants landed comments gone from the page; the note
   stays in `events.jsonl` and in your chat summary. A comment that isn't landed is never
   marked done or removed; `kit trace unclaim <id>` if you give it up.
6. A comment that needs a decision (ambiguous, a choice between designs, a question back): the
   subagent doesn't guess. It unclaims and returns the question; you ask the user with
   AskUserQuestion, and may also leave it on the page: `kit trace note <id> "question"` (it
   stays open). Dispatch again once answered.
7. Say in chat what landed for each pin (page, change, commit), and what is waiting on the user.

`kit trace reopen <id>` undoes a done.
