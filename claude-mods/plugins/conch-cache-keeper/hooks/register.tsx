import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, SessionMeasureInput, Timer } from 'claude-code'

import type { Meter } from '../types'
import { BAND, INK } from './look'

const PANE = 'cache-keeper'
const meter = atom({ plugin: 'conch-cache-keeper', key: 'meter' } as const, null)
const now = atom({ plugin: 'conch-cache-keeper', key: 'now' } as const, 0)

type Engine = EngineInterface

// The figures as the engine measured them; a window it has no reading for is
// left out, never shown as zero.
export function meterOf(e: Omit<SessionMeasureInput, 'changed'>): Meter {
  const cache = e.promptCache

  return {
    context: { ...e.context },
    limits: e.rateLimits.map(l => ({ ...l })),
    ...(e.cost === undefined ? {} : { costUsd: e.cost.usd }),
    ...(cache === undefined
      ? {}
      : {
          cache: {
            isWarm: cache.isWarm,
            ttl: cache.ttl,
            ...(cache.expiresAt === undefined ? {} : { expiresAt: cache.expiresAt }),
            ...(cache.recacheTokens === undefined ? {} : { recacheTokens: cache.recacheTokens }),
            ...(cache.lastMissCauses === undefined ? {} : { lastMissCauses: [...cache.lastMissCauses] }),
          },
        }),
  }
}

// How long before it goes cold the toast comes: a minute of a 5-minute cache,
// five of an hour's.
export function leadMs(ttl: '5m' | '1h'): number {
  return ttl === '1h' ? 5 * 60_000 : 60_000
}

// The time left: m:ss under ten minutes (the seconds matter there), whole
// minutes under the hour (an hour's cache), then h:mm.
export function countdown(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000))

  if (s < 600) {
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
  }

  return s < 3600 ? `${Math.floor(s / 60)}m` : `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}h`
}

// The cache as the band says it, from what the engine reported and nothing
// else: a warm cache with no expiry reported says warm, with no countdown.
export function cacheWord(cache: Meter['cache'], now: number): { text: string; tone: 'warm' | 'cooling' | 'cold' } | undefined {
  if (cache === undefined) {
    return undefined
  }

  if (!cache.isWarm) {
    return { text: `cache cold (${cache.ttl})`, tone: 'cold' }
  }

  if (cache.expiresAt === undefined) {
    return { text: `cache warm (${cache.ttl})`, tone: 'warm' }
  }
  const left = cache.expiresAt - now

  if (left <= 0) {
    return { text: `cache cold (${cache.ttl})`, tone: 'cold' }
  }

  return { text: `${left <= leadMs(cache.ttl) ? 'cache cooling' : 'cache warm'} ${countdown(left)}`, tone: left <= leadMs(cache.ttl) ? 'cooling' : 'warm' }
}

export function bar(percent: number, cells: number): string {
  const full = Math.max(0, Math.min(cells, Math.round((percent / 100) * cells)))

  return `${'▰'.repeat(full)}${'▱'.repeat(cells - full)}`
}

export function kTokens(n: number): string {
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n)
}

const LIMIT_NAMES: Record<string, string> = { five_hour: '5h', seven_day: 'wk', spend_limit: 'spend' }

let warnTimer: Timer | undefined
let ticker: Timer | undefined
// The expiry the toast was armed for, so a new measurement re-arms it once.
let armedFor: number | undefined

// Arms the cold-cache toast and the countdown's tick for the cache as it stands.
async function arm($: Engine, m: Meter): Promise<void> {
  const at = m.cache?.expiresAt
  const t = await $.clock.now()
  await update($, now, () => t)

  if (at === undefined || m.cache === undefined || at <= t) {
    warnTimer?.cancel()
    ticker?.cancel()
    warnTimer = undefined
    ticker = undefined
    armedFor = undefined

    return
  }

  ticker ??= $.clock.every(1000, () => {
    void $.clock.now().then(n => update($, now, () => n))
  })

  if (armedFor === at) {
    return
  }
  armedFor = at
  warnTimer?.cancel()
  const lead = leadMs(m.cache.ttl)
  const tokens = m.cache.recacheTokens
  const say = () => {
    // Read again when it fires: a request since may have moved the expiry.
    void (async () => {
      const u = await $.session.usage()
      const left = (u.promptCache?.expiresAt ?? 0) - (await $.clock.now())

      if (u.promptCache?.isWarm === true && left > 0 && left <= lead + 2000) {
        $.ui.toast(
          `Prompt cache goes cold in ${countdown(left)}${tokens === undefined ? '' : ` · ~${kTokens(tokens)} tokens to re-cache after`}`,
        )
      }
    })()
  }
  warnTimer = $.clock.after(Math.max(0, at - t - lead), say)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.command.register({
      name: 'cache-keeper',
      aliases: ['meters'],
      description: 'Open the usage pane: context, rate limits, cost estimate and the prompt cache',
    })

    return started
  })

  on('session.measure', async ($, e, next) => {
    const m = meterOf(e)
    await update($, meter, () => m)
    await arm($, m)

    return next(e)
  })

  on('command.run', { command: 'cache-keeper' }, async $ => {
    // A reading now, in case nothing was measured since the mod loaded.
    try {
      const u = await $.session.usage()
      await update($, meter, () => meterOf(u))
    } catch {
      // Keep the last reading.
    }
    // Asked: placed at any width; `focus` brings its tab to the front.
    const opened = await $.ui.open({ id: PANE, title: 'Usage', focus: true })

    return { text: opened.isPlaced ? 'Usage pane opened.' : 'Usage: no pane here (try a wider terminal).' }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const m = await read($, meter)

    if (m === null || e.props.hasSurvey) {
      return next(e)
    }
    const { Box, Text } = $.ui.resolve(e)
    const t = await read($, now)
    const isWide = e.props.bodyColumns >= 90
    // Each part: a label in its ink, the meter, the figure (bold where it counts).
    const parts: { label?: string; ink?: string; meter?: string; text: string; isBold?: boolean; isHot?: boolean }[] = []
    const pct = m.context.percent

    if (pct !== undefined) {
      const tokens = m.context.tokens
      parts.push({
        label: 'ctx',
        ink: INK.blue,
        meter: bar(pct, isWide ? 12 : 6),
        text: tokens !== undefined && isWide ? `${kTokens(tokens)}/${kTokens(m.context.window)}` : `${pct}%`,
        isHot: pct >= 80,
      })
    }

    for (const limit of m.limits) {
      if (!Number.isFinite(limit.percentUsed)) {
        continue
      }
      const name = LIMIT_NAMES[limit.kind] ?? limit.kind
      parts.push({ label: name, ...(isWide ? { meter: bar(limit.percentUsed, 6) } : {}), text: `${limit.percentUsed}%`, isHot: limit.percentUsed >= 80 })
    }
    const word = cacheWord(m.cache, t)

    if (word !== undefined) {
      const ink = word.tone === 'warm' ? INK.green : word.tone === 'cooling' ? INK.yellow : INK.red
      const [head, figure] = /^(.*?)( \d.*)?$/.exec(word.text)?.slice(1) ?? [word.text]
      parts.push({ label: `♨ ${head ?? word.text}`, ink, text: figure?.trim() ?? '', isBold: true })
    }

    if (parts.length === 0) {
      return next(e)
    }

    return (
      <Box backgroundColor={BAND.quiet} width={e.props.bodyColumns}>
        <Text>
          {parts.map((part, i) => (
            <Text>
              <Text dimColor>{i === 0 ? ' ' : ' │ '}</Text>
              {part.label !== undefined && <Text color={part.isHot === true ? INK.yellow : part.ink}>{part.label}</Text>}
              {part.meter !== undefined && <Text color={part.isHot === true ? INK.yellow : INK.blue}>{` ${part.meter}`}</Text>}
              {part.text !== '' && <Text bold={part.isBold === true}>{` ${part.text}`}</Text>}
            </Text>
          ))}
        </Text>
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const m = await read($, meter)
    const t = await read($, now)

    if (m === null) {
      return <Text dimColor>No reading yet: the first model response brings one.</Text>
    }
    const ctx = m.context
    const cache = m.cache

    return (
      <Box flexDirection="column">
        <Text bold>Context</Text>
        <Text>
          {ctx.percent === undefined
            ? `window ${kTokens(ctx.window)} · no reading since the last compaction`
            : `${bar(ctx.percent, 20)} ${ctx.percent}% · ${kTokens(ctx.tokens ?? 0)} of ${kTokens(ctx.window)}`}
        </Text>
        <Text bold>Limits</Text>
        {m.limits.length === 0 && <Text dimColor>None reported (no subscription windows on this account).</Text>}
        {m.limits.length > 0 &&
          (['five_hour', 'seven_day'] as const)
            .filter(kind => !m.limits.some(l => l.kind === kind))
            .map(kind => <Text dimColor>{`${LIMIT_NAMES[kind]?.padEnd(5)} not reported`}</Text>)}
        {m.limits.map(limit => (
          <Text>
            {`${(LIMIT_NAMES[limit.kind] ?? limit.kind).padEnd(5)} ${bar(limit.percentUsed, 20)} ${limit.percentUsed}%`}
            <Text dimColor>{limit.resetsAt === undefined ? '' : ` · resets ${limit.resetsAt.replace('T', ' ').slice(0, 16)}`}</Text>
          </Text>
        ))}
        <Text bold>Prompt cache</Text>
        {cache === undefined && <Text dimColor>Nothing cached yet.</Text>}
        {cache !== undefined && (
          <Text>
            {!cache.isWarm || (cache.expiresAt !== undefined && cache.expiresAt <= t)
              ? `cold · TTL ${cache.ttl}`
              : cache.expiresAt === undefined
                ? `warm · TTL ${cache.ttl} · no expiry reported`
                : `warm · cold in ${countdown(cache.expiresAt - t)} · TTL ${cache.ttl}`}
          </Text>
        )}
        {cache?.recacheTokens !== undefined && <Text dimColor>{`re-caching costs ~${kTokens(cache.recacheTokens)} tokens once cold`}</Text>}
        {cache?.lastMissCauses !== undefined && <Text dimColor>{`last miss: ${cache.lastMissCauses.join(', ')}`}</Text>}
        {m.costUsd !== undefined && <Text dimColor>{`cost so far ~$${m.costUsd.toFixed(2)} (a client-side estimate, not the bill)`}</Text>}
      </Box>
    )
  })
}
