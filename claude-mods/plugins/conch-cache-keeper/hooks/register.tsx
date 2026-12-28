import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, SessionMeasureInput } from 'claude-code'

import type { Meter } from '../types'
import { drawBeacon, sidebarChanged, startSidebar } from './sidebar'

const meter = atom({ plugin: 'conch-cache-keeper', key: 'meter' } as const, null)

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

const CARD_NAMES: Record<string, string> = { five_hour: '5-hour', seven_day: 'Weekly', spend_limit: 'Spend' }

// `Fri 9:00`, where this session runs.
export function resetWord(at: number): string {
  const d = new Date(at)

  return `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()] ?? ''} ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`
}

// The card's figures: thousands of tokens, each window the engine reports,
// and when the cache goes cold (long past for one that is; null while unknown).
export function cardOf(m: Meter | null): Record<string, unknown> {
  if (m === null) {
    return { ctx: { usedK: 0, windowK: 200 }, limits: [], cache: null }
  }
  const { context, cache } = m
  const used = context.tokens ?? ((context.percent ?? 0) * context.window) / 100
  const coldAt = cache === undefined ? undefined : cache.isWarm ? cache.expiresAt : (cache.expiresAt ?? 1)

  return {
    ctx: { usedK: Math.round(used / 1000), windowK: Math.round(context.window / 1000) },
    limits: m.limits
      .filter(l => Number.isFinite(l.percentUsed))
      .map(l => {
        const at = l.resetsAt === undefined ? Number.NaN : Date.parse(l.resetsAt)

        return {
          kind: l.kind,
          label: CARD_NAMES[l.kind] ?? l.kind,
          pct: Math.round(l.percentUsed),
          ...(Number.isFinite(at) ? { at, resets: resetWord(at) } : {}),
        }
      }),
    cache: cache === undefined || coldAt === undefined ? null : { coldAt, ttl: cache.ttl === '1h' ? 3600 : 300 },
  }
}

async function card($: Engine): Promise<Record<string, unknown>> {
  return cardOf(await read($, meter))
}

export const register: Register = on => {
  drawBeacon(on)
  on('state.set', { plugin: 'conch-cache-keeper', key: 'meter' }, async ($, e, next) => {
    const done = await next(e)
    sidebarChanged()

    return done
  }).catch(($, e, next) => next(e))

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    if (e.isInteractive) {
      startSidebar($, {
        mod: 'conch-cache-keeper',
        report: () => card($),
      })
    }

    return started
  })

  on('session.measure', async ($, e, next) => {
    const m = meterOf(e)
    await update($, meter, () => m)

    return next(e)
  })

}
