import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, Timer } from 'claude-code'

import type { BridgeMark, BridgeStatus } from '../types'
import { conchStatus, oneLine } from './conch'
import { drawBeacon, sidebarChanged, startSidebar } from './sidebar'

const status = atom({ plugin: 'conch-status-bridge', key: 'status' } as const, {
  state: 'idle',
  since: 0,
} as BridgeStatus)
const timeline = atom({ plugin: 'conch-status-bridge', key: 'timeline' } as const, [] as BridgeMark[])
const turnAt = atom({ plugin: 'conch-status-bridge', key: 'turnAt' } as const, 0)
// Turns this session, and the last tool: the card's.
const turns = atom({ plugin: 'conch-status-bridge', key: 'turns' } as const, 0)
const tool = atom({ plugin: 'conch-status-bridge', key: 'tool' } as const, '')
// collision-guard's Allow / Deny, waiting on the person (read only).
const collision = { plugin: 'conch-collision-guard', key: 'pending' } as const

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

// The state's name, as the timeline says it.
export function stateWord(s: Pick<BridgeStatus, 'state' | 'kind'>): string {
  return s.state === 'blocked' && s.kind !== undefined ? `blocked · ${s.kind}` : s.state
}

// Conch calls go one at a time, in order, and never hold a hook up.
let queue: Promise<unknown> = Promise.resolve()
let lastSent = ''
let lastState = ''
let ticker: Timer | undefined
let isInTurn = false

// Tells Conch, in order, never holding a hook up.
function send($: Engine, next: BridgeStatus): void {
  const msg = next.detail
  const key = JSON.stringify([next.state, next.kind, next.title, msg])

  if (key === lastSent) {
    return
  }
  lastSent = key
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

// A mark on the timeline for each new state of a turn.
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
  await update($, timeline, list => [...list, { at, state: s.state, label }].slice(-60))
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

// collision-guard waits on the person (or stopped waiting).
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
  on('state.set', { plugin: 'conch-status-bridge', key: ['status', 'timeline', 'turnAt', 'turns', 'tool'] }, async ($, e, next) => {
    const done = await next(e)
    sidebarChanged()

    return done
  }).catch(($, e, next) => next(e))

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    const t = await $.clock.now()
    await set($, () => ({ state: 'idle', since: t }))

    if (e.isInteractive) {
      startSidebar($, {
        mod: 'conch-status-bridge',
        report: () => card($),
      })
    }

    return started
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      isInTurn = true
      const t = await $.clock.now()
      await update($, turnAt, () => t)
      await update($, timeline, () => [])
      await update($, turns, n => n + 1)
      await set($, () => ({ state: 'working', title: oneLine(e.text, 60), since: t }))
      tick($, true)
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

  // Another mod waiting on the person blocks the turn on them too.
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

}
