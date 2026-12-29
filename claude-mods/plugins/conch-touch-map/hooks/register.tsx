import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Touch, TouchKind } from '../types'
import { bashTouches } from './bash'
import { drawBeacon, sidebarChanged, startSidebar } from './sidebar'

const files = atom({ plugin: 'conch-touch-map', key: 'files' } as const, [], { shape: 'files-1' })
const cwd = atom({ plugin: 'conch-touch-map', key: 'cwd' } as const, '')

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

export function relative(path: string, base: string): string {
  if (base !== '' && path.startsWith(`${base}/`)) {
    return path.slice(base.length + 1)
  }

  return path
}

async function exists($: Engine, path: string): Promise<boolean> {
  try {
    return await $.fs.exists(path)
  } catch {
    return true
  }
}

// Records one touch.
async function record($: Engine, path: string, kind: TouchKind, note: string, isBash: boolean): Promise<void> {
  const at = await $.clock.now()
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
}

// The card's list: the files touched last, by the path the person knows.
const CARD_FILES = 150

async function card($: Engine): Promise<Record<string, unknown>> {
  const base = await read($, cwd)
  // Reads are kept (another mod may ask) and not told: they are nothing to act on.
  const list = (await read($, files)).filter(t => t.kinds.some(kind => kind !== 'read')).sort((a, b) => b.at - a.at)

  return {
    base,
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
  on('state.set', { plugin: 'conch-touch-map', key: 'files' }, async ($, e, next) => {
    const done = await next(e)
    sidebarChanged()

    return done
  }).catch(($, e, next) => next(e))

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await update($, cwd, () => e.cwd)

    if (e.isInteractive) {
      startSidebar($, {
        mod: 'conch-touch-map',
        report: () => card($),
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

}
