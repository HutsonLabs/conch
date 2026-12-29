import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import { mockLink, settle } from './link'
import type { On } from 'claude-code'

import { beaconOf, plain, quietHint } from '../hooks/lines'

const start = { cwd: '/w', surface: 'terminal', isInteractive: true } as const
const SITE = { plugin: 'conch-quiet', surface: 'terminal' } as const

test('the hint keeps the mode, the interrupt and what it does not know', () => {
  expect(quietHint('? for shortcuts')).toBe('')
  expect(quietHint('⏵⏵ accept edits on (shift+tab to cycle) · esc to interrupt · ctrl+t to hide tasks')).toBe('⏵⏵ accept edits on · esc to interrupt')
  expect(quietHint('plan mode on (shift+tab to cycle) · ← for agents')).toBe('plan mode on')
  expect(quietHint('a notice of a later release')).toBe('a notice of a later release')
})

test('of the status line only a background session\'s mark stays', () => {
  expect(plain('\u001b[2m~/w\u001b[22m   main')).toBe('~/w main')
  expect(beaconOf('~/w main')).toBeNull()
  expect(beaconOf('\u001b[2mconch:d7fe4c93\u001b[22m ~/w main')).toBe('\u001b[2mconch:d7fe4c93\u001b[22m')
  expect(beaconOf(null)).toBeNull()
})

function machine(on: On) {
  const drawn: Record<string, unknown>[] = []
  on('ui.render', (_, e, next) => {
    drawn.push(e.props as Record<string, unknown>)

    return next(e)
  })
  const link = mockLink(on)
  const clock = mock.clock(on, { now: 1_000_000 })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/w' }))
  const draw = async ($: Engine, component: string, props: Record<string, unknown>) => {
    drawn.length = 0
    const row = await $.ui.mount({ ...SITE, component, props } as never)
    await row.unmount()

    return drawn.at(-1)
  }

  return { link, clock, draw }
}

test('the lines go while the card shows, are said there, and come back', async ($, on) => {
  const { link, clock, draw } = machine(on)
  const status = { text: '~/w main', isManaged: false, isWorking: false }
  const hint = { hint: 'plan mode on (shift+tab to cycle) · ? for shortcuts', isShellMode: false }
  await $.session.start(start)
  await settle(clock)
  expect((await draw($, 'StatusLine', status))?.text).toBe('~/w main')
  expect((await draw($, 'PromptHint', hint))?.hint).toBe(hint.hint)

  link.shown(true)
  await settle(clock)
  expect((await draw($, 'StatusLine', status))?.text ?? null).toBeNull()
  expect((await draw($, 'PromptHint', hint))?.hint).toBe('plan mode on')
  expect((await draw($, 'PromptHint', { ...hint, isShellMode: true }))?.hint).toBe(hint.hint)
  await settle(clock)
  expect(link.reports.at(-1)).toEqual({ line: '~/w main' })

  link.shown(false)
  await settle(clock)
  expect((await draw($, 'StatusLine', status))?.text).toBe('~/w main')
  link.shown(true)
  await settle(clock)
  link.end()
  await settle(clock)
  expect((await draw($, 'PromptHint', hint))?.hint).toBe(hint.hint)
})
