import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { Touch, TouchKind } from '../types'

const PANE = 'touch-map'
const files = atom({ plugin: 'conch-touch-map', key: 'files' } as const, [], { shape: 'files-1' })
const cwd = atom({ plugin: 'conch-touch-map', key: 'cwd' } as const, '')

// The file a tool call is about, and what it does to it.
export function touchOf(e: { tool: string } & Record<string, unknown>): { path: string; kind: TouchKind } | undefined {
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

const MARK: Record<TouchKind, string> = { read: 'R', edited: 'E', created: 'C' }

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await update($, cwd, () => e.cwd)
    await $.command.register({
      name: 'touch-map',
      aliases: ['touched'],
      description: 'Open the touch map: every file this session read, edited or created',
    })

    return started
  })

  on('tool.call', async ($, e, next) => {
    const touch = touchOf(e as { tool: string } & Record<string, unknown>)

    if (touch === undefined) {
      return next(e)
    }
    // Write over a file that is there edits it; over none, creates it.
    let kind = touch.kind

    if (kind === 'created') {
      try {
        kind = (await $.fs.exists(touch.path)) ? 'edited' : 'created'
      } catch {
        kind = 'edited'
      }
    }
    const ran = await next(e)

    if (ran.deny !== undefined || ran.isError === true) {
      return ran
    }
    const at = await $.clock.now()
    await update($, files, list => {
      const was = list.find(one => one.path === touch.path)
      const one: Touch =
        was === undefined
          ? { path: touch.path, kinds: [kind], at, count: 1 }
          : { ...was, kinds: was.kinds.includes(kind) ? was.kinds : [...was.kinds, kind], at, count: was.count + 1 }

      return [...list.filter(other => other.path !== touch.path), one].slice(-500)
    })

    return ran
  })

  on('command.run', { command: 'touch-map' }, async $ => {
    const opened = await $.ui.open({ id: PANE, title: 'Touched' })
    const c = counts(await read($, files))

    return {
      text: `${opened.isPlaced ? 'Touch map opened' : 'Touch map'}: ${c.read} read, ${c.edited} edited, ${c.created} created.`,
    }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const list = await read($, files)

    if (list.length === 0 || e.props.hasSurvey) {
      return next(e)
    }
    const { Box, Text } = $.ui.resolve(e)
    const c = counts(list)

    return (
      <Box>
        <Text dimColor>
          R {c.read} · E {c.edited} · C {c.created}
        </Text>
        <Text dimColor> · /touched</Text>
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const list = [...(await read($, files))].sort((a, b) => b.at - a.at)
    const base = await read($, cwd)
    const room = Math.max(12, e.props.bodyColumns - 6)
    const rows = Math.max(1, (e.viewport?.rows ?? 24) - 3)
    const c = counts(list)

    return (
      <Box flexDirection="column">
        <Text dimColor>
          {list.length} files · R {c.read} · E {c.edited} · C {c.created}
        </Text>
        {list.length === 0 && <Text dimColor>Nothing touched yet.</Text>}
        {list.slice(0, rows).map(touch => {
          const name = relative(touch.path, base)
          const marks = (['created', 'edited', 'read'] as const).map(k => (touch.kinds.includes(k) ? MARK[k] : '·')).join('')
          const color = touch.kinds.includes('created') ? 'success' : touch.kinds.includes('edited') ? 'warning' : undefined

          return (
            <Text>
              <Text color={color} dimColor={color === undefined}>
                {marks}
              </Text>{' '}
              {name.length > room ? `…${name.slice(name.length - room + 1)}` : name}
            </Text>
          )
        })}
      </Box>
    )
  })
}
