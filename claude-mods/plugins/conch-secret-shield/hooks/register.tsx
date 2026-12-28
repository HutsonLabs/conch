import { atom, read, update } from 'claude-code'
import type { ApiContentBlock, EngineInterface, Register } from 'claude-code'

import type { ShieldEntry } from '../types'
import { drawBeacon, sidebarChanged, startSidebar } from './sidebar'
import { denyText, leakOf, redactKnown, unmaskHarmless } from './shield'

const log = atom({ plugin: 'conch-secret-shield', key: 'log' } as const, [], { shape: 'log-1' })
const alert = atom({ plugin: 'conch-secret-shield', key: 'alert' } as const, null)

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

async function note($: Engine, entry: ShieldEntry): Promise<void> {
  await update($, log, all => [...all, entry].slice(-100))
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
  on('state.set', { plugin: 'conch-secret-shield', key: ['log', 'alert'] }, async ($, e, next) => {
    const done = await next(e)
    sidebarChanged()

    return done
  }).catch(($, e, next) => next(e))

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    if (e.isInteractive) {
      startSidebar($, {
        mod: 'conch-secret-shield',
        report: () => card($),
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

    return next({ ...e, message: { ...e.message, content } })
  }).catch(($, e, next) => next(e))

}
