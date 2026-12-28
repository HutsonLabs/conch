// conch-chat: this session as a chat in Conch's own window
// (ui/src/claudeChat.js), over the live session. The terminal keeps running
// underneath and stays the session's own: the chat reads the conversation
// from the engine, and what the person writes there is typed into this pane
// by Conch, so it is their prompt like any other (`@file`, `/command`).
//
// A background session (`claude agents`) has its chat in the pane that has it
// open. That pane can move to another session, so the page types only while
// the pane still shows this one, and Enter follows only this box's own word.
//
// The report (`conch mod link conch-chat`), while no chat view is open:
//   { v, session, cwd, state, waitingFor, open: false }
// and while one is (it says `watch` every few seconds):
//   + { epoch, upto, base, rows, first, total, hasEarlier, live, ask, model,
//       mode, shell, turnAt, sent, reply, whole, commands }
// A view says how far it has come (`upto`, back as `watch`'s rev), and only
// the rows after that are sent: a long chat costs its last lines, not itself.
//
// Its acts, one short line each:
//   watch  <viewer>:<epoch>:<rev>    a view is open, and has the rows to rev
//   leave  <viewer>
//   page   <n>                       the rows before row n
//   whole  <n>:<part>                a part that was cut, whole
//   commands                         the slash commands
//   ready  <nonce>                   may a prompt be typed now?
//   check  <nonce>:<hash>            is this text, and only it, in the box?
//   stop                             end the turn
//   answer <id>:<json>               the question's picks, [[0],[1,2],"own words"]
//   pass   <id>                      ask it in the terminal instead
import type { Child, CommandInfo, EngineInterface, Register, Timer } from 'claude-code'

import type { ChatWhy } from '../types'
import { Conversation, bytes, isPasted, pack, rowsFor, userPart } from './rows'
import type { Extra } from './rows'
import { drawBeacon, isInSidebar, keepShown, sidebarChanged, startSidebar } from './sidebar'

type Engine = EngineInterface

const TICK_MS = 400
// A view that says nothing this long is gone (it says so every 5 s).
const LEASE_MS = 15_000
// How much of a report the rows may take, and the whole of it.
const ROOM = 44_000
const ROWS_ROOM = 30_000
const FIRST_ROWS = 40
const PAGE_ROWS = 30
const LIVE_CHARS = 5000
// How long a question waits on the chat before the terminal asks it.
const ASK_MS = 15 * 60_000

type Reply = { nonce: string; ok: boolean; why?: ChatWhy }
type Question = { question: string; header: string; multiSelect?: boolean; options?: { label: string; description?: string }[] }
type Live = { id: string; text: string; think: string; tool: string; isDone: boolean }

const chat = new Conversation()
const extra: Extra = { thinking: new Map(), meta: new Set() }
const viewers = new Map<string, { epoch: number; rev: number; floor: number; until: number }>()
let session = ''
let cwd = ''
let state = 'idle'
let waitingFor: string | undefined
let mode = ''
let isShell = false
let turnId: string | undefined
let turnAt = 0
let live: Live | undefined
let liveWire: Record<string, unknown> | null = null
let asked: { id: string; questions: Question[]; child: Child } | undefined
let sent = 0
// Built-in commands and their output, to add after the rows before them.
let printed: string[] = []
let reply: Reply | null = null
let page: { from: number; to: number; until: number } | undefined
let whole: { n: number; p: number; until: number } | undefined
let commands: { list: [string, string][]; until: number } | undefined
// Something was said since the last read.
let isDirty = true
// The rows held are another conversation's: start them over.
let isStale = true
let syncing: Promise<void> | undefined
let ticker: Timer | undefined

const isWatched = (now: number) => {
  for (const [id, v] of viewers) {
    if (v.until <= now) {
      viewers.delete(id)
    }
  }

  return viewers.size > 0
}

// Reads what was said since the last read. A row that is gone (/clear, a
// compaction, a rewind) starts the rows over.
async function readRows($: Engine): Promise<void> {
  const mask = (text: string) => $.session.redact(text).catch(() => '[not shown]')

  session = await $.session.id()

  if (chat.last !== undefined && !isStale) {
    let more = await $.session.messages({ after: chat.last })

    if (!Array.isArray(more)) {
      // For a moment only, maybe: a row still landing.
      await $.clock.sleep(250)
      more = await $.session.messages({ after: chat.last })
    }

    if (Array.isArray(more)) {
      await chat.add(more, extra, mask)

      return
    }
    isStale = true
  }
  const all = await $.session.messages({ last: 1000 })

  if (Array.isArray(all)) {
    if (isStale) {
      chat.reset((await $.clock.now()) % 1_000_000_000)
      isStale = false
    }
    await chat.add(all, extra, mask)
    chat.hasEarlier = all.length >= 1000
  }
}

async function sync($: Engine): Promise<void> {
  if (syncing !== undefined) {
    return syncing
  }
  isDirty = false
  syncing = readRows($)
    .then(async () => {
      const list = printed
      printed = []

      for (const text of list) {
        const part = userPart(text)

        if (part !== undefined) {
          const shown = await $.session.redact(part.text.slice(0, 20_000)).catch(() => '[not shown]')
          chat.push(part.k === 'note' ? 'note' : 'user', [{ ...part, text: shown }])
        }
      }
    })
    .catch(() => {
      isDirty = true
    })
    .finally(() => {
      syncing = undefined
    })

  return syncing
}

// The answer as it streams, up to the last blank: a word (a key, a token)
// goes out only once it is whole.
async function drawLive($: Engine): Promise<void> {
  if (live === undefined) {
    liveWire = null

    return
  }
  const { id, tool, isDone } = live
  const upTo = (text: string) => (isDone ? text : text.slice(0, text.search(/\S*$/)))
  const mask = (text: string) => (text === '' ? Promise.resolve('') : $.session.redact(text.slice(-90_000)).catch(() => ''))
  const text = await mask(upTo(live.text))
  const think = text === '' ? await mask(upTo(live.think)) : ''
  const said = text === '' ? think : text
  const from = Math.max(0, said.length - LIVE_CHARS)
  liveWire = { id, k: text === '' ? 'think' : 'text', from, t: pack(said.slice(from)), tool }
}

async function tick($: Engine): Promise<void> {
  const now = await $.clock.now()

  if (!isWatched(now)) {
    ticker?.cancel()
    ticker = undefined
    sidebarChanged()

    return
  }

  if (isDirty) {
    const done = live?.isDone === true ? live.id : undefined
    await sync($)

    // Its rows are in: the streamed copy goes.
    if (done !== undefined && live?.id === done) {
      live = undefined
    }
  }
  await drawLive($)
  sidebarChanged()
}

async function report($: Engine): Promise<Record<string, unknown>> {
  const now = await $.clock.now()
  const base = { v: 1, session, cwd, state, waitingFor: waitingFor ?? null }

  if (!isWatched(now)) {
    return { ...base, open: false }
  }

  if (page !== undefined && page.until <= now) {
    page = undefined
  }

  if (whole !== undefined && whole.until <= now) {
    whole = undefined
  }

  if (commands !== undefined && commands.until <= now) {
    commands = undefined
  }
  // Each view merges what comes; together they are sent what the one
  // furthest behind lacks.
  const mine = [...viewers.values()].filter(v => v.epoch === chat.epoch)
  const isNew = mine.length < viewers.size
  const since = isNew ? 0 : Math.min(...mine.map(v => v.rev))
  const start = Math.max(0, chat.rows.length - FIRST_ROWS)
  const floor = Math.min(isNew ? start : Infinity, ...mine.map(v => v.floor))
  const part = whole === undefined ? undefined : chat.rows[whole.n]?.parts[whole.p]
  const head = {
    ...base,
    open: true,
    epoch: chat.epoch,
    base: since,
    first: floor,
    total: chat.rows.length,
    hasEarlier: chat.hasEarlier,
    live: liveWire,
    ask:
      asked === undefined
        ? null
        : {
            id: asked.id,
            qs: asked.questions.slice(0, 4).map(q => ({
              q: pack(q.question).slice(0, 2),
              h: q.header ?? '',
              multi: q.multiSelect === true,
              opts: (q.options ?? []).slice(0, 8).map(o => ({ l: o.label.slice(0, 200), d: (o.description ?? '').slice(0, 400) })),
            })),
          },
    model: await $.session.model().catch(() => ''),
    mode,
    shell: isShell,
    turnAt: state === 'idle' ? 0 : turnAt,
    sent,
    reply,
    whole:
      whole === undefined || part === undefined
        ? null
        : { n: whole.n, p: whole.p, t: pack(part.k === 'tool' ? part.out : part.text) },
    commands: commands?.list ?? null,
  }
  let left = ROOM - bytes(JSON.stringify(head))

  // The command list gives way first, then the whole part.
  while (left < 6000 && head.commands !== null && head.commands.length > 0) {
    head.commands = head.commands.slice(0, Math.floor(head.commands.length / 2))
    left = ROOM - bytes(JSON.stringify(head))
  }

  while (left < 6000 && head.whole !== null && head.whole.t.length > 1) {
    head.whole = { ...head.whole, t: head.whole.t.slice(0, Math.ceil(head.whole.t.length / 2)) }
    left = ROOM - bytes(JSON.stringify(head))
  }
  const { rows, upto } = rowsFor(chat, { since, floor, ...(page === undefined ? {} : { page }) }, Math.min(ROWS_ROOM, left))

  return { ...head, rows, upto }
}

async function boxNow($: Engine): Promise<{ text: string; why?: Reply['why'] }> {
  const { text } = await $.prompt.read()
  const now = (await $.session.info()).state

  if (asked !== undefined) {
    return { text, why: 'question' }
  }

  if (now?.status === 'waiting') {
    return { text, why: 'dialog' }
  }

  return isShell ? { text, why: 'shell' } : { text }
}

async function answerReady($: Engine, nonce: string): Promise<void> {
  const box = await boxNow($)
  const why = box.why ?? (box.text.trim() === '' ? undefined : ('draft' as const))
  reply = { nonce, ok: why === undefined, ...(why === undefined ? {} : { why }) }
}

// The paste takes a moment to reach the box; one that never does went to
// something else on the screen (history search, the transcript view), and
// Enter must not follow it there.
async function answerCheck($: Engine, nonce: string, hash: string): Promise<void> {
  for (let i = 0; i < 12; i += 1) {
    const box = await boxNow($)

    if (box.why !== undefined) {
      reply = { nonce, ok: false, why: box.why }

      return
    }

    if (isPasted(box.text, hash)) {
      reply = { nonce, ok: true }

      return
    }
    await $.clock.sleep(120)
  }
  reply = { nonce, ok: false, why: 'elsewhere' }
}

// What was picked, as the tool records it: a label a question, several of
// them joined, or the person's own words.
export function answersOf(questions: readonly Question[], json: string): Record<string, string> | undefined {
  try {
    const picks: unknown = JSON.parse(json)

    if (!Array.isArray(picks) || picks.length !== questions.length) {
      return undefined
    }
    const out: Record<string, string> = {}

    for (const [i, q] of questions.entries()) {
      const pick: unknown = picks[i]
      const said =
        typeof pick === 'string'
          ? pick.trim()
          : Array.isArray(pick)
            ? pick.map(n => q.options?.[Number(n)]?.label).filter(l => l !== undefined).join(', ')
            : ''

      if (said === '') {
        return undefined
      }
      out[q.question] = said
    }

    return out
  } catch {
    return undefined
  }
}

async function tellAsk($: Engine, id: string, word: string): Promise<void> {
  if (asked !== undefined && (id === '' || asked.id === id)) {
    await $.process.send({ token: asked.child, text: `${word}\n` })
  }
}

// A question put to the chat: its answers, or undefined for the terminal to
// ask. The wait is a read of a held `cat`, as the engine bounds how long a
// hook may wait on anything of its own.
async function askChat($: Engine, id: string, questions: Question[]): Promise<Record<string, string> | undefined> {
  const { token } = await $.process.open({ argv: ['cat'] })
  asked = { id, questions, child: token }
  const timer = $.clock.after(ASK_MS, () => void tellAsk($, id, 'pass').catch(() => undefined))
  sidebarChanged()

  try {
    while (isInSidebar()) {
      const piece = await $.process.read({ token })

      if ('exit' in piece) {
        return undefined
      }
      const word = 'text' in piece ? (piece.text.trim().split('\n')[0] ?? '') : ''

      if (word === 'pass') {
        return undefined
      }
      const answers = answersOf(questions, word)

      if (answers !== undefined) {
        return answers
      }
    }

    return undefined
  } finally {
    timer.cancel()
    asked = undefined
    sidebarChanged()
    await $.process.close({ token }).catch(() => undefined)
  }
}

async function act($: Engine, action: string, target: string): Promise<void> {
  const now = await $.clock.now()
  const [first = '', ...rest] = target.split(':')
  const after = rest.join(':')

  if (action === 'watch') {
    const epoch = Number(rest[0])
    const rev = Number(rest[1])
    const was = viewers.get(first)
    const isSame = was !== undefined && was.epoch === epoch
    viewers.set(first, {
      epoch,
      rev: Number.isFinite(rev) ? rev : 0,
      floor: isSame ? was.floor : Math.max(0, chat.rows.length - FIRST_ROWS),
      until: now + LEASE_MS,
    })

    if (ticker === undefined) {
      isDirty = true
      ticker = $.clock.every(TICK_MS, () => void tick($).catch(() => undefined))
      await tick($)
    }
  } else if (action === 'leave') {
    viewers.delete(first)
  } else if (action === 'page') {
    const to = Math.min(chat.rows.length, Math.max(0, Number(first) || 0))
    page = { from: Math.max(0, to - PAGE_ROWS), to, until: now + 3000 }
  } else if (action === 'whole') {
    whole = { n: Number(first), p: Number(after), until: now + 3000 }
  } else if (action === 'commands') {
    const list: CommandInfo[] = await $.command.list()
    commands = { list: list.slice(0, 250).map(c => [c.name.slice(0, 60), c.description.slice(0, 80)]), until: now + 3000 }
  } else if (action === 'ready') {
    await answerReady($, first)
  } else if (action === 'check') {
    await answerCheck($, first, after)
  } else if (action === 'stop') {
    if (turnId !== undefined) {
      await $.turn.abort({ turnId })
    }
  } else if (action === 'answer') {
    await tellAsk($, first, after)
  } else if (action === 'pass') {
    await tellAsk($, first, 'pass')
  }
}

export const register: Register = on => {
  drawBeacon(on)
  keepShown(on)

  on('session.start', async ($, e, next) => {
    const started = await next(e)

    if (!e.isInteractive) {
      return started
    }
    session = await $.session.id()
    cwd = e.cwd
    const now = (await $.session.info().catch(() => undefined))?.state
    state = now?.status ?? 'idle'
    waitingFor = now?.waitingFor
    startSidebar($, {
      mod: 'conch-chat',
      report: () => report($),
      act: (action, target) => act($, action, target ?? ''),
      // No chat to answer in any more: the terminal asks.
      onShown: async isShown => {
        if (!isShown) {
          await tellAsk($, '', 'pass')
        }
      },
    })

    return started
  })

  on('session.state', (_, e, next) => {
    state = e.status
    waitingFor = e.waitingFor
    isDirty = true
    sidebarChanged()

    return next(e)
  })

  // A row's thinking and whether the person sees it at all are only here.
  on('session.append', (_, e, next) => {
    if (e.agentId === undefined) {
      isDirty = true

      if (e.message.isMeta === true) {
        extra.meta.add(e.uuid)
      }

      // A built-in command and what it printed: on the screen, and in no
      // row `$.session.messages` has.
      if (e.message.type === 'system' && e.message.name === 'local_command' && viewers.size > 0) {
        printed.push(e.message.content.flatMap(b => (b.type === 'text' && 'text' in b ? [String(b.text)] : [])).join('\n'))
      }
      const thought = e.message.content
        .flatMap(b => (b.type === 'thinking' && 'thinking' in b && typeof b.thinking === 'string' ? [b.thinking] : []))
        .join('\n')

      if (thought !== '') {
        extra.thinking.set(e.uuid, thought.slice(0, 20_000))
      }
    }

    return next(e)
  }).catch((_, e, next) => next(e))

  on('session.load', async (_, e, next) => {
    const done = await next(e)
    isStale = true
    isDirty = true

    return done
  }).catch((_, e, next) => next(e))

  on('session.compact', async (_, e, next) => {
    const done = await next(e)
    isDirty = true

    return done
  }).catch((_, e, next) => next(e))

  on('prompt.submit', async (_, e, next) => {
    const done = await next(e)
    sent += 1
    isDirty = true

    return done
  }).catch((_, e, next) => next(e))

  on('command.run', (_, e, next) => {
    if (e.origin.kind === 'composer') {
      sent += 1
      isDirty = true
    }

    return next(e)
  }).catch((_, e, next) => next(e))

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      turnId = e.turnId
      turnAt = await $.clock.now()
      isDirty = true
    }

    return next(e)
  })

  on('turn.step', async function* (_, e, next) {
    const steps = next(e)

    if (e.agentId !== undefined) {
      return yield* steps
    }
    const mine: Live = { id: `${e.turnId}.${e.index}`, text: '', think: '', tool: '', isDone: false }
    live = mine

    try {
      let step = await steps.next()

      while (step.done !== true) {
        const chunk = step.value

        if (chunk.kind === 'text') {
          mine.text += chunk.text
        } else if (chunk.kind === 'thinking') {
          mine.think += chunk.text
        } else if (chunk.kind === 'tool') {
          mine.tool = chunk.name
        }
        yield chunk
        step = await steps.next()
      }

      return step.value
    } finally {
      mine.isDone = true
      isDirty = true
    }
  })

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)

    if (e.agentId === undefined) {
      turnId = undefined
      const cut = live

      if (viewers.size > 0) {
        await sync($)
        chat.endTurn()

        // What was said before a stop is on the screen and in no row.
        if (e.reason === 'aborted') {
          const said = cut?.text.trim() ?? ''
          const isKept = chat.rows.slice(-3).some(r => r.parts.some(p => p.k === 'text' && r.who === 'claude' && p.text.slice(0, 40) === said.slice(0, 40)))

          if (said !== '' && !isKept) {
            chat.push('claude', [{ k: 'text', text: await $.session.redact(said.slice(0, 20_000)).catch(() => '[not shown]') }])
          }
          chat.push('note', [{ k: 'note', text: 'Stopped.' }])
        }
      }
      live = undefined
      isDirty = true
    }

    return done
  }).catch((_, e, next) => next(e))

  // In the chat while every view of this pane is a chat; else, and whenever
  // that ends, Claude Code's own dialog.
  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e, next) => {
    if (!isInSidebar() || asked !== undefined) {
      return next(e)
    }
    const answers = await askChat($, e.tool_use_id, [...e.questions] as Question[]).catch(() => undefined)

    return answers === undefined ? next(e) : ({ result: { questions: e.questions, answers } } as never)
  }).catch((_, e, next) => next(e))

  on('ui.render', { component: 'PromptHint' }, (_, e, next) => {
    isShell = e.props.isShellMode === true

    return next(e)
  })

  on('ui.render', { component: 'SessionMode' }, (_, e, next) => {
    mode = e.props.modes.join(' · ').slice(0, 80)
    sidebarChanged()

    return next(e)
  })
}
