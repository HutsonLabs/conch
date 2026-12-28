import { atom, read, update } from 'claude-code'
import type { ApiContentBlock, EngineInterface, Register } from 'claude-code'

import type { ShieldEntry } from '../types'
import { BAND, INK, clip } from './look'
import { drawBeacon, keepShown, pinStatus, sidebarChanged, startSidebar } from './sidebar'
import { denyText, leakOf, redactKnown, unmaskHarmless } from './shield'

const PANE = 'secret-shield'
const log = atom({ plugin: 'conch-secret-shield', key: 'log' } as const, [], { shape: 'log-1' })
const alert = atom({ plugin: 'conch-secret-shield', key: 'alert' } as const, null)

// A card in Conch's sidebar stands in for the mod's rows, panes and status line.
const inSidebar = atom({ plugin: 'conch-secret-shield', key: 'inSidebar' } as const, false)

type Engine = EngineInterface

// One text through the mod's formats, then the engine's own credential finder.
async function mask($: Engine, text: string): Promise<{ text: string; kinds: string[] }> {
  const known = redactKnown(text)
  let out = known.text

  try {
    // Its false positives on a count or a word after `secret…:` put back.
    const engine = unmaskHarmless(out, await $.session.redact(out))

    if (engine !== out) {
      known.kinds.push('credential')
      out = engine
    }
  } catch {
    // The mod's own formats still stand.
  }

  return { text: out, kinds: known.kinds }
}

// A tool_result block's content with every text masked; undefined if unchanged.
async function maskResult($: Engine, block: ApiContentBlock, kinds: string[]): Promise<ApiContentBlock | undefined> {
  const content = block.content

  if (typeof content === 'string') {
    const masked = await mask($, content)
    kinds.push(...masked.kinds)

    return masked.kinds.length > 0 ? { ...block, content: masked.text } : undefined
  }

  if (!Array.isArray(content)) {
    return undefined
  }
  let isChanged = false
  const parts: unknown[] = []

  for (const part of content as unknown[]) {
    const text = typeof part === 'object' && part !== null ? (part as { type?: unknown; text?: unknown }) : undefined

    if (text?.type === 'text' && typeof text.text === 'string') {
      const masked = await mask($, text.text)

      if (masked.kinds.length > 0) {
        kinds.push(...masked.kinds)
        isChanged = true
        parts.push({ ...text, text: masked.text })
        continue
      }
    }
    parts.push(part)
  }

  return isChanged ? { ...block, content: parts } : undefined
}

// The way the band suggests instead: the value used, never printed.
const HINT = 'cmd --token "$(kit secret get NAME)" · kit secret run NAME=VAR -- cmd'

// The pinned status line: how much the shield caught this session.
export function statusText(list: readonly ShieldEntry[]): string | undefined {
  const blocked = list.filter(x => x.kind === 'deny').length
  const masked = list.filter(x => x.kind === 'redact').length

  return blocked + masked === 0 ? undefined : `◈ shield · ${blocked} blocked · ${masked} masked`
}

async function note($: Engine, entry: ShieldEntry): Promise<void> {
  const list = await update($, log, all => [...all, entry].slice(-100))
  pinStatus($, statusText(list))
}

// Reasons and kinds only, as the log keeps them: never a value.
async function card($: Engine): Promise<Record<string, unknown>> {
  const list = await read($, log)
  const now = await read($, alert)

  return {
    blocked: list.filter(x => x.kind === 'deny').length,
    masked: list.filter(x => x.kind === 'redact').length,
    alert: now === null ? null : now.detail,
    events: list.slice(-6).map(x => ({ kind: x.kind === 'deny' ? 'blocked' : 'masked', text: x.detail, tool: x.tool ?? '', at: x.at })),
  }
}

export const register: Register = on => {
  drawBeacon(on)
  keepShown(on)
  on('state.set', { plugin: 'conch-secret-shield', key: ['log', 'alert'] }, async ($, e, next) => {
    const done = await next(e)
    sidebarChanged()

    return done
  }).catch(($, e, next) => next(e))

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.command.register({
      name: 'secret-shield',
      aliases: ['shield'],
      description: 'Open the secret shield log: denied commands and masked tool output',
    })
    // A reload or a resume keeps the log: the status line says it again.
    pinStatus($, statusText(await read($, log)))

    if (e.isInteractive) {
      startSidebar($, {
        mod: 'conch-secret-shield',
        report: () => card($),
        onShown: async isShown => {
          await update($, inSidebar, () => isShown)
        },
      })
    }

    return started
  })

  on('prompt.submit', async ($, e, next) => {
    await update($, alert, () => null)

    return next(e)
  })

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const reason = leakOf(e.command)

    if (reason === undefined) {
      return next(e)
    }
    const entry: ShieldEntry = { at: await $.clock.now(), kind: 'deny', detail: reason, tool: 'Bash' }
    await note($, entry)
    await update($, alert, () => entry)

    return { deny: denyText(reason) }
  }).catch(($, e, next) => {
    $.ui.log('conch-secret-shield: the command check failed; it ran unchecked', { to: 'debug' })

    return next(e)
  })

  // Tool output is masked before the row is stored or sent to the model.
  on('session.append', async ($, e, next) => {
    if (e.door !== 'tool-result') {
      return next(e)
    }
    const kinds: string[] = []
    let isChanged = false
    const content: ApiContentBlock[] = []

    for (const block of e.message.content) {
      const masked = block.type === 'tool_result' ? await maskResult($, block, kinds) : undefined

      if (masked !== undefined) {
        isChanged = true
      }
      content.push(masked ?? block)
    }

    if (!isChanged) {
      return next(e)
    }
    const tool = e.origin.kind === 'tool' ? String((e.origin as { tool?: unknown }).tool ?? 'a tool') : 'a tool'
    const unique = [...new Set(kinds)]
    await note($, { at: await $.clock.now(), kind: 'redact', detail: `${kinds.length} masked (${unique.join(', ')})`, tool })
    $.ui.toast(`secret shield: masked ${kinds.length} secret${kinds.length === 1 ? '' : 's'} in ${tool} output`)

    return next({ ...e, message: { ...e.message, content } })
  }).catch(($, e, next) => next(e))

  on('command.run', { command: 'secret-shield' }, async $ => {
    // Asked: placed at any width; `focus` brings its tab to the front.
    const opened = await $.ui.open({ id: PANE, title: 'Shield log', focus: true })
    const list = await read($, log)

    return {
      text: `${opened.isPlaced ? 'Shield log opened' : 'Secret shield'}: ${list.filter(x => x.kind === 'deny').length} denied, ${list.filter(x => x.kind === 'redact').length} masked.`,
    }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const entry = await read($, alert)

    if (entry === null || e.props.hasSurvey || (await read($, inSidebar))) {
      return next(e)
    }
    const { Box, Text } = $.ui.resolve(e)
    const width = e.props.bodyColumns
    const room = Math.max(20, width - 2)
    const head = '✗ secret-shield blocked'

    // Two tinted rows, as the design's red band: what was blocked, and the
    // way that keeps the value out of the transcript.
    return (
      <Box flexDirection="column" width={width}>
        <Box backgroundColor={BAND.red} width={width}>
          <Text>
            <Text color={INK.red} bold>{` ${head} `}</Text>
            <Text color={INK.redText}>{clip(entry.detail, room - head.length - 3)}</Text>
          </Text>
        </Box>
        <Box backgroundColor={BAND.red} width={width}>
          <Text>
            <Text color={INK.redDim}>{'   ↳ pass it inline: '}</Text>
            <Text color={INK.redText}>{clip(HINT, room - 18)}</Text>
          </Text>
        </Box>
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const list = await read($, log)
    const t = await $.clock.now()
    const room = Math.max(20, e.props.bodyColumns - 2)

    return (
      <Box flexDirection="column">
        <Text dimColor>Commands that would print a secret are denied; credentials in tool output are masked.</Text>
        {list.length === 0 && <Text dimColor>Nothing caught yet.</Text>}
        {list
          .slice(-30)
          .reverse()
          .map(entry => {
            const line = `${entry.kind === 'deny' ? '⛔' : '▒'} ${Math.round((t - entry.at) / 60000)}m ${entry.tool ?? ''} ${entry.detail}`

            return <Text color={entry.kind === 'deny' ? 'error' : 'warning'}>{line.length > room ? `${line.slice(0, room - 1)}…` : line}</Text>
          })}
      </Box>
    )
  })
}
