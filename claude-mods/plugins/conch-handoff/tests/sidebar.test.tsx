import { expect, mock, test } from 'claude-code/testing'
import { mockLink, settle } from './link'
import type { On } from 'claude-code'

const start = { cwd: '/Users/me/code/conch', surface: 'terminal', isInteractive: true } as const
const BAND = {
  plugin: 'conch-handoff',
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
  mock.env(on, { HOME: '/h' })
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: used, window: 200_000 }, rateLimits: [] } }) as never)
  on('session.surfaces', () => ({ value: ['terminal'] }) as never)
  on('fs.list', () => ({ value: [] }) as never)
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('prompt.submit', (_, e) => {
    submitted.push(e.text)

    return { text: e.text }
  })

  return { link, clock, status, opened }
}

let used = 88_000
const submitted: string[] = []

test('in the sidebar: the range is on the card, and its buttons are /handoff off, on and now', async ($, on) => {
  const { link, clock, status } = machine(on)
  await $.session.start(start)
  await settle(clock)
  expect(link.reports.at(-1)).toMatchObject({ phase: 'watching', isOff: false, count: 0, file: null, keepDays: 14 })
  link.shown(true)
  await settle(clock)
  link.act('off')
  await settle(clock)
  expect(link.reports.at(-1)).toMatchObject({ isOff: true })
  link.act('on')
  await settle(clock)
  expect(link.reports.at(-1)).toMatchObject({ isOff: false, usedK: 88, windowK: 200, startK: 120, latestK: 150 })
  used = 90_000
  link.act('now')
  await settle(clock, 1200)
  await settle(clock)
  expect(submitted.length).toBe(1)
  expect(link.reports.at(-1)).toMatchObject({ phase: 'writing', usedK: 90 })
  expect(status.at(-1)).toBeUndefined()
  const band = await $.ui.mount(BAND)
  expect(await band.find({ type: 'Text', text: /writing the handoff/ })).toBeUndefined()
  await band.unmount()
})
