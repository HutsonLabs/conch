import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, Timer } from 'claude-code'

import type { DeskContext, DeskRun, Pin } from '../types'
import { MERGE_PROMPT, RUNS, RUN_SCRIPT, current, endOf, failures, fixPrompt, jobId, lastLine, parseJobs, parsePins, parseStatus, pinPrompt, recent } from './desk'
import { clip } from './text'
import { drawBeacon, sidebarChanged, startSidebar } from './sidebar'

// How often kit is asked: its jobs often while one runs, its pins now and then.
const TICK_MS = 3000
const IDLE_TICKS = 3
const PIN_TICKS = 5
const CONTEXT_TICKS = 5
// What stands is asked once the other mods have had their session.start.
const CONTEXT_MS = 1500

const context = atom({ plugin: 'conch-kit-desk', key: 'context' } as const, null)
const pins = atom({ plugin: 'conch-kit-desk', key: 'pins' } as const, [], { shape: 'pins-1' })
const quietPins = atom({ plugin: 'conch-kit-desk', key: 'quietPins' } as const, [])
const jobs = atom({ plugin: 'conch-kit-desk', key: 'jobs' } as const, null, { shape: 'jobs-1' })
const runs = atom({ plugin: 'conch-kit-desk', key: 'runs' } as const, [], { shape: 'runs-1' })
const quietJobs = atom({ plugin: 'conch-kit-desk', key: 'quietJobs' } as const, [])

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
// When this session began: a job that had failed by then is no news.
let since = 0
// Why the last button did nothing.
let problem: string | undefined

// The repo, as `kit status` tells it, and what origin lacks of it. Null
// without kit.
async function loadContext($: Engine): Promise<DeskContext | null> {
  const status = await kit($, ['status', '--json'])
  const said = status === undefined ? null : parseStatus(status, await $.session.cwd())

  if (said === null) {
    return null
  }
  const ahead = await $.process
    .run(['git', 'rev-list', '--count', `origin/${said.branch}..${said.branch}`], { timeoutMs: 5000, ...(said.root === '' ? {} : { cwd: said.root }) })
    .catch(() => undefined)
  const count = ahead?.exitCode === 0 ? Number(ahead.stdout.trim()) : Number.NaN

  return { ...said, unpushed: Number.isInteger(count) ? count : null }
}

async function lookAtContext($: Engine): Promise<void> {
  const now = await loadContext($)

  // kit was there and didn't answer: what it last said stands.
  if (now !== null && JSON.stringify(now) !== JSON.stringify(await read($, context))) {
    await update($, context, () => now)
  }
}

// The pushes and releases under way, by their logs.
async function lookAtRuns($: Engine): Promise<void> {
  for (const run of (await read($, runs)).filter(one => one.state === 'running')) {
    const log = await $.fs.read(run.log).catch(() => '')
    const end = endOf(log)
    const at = await $.clock.now()
    const next: DeskRun =
      end === undefined ? { ...run, note: lastLine(log) } : { ...run, state: end.exitCode === 0 ? 'ok' : 'failed', note: end.note, finishedAt: at }

    if (next.state !== run.state || next.note !== run.note) {
      await update($, runs, list => list.map(one => (one.startedAt === run.startedAt ? next : one)))
    }

    if (end !== undefined) {
      await lookAtContext($)
    }
  }
}

async function startRun($: Engine, kind: string, argv: readonly string[]): Promise<void> {
  const now = await read($, context)

  if (now === null || (await read($, runs)).some(one => one.state === 'running')) {
    return
  }
  const startedAt = await $.clock.now()
  const home = await $.env.get('HOME')

  if (home === undefined || home === '') {
    throw new Error('no HOME to keep its log in')
  }
  // Not in the repo: a release wants a clean checkout.
  const log = `${home}/.conch/mods/kit-desk/${kind}-${startedAt}.log`
  // Both go from the main checkout, wherever the session works.
  const ran = await $.process.run(['sh', '-c', RUN_SCRIPT, log, ...argv], { cwd: now.root, timeoutMs: 10_000 })

  if (ran.exitCode !== 0) {
    throw new Error(clip(ran.stderr.trim(), 200) || `kit ${kind} did not start`)
  }
  await update($, runs, list => [...list, { kind, startedAt, state: 'running' as const, note: '', log }].slice(-10))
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

    await lookAtRuns($)

    if (n % CONTEXT_TICKS === CONTEXT_TICKS - 1) {
      await lookAtContext($)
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

// What failed and waits to be dealt with: jobs and the card's own runs alike.
async function failed($: Engine): Promise<{ id: string; kind: string; name: string; note: string; log?: string | undefined; at: number }[]> {
  const quiet = new Set(await read($, quietJobs))
  const now = await read($, context)

  return [
    ...failures(await read($, jobs), now?.worktree ?? null, since).map(j => ({
      id: jobId(j),
      kind: j.kind,
      name: j.name,
      note: j.state === 'lost' ? 'It stopped without a word.' : j.note || j.step,
      log: j.log,
      at: Math.round((j.finished ?? j.started) * 1000),
    })),
    ...(await read($, runs))
      .filter(one => one.state === 'failed')
      .map(one => ({ id: `${one.kind}:${one.startedAt}`, kind: one.kind, name: '', note: one.note, log: one.log, at: one.finishedAt ?? one.startedAt })),
  ].filter(one => !quiet.has(one.id))
}

async function card($: Engine): Promise<Record<string, unknown>> {
  const [now, said, mine] = [await read($, context), await read($, jobs), await read($, runs)]
  const fresh = new Set((await newPins($)).map(p => p.id))
  const at = await $.clock.now()
  const isRunning = mine.some(one => one.state === 'running')
  const isLanding = (said?.list ?? []).some(j => j.kind === 'merge' && j.state === 'running' && j.name === now?.worktree)

  return {
    repo: now?.repo ?? '',
    worktree: now?.worktree ?? null,
    isUnlanded: now?.isUnlanded === true,
    unpushed: now?.unpushed ?? null,
    // The buttons there is something to press for.
    actions:
      now === null
        ? []
        : [
            ...(now.isUnlanded && !isLanding ? ['merge'] : []),
            ...(now.unpushed !== 0 && !isRunning ? ['push'] : []),
            ...(now.canRelease && !isRunning ? ['release'] : []),
          ],
    pins: (await read($, pins)).slice(-20).map(p => ({ id: p.id, page: p.page, target: p.target, text: clip(p.text, 300), at: p.at, isNew: fresh.has(p.id) })),
    jobs: [
      ...mine
        .filter(one => one.state === 'running' || at - (one.finishedAt ?? 0) < 60_000)
        .map(one => ({ kind: one.kind, name: now?.repo ?? '', state: one.state, note: one.note, startedAt: one.startedAt, finishedAt: one.finishedAt ?? null })),
      // A release is kit's job too: said once.
      ...recent(said)
        .filter(j => !(j.kind === 'release' && mine.some(one => one.kind === 'release' && j.started * 1000 >= one.startedAt - 1000)))
        .map(j => ({
          kind: j.kind,
          name: j.name,
          state: j.state,
          note: j.state === 'running' ? j.step : j.note,
          startedAt: Math.round(j.started * 1000),
          finishedAt: j.finished === undefined ? null : Math.round(j.finished * 1000),
        })),
    ].slice(0, 8),
    failed: (await failed($)).slice(-6).map(({ id, kind, name, note, at: when }) => ({ id, kind, name, note, at: when })),
    problem: problem ?? null,
  }
}

async function onCard($: Engine, action: string, target: string | undefined): Promise<void> {
  problem = undefined
  const argv = Object.hasOwn(RUNS, action) ? RUNS[action] : undefined

  if (argv !== undefined) {
    try {
      await startRun($, action, argv)
    } catch (error) {
      problem = `kit ${action}: ${clip(error instanceof Error ? error.message : String(error), 200)}`
    }
  } else if (action === 'merge') {
    // While a turn runs, the prompt waits for its end.
    await $.prompt.submit({ text: MERGE_PROMPT })
  } else if (target !== undefined && action === 'work') {
    await workOn($, target)
  } else if (target !== undefined && action === 'dismiss') {
    await putAside($, target)
  } else if (target !== undefined && (action === 'fix' || action === 'drop')) {
    const job = (await failed($)).find(one => one.id === target)

    if (job === undefined) {
      return
    }

    if (action === 'fix') {
      await $.prompt.submit({ text: fixPrompt(job) })
    }
    await update($, quietJobs, was => [...was, target].slice(-100))
  }
}

export const register: Register = on => {
  drawBeacon(on)
  on('state.set', { plugin: 'conch-kit-desk', key: ['context', 'pins', 'quietPins', 'jobs', 'runs', 'quietJobs'] }, async ($, e, next) => {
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
    since = await $.clock.now()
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
