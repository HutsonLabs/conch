import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Touch, TouchKind } from '../types'
import { bashTouches } from './bash'
import { INK, clip } from './look'
import { drawBeacon, keepShown, openByItself, paneAsked, sidebarChanged, startSidebar } from './sidebar'

const PANE = 'touch-map'
const files = atom({ plugin: 'conch-touch-map', key: 'files' } as const, [], { shape: 'files-1' })
const cwd = atom({ plugin: 'conch-touch-map', key: 'cwd' } as const, '')
const isPaneClosed = atom({ plugin: 'conch-touch-map', key: 'isPaneClosed' } as const, false)

const inSidebar = atom({ plugin: 'conch-touch-map', key: 'inSidebar' } as const, false)

type Engine = EngineInterface
type ToolInput = { tool: string } & Record<string, unknown>

// The file a tool call is about, and what it does to it.
export function touchOf(e: ToolInput): { path: string; kind: TouchKind } | undefined {
  const tool = String(e.tool)
  const path = typeof e.file_path === 'string' ? e.file_path : typeof e.notebook_path === 'string' ? e.notebook_path : undefined

  if (path === undefined) {
    return undefined
  }

  if (tool === 'Read' || tool === 'NotebookRead') {
    return { path, kind: 'read' }
  }

  if (tool === 'Edit' || tool === 'MultiEdit' || tool === 'NotebookEdit') {
    return { path, kind: 'edited' }
  }

  if (tool === 'Write') {
    return { path, kind: 'created' }
  }

  return undefined
}

const lineCount = (text: unknown) => (typeof text === 'string' && text !== '' ? text.split('\n').length : 0)

// What a tool call did to its file, in a few words.
export function noteOf(e: ToolInput, kind: TouchKind, result: unknown): string {
  const tool = String(e.tool)

  if (kind === 'read') {
    const file = (result as { file?: { numLines?: unknown } } | undefined)?.file
    const n = typeof file?.numLines === 'number' ? file.numLines : undefined

    return n === undefined ? 'read' : `read · ${n} lines`
  }

  if (tool === 'Edit') {
    return `+${lineCount(e.new_string)} −${lineCount(e.old_string)}`
  }

  if (tool === 'MultiEdit' && Array.isArray(e.edits)) {
    const edits = e.edits as Record<string, unknown>[]

    return `+${edits.reduce((n, x) => n + lineCount(x.new_string), 0)} −${edits.reduce((n, x) => n + lineCount(x.old_string), 0)}`
  }

  if (tool === 'Write') {
    return `${kind === 'created' ? 'new' : 'rewritten'} · ${lineCount(e.content)} lines`
  }

  return kind
}

export function counts(list: readonly Touch[]): Record<TouchKind, number> {
  const out: Record<TouchKind, number> = { read: 0, edited: 0, created: 0 }

  for (const touch of list) {
    for (const kind of touch.kinds) {
      out[kind] += 1
    }
  }

  return out
}

export function relative(path: string, base: string): string {
  if (base !== '' && path.startsWith(`${base}/`)) {
    return path.slice(base.length + 1)
  }

  return path
}

// The icon of a file's latest kind: ✚ new, ✎ edited, ◎ read.
const ICON: Record<TouchKind, { glyph: string; ink: string }> = {
  created: { glyph: '✚', ink: INK.green },
  edited: { glyph: '✎', ink: INK.yellow },
  read: { glyph: '◎', ink: INK.blue },
}

const strongest = (touch: Touch): TouchKind =>
  touch.kinds.includes('created') ? 'created' : touch.kinds.includes('edited') ? 'edited' : 'read'

async function exists($: Engine, path: string): Promise<boolean> {
  try {
    return await $.fs.exists(path)
  } catch {
    return true
  }
}

// Records one touch; the first file of the session opens the map by itself
// (unasked: placed where the terminal has room), unless the person closed it.
async function record($: Engine, path: string, kind: TouchKind, note: string, isBash: boolean): Promise<void> {
  const at = await $.clock.now()
  const before = await read($, files)
  await update($, files, list => {
    const was = list.find(one => one.path === path)
    const one: Touch =
      was === undefined
        ? { path, kinds: [kind], at, count: 1, note, ...(isBash ? { isBash } : {}) }
        : {
            ...was,
            kinds: was.kinds.includes(kind) ? was.kinds : [...was.kinds, kind],
            at,
            count: was.count + 1,
            note,
            ...(isBash || was.isBash === true ? { isBash: true } : {}),
          }

    return [...list.filter(other => other.path !== path), one].slice(-500)
  })

  if (before.length === 0 && !(await read($, isPaneClosed))) {
    await openByItself($, { id: PANE, title: 'Touched' }).catch(() => undefined)
  }
}

// The card's list: the files touched last, by the path the person knows.
const CARD_FILES = 150

async function card($: Engine): Promise<Record<string, unknown>> {
  const base = await read($, cwd)
  const list = [...(await read($, files))].sort((a, b) => b.at - a.at)

  return {
    total: list.length,
    files: list.slice(0, CARD_FILES).map(t => ({
      path: relative(t.path, base),
      kinds: t.kinds,
      at: t.at,
      note: t.note ?? '',
      bash: t.isBash === true,
      count: t.count,
    })),
  }
}

export const register: Register = on => {
  drawBeacon(on)
  keepShown(on)
  on('state.set', { plugin: 'conch-touch-map', key: 'files' }, async ($, e, next) => {
    const done = await next(e)
    sidebarChanged()

    return done
  }).catch(($, e, next) => next(e))

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await update($, cwd, () => e.cwd)
    await $.command.register({
      name: 'touch-map',
      aliases: ['touched'],
      description: 'Open the touch map: every file this session read, edited or created',
    })

    if (e.isInteractive) {
      startSidebar($, {
        mod: 'conch-touch-map',
        report: () => card($),
        onShown: async isShown => {
          await update($, inSidebar, () => isShown)
        },
      })
    }

    return started
  })

  on('tool.call', async ($, e, next) => {
    const input = e as ToolInput

    if (String(e.tool) === 'Bash' && typeof input.command === 'string') {
      const base = (await read($, cwd)) || (await $.session.cwd())
      // Which written files were there before the command ran: a redirect
      // into one that was not creates it.
      const candidates = bashTouches(input.command, base, () => true).filter(t => t.kind !== 'read')
      const there = new Set<string>()

      for (const t of candidates) {
        if (await exists($, t.path)) {
          there.add(t.path)
        }
      }
      const touches = bashTouches(input.command, base, path => there.has(path))
      const ran = await next(e)

      if (touches.length === 0 || ran.deny !== undefined || ran.isError === true) {
        return ran
      }

      for (const t of touches) {
        await record($, t.path, t.kind, t.how, true)
      }

      return ran
    }
    const touch = touchOf(input)

    if (touch === undefined) {
      return next(e)
    }
    // Write over a file that is there edits it; over none, creates it.
    const kind = touch.kind === 'created' ? ((await exists($, touch.path)) ? 'edited' : 'created') : touch.kind
    const ran = await next(e)

    if (ran.deny !== undefined || ran.isError === true) {
      return ran
    }
    await record($, touch.path, kind, noteOf(input, kind, ran.result), false)

    return ran
  })

  on('command.run', { command: 'touch-map' }, async $ => {
    await update($, isPaneClosed, () => false)
    paneAsked(PANE)
    // Asked: placed at any width; `focus` brings its tab to the front.
    const opened = await $.ui.open({ id: PANE, title: 'Touched', focus: true })
    const c = counts(await read($, files))

    return {
      text: `${opened.isPlaced ? 'Touch map opened' : 'Touch map'}: ${c.read} read, ${c.edited} edited, ${c.created} created.`,
    }
  })

  on('ui.close', async ($, e, next) => {
    if (e.id === PANE && e.origin.kind === 'person') {
      await update($, isPaneClosed, () => true)
    }

    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const list = await read($, files)

    if (list.length === 0 || e.props.hasSurvey || (await read($, inSidebar))) {
      return next(e)
    }
    const { Box, Text } = $.ui.resolve(e)
    const c = counts(list)
    const changed = c.edited + c.created
    const bash = list.filter(t => t.isBash === true).length

    return (
      <Box>
        <Text>
          <Text color={INK.blue}>{'  R'}</Text>
          {` ${c.read} `}
          <Text dimColor>·</Text>
          <Text color={INK.yellow}> E</Text>
          {` ${c.edited} `}
          <Text dimColor>·</Text>
          <Text color={INK.green}> C</Text>
          {` ${c.created}`}
          {bash > 0 && <Text dimColor>{` · ${bash} by Bash`}</Text>}
          {changed > 0 ? (
            <Text>
              <Text dimColor> · </Text>
              <Text color={INK.orange}>/touched</Text>
              {` Review ${changed}`}
            </Text>
          ) : (
            <Text dimColor> · /touched</Text>
          )}
        </Text>
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const list = [...(await read($, files))].sort((a, b) => b.at - a.at)
    const base = await read($, cwd)
    const room = Math.max(12, e.props.bodyColumns - 4)
    const rows = Math.max(1, Math.floor(((e.viewport?.rows ?? 24) - 5) / 2))
    const c = counts(list)
    const changed = c.edited + c.created

    return (
      <Box flexDirection="column">
        <Text dimColor>{`${list.length} files · R ${c.read} · E ${c.edited} · C ${c.created}`}</Text>
        {list.length === 0 && <Text dimColor>Nothing touched yet.</Text>}
        {list.slice(0, rows).map(touch => {
          const name = relative(touch.path, base)
          const icon = ICON[strongest(touch)]

          return (
            <Box flexDirection="column">
              <Text>
                <Text color={icon.ink}>{icon.glyph}</Text> {name.length > room ? `…${name.slice(name.length - room + 1)}` : name}
              </Text>
              <Text dimColor>{clip(`  ${touch.note ?? touch.kinds.join(', ')}${touch.count > 1 ? ` · ${touch.count}×` : ''}`, room + 2)}</Text>
            </Box>
          )
        })}
        <Text dimColor>
          <Text color={ICON.read.ink}>◎</Text> read  <Text color={ICON.edited.ink}>✎</Text> edited  <Text color={ICON.created.ink}>✚</Text> new
        </Text>
        <Text dimColor>{changed > 0 ? `${changed} to review · Conch: Review` : 'nothing changed yet'}</Text>
      </Box>
    )
  })
}
