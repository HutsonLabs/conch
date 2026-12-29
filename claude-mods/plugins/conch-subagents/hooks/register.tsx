import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, Timer } from 'claude-code'

import type { Seen } from '../types'
import { blank, editedBy, fitted, isLive, rowsOf, stepOf, trimmed } from './agents'
import { drawBeacon, sidebarChanged, startSidebar } from './sidebar'
import { clip } from './text'

type Engine = EngineInterface
type ToolInput = { tool: string } & Record<string, unknown>

const seen = atom({ plugin: 'conch-subagents', key: 'seen' } as const, [], { shape: 'seen-1' })
const isShown = atom({ plugin: 'conch-subagents', key: 'isShown' } as const, false)

const TICK_MS = 2000
// The most agents and steps the card is told of.
const CARD_AGENTS = 24
const CARD_STEPS = 8
const KEEP_STEPS = 20

let ticker: Timer | undefined
// The agent whose transcript the card has open, and why the last button failed.
let openId: string | undefined
let problem: string | undefined
let cwd = ''

async function change($: Engine, id: string, how: (was: Seen) => Seen): Promise<void> {
  const at = await $.clock.now()
  await update($, seen, list => {
    const was = list.find(a => a.id === id)

    return trimmed(was === undefined ? [...list, how(blank(id, at))] : list.map(a => (a.id === id ? how(a) : a)))
  })
  // Said here too: a write from a timer raises no state.set of the mod's own.
  sidebarChanged()
}

// What the engine says of its agents, over what the mod heard.
async function look($: Engine): Promise<void> {
  const [now, list] = [await $.clock.now(), await $.agent.list()]
  const by = new Map(list.map(a => [a.id, a]))
  await update($, seen, was => {
    const known = new Set(was.map(a => a.id))
    const all = [...was, ...list.filter(a => !known.has(a.id) && isLive(a.status)).map(a => blank(a.id, a.startTime))]

    return trimmed(
      all.map(a => {
        const e = by.get(a.id)

        if (e === undefined) {
          // Its task is gone, so it has ended, whatever was heard last.
          return isLive(a.status) ? { ...a, status: 'completed', endedAt: a.endedAt ?? now } : a
        }

        return {
          ...a,
          ...(e.parentId === undefined ? {} : { parent: e.parentId }),
          ...(e.model === undefined ? {} : { model: e.model }),
          ...(e.contextWindowSize === undefined ? {} : { window: e.contextWindowSize }),
          description: clip(e.description, 120),
          type: e.type,
          status: e.status,
          startedAt: e.startTime,
          tokens: e.tokenCount,
          ...(isLive(e.status) ? { endedAt: undefined } : { endedAt: a.endedAt ?? now }),
        }
      }),
    )
  })
  sidebarChanged()

  if (!(await read($, seen)).some(a => isLive(a.status))) {
    ticker?.cancel()
    ticker = undefined
  }
}

function watch($: Engine): void {
  ticker ??= $.clock.every(TICK_MS, () => void look($).catch(() => undefined))
}

const relative = (path: string) => (cwd !== '' && path.startsWith(`${cwd}/`) ? path.slice(cwd.length + 1) : path)

async function card($: Engine): Promise<Record<string, unknown>> {
  const list = await read($, seen)
  // The live ones first, so a long list loses ended ones.
  const told = [...list].sort((a, b) => Number(isLive(b.status)) - Number(isLive(a.status))).slice(0, CARD_AGENTS)
  let transcript = null

  if (openId !== undefined) {
    const id = openId
    const messages = await $.session.messages({ agentId: id }).catch(() => [])
    transcript = { id, rows: rowsOf(Array.isArray(messages) ? messages.slice(-40) : []) }
  }

  return fitted({
    agents: told.map(a => ({
      id: a.id,
      parent: a.parent ?? null,
      description: a.description,
      type: a.type,
      status: a.status,
      startedAt: a.startedAt,
      endedAt: a.endedAt ?? null,
      model: a.model ?? null,
      tokens: a.tokens,
      window: a.window ?? null,
      task: a.task ?? null,
      answer: a.answer ?? null,
      steps: a.steps.slice(-CARD_STEPS),
      calls: a.calls,
      files: a.files.slice(-20).map(relative),
      lastAt: a.lastAt,
    })),
    transcript,
    problem: problem ?? null,
  })
}

// The card's buttons. They act on this session's own subagents alone; a
// permission one waits for is answered in the terminal.
async function onCard($: Engine, action: string, target: string | undefined): Promise<void> {
  problem = undefined

  if (action === 'clear') {
    openId = undefined
    await update($, seen, list => list.filter(a => isLive(a.status)))

    return
  }
  const [id = '', ...words] = (target ?? '').split(' ')
  const agent = (await read($, seen)).find(a => a.id === id)

  if (agent === undefined) {
    return
  }

  if (action === 'transcript') {
    openId = openId === id ? undefined : id
  } else if (action === 'say' && words.length > 0) {
    const sent = await $.session.send({ to: { agentId: id }, text: words.join(' ') })
    problem = sent.isDelivered ? undefined : `The message wasn't delivered: ${clip(sent.reason, 200)}`
  } else if (action === 'stop' && isLive(agent.status)) {
    try {
      const ran = await $.tool.call({ tool: 'TaskStop', task_id: id })
      problem = ran.deny === undefined && ran.isError !== true ? undefined : `It wasn't stopped: ${clip(String(ran.deny ?? ran.text ?? 'the engine refused'), 200)}`
    } catch (error) {
      problem = `It wasn't stopped: ${clip(error instanceof Error ? error.message : String(error), 200)}`
    }
    await look($)
  }
}

export const register: Register = on => {
  drawBeacon(on)
  on('state.set', { plugin: 'conch-subagents', key: 'seen' }, async ($, e, next) => {
    const done = await next(e)
    sidebarChanged()

    return done
  }).catch(($, e, next) => next(e))

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    cwd = e.cwd
    // A fresh load has no link yet: nothing shows the card.
    await update($, isShown, () => false)

    if (e.isInteractive) {
      startSidebar($, {
        mod: 'conch-subagents',
        report: () => card($),
        act: (action, target) => onCard($, action, target),
        onShown: async shown => {
          await update($, isShown, () => shown)
        },
      })

      if ((await read($, seen)).some(a => isLive(a.status))) {
        watch($)
      }
    }

    return started
  })

  on('agent.spawn', async ($, e, next) => {
    const ran = await next(e)
    const id = ran.agentId

    if (id !== undefined) {
      await change($, id, was => ({
        ...was,
        status: 'running',
        endedAt: undefined,
        ...(e.resume === undefined ? { task: clip(e.prompt, 1200) } : {}),
        ...(was.description === '' ? { description: clip(e.description ?? '', 120), type: e.subagentType ?? '' } : {}),
        ...(e.parentAgentId === undefined ? {} : { parent: e.parentAgentId }),
      }))
      watch($)
    }

    return ran
  }).catch(($, e, next) => next(e))

  on('tool.call', async ($, e, next) => {
    const id = e.agentId

    if (id === undefined) {
      return next(e)
    }
    const input = e as unknown as ToolInput
    const at = await $.clock.now()
    await change($, id, was => ({ ...was, calls: was.calls + 1, lastAt: at, steps: [...was.steps, { at, label: stepOf(input) }].slice(-KEEP_STEPS) }))
    watch($)
    const ran = await next(e)
    const file = ran.deny === undefined && ran.isError !== true ? editedBy(input) : undefined
    const ended = await $.clock.now()
    await change($, id, was => ({ ...was, lastAt: ended, files: file === undefined || was.files.includes(file) ? was.files : [...was.files, file].slice(-60) }))

    return ran
  })

  on('turn.complete', async ($, e, next) => {
    const id = e.agentId

    if (id !== undefined) {
      const at = await $.clock.now()
      await change($, id, was => ({ ...was, lastAt: at, ...(e.answer.trim() === '' ? {} : { answer: clip(e.answer.trim(), 1500) }) }))
      watch($)
    }

    return next(e)
  })

  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear' || e.reason === 'resume') {
      openId = undefined
      await update($, seen, list => list.filter(a => isLive(a.status)))
    }

    return next(e)
  })
}
