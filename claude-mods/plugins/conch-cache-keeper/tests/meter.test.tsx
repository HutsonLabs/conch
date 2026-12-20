import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

const BAND = {
  plugin: 'conch-cache-keeper',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 4,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 4 },
    view: {},
  },
} as const

const T0 = 1_000_000

const READING = {
  context: { tokens: 84_000, window: 200_000, percent: 42 },
  rateLimits: [
    { kind: 'five_hour', percentUsed: 23.5, resetsAt: '2026-12-20T18:00:00Z' },
    { kind: 'seven_day', percentUsed: 61 },
  ],
  cost: { usd: 1.25 },
  promptCache: { isWarm: true, expiresAt: T0 + 5 * 60_000, ttl: '5m' as const, recacheTokens: 80_000 },
}

function machine(on: On) {
  const clock = mock.clock(on, { now: T0 })
  const toasts: string[] = []
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('session.usage', () => ({ value: { startedAt: T0, ...READING } }))
  on('ui.toast', (_, e) => {
    toasts.push(String(e.text))

    return { value: undefined }
  })

  return { clock, toasts }
}

async function band($: Engine, surface: 'terminal' | 'desktop', columns = 100) {
  const ui = await $.ui.mount({ ...BAND, props: { ...BAND.props, bodyColumns: columns }, surface })
  // The row is one Text of parts: the outermost holds the whole line.
  const text = (await ui.find({ type: 'Text' }))?.text ?? ''
  await ui.unmount()

  return text
}

test('the band shows what the engine measured, and counts the cache down', async ($, on) => {
  const { clock } = machine(on)
  await $.session.measure({ ...READING, changed: ['context', 'rateLimits', 'cost', 'promptCache'] })

  for (const surface of ['terminal', 'desktop'] as const) {
    expect(await band($, surface)).toBe(' ctx ▰▰▰▰▰▱▱▱▱▱▱▱ 84k/200k │ 5h ▰▱▱▱▱▱ 23.5% │ wk ▰▰▰▰▱▱ 61% │ ♨ cache warm 5:00')
  }
  // Narrow: the meters shrink and the figures stay.
  expect(await band($, 'terminal', 60)).toBe(' ctx ▰▰▰▱▱▱ 42% │ 5h 23.5% │ wk 61% │ ♨ cache warm 5:00')

  await clock.advance(4 * 60_000 + 30_000)
  expect(await band($, 'terminal')).toContain('♨ cache cooling 0:30')

  await clock.advance(60_000)
  expect(await band($, 'terminal')).toContain('♨ cache cold (5m)')
})

test('the countdown keeps seconds under ten minutes, and an hour\'s cache is counted honestly', async ($, on) => {
  const { clock } = machine(on)
  const hour = { ...READING, promptCache: { isWarm: true, expiresAt: T0 + 52 * 60_000, ttl: '1h' as const } }
  await $.session.measure({ ...hour, changed: ['promptCache'] })
  expect(await band($, 'terminal')).toContain('♨ cache warm 52m')

  await clock.advance(42 * 60_000 + 1000)
  expect(await band($, 'terminal')).toContain('♨ cache warm 9:59')

  // Warm with no expiry reported: warm, and no number made up.
  await $.session.measure({ ...READING, promptCache: { isWarm: true, ttl: '1h' as const }, changed: ['promptCache'] })
  expect(await band($, 'terminal')).toContain('♨ cache warm (1h)')
  expect(await band($, 'terminal')).not.toContain('cold')
})

test('a missing 5-hour window is left off the band and named in the pane', async ($, on) => {
  machine(on)
  await $.session.measure({ ...READING, rateLimits: [{ kind: 'seven_day', percentUsed: 50 }], changed: ['rateLimits'] })
  const text = await band($, 'terminal')
  expect(text).toContain('wk ▰▰▰▱▱▱ 50%')
  expect(text).not.toContain('5h')

  const ui = await $.ui.mount({ plugin: 'conch-cache-keeper', component: 'Pane', requestId: 'cache-keeper', surface: 'terminal', props: { bodyColumns: 60, title: 'Usage', placement: 'dock' } } as never)
  const pane = (await ui.findAll({ type: 'Text' })).map(t => t.text).join('\n')
  expect(pane).toContain('5h    not reported')
  await ui.unmount()
})

test('a toast comes a minute before a 5-minute cache goes cold', async ($, on) => {
  const { clock, toasts } = machine(on)
  await $.session.measure({ ...READING, changed: ['promptCache'] })

  await clock.advance(3 * 60_000)
  expect(toasts).toEqual([])
  await clock.advance(60_000)
  expect(toasts).toEqual(['Prompt cache goes cold in 1:00 · ~80k tokens to re-cache after'])
})

test('a window the engine has no figure for is left out', async ($, on) => {
  machine(on)
  await $.session.measure({ context: { window: 200_000 }, rateLimits: [], changed: ['context'] })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ type: 'Text' })).toBeUndefined()
  await ui.unmount()
})

test('before any reading there is no band', async ($, on) => {
  machine(on)
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /ctx|cache/ })).toBeUndefined()
  await ui.unmount()
})
