// A mod's line to Conch's own chrome: the card that stands in for its bands,
// panes and status line while a Conch window with the sidebar shows the pane
// this session runs in.
//
// `conch mod link <mod>` is held open for the session. Reports go in, a JSON
// line each; out come whether a card stands in for the mod now (`shown`) and
// the card's buttons (`act`). The mod draws in the terminal whenever it isn't
// shown: outside Conch, under a Conch without `mod link`, while no window
// shows the pane, while a phone does, and from the moment the link ends.
//
// A background session (`claude agents`) runs under Claude Code's daemon, in no
// pane. Its links go by its job (`--job`), and one of its mods, whichever the
// links pick, writes `conch:<job>` at the start of the status line: how the pane
// that has the session open knows it (ui/src/claudeJob.js).
//
// The source of truth is claude-mods/shared/sidebar.ts; kit copies it
// verbatim into each plugin's hooks/sidebar.ts (.devkit.toml [[copy]]), since
// a plugin may import only its own files.
import type { Child, EngineInterface, On, PaneOpenArgs, Timer } from 'claude-code'

type Engine = EngineInterface

export type Report = Record<string, unknown>

// The mod's side, each closing over session.start's `$` (the engine's loader
// lets `$` be handed to a function by name only, never to a callback).
export type SidebarOptions = {
  // The plugin's name.
  mod: string
  // What the card shows now (ui/src/claudeModsModel.js lists the shapes).
  report: () => Promise<Report>
  // A card's button.
  act?: (action: string, target: string | undefined) => Promise<void>
  // A card started or stopped standing in for the mod: it keeps this in its
  // own state, so its bands draw again.
  onShown: (isShown: boolean) => Promise<void>
  // No card in a background session: there is nothing for it to do there.
  isForegroundOnly?: boolean
}

// Reports go out at most this often.
const SETTLE_MS = 120
const RETRY_MS = 10_000
// How soon to ask again when the pane's `conch` is one from before `mod link`.
const OLD_CONCH_MS = 30_000
const MAX_CARRY = 64 * 1024

// Whether `conch panes --json` says this process runs in a pane, under a
// conch that has `mod link`. (An older one may open an unknown word as a file.)
export function canLink(stdout: string): boolean {
  return hereRow(stdout)?.mods === 1
}

function isList(stdout: string): boolean {
  try {
    return Array.isArray(JSON.parse(stdout))
  } catch {
    return false
  }
}

function hereRow(stdout: string): { mods?: unknown } | undefined {
  try {
    const rows: unknown = JSON.parse(stdout)

    return Array.isArray(rows) ? rows.find((row: { here?: unknown } | null) => row?.here === true) : undefined
  } catch {
    return undefined
  }
}

// Whether that conch links a background session's mods (`mod link --job`).
export function canLinkJob(stdout: string): boolean {
  try {
    const rows: unknown = JSON.parse(stdout)

    return Array.isArray(rows) && rows.some((row: { jobs?: unknown } | null) => row?.jobs === 1)
  } catch {
    return false
  }
}

// The job of a background session. A `claude` started from a shell in one
// inherits its folder, but not the kind.
export function jobOf(kind: string | undefined, dir: string | undefined): string | undefined {
  const id = dir?.split('/').pop()

  return kind === 'bg' && id !== undefined && /^[0-9a-f]{8}$/.test(id) ? id : undefined
}

export type LinkLine = { shown?: boolean; beacon?: boolean; act?: { action: string; target?: string } }

export function parseLine(line: string): LinkLine {
  try {
    const v = JSON.parse(line) as { shown?: unknown; beacon?: unknown; act?: { action?: unknown; target?: unknown } }
    const action = v.act?.action
    const target = v.act?.target

    return {
      ...(typeof v.shown === 'boolean' ? { shown: v.shown } : {}),
      ...(typeof v.beacon === 'boolean' ? { beacon: v.beacon } : {}),
      ...(typeof action === 'string' ? { act: { action, ...(typeof target === 'string' ? { target } : {}) } } : {}),
    }
  } catch {
    return {}
  }
}

let options: SidebarOptions | undefined
let child: Child | undefined
let shown = false
let sent = ''
// This background session's job, and whether this mod writes it on screen.
let job: string | undefined
let hasBeacon = false
let timer: Timer | undefined
// Arms the next report, by the session's own `$`: a timer made in a hook goes
// with that hook's dispatch.
let arm: (() => Timer) | undefined
let statusText: string | undefined
// The panes this mod opened by itself, closed when a card takes over.
const unasked = new Set<string>()
const masked = new Map<string, string>()

// Whether a card stands in for the mod now.
export function isInSidebar(): boolean {
  return shown
}

// From session.start, of a session a person sees. Never holds it up.
export function startSidebar($: Engine, mine: SidebarOptions): void {
  if (options === undefined) {
    options = mine
    void run($, mine).catch(() => undefined)
  }
}

// /clear, /resume and the like start the mod's state over in the same process,
// with no session.start. The link goes on and says `shown` only when it
// changes, so the mod is told again here that its card still stands in.
export function keepShown(on: On): void {
  on('classic.SessionStart', async ($, e, next) => {
    const done = await next(e)

    if (shown) {
      await options?.onShown(true).catch(() => undefined)
    }

    return done
  }).catch(($, e, next) => next(e))
}

// The session's job at the start of its status line, from this mod when the
// links picked it: dim text, since Claude Code draws no link where a session's
// environment names no terminal, and a daemon's names none. Stays while cards
// stand in, for the next pane that opens the session.
export function drawBeacon(on: On): void {
  on('ui.render', { component: 'StatusLine' }, ($, e, next) => {
    if (!hasBeacon || job === undefined) {
      return next(e)
    }
    const mark = `\u001b[2mconch:${job}\u001b[22m`
    const { text } = e.props

    return next({ ...e, props: { ...e.props, text: text === null || text === '' ? mark : `${mark} ${text}` } })
  })
}

function setBeacon($: Engine, has: boolean): void {
  if (has !== hasBeacon) {
    hasBeacon = has
    $.ui.invalidate('ui.render')
  }
}

async function run($: Engine, mine: SidebarOptions): Promise<void> {
  arm = () =>
    $.clock.after(SETTLE_MS, () => {
      timer = undefined
      void publish($).catch(() => undefined)
    })
  job = jobOf(await $.env.get('CLAUDE_CODE_SESSION_KIND'), await $.env.get('CLAUDE_JOB_DIR'))

  if (job !== undefined && mine.isForegroundOnly === true) {
    return
  }
  const pane = (await $.env.get('CONCH_PANE_ID')) || (await $.env.get('HUT_PANE'))

  // A background session's is only inherited, or missing: any pane may show it.
  if (job === undefined && (pane === undefined || pane === '')) {
    return
  }

  for (;;) {
    // Asked each time: an upgrade under a running session changes the answer.
    const listed = await $.process.run(['conch', 'panes', '--json'], { timeoutMs: 5000 })

    if (listed.exitCode !== 0 || (job === undefined ? hereRow(listed.stdout) === undefined : !isList(listed.stdout))) {
      return
    }

    if (!(job === undefined ? canLink(listed.stdout) : canLinkJob(listed.stdout))) {
      // An older conch: a client on an older release put its own there, and
      // a newer server or app takes the place back.
      await new Promise<void>(resolve => {
        $.clock.after(OLD_CONCH_MS, resolve)
      })
      continue
    }
    await hold($, mine).catch(() => undefined)
    child = undefined
    setBeacon($, false)
    await show($, mine, false)
    // It ended under a session still running.
    await new Promise<void>(resolve => {
      $.clock.after(RETRY_MS, resolve)
    })
  }
}

// One link, until it ends.
async function hold($: Engine, mine: SidebarOptions): Promise<void> {
  const { token } = await $.process.open({ argv: ['conch', 'mod', 'link', mine.mod, ...(job === undefined ? [] : ['--job', job])] })
  child = token
  sent = ''
  sidebarChanged()
  let carry = ''

  for (;;) {
    const piece = await $.process.read({ token })

    if ('exit' in piece) {
      return
    }

    if (piece.stream !== 'stdout' || !('text' in piece)) {
      continue
    }
    const lines = (carry + piece.text).split('\n')
    carry = (lines.pop() ?? '').slice(-MAX_CARRY)

    for (const line of lines) {
      const said = parseLine(line)

      if (said.shown !== undefined) {
        await show($, mine, said.shown)
      }

      if (said.beacon !== undefined) {
        setBeacon($, said.beacon)
      }

      if (said.act !== undefined) {
        // Not waited for: a restart takes seconds, and the next line may say
        // the card is gone.
        void mine
          .act?.(said.act.action, said.act.target)
          .catch(() => undefined)
          .then(() => sidebarChanged())
      }
    }
  }
}

async function show($: Engine, mine: SidebarOptions, isShown: boolean): Promise<void> {
  if (isShown === shown) {
    return
  }
  shown = isShown

  if (statusText !== undefined) {
    $.ui.status(isShown ? undefined : statusText)
  }

  if (isShown) {
    for (const id of unasked) {
      await $.ui.close({ id }).catch(() => undefined)
    }
    unasked.clear()
  }
  await mine.onShown(isShown)
}

// Something the card shows changed.
export function sidebarChanged(): void {
  if (child !== undefined && timer === undefined) {
    timer = arm?.()
  }
}

async function publish($: Engine): Promise<void> {
  const token = child

  if (token === undefined || options === undefined) {
    return
  }
  const text = JSON.stringify({ report: await mask($, await options.report()) })

  if (text !== sent) {
    sent = text
    await $.process.send({ token, text: `${text}\n` })
  }
}

// Every text through the engine's credential finder: a report leaves the
// terminal, and nothing in it may be a secret's value. One that can't be
// checked isn't sent.
async function mask($: Engine, value: unknown): Promise<unknown> {
  if (typeof value === 'string') {
    // Too short, or plain words: no credential.
    if (value.length < 8 || /^[a-z ·-]*$/i.test(value)) {
      return value
    }
    let out = masked.get(value)

    if (out === undefined) {
      out = await $.session.redact(value.slice(0, 2000)).catch(() => '[not shown]')

      if (masked.size > 2000) {
        masked.clear()
      }
      masked.set(value, out)
    }

    return out
  }

  if (Array.isArray(value)) {
    const out: unknown[] = []

    for (const one of value) {
      out.push(await mask($, one))
    }

    return out
  }

  if (typeof value === 'object' && value !== null) {
    const out: Report = {}

    for (const [key, one] of Object.entries(value)) {
      out[key] = await mask($, one)
    }

    return out
  }

  return value
}

// The mod's status line, pinned only while no card says it.
export function pinStatus($: Engine, text: string | undefined): void {
  statusText = text

  if (!shown) {
    $.ui.status(text)
  }
}

// A pane the mod opens by itself: not while a card stands in for it.
export async function openByItself($: Engine, pane: PaneOpenArgs): Promise<void> {
  if (shown) {
    return
  }
  unasked.add(pane.id)
  await $.ui.open(pane)
}

// The person asked for the pane: it is theirs, and stays.
export function paneAsked(id: string): void {
  unasked.delete(id)
}
