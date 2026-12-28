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
  on('tool.call', () => ({ result: {} }))
  on('prompt.submit', (_, e) => ({ text: e.text }))

  return { link, clock, status, opened }
}

test('in the sidebar: a blocked command is on the card, with no band and no status line', async ($, on) => {
  const { link, clock, status, opened } = machine(on)
  await $.session.start(start)
  await settle(clock)
  expect(link.reports.at(-1)).toEqual({ blocked: 0, masked: 0, alert: null, events: [] })
  link.shown(true)
  await settle(clock)
  const ran = await $.tool.call({ tool: 'Bash', command: 'printenv' })
  expect(ran.deny).toContain('conch-secret-shield')
  await settle(clock)
  expect(link.reports.at(-1)).toMatchObject({ blocked: 1, masked: 0, events: [{ kind: 'blocked', tool: 'Bash' }] })
  expect(link.reports.at(-1)?.alert).toBeTruthy()
  // The next prompt: no longer news.
  await $.prompt.submit({ text: 'next', wait: false, origin: { kind: 'composer' } } as never)
  await settle(clock)
  expect(link.reports.at(-1)).toMatchObject({ blocked: 1, alert: null })
  expect([opened, status]).toEqual([[], []])
})
