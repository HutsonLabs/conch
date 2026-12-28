import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, Timer } from 'claude-code'

import type { DraftMention, MentionedPane } from '../types'
import { conchPanesTry, conchReadTry } from './conch'
import type { ConchPane } from './conch'
import { BAND, INK, clip } from './look'
import { drawBeacon, keepShown, openByItself, paneAsked, sidebarChanged, startSidebar } from './sidebar'

const PANE = 'pane-preview'
const SCROLLBACK = 200
const MENTION = /(?:^|\s)@pane:([A-Za-z0-9_.:-]+)/g

const attached = atom({ plugin: 'conch-pane-mentions', key: 'attached' } as const, [])
const draft = atom({ plugin: 'conch-pane-mentions', key: 'draft' } as const, [])
const problem = atom({ plugin: 'conch-pane-mentions', key: 'problem' } as const, null)
const preview = atom({ plugin: 'conch-pane-mentions', key: 'preview' } as const, null)

// A card in Conch's sidebar stands in for the mod's rows, panes and status line.
const inSidebar = atom({ plugin: 'conch-pane-mentions', key: 'inSidebar' } as const, false)

type Engine = EngineInterface

// The pane a mention names: its unique name, its id, or the one name it starts.
export function resolvePane(panes: readonly ConchPane[], name: string): ConchPane | undefined {
  const n = name.toLowerCase()
  const exact = panes.find(p => p.id === name || p.name === n)

  if (exact !== undefined) {
    return exact
  }
  const starts = panes.filter(p => p.name.startsWith(n))

  return starts.length === 1 ? starts[0] : undefined
}

export function mentions(text: string): string[] {
  return [...new Set([...text.matchAll(MENTION)].map(m => (m[1] ?? '').replace(/[.:]+$/, '')))].filter(n => n !== '')
}

export function describe(p: Pick<ConchPane, 'command' | 'cwd' | 'id'>): string {
  return [p.command, p.cwd].filter(x => x !== '').join(' · ') || p.id
}

export function contextBlock(p: MentionedPane): string {
  return [
    `<conch-pane name="${p.name}" id="${p.id}" title="${p.title}" command="${p.command}" cwd="${p.cwd}">`,
    'The screen of the Conch terminal pane the person mentioned with @pane, as plain text (scrollback first):',
    p.screen.replace(/\s+$/, ''),
    '</conch-pane>',
  ].join('\n')
}

// Why a conch call came to nothing, in words for the person.
function why(reason: 'outside' | 'missing' | 'failed', stderr: string): string {
  return reason === 'outside'
    ? 'not in a Conch pane'
    : reason === 'missing'
      ? 'the conch CLI is not on PATH'
      : `conch failed: ${clip(stderr.replace(/^conch:\s*/, ''), 120)}`
}

// Panes, cached for a few seconds: autocomplete and the draft ask on every key.
let cache: { at: number; panes: ConchPane[] } | undefined
let refresher: Timer | undefined

async function panes($: Engine): Promise<{ panes: ConchPane[]; failure?: string }> {
  const t = await $.clock.now()

  if (cache !== undefined && t - cache.at < 3000) {
    return { panes: cache.panes }
  }
  const got = await conchPanesTry($)

  if (!got.isOk) {
    return { panes: [], failure: why(got.reason, got.stderr) }
  }
  cache = { at: t, panes: got.panes }

  return { panes: got.panes }
}

async function capture($: Engine, pane: ConchPane): Promise<MentionedPane | string> {
  const read = await conchReadTry($, pane.id, SCROLLBACK)

  return read.isOk
    ? { name: pane.name, id: pane.id, title: pane.title, command: pane.command, cwd: pane.cwd, screen: read.stdout, at: await $.clock.now() }
    : why(read.reason, read.stderr)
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
  const got = await conchReadTry($, shown.id, SCROLLBACK)

  if (got.isOk && got.stdout !== shown.screen) {
    const at = await $.clock.now()
    await update($, preview, was => (was === null || was.id !== shown.id ? was : { ...was, screen: got.stdout, at }))
  }
}

// The preview, asked for (a prompt, a command, a press): placed at any width,
// and with `focus` brought to the front of the pane tabs.
async function openPreview($: Engine, p: MentionedPane, isFocused: boolean): Promise<void> {
  await update($, preview, () => p)
  const isAttached = (await read($, attached)).some(a => a.id === p.id)
  const title = `pane:${p.name} · ${isAttached ? 'attached' : 'preview'}`

  if (isFocused) {
    paneAsked(PANE)
    await $.ui.open({ id: PANE, title, focus: true })
  } else {
    await openByItself($, { id: PANE, title })
  }
  refresher ??= $.clock.every(3000, () => {
    void refresh($)
  })
}

// The draft's mentions as chips: what each will attach when the prompt goes.
async function noteDraft($: Engine, text: string): Promise<void> {
  const names = text.includes('@pane:') ? mentions(text) : []
  const was = await read($, draft)

  if (names.length === 0) {
    if (was.length > 0) {
      await update($, draft, () => [])
    }

    return
  }
  // The first mention waits for the list once; after that a key reads the
  // cache and a stale one is refreshed behind it, for the next key.
  let failure: string | undefined

  if (cache === undefined) {
    failure = (await panes($)).failure
  } else if ((await $.clock.now()) - cache.at >= 3000) {
    void panes($)
  }
  const list = cache?.panes ?? []
  const next: DraftMention[] = names.map(name => {
    const pane = resolvePane(list, name)

    return pane === undefined ? { name, detail: failure ?? `no pane named ${name} (/pane-preview lists them)` } : { name: pane.name, id: pane.id, detail: describe(pane) }
  })

  if (JSON.stringify(next) !== JSON.stringify(was)) {
    await update($, draft, () => next)
  }
}

// Names and sizes: never the screen, which goes to the model alone.
async function card($: Engine): Promise<Record<string, unknown>> {
  const typed = await read($, draft)
  const unknown = typed.find(d => d.id === undefined)

  return {
    draft: typed.find(d => d.id !== undefined)?.name ?? null,
    attached: (await read($, attached)).slice(0, 12).map(p => ({
      pane: p.name,
      desc: clip(describe(p), 160),
      lines: p.screen.replace(/\s+$/, '').split('\n').length,
    })),
    problem: unknown?.detail ?? (await read($, problem)),
  }
}

export const register: Register = on => {
  drawBeacon(on)
  keepShown(on)
  on('state.set', { plugin: 'conch-pane-mentions', key: ['attached', 'draft', 'problem'] }, async ($, e, next) => {
    const done = await next(e)
    sidebarChanged()

    return done
  }).catch(($, e, next) => next(e))

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.command.register({
      name: 'pane-preview',
      argumentHint: '[pane]',
      description: 'Preview a Conch pane; with no name, list the panes @pane: can attach',
    })

    if (e.isInteractive) {
      startSidebar($, {
        mod: 'conch-pane-mentions',
        report: () => card($),
        onShown: async isShown => {
          await update($, inSidebar, () => isShown)
        },
      })
    }

    return started
  })

  on('prompt.autocomplete', { token: /^@pane:/ }, async ($, e, next) => {
    const beneath = await next(e)
    const typed = e.token.slice('@pane:'.length).toLowerCase()
    const { panes: list } = await panes($)
    const rows = list
      .filter(p => p.name.startsWith(typed) || p.id.startsWith(typed))
      .slice(0, 8)
      .map(p => ({ text: `@pane:${p.name}`, label: `@pane:${p.name}`, description: describe(p) }))

    return { suggestions: [...rows, ...beneath.suggestions] }
  })

  // The chip shows as soon as a mention is typed, before the prompt is sent.
  on('prompt.edit', async ($, e, next) => {
    const box = await next(e)

    if (box.text.includes('@pane:') || e.text.includes('@pane:')) {
      await noteDraft($, box.text).catch(() => undefined)
    }

    return box
  })

  on('prompt.change', async ($, e, next) => {
    await noteDraft($, e.text).catch(() => undefined)

    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.command !== undefined || e.isMeta === true) {
      return next(e)
    }
    const names = mentions(e.text)
    await update($, draft, () => [])

    if (names.length === 0) {
      // A later prompt with no mention clears the last one's chips.
      await update($, attached, () => [])
      await update($, problem, () => null)

      return next(e)
    }
    const listed = await panes($)
    const found: MentionedPane[] = []
    const missed: string[] = []

    for (const name of names) {
      const pane = resolvePane(listed.panes, name)
      const got = pane === undefined ? (listed.failure ?? `no pane named ${name}`) : await capture($, pane)

      if (typeof got === 'string') {
        missed.push(`@pane:${name}: ${got}`)
      } else {
        found.push(got)
      }
    }
    await update($, attached, () => found)
    await update($, problem, () => (missed.length === 0 ? null : missed.join(' · ')))

    if (missed.length > 0) {
      $.ui.toast(`pane-mentions: ${missed.join(' · ')}`)
    }

    if (found.length === 0) {
      return next(e)
    }
    const first = found[0]

    if (first !== undefined) {
      // The person sent it: the preview opens at any width.
      await openPreview($, first, false).catch(() => undefined)
    }

    return next({ ...e, context: [...(e.context ?? []), ...found.map(contextBlock)] })
  })

  on('command.run', { command: 'pane-preview' }, async ($, e) => {
    const name = e.args.trim().replace(/^@?pane:/, '')
    const listed = await panes($)

    if (name === '') {
      if (listed.failure !== undefined) {
        return { text: `pane-preview: ${listed.failure}.` }
      }
      const shown = await read($, preview)
      const rows = listed.panes.map(p => `@pane:${p.name.padEnd(16)} ${describe(p)}`)

      return {
        text:
          rows.length === 0
            ? 'No other Conch panes.'
            : [`Panes @pane: can attach (${rows.length}):`, ...rows, ...(shown === null ? [] : [`Previewing pane:${shown.name}.`])].join('\n'),
      }
    }

    if (listed.failure !== undefined) {
      return { text: `pane-preview: ${listed.failure}.` }
    }
    const pane = resolvePane(listed.panes, name)

    if (pane === undefined) {
      return { text: `No Conch pane is named "${name}". /pane-preview lists them: ${listed.panes.map(p => p.name).join(', ') || 'none'}.` }
    }
    const got = await capture($, pane)

    if (typeof got === 'string') {
      return { text: `pane-preview: could not read pane:${pane.name} (${got}).` }
    }
    await openPreview($, got, true)

    return { text: `Previewing pane:${got.name}.` }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const typed = await read($, draft)
    const list = await read($, attached)
    const trouble = await read($, problem)

    if ((typed.length === 0 && list.length === 0 && trouble === null) || e.props.hasSurvey || (await read($, inSidebar))) {
      return next(e)
    }
    const { Box, Button, Text } = $.ui.resolve(e)
    const room = Math.max(20, e.props.bodyColumns - 2)

    if (typed.length > 0) {
      const isAllKnown = typed.every(d => d.id !== undefined)

      return (
        <Box gap={1}>
          {typed.map(d => (
            <Text backgroundColor={d.id === undefined ? BAND.chip : BAND.blue} color={d.id === undefined ? INK.yellow : '#ffffff'}>
              {` ⧉ pane:${d.name} `}
            </Text>
          ))}
          <Text dimColor>{clip(isAllKnown ? 'attached on send · ⌫ removes' : typed.find(d => d.id === undefined)?.detail ?? '', room / 2)}</Text>
        </Box>
      )
    }

    return (
      <Box gap={1}>
        {list.map(p => (
          <Button key={`chip-${p.id}`} plain onPress={() => openPreview($, p, true)}>
            <Text backgroundColor={BAND.green} color="#ffffff">{` ⧉ pane:${p.name} `}</Text>
            <Text dimColor>{` ${p.screen.replace(/\s+$/, '').split('\n').length} lines`}</Text>
          </Button>
        ))}
        {trouble !== null && <Text color={INK.yellow}>{clip(trouble, room - 24 * list.length)}</Text>}
        {trouble === null && <Text dimColor>attached · @pane:{list[0]?.name ?? ''} attaches it again</Text>}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    const p = await read($, preview)

    if (p === null) {
      return <Text dimColor>Mention a pane with @pane:&lt;name&gt; to preview it here.</Text>
    }
    const rows = Math.max(3, (e.viewport?.rows ?? 24) - 5)
    const lines = p.screen.replace(/\s+$/, '').split('\n')

    return (
      <Box flexDirection="column">
        <Box gap={1}>
          <Text dimColor>{describe(p)}</Text>
          <Button key="refresh" label="Refresh" onPress={() => refresh($)} />
        </Box>
        <Box mono flexDirection="column">
          {lines.slice(-rows).map(line => (
            <Text wrap="truncate">{line === '' ? ' ' : line}</Text>
          ))}
        </Box>
        <Text dimColor>{`conch read · live · ${lines.length} lines`}</Text>
      </Box>
    )
  })
}

