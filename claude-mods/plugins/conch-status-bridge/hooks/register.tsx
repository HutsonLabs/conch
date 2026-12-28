import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, Timer } from 'claude-code'

import type { BridgeMark, BridgeState, BridgeStatus } from '../types'
import { conchPane, conchStatus, oneLine } from './conch'
import { BAND, INK, clip, clock } from './look'
import { drawBeacon, keepShown, openByItself, paneAsked, pinStatus, sidebarChanged, startSidebar } from './sidebar'

const PLUGIN = 'conch-status-bridge'
const PANE = 'turn'
const PANE_TITLE = 'Turn timeline'

const status = atom({ plugin: 'conch-status-bridge', key: 'status' } as const, {
  state: 'idle',
  since: 0,
} as BridgeStatus)
const now = atom({ plugin: 'conch-status-bridge', key: 'now' } as const, 0)
const timeline = atom({ plugin: 'conch-status-bridge', key: 'timeline' } as const, [] as BridgeMark[])
const turnAt = atom({ plugin: 'conch-status-bridge', key: 'turnAt' } as const, 0)
const isPaneClosed = atom({ plugin: 'conch-status-bridge', key: 'isPaneClosed' } as const, false)
// Turns this session, and the last tool: the card's.
const turns = atom({ plugin: 'conch-status-bridge', key: 'turns' } as const, 0)
const tool = atom({ plugin: 'conch-status-bridge', key: 'tool' } as const, '')
const isInConch = atom({ plugin: 'conch-status-bridge', key: 'isInConch' } as const, false)
// collision-guard's Allow / Deny, waiting on the person (read only).
const collision = { plugin: 'conch-collision-guard', key: 'pending' } as const

// A card in Conch's sidebar stands in for the mod's rows, panes and status line.
const inSidebar = atom({ plugin: 'conch-status-bridge', key: 'inSidebar' } as const, false)

type Engine = EngineInterface

// What a tool call is about, in a few words: `Bash: npm test`, `Edit: cli.rs`.
export function toolLabel(e: { tool: string } & Record<string, unknown>): string {
  const base = (path: unknown) => (typeof path === 'string' ? (path.split('/').pop() ?? path) : '')
  const arg =
    typeof e.command === 'string'
      ? e.command
      : typeof e.file_path === 'string'
        ? base(e.file_path)
        : typeof e.notebook_path === 'string'
          ? base(e.notebook_path)
          : typeof e.pattern === 'string'
            ? e.pattern
            : typeof e.url === 'string'
              ? e.url
              : typeof e.description === 'string'
                ? e.description
                : ''
  const name = e.tool.startsWith('mcp__') ? (e.tool.split('__').pop() ?? e.tool) : e.tool

  return arg === '' ? name : `${name}: ${oneLine(arg, 48)}`
}

export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const m = Math.floor(s / 60)

  return m >= 60 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m` : `${m}:${String(s % 60).padStart(2, '0')}`
}

export const LOOK: Record<BridgeState, { glyph: string; ink: string; band: string; tab: string }> = {
  idle: { glyph: '○', ink: INK.gray, band: BAND.quiet, tab: 'tab ✳' },
  working: { glyph: '●', ink: INK.yellow, band: BAND.working, tab: 'tab ◐' },
  blocked: { glyph: '◆', ink: INK.orange, band: BAND.blocked, tab: 'tab marked' },
  done: { glyph: '✓', ink: INK.green, band: BAND.done, tab: 'tab ✳ · notified' },
  error: { glyph: '✗', ink: INK.red, band: BAND.error, tab: 'tab ✗' },
}

// The state's name as the band and the status line say it.
export function stateWord(s: Pick<BridgeStatus, 'state' | 'kind'>): string {
  return s.state === 'blocked' && s.kind !== undefined ? `blocked · ${s.kind}` : s.state
}

// The pinned status line under the prompt: `conch ● working`.
export function statusLine(s: Pick<BridgeStatus, 'state' | 'kind'>): string {
  return `conch ${LOOK[s.state].glyph} ${stateWord(s)}`
}

// Conch calls go one at a time, in order, and never hold a hook up.
let queue: Promise<unknown> = Promise.resolve()
let lastSent = ''
let lastState = ''
let ticker: Timer | undefined
let isInTurn = false

// Tells Conch (in order, never holding a hook up) and pins the status line.
function send($: Engine, next: BridgeStatus): void {
  const msg = next.detail
  const key = JSON.stringify([next.state, next.kind, next.title, msg])

  if (key === lastSent) {
    return
  }
  lastSent = key
  pinStatus($, statusLine(next))
  queue = queue
    .then(() =>
      conchStatus($, next.state, {
        ...(next.kind === undefined ? {} : { kind: next.kind }),
        ...(next.title === undefined ? {} : { title: next.title }),
        ...(msg === undefined ? {} : { msg }),
      }),
    )
    .catch(() => undefined)
}

// A mark on the timeline for each new state of a turn, with what Conch is
// sent for it (nothing outside Conch).
async function mark($: Engine, s: BridgeStatus): Promise<void> {
  const stateKey = `${s.state}/${s.kind ?? ''}`

  if (stateKey === lastState) {
    return
  }
  lastState = stateKey

  if (!isInTurn && s.state === 'idle') {
    return
  }
  const at = await $.clock.now()
  const label = s.detail === undefined ? stateWord(s) : `${stateWord(s)} · ${oneLine(s.detail, 60)}`
  const sent = (await read($, isInConch)) ? `7501 ${stateWord(s)}` : undefined
  await update($, timeline, list => [...list, { at, state: s.state, label, ...(sent === undefined ? {} : { sent }) }].slice(-60))
}

async function set($: Engine, change: (was: BridgeStatus) => BridgeStatus): Promise<void> {
  const next = await update($, status, change)
  await mark($, next)
  // Said here too: a write from a timer raises no state.set of the mod's own.
  sidebarChanged()
  send($, next)
}

function tick($: Engine, isOn: boolean): void {
  ticker?.cancel()
  ticker = undefined

  if (isOn) {
    ticker = $.clock.every(1000, () => {
      void $.clock.now().then(t => update($, now, () => t))
      void pollCollision($)
    })
  }
}

// collision-guard's pending state, read each second of a turn as well as
// heard as it is set (state.set below): whichever comes first.
let heldPath: string | null = null

async function pollCollision($: Engine): Promise<void> {
  const pending = (await $.state.get(collision)).value ?? null
  const path = pending === null ? null : pending.path

  if (path !== heldPath) {
    heldPath = path
    await heldByCollision($, pending)
  }
}

// The timeline opens beside the transcript by itself once a turn starts,
// where the terminal has room (unasked, the engine places it from 144
// columns, 110 once the person opened it; below that it waits undrawn and the
// band carries the state). Never again once the person closed it.
async function openUnasked($: Engine): Promise<void> {
  if (await read($, isPaneClosed)) {
    return
  }

  if ((await $.ui.panes()).some(p => p.id === PANE)) {
    return
  }
  await openByItself($, { id: PANE, title: PANE_TITLE })
}

// collision-guard's pane waits on the person (or stopped waiting).
async function heldByCollision($: Engine, pending: { path: string } | null): Promise<void> {
  if (!isInTurn) {
    return
  }

  if (pending !== null) {
    const file = pending.path.split('/').pop() ?? pending.path
    await set($, was => ({ ...was, state: 'blocked', kind: 'question', detail: `collision · ${file} waits for your Allow / Deny`, isHeldByMod: true }))
  } else {
    await set($, was => (was.isHeldByMod === true ? { ...was, state: 'working', kind: undefined, detail: 'answered', isHeldByMod: false } : was))
  }
}

async function card($: Engine): Promise<Record<string, unknown>> {
  const s = await read($, status)
  const marks = await read($, timeline)

  return {
    state: s.state,
    kind: s.kind ?? null,
    detail: s.detail ?? null,
    title: s.title ?? 'Claude Code',
    tool: (await read($, tool)) || null,
    since: s.since,
    session: (await $.session.id()).slice(0, 8),
    turns: await read($, turns),
    inTurn: isInTurn,
    turnAt: await read($, turnAt),
    marks: marks.slice(-30).map(m => ({ at: m.at, state: m.state, label: m.label })),
    model: await $.session.model().catch(() => null),
    version: await $.session.version().then(
      v => v.version,
      () => null,
    ),
  }
}

export const register: Register = on => {
  drawBeacon(on)
  keepShown(on)
  on('state.set', { plugin: 'conch-status-bridge', key: ['status', 'timeline', 'turnAt', 'turns', 'tool'] }, async ($, e, next) => {
    const done = await next(e)
    sidebarChanged()

    return done
  }).catch(($, e, next) => next(e))

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    const t = await $.clock.now()
    await $.command.register({
      name: 'turn-timeline',
      aliases: ['timeline'],
      description: 'Show the Turn timeline: this turn as Conch heard it (working, blocked, done)',
    })
    await update($, isInConch, () => false)
    await set($, () => ({ state: 'idle', since: t }))
    const pane = await conchPane($)
    await update($, isInConch, () => pane !== undefined)

    if (e.isInteractive) {
      startSidebar($, {
        mod: 'conch-status-bridge',
        report: () => card($),
        onShown: async isShown => {
          await update($, inSidebar, () => isShown)
        },
      })
    }

    return started
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      isInTurn = true
      const t = await $.clock.now()
      await update($, now, () => t)
      await update($, turnAt, () => t)
      await update($, timeline, () => [])
      await update($, turns, n => n + 1)
      await set($, () => ({ state: 'working', title: oneLine(e.text, 60), since: t }))
      tick($, true)
      await openUnasked($).catch(() => undefined)
    }

    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    if (e.agentId !== undefined || !isInTurn) {
      return next(e)
    }
    const detail = toolLabel(e as { tool: string } & Record<string, unknown>)
    await update($, tool, () => detail)
    // The model asking the person a question blocks the turn on them.
    const isQuestion = e.tool === 'AskUserQuestion'
    await set($, was => ({
      ...was,
      state: isQuestion ? 'blocked' : 'working',
      ...(isQuestion ? { kind: 'question' as const } : { kind: undefined }),
      detail: isQuestion ? 'asks you a question' : detail,
      isHeldByMod: false,
    }))
    const ran = await next(e)

    if (isQuestion && isInTurn) {
      await set($, was => ({ ...was, state: 'working', kind: undefined, detail: 'answered' }))
    }

    return ran
  })

  // Another mod's pane waiting on the person blocks the turn on them too.
  on('state.set', { plugin: 'conch-collision-guard', key: 'pending' }, async ($, e, next) => {
    const done = await next(e)
    await pollCollision($).catch(() => undefined)

    return done
  }).catch(($, e, next) => next(e))

  on('session.state', async ($, e, next) => {
    if (isInTurn && e.status === 'waiting') {
      const isPermission = e.waitingFor === 'permission prompt' || e.waitingFor === 'sandbox request'
      await set($, was => ({
        ...was,
        state: 'blocked',
        kind: isPermission ? 'permission' : 'question',
        detail: isPermission ? `${was.detail ?? 'a tool'} needs permission` : `waits on you (${e.waitingFor ?? 'input'})`,
      }))
    } else if (isInTurn && e.status === 'busy') {
      await set($, was => (was.state === 'blocked' && was.isHeldByMod !== true ? { ...was, state: 'working', kind: undefined } : was))
    }

    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId !== undefined) {
      return next(e)
    }
    isInTurn = false
    tick($, false)
    const t = await $.clock.now()
    await update($, now, () => t)
    const firstLine = oneLine(e.answer.split('\n').find(line => line.trim() !== '') ?? '', 120)

    if (e.reason === 'error') {
      await set($, was => ({ ...was, state: 'error', kind: undefined, detail: 'the turn ended on an error' }))
    } else if (e.reason === 'refusal') {
      await set($, was => ({ ...was, state: 'error', kind: undefined, detail: 'the model declined' }))
    } else if (e.reason === 'aborted' || e.isAborted) {
      await set($, was => ({ ...was, state: 'idle', kind: undefined, detail: 'interrupted' }))
    } else {
      await set($, was => ({ ...was, state: 'done', kind: undefined, detail: firstLine === '' ? 'done' : firstLine }))
    }

    return next(e)
  })

  on('session.end', async ($, e, next) => {
    tick($, false)
    isInTurn = false
    send($, { state: 'idle', since: 0 })
    await queue

    return next(e)
  })

  on('command.run', { command: 'turn-timeline' }, async $ => {
    await update($, isPaneClosed, () => false)
    paneAsked(PANE)
    // Asked: placed at any width, and brought to the front (focus raises it).
    const opened = await $.ui.open({ id: PANE, title: PANE_TITLE, focus: true })
    const s = await read($, status)

    return { text: opened.isPlaced ? 'Turn timeline opened.' : `Turn timeline: ${stateWord(s)}${s.detail === undefined ? '' : ` · ${s.detail}`}.` }
  })

  on('ui.close', async ($, e, next) => {
    if (e.id === PANE && e.origin.kind === 'person') {
      await update($, isPaneClosed, () => true)
    }

    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const s = await read($, status)

    if (s.state === 'idle' || e.props.hasSurvey || (await read($, inSidebar))) {
      return next(e)
    }
    const { Box, Text } = $.ui.resolve(e)
    const look = LOOK[s.state]
    const t = await read($, now)
    const isConch = await read($, isInConch)
    const room = Math.max(20, e.props.bodyColumns - 2)
    const clockText = s.state === 'working' || s.state === 'blocked' ? ` · ${elapsed(t - s.since)}` : ''
    const right = isConch ? `Conch: ${look.tab} · Sessions` : ''
    const word = stateWord(s)
    const detail = s.detail === undefined ? '' : ` · ${s.detail}`
    const showRight = right !== '' && room - right.length - 4 >= word.length + clockText.length + 24
    const cut = room - 3 - word.length - clockText.length - (showRight ? right.length + 2 : 0)

    return (
      <Box backgroundColor={look.band} justifyContent="space-between" width={e.props.bodyColumns}>
        <Text>
          <Text color={look.ink}>{`▌${look.glyph} `}</Text>
          <Text color={look.ink} bold>
            {word}
          </Text>
          <Text>{clip(detail, Math.max(0, cut))}</Text>
          <Text dimColor>{clockText}</Text>
        </Text>
        {showRight && <Text dimColor>{`${right} `}</Text>}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const s = await read($, status)
    const marks = await read($, timeline)
    const start = await read($, turnAt)
    const isConch = await read($, isInConch)
    const look = LOOK[s.state]
    const rows = Math.max(4, (e.viewport?.rows ?? 24) - 6)
    const room = Math.max(16, e.props.bodyColumns - 2)

    return (
      <Box flexDirection="column" height="100%">
        <Text dimColor>{isConch ? 'mirrored to Conch as it happens' : 'not in a Conch pane: nothing is sent'}</Text>
        <Box flexDirection="column" flexGrow={1}>
          {marks.length === 0 && <Text dimColor>no turn yet</Text>}
          {marks.slice(-Math.floor(rows / 2)).map(m => (
            <Box flexDirection="column">
              <Text>
                <Text dimColor>{`${clock(m.at - start)} `}</Text>
                <Text color={LOOK[m.state].ink}>{`${LOOK[m.state].glyph} `}</Text>
                {clip(m.label, room - 8)}
              </Text>
              {m.sent !== undefined && <Text dimColor>{`     ⇢ ${m.sent}`}</Text>}
            </Box>
          ))}
        </Box>
        <Text>
          <Text color={look.ink}>{`${look.glyph} `}</Text>
          {stateWord(s)}
          <Text dimColor>{`  ·  /timeline · ${PLUGIN}`}</Text>
        </Text>
      </Box>
    )
  })
}
