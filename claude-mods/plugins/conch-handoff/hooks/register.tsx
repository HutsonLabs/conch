import { atom, read, update } from 'claude-code'
import type { EngineInterface, PluginOptions, Register, SessionMessage } from 'claude-code'

import type { Handoff } from '../types'
import {
  WRITE_PROMPT,
  bestOf,
  compose,
  continuePrompt,
  factsOf,
  fileName,
  isHandoffFile,
  missingSections,
  projectSlug,
  rewritePrompt,
  tailOf,
  withoutRequest,
} from './brief'
import { INK, clip } from './look'
import { drawBeacon, keepShown, pinStatus, sidebarChanged, startSidebar } from './sidebar'

// A card in Conch's sidebar stands in for the mod's rows, panes and status line.
const inSidebar = atom({ plugin: 'conch-handoff', key: 'inSidebar' } as const, false)

type Engine = EngineInterface

const FRESH: Handoff = { phase: 'watching', isOff: false, tokens: 0, window: 0, start: 0, latest: 0, count: 0, trail: [], held: 0 }
const handoff = atom({ plugin: 'conch-handoff', key: 'handoff' } as const, FRESH, { shape: 'handoff-1' })

// A pause between a turn's end and what the mod does next: the engine takes
// a prompt or a swap only once the turn is wholly over.
const SETTLE_MS = 300
const SWAP_TRIES = 8

const k = (tokens: number) => `${Math.round(tokens / 1000)}k`

type Limits = { startTokens: number; startPercent: number; latestPercent: number; keepDays: number }

export function limitsOf(options: PluginOptions): Limits {
  const number = (key: string, fallback: number) => {
    const value = Number(options[key])

    return Number.isFinite(value) && value > 0 ? value : fallback
  }

  return {
    startTokens: number('start_tokens', 300_000),
    startPercent: number('start_percent', 60),
    latestPercent: number('latest_percent', 75),
    keepDays: number('keep_days', 14),
  }
}

// The range a handoff happens in: it may start at `start`, and by `latest`
// the turn is ended for it. Both stay under the point where the engine would
// compact the conversation instead.
export function rangeOf(window: number, limits: Limits, compactsAt?: number): { start: number; latest: number } {
  const cap = compactsAt === undefined ? window : Math.min(window, compactsAt * 0.95)
  const latest = Math.min((window * limits.latestPercent) / 100, cap)

  return { start: Math.round(Math.min(limits.startTokens, (window * limits.startPercent) / 100, latest * 0.9)), latest: Math.round(latest) }
}

let limits = limitsOf({})
// The main conversation's running turn, and the one Claude writes the handoff in.
let turnId = ''
let writingTurn = ''
let attempt = 0
// What Claude replied with in that turn, a text per step.
let replies: string[] = []
let isOwnSwap = false
let compactsAt: { window: number; at: number | undefined } | undefined

async function set($: Engine, change: Partial<Handoff>): Promise<void> {
  await update($, handoff, was => ({ ...was, ...change }))
  // Said here too: a write from a timer raises no state.set of the mod's own.
  sidebarChanged()
}

async function status($: Engine): Promise<void> {
  const h = await read($, handoff)
  const text = h.isOff
    ? 'off · /handoff on'
    : h.blocked !== undefined
      ? 'unavailable · /handoff'
      : h.phase !== 'watching'
        ? 'handing off'
        : h.start > 0
          ? `${k(h.tokens)} of ${k(h.start)}${h.count > 0 ? ` · ${h.count} so far` : ''}`
          : undefined
  pinStatus($, text === undefined ? undefined : `⇄ handoff ${text}`)
}

// Reads the context's fill and starts waiting for the turn's end once it is
// in the range.
async function look($: Engine): Promise<Handoff> {
  const { context } = await $.session.usage()

  if (compactsAt?.window !== context.window) {
    const at = await $.session
      .usage({ breakdown: 'summary' })
      .then(usage => usage.context.breakdown?.autoCompactThreshold)
      .catch(() => undefined)
    compactsAt = { window: context.window, at }
  }
  const was = await read($, handoff)
  const tokens = context.tokens ?? 0
  const range = rangeOf(context.window, limits, compactsAt.at)
  // A fresh chat's own first fill. One that starts out near the range (a small
  // window, long instructions) has to grow by half first, or it would hand off
  // again at once, for ever.
  const floor = was.floor ?? (was.count > 0 && tokens > 0 ? tokens : undefined)
  const isIn = tokens >= Math.max(range.start, (floor ?? 0) * 1.5) && !was.isOff && was.blocked === undefined
  const phase = was.phase === 'watching' && isIn ? 'draining' : was.phase === 'draining' && !isIn ? 'watching' : was.phase
  await set($, { ...range, ...(floor === undefined ? {} : { floor }), tokens, window: context.window, phase, ...(phase === 'draining' && was.phase === 'watching' ? { held: 0 } : {}) })

  if (phase === 'draining' && was.phase === 'watching') {
    $.ui.toast(`Handoff at ${k(tokens)} tokens: a fresh chat takes over when this turn ends`)
  }
  await status($)

  return read($, handoff)
}

// Goes back to waiting for a turn's end: the next one tries again.
async function retryLater($: Engine, why: string): Promise<void> {
  writingTurn = ''
  await set($, { phase: 'draining' })
  await status($)
  $.ui.toast(`Handoff put off: ${why}. It tries again when the next turn ends`)
}

async function ask($: Engine, text: string): Promise<void> {
  writingTurn = ''
  const sent = await $.prompt.submit({ text })

  if (sent.drop !== undefined) {
    throw new Error(sent.drop)
  }
  // The submit resolves as its turn starts (one the person queued runs first).
  writingTurn = turnId
}

async function begin($: Engine, isForced = false): Promise<void> {
  const h = isForced ? await read($, handoff) : await look($)

  if (!isForced && h.phase === 'watching') {
    return
  }

  if (!(await $.session.surfaces()).includes('terminal')) {
    await set($, { phase: 'watching', blocked: 'a chat can only be swapped in a terminal session' })
    await status($)

    return
  }
  attempt = 1
  replies = []
  await set($, { phase: 'writing' })
  await status($)
  await ask($, WRITE_PROMPT)
}

async function subagentRows($: Engine, rows: readonly SessionMessage[]): Promise<SessionMessage[]> {
  const ids = [...new Set(rows.flatMap(row => row.toolUses.flatMap(use => (use.agentId === undefined ? [] : [use.agentId]))))]
  const read = await Promise.all(ids.slice(-30).map(agentId => $.session.messages({ agentId }).catch(() => [])))

  return read.flatMap(list => (Array.isArray(list) ? (list as SessionMessage[]) : []))
}

async function folder($: Engine): Promise<string> {
  const home = await $.env.get('HOME')

  if (home === undefined || home === '') {
    throw new Error('no HOME')
  }

  return `${home}/.conch/mods/handoff`
}

// Saves the handoff and reads it back; undefined where it could not be, and
// the fresh chat then has it from its prompt alone.
async function save($: Engine, name: string, text: string): Promise<string | undefined> {
  try {
    const dir = `${await folder($)}/${projectSlug(await $.session.root())}`
    await $.process.run(['mkdir', '-p', '-m', '700', dir], { timeoutMs: 5000 })
    const path = `${dir}/${name}`
    await $.fs.write(path, text)

    return (await $.fs.read(path)) === text ? path : undefined
  } catch {
    return undefined
  }
}

// Removes the handoff files past their days, and nothing else.
async function prune($: Engine): Promise<void> {
  try {
    const base = await folder($)
    const before = (await $.clock.now()) - limits.keepDays * 86_400_000

    for (const dir of (await $.fs.list(base)).filter(entry => entry.kind === 'dir' && !entry.isLink)) {
      for (const file of await $.fs.list(`${base}/${dir.name}`)) {
        if (file.kind === 'file' && !file.isLink && isHandoffFile(file.name) && file.mtimeMs < before) {
          await $.fs.remove(`${base}/${dir.name}/${file.name}`)
        }
      }
    }
  } catch {
    // No folder yet, or one that can't be read: nothing to remove.
  }
}

// Starts the fresh chat in this one's place. A dialog that is open holds the
// swap for a moment; a turn the person started in between puts it off.
async function swap($: Engine): Promise<{ isDone: true } | { isDone: false; why: string; isBusy: boolean }> {
  let why = ''
  const before = await $.session.id()

  for (let i = 0; i < SWAP_TRIES; i++) {
    try {
      isOwnSwap = true
      const loaded = await $.session.load({ messages: [] })

      if (loaded.skip === undefined) {
        return { isDone: true }
      }

      return { isDone: false, why: loaded.skip, isBusy: false }
    } catch (error) {
      why = String(error)
    } finally {
      isOwnSwap = false
    }

    // It can reject once the swap is made: the new chat stands.
    if ((await $.session.id()) !== before) {
      return { isDone: true }
    }

    if ((await $.session.info()).state?.status === 'busy' && turnId !== writingTurn) {
      return { isDone: false, why: 'a new turn started', isBusy: true }
    }
    await $.clock.sleep(1000)
  }

  return { isDone: false, why: clip(why, 160), isBusy: false }
}

async function finish($: Engine, reply: string, isWhole: boolean): Promise<void> {
  await set($, { phase: 'swapping' })
  const h = await read($, handoff)
  const cwd = await $.session.cwd()
  const session = await $.session.id()
  const rows = withoutRequest(await $.session.messages())
  const now = await $.clock.now()
  const text = compose({
    number: h.count + 1,
    at: new Date(now).toISOString(),
    session,
    cwd,
    transcript: await $.session.info().then(info => info.transcriptPath, () => undefined),
    tokens: h.tokens,
    window: h.window,
    text: isWhole ? reply : [reply.trim(), tailOf(rows)].filter(part => part !== '').join('\n\n'),
    facts: factsOf(rows, cwd, await subagentRows($, rows)),
    agents: await $.agent.list().catch(() => []),
    earlier: h.trail,
  })
  const path = await save($, fileName(now, session), text)
  const draft = await $.prompt.read()
  const swapped = await swap($)

  if (!swapped.isDone && swapped.isBusy) {
    return retryLater($, swapped.why)
  }

  if (!swapped.isDone) {
    // The work goes on where it is; the engine's own compaction takes over.
    await set($, { phase: 'watching', blocked: swapped.why })
    await status($)
    await $.prompt.submit({
      text: `The handoff to a fresh chat could not be made (${swapped.why}). Carry on here from your "Next steps". If nothing is left to do, or the next step needs the person's answer, say so and stop.`,
    })

    return
  }
  await update($, handoff, ({ floor: _, ...was }) => ({
    ...was,
    phase: 'watching' as const,
    tokens: 0,
    count: h.count + 1,
    trail: path === undefined ? h.trail : [...h.trail, path].slice(-50),
  }))
  sidebarChanged()
  await status($)

  // What the person had typed stays theirs to send.
  if (draft.text !== '' && (await $.prompt.read()).text === '') {
    await $.prompt.fill({ text: draft.text }).catch(() => undefined)
  }
  $.ui.toast(`Handoff ${h.count + 1}: this is a fresh chat${path === undefined ? '; the file could not be saved' : ''}`)
  await $.prompt.submit({ text: continuePrompt(text, path) })
  await prune($)
}

// The turn Claude wrote the handoff in has ended.
async function onReply($: Engine): Promise<void> {
  const reply = bestOf(replies)
  const missing = missingSections(reply)

  if (missing.length > 0 && attempt < 2) {
    attempt += 1

    return ask($, rewritePrompt(missing))
  }

  // Never stuck on a bad reply: the last messages go along with it.
  return finish($, reply, missing.length === 0)
}

function later($: Engine, work: () => Promise<void>): void {
  $.clock.after(SETTLE_MS, () => void work().catch((error: unknown) => retryLater($, clip(String(error), 120))))
}

async function card($: Engine): Promise<Record<string, unknown>> {
  const now = await read($, handoff)
  const file = now.trail.at(-1)

  return {
    phase: now.phase,
    isOff: now.isOff,
    blocked: now.blocked ?? null,
    usedK: Math.round(now.tokens / 1000),
    windowK: Math.round(now.window / 1000),
    startK: Math.round(now.start / 1000),
    latestK: Math.round(now.latest / 1000),
    count: now.count,
    held: now.held,
    file: file === undefined ? null : (file.split('/').pop() ?? file),
    keepDays: limits.keepDays,
  }
}

// `/handoff off`, `on` and `now`, the command's and the card's alike.
async function turnOff($: Engine): Promise<void> {
  await set($, { isOff: true, phase: 'watching' })
  writingTurn = ''
  await status($)
}

async function turnOn($: Engine): Promise<Handoff> {
  await update($, handoff, ({ blocked: _, ...was }) => ({ ...was, isOff: false }))

  return look($)
}

async function handOffNow($: Engine): Promise<boolean> {
  const { phase } = await read($, handoff)

  if (phase === 'writing' || phase === 'swapping') {
    return false
  }
  await look($)
  later($, () => begin($, true))

  return true
}

async function onCard($: Engine, action: string): Promise<void> {
  if (action === 'off') {
    await turnOff($)
  } else if (action === 'on') {
    await turnOn($)
  } else if (action === 'now') {
    await handOffNow($)
  }
}

export const register: Register = (on, options) => {
  drawBeacon(on)
  keepShown(on)
  limits = limitsOf(options)

  on('state.set', { plugin: 'conch-handoff', key: 'handoff' }, async ($, e, next) => {
    const done = await next(e)
    sidebarChanged()

    return done
  }).catch(($, e, next) => next(e))

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.command.register({
      name: 'handoff',
      argumentHint: '[now | on | off]',
      description: 'Hand this conversation to a fresh chat now, or turn the automatic handoff on or off',
    })
    // A reload in the middle of one: its timers are gone, so it starts over.
    await update($, handoff, was => ({ ...was, phase: 'watching' as const }))
    await status($)
    if (e.isInteractive) {
      startSidebar($, {
        mod: 'conch-handoff',
        report: () => card($),
        act: action => onCard($, action),
        onShown: async isShown => {
          await update($, inSidebar, () => isShown)
        },
      })
    }

    await prune($)

    return started
  })

  // The person's own /clear or /resume starts the count over.
  on('session.end', async ($, e, next) => {
    if (!isOwnSwap && (e.reason === 'clear' || e.reason === 'resume')) {
      writingTurn = ''
      await update($, handoff, () => FRESH)
      await status($)
    }

    return next(e)
  })

  on('command.run', { command: 'handoff' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()

    if (arg === 'off') {
      await turnOff($)

      return { text: 'Automatic handoff is off for this session. /handoff on turns it back on.' }
    }

    if (arg === 'on') {
      const h = await turnOn($)

      return { text: `Automatic handoff is on, from ${k(h.start)} tokens.` }
    }
    const h = await read($, handoff)

    if (arg === 'now') {
      return { text: (await handOffNow($)) ? 'Handing off to a fresh chat.' : 'A handoff is already being made.' }
    }

    if (arg !== '') {
      return { text: 'Usage: /handoff [now | on | off]' }
    }

    return {
      text: [
        h.isOff
          ? 'Automatic handoff is off. /handoff on turns it back on.'
          : h.blocked !== undefined
            ? `Automatic handoff can't run here: ${h.blocked}. /handoff on tries again.`
            : h.start === 0
              ? 'Automatic handoff is on.'
              : `Automatic handoff is on: from ${k(h.start)} tokens when the turn ends, by ${k(h.latest)} at the latest. Now at ${k(h.tokens)} of ${k(h.window)}.`,
        ...(h.count === 0 ? [] : [`${h.count} so far. The last one: ${h.trail.at(-1) ?? 'not saved'}`]),
      ].join('\n'),
    }
  })

  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) {
      turnId = e.turnId
    }

    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    if (e.agentId === undefined && e.index > 0) {
      const h = await read($, handoff)

      // The end of the range: every tool call so far has its result, and the
      // next request is not made.
      if (h.phase === 'draining' && h.tokens >= h.latest) {
        await set($, { phase: 'stopping' })
        await $.turn.abort({ turnId: e.turnId })
      }
    }
    const step = yield* next(e)

    if (e.agentId === undefined) {
      if (writingTurn === e.turnId) {
        replies.push(step.answer)
      }
      await look($)
    }

    return step
  })

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)

    if (e.agentId !== undefined) {
      return done
    }
    const { phase } = await read($, handoff)

    if (phase === 'writing' && e.turnId === writingTurn) {
      writingTurn = ''

      if (e.reason === 'aborted') {
        // The person's Esc.
        await retryLater($, 'stopped')
      } else {
        later($, () => onReply($))
      }
    } else if (phase === 'stopping' || (phase !== 'writing' && phase !== 'swapping' && e.reason === 'answer')) {
      if (phase === 'stopping') {
        await set($, { phase: 'draining' })
      }
      later($, () => begin($))
    }

    return done
  })

  // From the start of the range no new subagent starts. Those at work, a
  // resumed one and a running workflow's go on.
  on('agent.spawn', async ($, e, next) => {
    const { phase } = await read($, handoff)

    if (phase === 'watching' || e.workflow !== undefined || e.resume !== undefined) {
      return next(e)
    }
    await update($, handoff, was => ({ ...was, held: was.held + 1 }))

    return {
      deny: 'conch-handoff: this conversation is about to continue in a fresh chat, so no new subagent starts now. Finish what this turn can do without one and leave the rest for the next chat.',
    }
  }).catch(($, e, next) => next(e))

  // The handoff is a reply: a tool call could wait on a permission no one is
  // there to give.
  on('tool.call', async ($, e, next) => {
    if (e.agentId === undefined && writingTurn !== '' && writingTurn === turnId) {
      return { deny: 'conch-handoff: reply with the handoff as text, without tools.' }
    }

    return next(e)
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    // Not `h`: that is what the JSX below compiles to.
    const now = await read($, handoff)

    if (now.phase === 'watching' || e.props.hasSurvey || (await read($, inSidebar))) {
      return next(e)
    }
    const { Box, Text } = $.ui.resolve(e)
    const doing = {
      draining: 'a fresh chat takes over when this turn ends',
      stopping: 'ending this turn between steps',
      writing: 'writing the handoff',
      swapping: 'starting the fresh chat',
    }[now.phase]
    const held = now.held === 0 ? '' : ` · ${now.held} new subagent${now.held === 1 ? '' : 's'} held`

    return (
      <Box>
        <Text wrap="truncate">
          <Text color={INK.violet}> ⇄ handoff</Text>
          {` ${doing}`}
          <Text dimColor>{` · ${k(now.tokens)} of ${k(now.window)}${held} · /handoff off`}</Text>
        </Text>
      </Box>
    )
  })
}
