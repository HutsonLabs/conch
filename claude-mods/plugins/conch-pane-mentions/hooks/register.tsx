import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, Timer } from 'claude-code'

import type { MentionedPane } from '../types'
import { conchPane, conchPanes, conchRead } from './conch'
import type { ConchPane } from './conch'

const PANE = 'pane-preview'
const SCROLLBACK = 200
const MENTION = /(?:^|\s)@pane:([A-Za-z0-9_.:-]+)/g

const attached = atom({ plugin: 'conch-pane-mentions', key: 'attached' } as const, [])
const preview = atom({ plugin: 'conch-pane-mentions', key: 'preview' } as const, null)

type Engine = EngineInterface

// The name a pane is mentioned by: its title as a slug, else its id.
export function slug(pane: ConchPane): string {
  const s = pane.title
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, '-')
    .replace(/^-+|-+$/g, '')

  return s === '' ? pane.id : s
}

// The pane a mention names: its id, its slug, or the one slug it starts.
export function resolvePane(panes: readonly ConchPane[], name: string): ConchPane | undefined {
  const n = name.toLowerCase()
  const exact = panes.find(p => p.id === name || slug(p) === n)

  if (exact !== undefined) {
    return exact
  }
  const starts = panes.filter(p => slug(p).startsWith(n))

  return starts.length === 1 ? starts[0] : undefined
}

export function mentions(text: string): string[] {
  return [...new Set([...text.matchAll(MENTION)].map(m => (m[1] ?? '').replace(/[.:]+$/, '')))].filter(n => n !== '')
}

export function contextBlock(p: MentionedPane): string {
  return [
    `<conch-pane name="${p.name}" id="${p.id}" title="${p.title}" command="${p.command}" cwd="${p.cwd}">`,
    'The screen of the Conch terminal pane the person mentioned with @pane, as plain text (scrollback first):',
    p.screen.replace(/\s+$/, ''),
    '</conch-pane>',
  ].join('\n')
}

// Panes, cached for a few seconds: autocomplete asks on every key.
let cache: { at: number; panes: ConchPane[] } | undefined
let refresher: Timer | undefined

async function panes($: Engine): Promise<ConchPane[]> {
  const t = await $.clock.now()

  if (cache !== undefined && t - cache.at < 3000) {
    return cache.panes
  }
  const own = await conchPane($)
  const list = (await conchPanes($)).filter(p => p.id !== own)
  cache = { at: t, panes: list }

  return list
}

async function capture($: Engine, pane: ConchPane, name: string): Promise<MentionedPane | undefined> {
  const screen = await conchRead($, pane.id, SCROLLBACK)

  return screen === undefined
    ? undefined
    : { name, id: pane.id, title: pane.title, command: pane.command, cwd: pane.cwd, screen, at: await $.clock.now() }
}

// Re-reads the previewed pane while the preview is open.
async function refresh($: Engine): Promise<void> {
  const shown = await read($, preview)

  if (shown === null) {
    return
  }
  const open = (await $.ui.panes()).some(p => p.id === PANE)

  if (!open) {
    refresher?.cancel()
    refresher = undefined

    return
  }
  const screen = await conchRead($, shown.id, SCROLLBACK)

  if (screen !== undefined && screen !== shown.screen) {
    const at = await $.clock.now()
    await update($, preview, was => (was === null || was.id !== shown.id ? was : { ...was, screen, at }))
  }
}

async function openPreview($: Engine, p: MentionedPane): Promise<boolean> {
  await update($, preview, () => p)
  const opened = await $.ui.open({ id: PANE, title: `pane:${p.name}` })
  refresher ??= $.clock.every(3000, () => {
    void refresh($)
  })

  return opened.isPlaced
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.command.register({
      name: 'pane-preview',
      argumentHint: '[pane]',
      description: 'Preview a Conch pane (the last @pane mention when none is named)',
    })

    return started
  })

  on('prompt.autocomplete', { token: /^@pane:/ }, async ($, e, next) => {
    const beneath = await next(e)
    const typed = e.token.slice('@pane:'.length).toLowerCase()
    const list = await panes($)
    const rows = list
      .filter(p => slug(p).startsWith(typed) || p.id.startsWith(typed))
      .slice(0, 8)
      .map(p => ({
        text: `@pane:${slug(p)}`,
        label: `@pane:${slug(p)}`,
        description: [p.command, p.cwd].filter(x => x !== '').join(' · ') || p.id,
      }))

    return { suggestions: [...rows, ...beneath.suggestions] }
  })

  on('prompt.submit', async ($, e, next) => {
    const names = e.command === undefined ? mentions(e.text) : []

    if (names.length === 0) {
      return next(e)
    }
    const list = await panes($)
    const found: MentionedPane[] = []

    for (const name of names) {
      const pane = resolvePane(list, name)
      const got = pane === undefined ? undefined : await capture($, pane, name)

      if (got !== undefined) {
        found.push(got)
      }
    }
    await update($, attached, () => found)

    if (found.length === 0) {
      return next(e)
    }
    await update($, preview, () => found[0] ?? null)

    return next({ ...e, context: [...(e.context ?? []), ...found.map(contextBlock)] })
  })

  on('command.run', { command: 'pane-preview' }, async ($, e) => {
    const name = e.args.trim().replace(/^@?pane:/, '')
    let target = name === '' ? await read($, preview) : null

    if (name !== '') {
      const pane = resolvePane(await panes($), name)
      target = pane === undefined ? null : ((await capture($, pane, name)) ?? null)
    }

    if (target === null) {
      return { text: (await conchPane($)) === undefined ? 'Not in a Conch pane: there are no panes to preview.' : `No Conch pane matches "${name}".` }
    }
    await openPreview($, target)

    return { text: `Previewing pane:${target.name}.` }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const list = await read($, attached)

    if (list.length === 0 || e.props.hasSurvey) {
      return next(e)
    }
    const { Box, Button, Text } = $.ui.resolve(e)

    return (
      <Box gap="sm">
        <Text dimColor>attached</Text>
        {list.map(p => (
          <Button key={`chip-${p.id}`} plain onPress={() => openPreview($, p)}>
            {`pane:${p.name}`} <Text dimColor>{`${p.screen.split('\n').length} lines`}</Text>
          </Button>
        ))}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    const p = await read($, preview)

    if (p === null) {
      return <Text dimColor>Mention a pane with @pane:&lt;name&gt; to preview it here.</Text>
    }
    const rows = Math.max(3, (e.viewport?.rows ?? 24) - 4)
    const lines = p.screen.replace(/\s+$/, '').split('\n').slice(-rows)

    return (
      <Box flexDirection="column">
        <Box gap="sm">
          <Text dimColor>{[p.command, p.cwd].filter(x => x !== '').join(' · ') || p.id}</Text>
          <Button key="refresh" label="Refresh" onPress={() => refresh($)} />
        </Box>
        <Box mono flexDirection="column">
          {lines.map(line => (
            <Text wrap="truncate">{line === '' ? ' ' : line}</Text>
          ))}
        </Box>
      </Box>
    )
  })
}
