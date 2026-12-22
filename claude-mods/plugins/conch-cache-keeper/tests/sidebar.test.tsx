import { expect, mock, test } from 'claude-code/testing'
import { mockLink, settle } from './link'
import type { On } from 'claude-code'

import { cardOf, resetWord } from '../hooks/register'

const start = { cwd: '/Users/me/code/conch', surface: 'terminal', isInteractive: true } as const
const BAND = {
  plugin: 'conch-cache-keeper',
  component: 'AbovePrompt',
  surface: 'terminal',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 4, bodyColumns: 120, scroll: { offset: 0, bodyRows: 4 }, view: {} },
} as const

function machine(on: On) {
  const link = mockLink(on)
  const status: (string | undefined)[] = []
  const opened: string[] = []
  const clock = mock.clock(on, { now: 1_000_000 })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', (_, e) => ({ value: { name: e.name } }) as never)
  on('session.cwd', () => ({ value: '/Users/me/code/conch' }))
  on('session.id', () => ({ value: '0123456789abcdef' }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.status', (_, e) => {
    status.push(e.text)

    return { value: undefined }
  })
  on('ui.open', (_, e) => {
    opened.push(e.id)

    return { value: { isPlaced: true } }
  })
  on('ui.close', () => ({ value: undefined }))
  on('session.measure', (_, e) => ({ changed: e.changed }) as never)

  return { link, clock, status, opened }
}

test('the card has every figure the engine gave, and none it did not', () => {
  const at = Date.parse('2026-12-25T15:00:00Z')
  expect(
    cardOf({
      context: { tokens: 124_300, window: 200_000, percent: 62 },
      limits: [{ kind: 'five_hour', percentUsed: 41.4 }, { kind: 'seven_day', percentUsed: 27, resetsAt: '2026-12-25T15:00:00Z' }],
      cache: { isWarm: true, ttl: '1h', expiresAt: 5000 },
    }),
  ).toEqual({
    ctx: { usedK: 124, windowK: 200 },
    limits: [
      { kind: 'five_hour', label: '5-hour', pct: 41 },
      { kind: 'seven_day', label: 'Weekly', pct: 27, at, resets: resetWord(at) },
    ],
    cache: { coldAt: 5000, ttl: 3600 },
  })
  // Warm with no expiry said: no countdown made up.
  expect(cardOf({ context: { window: 200_000 }, limits: [], cache: { isWarm: true, ttl: '5m' } })).toMatchObject({ cache: null })
  expect(cardOf({ context: { window: 200_000 }, limits: [], cache: { isWarm: false, ttl: '5m' } })).toMatchObject({ cache: { coldAt: 1, ttl: 300 } })
  expect(resetWord(at)).toMatch(/^(Thu|Fri|Sat) \d{1,2}:\d\d$/)
})

test('in the sidebar the meter band is not drawn', async ($, on) => {
  const { link, clock } = machine(on)
  await $.session.start(start)
  await settle(clock)
  await $.session.measure({ context: { tokens: 50_000, window: 200_000, percent: 25 }, rateLimits: [], changed: [] } as never)
  await settle(clock)
  expect(link.reports.at(-1)).toMatchObject({ ctx: { usedK: 50, windowK: 200 } })
  const drawn = async () => {
    const band = await $.ui.mount(BAND)
    const found = await band.find({ type: 'Text', text: /ctx/ })
    await band.unmount()

    return found !== undefined
  }
  expect(await drawn()).toBe(true)
  link.shown(true)
  await settle(clock)
  expect(await drawn()).toBe(false)
})
