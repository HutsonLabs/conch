import { expect, mock, test } from 'claude-code/testing'
import { mockLink, settle } from './link'
import type { On } from 'claude-code'

const start = { cwd: '/Users/me/code/conch', surface: 'terminal', isInteractive: true } as const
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
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('prompt.submit', (_, e) => {
    submitted.push(e.text)

    return { text: e.text }
  })

  return { link, clock, status, opened }
}

let used = 88_000
const submitted: string[] = []

test('in the sidebar: the range is on the card, and its buttons are /handoff off, on and now', async ($, on) => {
  const { link, clock, status, opened } = machine(on)
  await $.session.start(start)
  await settle(clock)
  expect(link.reports.at(-1)).toMatchObject({ phase: 'watching', isOff: true, count: 0, file: null, keepDays: 14 })
  link.shown(true)
  await settle(clock)
  link.act('on')
  await settle(clock)
  expect(link.reports.at(-1)).toMatchObject({ isOff: false })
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
  await $.turn.start({ text: `The conch-handoff plugin sent a message:\n${submitted.at(-1) ?? ''}`, turnId: 't2' })
  expect(submitted.length).toBe(1)
  expect(link.reports.at(-1)).toMatchObject({ phase: 'writing', usedK: 90 })
  // The handoff's own turn, stopped by the person: put off, and the card says why.
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: true, turnId: 't2', reason: 'aborted' })
  await settle(clock)
  expect(link.reports.at(-1)).toMatchObject({ phase: 'draining', putOff: 'stopped' })
  expect([opened, status]).toEqual([[], []])
})
