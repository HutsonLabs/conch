import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, Timer } from 'claude-code'

import type { DeskContext, Pin } from '../types'
import { ACTIONS, current, parse, parseJobs, parsePins, pinPrompt } from './desk'
import { clip } from './text'
import { drawBeacon, sidebarChanged, startSidebar } from './sidebar'

// How often kit is asked: its jobs often while one runs, its pins now and then.
const TICK_MS = 3000
const IDLE_TICKS = 3
const PIN_TICKS = 5
// What stands is asked once the other mods have had their session.start.
const CONTEXT_MS = 1500

const context = atom({ plugin: 'conch-kit-desk', key: 'context' } as const, null)
const pins = atom({ plugin: 'conch-kit-desk', key: 'pins' } as const, [], { shape: 'pins-1' })
const quietPins = atom({ plugin: 'conch-kit-desk', key: 'quietPins' } as const, [])
const jobs = atom({ plugin: 'conch-kit-desk', key: 'jobs' } as const, null, { shape: 'jobs-1' })

type Engine = EngineInterface

async function kit($: Engine, args: string[]): Promise<string | undefined> {
  try {
    const ran = await $.process.run(['kit', ...args], { timeoutMs: 8000 })

    return ran.exitCode === 0 ? ran.stdout : undefined
  } catch {
    return undefined
  }
}

let ticker: Timer | undefined
let ticks = 0
let isLooking = false
// kit's pins were read once: what is there from the start is no news.
let hasPins = false

// The repo, as `kit status` tells it. Null without kit.
async function loadContext($: Engine): Promise<DeskContext | null> {
  const status = await kit($, ['status', '--json'])

  if (status === undefined) {
    return null
  }
  const repo = parse(status) as { name?: unknown; release?: unknown; trace?: unknown } | undefined

  return {
    repo: typeof repo?.name === 'string' ? repo.name : '',
    canRelease: typeof repo?.release === 'string',
    hasTrace: typeof repo?.trace === 'string',
  }
}

async function lookAtJobs($: Engine): Promise<void> {
  const was = await read($, jobs)
  const said = parseJobs((await kit($, ['jobs', '--json'])) ?? '') ?? null
  const isSame = JSON.stringify(said?.list) === JSON.stringify(was?.list)

  // Its clock alone moved: that counts only while a job is current.
  if (!isSame || current(was).length > 0) {
    await update($, jobs, () => said)
  }
}

async function lookAtPins($: Engine): Promise<void> {
  const open = parsePins((await kit($, ['trace', 'comments', '--open'])) ?? '', await $.clock.now())

  if (open === undefined) {
    return
  }
  const known = new Set((await read($, pins)).map(p => p.id))
  const fresh = open.filter(p => !known.has(p.id))

  if (!hasPins) {
    hasPins = true
    await update($, quietPins, was => [...new Set([...was, ...open.map(p => p.id)])].slice(-200))
  }

  if (fresh.length > 0 || open.length !== known.size) {
    await update($, pins, () => open)
  }
}

async function look($: Engine): Promise<void> {
  if (isLooking) {
    return
  }
  isLooking = true

  try {
    const n = ticks++

    if (n % IDLE_TICKS === 0 || current(await read($, jobs)).length > 0) {
      await lookAtJobs($)
    }

    if (n % PIN_TICKS === 0 && (await read($, context))?.hasTrace === true) {
      await lookAtPins($)
    }
  } finally {
    isLooking = false
    // A write from a timer raises no state.set of the mod's own.
    sidebarChanged()
  }
}

async function newPins($: Engine): Promise<Pin[]> {
  const quiet = new Set(await read($, quietPins))

  return (await read($, pins)).filter(p => !quiet.has(p.id))
}

async function putAside($: Engine, id: string): Promise<void> {
  await update($, quietPins, was => [...was.filter(q => q !== id), id].slice(-200))
}

// Into the prompt, for the person to read and send; what they had typed stays.
async function workOn($: Engine, id: string): Promise<void> {
  const pin = (await read($, pins)).find(p => p.id === id)

  if (pin === undefined) {
    return
  }
  const draft = (await $.prompt.read()).text
  const text = pinPrompt(pin)
  const done = await $.prompt.fill(draft.trim() === '' ? { text, mode: 'replace' } : { text: `\n\n${text}`, mode: 'append' })

  if (done.isFilled) {
    await putAside($, id)
  }
}

async function card($: Engine): Promise<Record<string, unknown>> {
  const [now, said] = [await read($, context), await read($, jobs)]
  const fresh = new Set((await newPins($)).map(p => p.id))

  return {
    repo: now?.repo ?? '',
    // What Quick Actions may offer: only in a repo kit knows.
    actions: now === null || now.repo === '' ? [] : ['merge', 'push', ...(now.canRelease ? ['release'] : [])],
    pins: (await read($, pins)).slice(-20).map(p => ({ id: p.id, page: p.page, target: p.target, text: clip(p.text, 300), at: p.at, isNew: fresh.has(p.id) })),
    jobs: (said?.list ?? []).slice(0, 8).map(j => ({
      kind: j.kind,
      name: j.name,
      state: j.state,
      note: j.state === 'running' ? j.step : j.note,
      startedAt: Math.round(j.started * 1000),
      finishedAt: j.finished === undefined ? null : Math.round(j.finished * 1000),
    })),
  }
}

async function onCard($: Engine, action: string, target: string | undefined): Promise<void> {
  const ask = Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : undefined

  if (ask !== undefined) {
    // Claude runs it, so a conflict or a failed check is worked on in the
    // chat. While a turn runs, the prompt waits for its end.
    await $.prompt.submit({ text: ask })
  } else if (target !== undefined && action === 'work') {
    await workOn($, target)
  } else if (target !== undefined && action === 'dismiss') {
    await putAside($, target)
  }
}

export const register: Register = on => {
  drawBeacon(on)
  on('state.set', { plugin: 'conch-kit-desk', key: ['context', 'pins', 'quietPins', 'jobs'] }, async ($, e, next) => {
    const done = await next(e)
    sidebarChanged()

    return done
  }).catch(($, e, next) => next(e))

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    // `claude -p` has nobody to show a pin to.
    if (!e.isInteractive || (await kit($, ['--version'])) === undefined) {
      return started
    }
    startSidebar($, {
      mod: 'conch-kit-desk',
      report: () => card($),
      act: (action, target) => onCard($, action, target),
    })
    $.clock.after(CONTEXT_MS, () => {
      void loadContext($)
        .then(now => update($, context, () => now))
        .catch(() => undefined)
        .then(() => look($))
        .catch(() => undefined)
      ticker ??= $.clock.every(TICK_MS, () => void look($).catch(() => undefined))
    })

    return started
  })

}
