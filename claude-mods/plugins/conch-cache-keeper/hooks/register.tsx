import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, SessionMeasureInput, Timer } from 'claude-code'

import type { Meter } from '../types'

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

export function countdown(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000))

  return s >= 600 ? `${Math.round(s / 60)}m` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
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
    const opened = await $.ui.open({ id: PANE, title: 'Usage' })

    return { text: opened.isPlaced ? 'Usage pane opened.' : 'Usage: no pane here (try a wider terminal).' }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const m = await read($, meter)

    if (m === null || e.props.hasSurvey) {
      return next(e)
    }
    const { Box, Text } = $.ui.resolve(e)
    const t = await read($, now)
    const parts: { text: string; color?: 'warning' | 'error' | 'success' }[] = []
    const pct = m.context.percent

    if (pct !== undefined) {
      parts.push({ text: `ctx ${bar(pct, 6)} ${pct}%`, ...(pct >= 80 ? { color: 'warning' as const } : {}) })
    }

    for (const limit of m.limits) {
      const name = LIMIT_NAMES[limit.kind] ?? limit.kind
      parts.push({ text: `${name} ${limit.percentUsed}%`, ...(limit.percentUsed >= 80 ? { color: 'warning' as const } : {}) })
    }

    if (m.cache !== undefined) {
      const left = (m.cache.expiresAt ?? 0) - t
      const isWarm = m.cache.isWarm && left > 0
      parts.push(
        isWarm
          ? { text: `cache ${countdown(left)} (${m.cache.ttl})`, ...(left <= leadMs(m.cache.ttl) ? { color: 'warning' as const } : { color: 'success' as const }) }
          : { text: 'cache cold', color: 'error' },
      )
    }

    if (parts.length === 0) {
      return next(e)
    }

    return (
      <Box>
        {parts.map((part, i) => (
          <Text color={part.color} dimColor={part.color === undefined}>
            {i === 0 ? '' : ' · '}
            {part.text}
          </Text>
        ))}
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
            {cache.isWarm && (cache.expiresAt ?? 0) > t
              ? `warm · cold in ${countdown((cache.expiresAt ?? 0) - t)} · TTL ${cache.ttl}`
              : `cold · TTL ${cache.ttl}`}
          </Text>
        )}
        {cache?.recacheTokens !== undefined && <Text dimColor>{`re-caching costs ~${kTokens(cache.recacheTokens)} tokens once cold`}</Text>}
        {cache?.lastMissCauses !== undefined && <Text dimColor>{`last miss: ${cache.lastMissCauses.join(', ')}`}</Text>}
        {m.costUsd !== undefined && <Text dimColor>{`cost so far ~$${m.costUsd.toFixed(2)} (a client-side estimate, not the bill)`}</Text>}
      </Box>
    )
  })
}
