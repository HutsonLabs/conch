import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, Timer } from 'claude-code'

import type { BridgeState, BridgeStatus } from '../types'
import { conchStatus, oneLine } from './conch'

const status = atom({ plugin: 'conch-status-bridge', key: 'status' } as const, {
  state: 'idle',
  since: 0,
} as BridgeStatus)
const now = atom({ plugin: 'conch-status-bridge', key: 'now' } as const, 0)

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

const LOOK: Record<BridgeState, { glyph: string; color: 'claude' | 'warning' | 'success' | 'error' | 'inactive' }> = {
  idle: { glyph: '○', color: 'inactive' },
  working: { glyph: '●', color: 'claude' },
  blocked: { glyph: '◐', color: 'warning' },
  done: { glyph: '✓', color: 'success' },
  error: { glyph: '✗', color: 'error' },
}

// Conch calls go one at a time, in order, and never hold a hook up.
let queue: Promise<unknown> = Promise.resolve()
let lastSent = ''
let ticker: Timer | undefined
let isInTurn = false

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

async function set($: Engine, change: (was: BridgeStatus) => BridgeStatus): Promise<void> {
  const next = await update($, status, change)
  send($, next)
}

function tick($: Engine, isOn: boolean): void {
  ticker?.cancel()
  ticker = undefined

  if (isOn) {
    ticker = $.clock.every(1000, () => {
      void $.clock.now().then(t => update($, now, () => t))
    })
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    const t = await $.clock.now()
    await set($, () => ({ state: 'idle', since: t }))

    return started
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      isInTurn = true
      const t = await $.clock.now()
      await update($, now, () => t)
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
    // The model asking the person a question blocks the turn on them.
    const isQuestion = e.tool === 'AskUserQuestion'
    await set($, was => ({
      ...was,
      state: isQuestion ? 'blocked' : 'working',
      ...(isQuestion ? { kind: 'question' as const } : { kind: undefined }),
      detail: isQuestion ? 'asks you a question' : detail,
    }))
    const ran = await next(e)

    if (isQuestion && isInTurn) {
      await set($, was => ({ ...was, state: 'working', kind: undefined, detail: 'answered' }))
    }

    return ran
  })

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
      await set($, was => (was.state === 'blocked' ? { ...was, state: 'working', kind: undefined } : was))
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

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const s = await read($, status)

    if (s.state === 'idle' || e.props.hasSurvey) {
      return next(e)
    }
    const { Box, Text } = $.ui.resolve(e)
    const look = LOOK[s.state]
    const t = await read($, now)
    const room = Math.max(20, e.props.bodyColumns - 2)
    const clock = s.state === 'working' || s.state === 'blocked' ? ` · ${elapsed(t - s.since)}` : ''
    const word = s.state === 'blocked' ? `blocked${s.kind === undefined ? '' : ` (${s.kind})`}` : s.state
    const detail = s.detail === undefined ? '' : ` · ${s.detail}`
    const line = `${word}${detail}`
    const cut = room - clock.length - 2

    return (
      <Box>
        <Text color={look.color}>{look.glyph} </Text>
        <Text>{line.length > cut ? `${line.slice(0, Math.max(0, cut - 1))}…` : line}</Text>
        <Text dimColor>{clock}</Text>
      </Box>
    )
  })
}
