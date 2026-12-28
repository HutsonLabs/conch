import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, Timer } from 'claude-code'

import type { DeskContext, Job, LongReply, Pin } from '../types'
import { current, folded, jobLine, longReply, names, parse, parseJobs, parsePins, pinPrompt, replyOf } from './desk'
import { BAND, INK, clip } from './look'
import { drawBeacon, keepShown, paneAsked, sidebarChanged, startSidebar } from './sidebar'

const PANE = 'kit-desk'
// How often kit is asked: its jobs often while one runs, its pins now and then.
const TICK_MS = 3000
const IDLE_TICKS = 3
const PIN_TICKS = 5
// What stands is asked once the other mods have had their session.start.
const CONTEXT_MS = 1500
const KEEP_REPLIES = 20

const context = atom({ plugin: 'conch-kit-desk', key: 'context' } as const, null)
const pins = atom({ plugin: 'conch-kit-desk', key: 'pins' } as const, [], { shape: 'pins-1' })
const quietPins = atom({ plugin: 'conch-kit-desk', key: 'quietPins' } as const, [])
const jobs = atom({ plugin: 'conch-kit-desk', key: 'jobs' } as const, null, { shape: 'jobs-1' })
const replies = atom({ plugin: 'conch-kit-desk', key: 'replies' } as const, [], { shape: 'replies-1' })

// A card in Conch's sidebar stands in for the mod's rows.
const inSidebar = atom({ plugin: 'conch-kit-desk', key: 'inSidebar' } as const, false)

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
// Whether kit is here and the person sees this session: else the mod does
// nothing at all.
let isOn = false
// kit's pins were read once: what is there from the start is no news.
let hasPins = false

// What the session has to work with, from kit's own lists. Null without kit.
async function loadContext($: Engine): Promise<DeskContext | null> {
  const [hosts, secrets, status, commands] = await Promise.all([
    kit($, ['hosts', '--json']),
    kit($, ['secret', 'list', '--json']),
    kit($, ['status', '--json']),
    $.command.list().catch(() => []),
  ])

  if (hosts === undefined && secrets === undefined && status === undefined) {
    return null
  }
  const repo = parse(status ?? '') as { name?: unknown; release?: unknown; trace?: unknown } | undefined

  return {
    repo: typeof repo?.name === 'string' ? repo.name : '',
    machines: names(parse(hosts ?? '')),
    secrets: names(parse(secrets ?? '')),
    ...(typeof repo?.release === 'string' ? { release: repo.release } : {}),
    ...(typeof repo?.trace === 'string' ? { trace: repo.trace } : {}),
    isGuardOn: commands.some(c => c.plugin === 'conch-kit-guard' || c.name === 'kit-guard'),
  }
}

async function lookAtJobs($: Engine): Promise<void> {
  const was = await read($, jobs)
  const said = parseJobs((await kit($, ['jobs', '--json'])) ?? '') ?? null
  const isSame = JSON.stringify(said?.list) === JSON.stringify(was?.list)

  // Its clock alone moved: the rows count on only while they are drawn.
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
  } else if (fresh.length > 0) {
    const [first] = fresh
    $.ui.toast(fresh.length === 1 && first !== undefined ? `New pin on ${first.page}: ${clip(first.text, 80)}` : `${fresh.length} new pins`)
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

    if (n % PIN_TICKS === 0 && (await read($, context))?.trace !== undefined) {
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
  const [now, said, long] = [await read($, context), await read($, jobs), await read($, replies)]
  const fresh = new Set((await newPins($)).map(p => p.id))
  const counts = now === null || now.isGuardOn ? {} : { machines: now.machines.length, secrets: now.secrets.length }

  return {
    repo: now?.repo ?? '',
    release: now?.release ?? null,
    trace: now?.trace ?? null,
    // Counts, not names, and none that conch-kit-guard's card has already.
    ...counts,
    pins: (await read($, pins)).slice(-20).map(p => ({ id: p.id, page: p.page, target: p.target, text: clip(p.text, 300), at: p.at, isNew: fresh.has(p.id) })),
    jobs: (said?.list ?? []).slice(0, 8).map(j => ({
      kind: j.kind,
      name: j.name,
      state: j.state,
      note: j.state === 'running' ? j.step : j.note,
      startedAt: Math.round(j.started * 1000),
      finishedAt: j.finished === undefined ? null : Math.round(j.finished * 1000),
    })),
    hasJobs: said !== null,
    replies: long.slice(-5).map(r => ({ over: r.over, path: r.path })),
  }
}

async function onCard($: Engine, action: string, target: string | undefined): Promise<void> {
  if (target !== undefined && action === 'work') {
    await workOn($, target)
  } else if (target !== undefined && action === 'dismiss') {
    await putAside($, target)
  }
}

async function toggle($: Engine, reply: LongReply): Promise<void> {
  await update($, replies, list => list.map(r => (r.path === reply.path ? { ...r, isOpen: !r.isOpen } : r)))
}

const COLOR = { running: INK.yellow, ok: INK.green, failed: INK.red, lost: INK.red } as const
const colorOf = (job: Job) => COLOR[job.state as keyof typeof COLOR] ?? INK.yellow

export const register: Register = on => {
  drawBeacon(on)
  keepShown(on)
  on('state.set', { plugin: 'conch-kit-desk', key: ['context', 'pins', 'quietPins', 'jobs', 'replies'] }, async ($, e, next) => {
    const done = await next(e)
    sidebarChanged()

    return done
  }).catch(($, e, next) => next(e))

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    // `claude -p` has nobody to show a pin to, and no transcript to fold.
    if (!e.isInteractive || (await kit($, ['--version'])) === undefined) {
      isOn = false

      return started
    }
    isOn = true
    await $.command.register({ name: 'kit-desk', description: "Show kit's pins, landings, releases and runs, and what this session has to work with" })
    startSidebar($, {
      mod: 'conch-kit-desk',
      report: () => card($),
      act: (action, target) => onCard($, action, target),
      onShown: async isShown => {
        await update($, inSidebar, () => isShown)
      },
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

  // kit's Stop hook saves a reply over its cap whole and asks for a short one.
  // Here the long one is folded where it stands, so the question is taken
  // back. The hook itself runs as ever (it lands work too), any other block
  // of it stands, and so does this one in a session the mod isn't on in.
  on('classic.Stop', async ($, e, next) => {
    const done = await next(e)

    if (!isOn || e.agent_id !== undefined) {
      return done
    }

    try {
      const long = longReply(done.block, e.last_assistant_message)

      if (long === undefined) {
        return done
      }
      await update($, replies, list => [...list, long].slice(-KEEP_REPLIES))
      const { block: _, ...rest } = done

      return rest
    } catch {
      return done
    }
  })

  on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => {
    const reply = replyOf(await read($, replies), e.props.text)
    const short = reply === undefined ? e.props.text : folded(e.props.text)

    // Not one of them, or a block of it that is short as it is.
    if (reply === undefined || short === e.props.text) {
      return next(e)
    }
    const { Box, Button, Text } = $.ui.resolve(e)

    return (
      <Box flexDirection="column">
        {await next(reply.isOpen ? e : { ...e, props: { ...e.props, text: short } })}
        <Box gap={1}>
          <Button key="fold" label={reply.isOpen ? 'Fold' : 'Show all'} onPress={() => toggle($, reply)} />
          <Text dimColor wrap="truncate-middle">{`${reply.over.replace(/ \(limit.*$/, '')} · ${reply.path}`}</Text>
        </Box>
      </Box>
    )
  })

  on('command.run', { command: 'kit-desk' }, async $ => {
    paneAsked(PANE)
    const now = await loadContext($)
    await update($, context, () => now)
    await lookAtJobs($)

    if (now?.trace !== undefined) {
      await lookAtPins($)
    }
    const opened = await $.ui.open({ id: PANE, title: 'kit desk', focus: true })

    return { text: opened.isPlaced ? 'kit desk opened.' : `kit desk: ${(await read($, pins)).length} open pins, ${current(await read($, jobs)).length} jobs under way.` }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey || (await read($, inSidebar))) {
      return next(e)
    }
    const said = await read($, jobs)
    const live = current(said).slice(0, 2)
    const fresh = await newPins($)
    const pin = fresh.at(-1)

    if (live.length === 0 && pin === undefined) {
      return next(e)
    }
    const { Box, Button, Text } = $.ui.resolve(e)
    const width = e.props.bodyColumns
    const more = fresh.length > 1 ? ` +${fresh.length - 1}` : ''

    return (
      <Box flexDirection="column" width={width}>
        {live.map(job => (
          <Box backgroundColor={BAND.quiet} width={width}>
            <Text wrap="truncate">
              <Text color={colorOf(job)}>{' ⚙ '}</Text>
              {clip(jobLine(job, said?.now ?? 0), Math.max(20, width - 4))}
            </Text>
          </Box>
        ))}
        {pin !== undefined && (
          <Box gap={1} width={width}>
            <Text wrap="truncate">
              <Text color={INK.yellow}>{' ◉ '}</Text>
              {clip(`pin on ${pin.page}: ${pin.text}`, Math.max(16, width - 40 - more.length))}
              <Text dimColor>{more}</Text>
            </Text>
            <Button key="work" label="Work on this" variant="primary" onPress={() => workOn($, pin.id)} />
            <Button key="dismiss" label="Dismiss" role="dismiss" onPress={() => putAside($, pin.id)} />
          </Box>
        )}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    const [now, said, open, long] = [await read($, context), await read($, jobs), await read($, pins), await read($, replies)]
    const room = Math.max(20, e.props.bodyColumns - 2)

    if (now === null) {
      return <Text dimColor>kit isn't here, or hasn't answered yet.</Text>
    }

    return (
      <Box flexDirection="column">
        <Text bold>{now.repo === '' ? 'Session' : now.repo}</Text>
        {!now.isGuardOn && now.machines.length > 0 && <Text>{clip(` machines  ${now.machines.join(' · ')}`, room)}</Text>}
        {!now.isGuardOn && now.secrets.length > 0 && <Text>{clip(` secrets   ${now.secrets.join(' · ')}`, room)}</Text>}
        <Text>{clip(` release   ${now.release === undefined ? 'none set' : `kit release · ${now.release}`}`, room)}</Text>
        <Text>{clip(` trace     ${now.trace ?? 'none set'}`, room)}</Text>
        <Text bold>Pins</Text>
        {open.length === 0 && <Text dimColor> none open</Text>}
        {open
          .slice(-10)
          .reverse()
          .map(pin => (
            <Box flexDirection="column">
              <Text>{clip(` ◉ ${pin.page}${pin.target === '' ? '' : ` · ${pin.target}`}`, room)}</Text>
              <Text dimColor>{clip(`   ${pin.text}`, room)}</Text>
              <Button key={`work-${pin.id}`} label="Work on this" onPress={() => workOn($, pin.id)} />
            </Box>
          ))}
        <Text bold>Under way, and the last hour</Text>
        {said === null && <Text dimColor> this kit has no `kit jobs`</Text>}
        {said?.list.length === 0 && <Text dimColor> nothing</Text>}
        {(said?.list ?? []).slice(0, 12).map(job => (
          <Text>
            <Text color={colorOf(job)}>{job.state === 'running' ? ' ⚙ ' : job.state === 'ok' ? ' ✓ ' : ' ✗ '}</Text>
            {clip(jobLine(job, said?.now ?? 0), room - 3)}
          </Text>
        ))}
        {long.length > 0 && <Text bold>Long replies</Text>}
        {long
          .slice(-5)
          .reverse()
          .map(r => (
            <Text dimColor>{clip(` ${r.path}`, room)}</Text>
          ))}
      </Box>
    )
  })
}
