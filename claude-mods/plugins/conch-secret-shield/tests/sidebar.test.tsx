import { expect, mock, test } from 'claude-code/testing'
import { mockLink, settle } from './link'
import type { On } from 'claude-code'

const start = { cwd: '/Users/me/code/conch', surface: 'terminal', isInteractive: true } as const
const BAND = {
  plugin: 'conch-secret-shield',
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
  on('tool.call', () => ({ result: {} }))


  return { link, clock, status, opened }
}

test('in the sidebar: a blocked command is on the card, with no band and no status line', async ($, on) => {
  const { link, clock, status } = machine(on)
  await $.session.start(start)
  await settle(clock)
  expect(link.reports.at(-1)).toEqual({ blocked: 0, masked: 0, alert: null, events: [] })
  link.shown(true)
  await settle(clock)
  const ran = await $.tool.call({ tool: 'Bash', command: 'printenv' })
  // Still denied: only the drawing moved.
  expect(ran.deny).toContain('conch-secret-shield')
  await settle(clock)
  expect(link.reports.at(-1)).toMatchObject({ blocked: 1, masked: 0, events: [{ kind: 'blocked', tool: 'Bash' }] })
  expect(status.filter(s => s !== undefined)).toEqual([])
  const band = await $.ui.mount(BAND)
  expect(await band.find({ type: 'Text', text: /secret-shield blocked/ })).toBeUndefined()
  await band.unmount()
  // Out of the sidebar again: both are back.
  link.shown(false)
  await settle(clock)
  expect(status.at(-1)).toBe('◈ shield · 1 blocked · 0 masked')
  const again = await $.ui.mount(BAND)
  expect(await again.find({ type: 'Text', text: /secret-shield blocked/ })).toBeDefined()
  await again.unmount()
})
