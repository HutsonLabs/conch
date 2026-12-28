import { expect, mock, test } from 'claude-code/testing'
import { mockLink, settle } from './link'
import type { On } from 'claude-code'

const start = { cwd: '/Users/me/code/conch', surface: 'terminal', isInteractive: true } as const
const BAND = {
  plugin: 'conch-status-bridge',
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
  on('process.run', () => ({ value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  mock.env(on, {})
  on('session.model', () => ({ value: 'claude-opus-5-6' }))
  on('session.version', () => ({ value: { version: '2.1.355' } }) as never)
  on('ui.panes', () => ({ value: [] }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('tool.call', () => ({ result: {} }))

  return { link, clock, status, opened }
}

test('in the sidebar: the turn is on the cards, with no band, timeline pane or status line', async ($, on) => {
  const { link, clock, status, opened } = machine(on)
  await $.session.start(start)
  await settle(clock)
  expect(link.reports.at(-1)).toMatchObject({ state: 'idle', turns: 0, session: '01234567', model: 'claude-opus-5-6', version: '2.1.355' })
  link.shown(true)
  await settle(clock)
  const before = status.length
  await $.turn.start({ text: 'fix the flake', turnId: 't1' })
  await $.tool.call({ tool: 'Bash', command: 'curl -H sk-live-123456 x' })
  await settle(clock)
  expect(link.reports.at(-1)).toMatchObject({ state: 'working', title: 'fix the flake', turns: 1, inTurn: true })
  expect(link.reports.at(-1)?.tool).toBe('Bash: curl -H [REDACTED] x')
  expect((link.reports.at(-1)?.marks as unknown[]).length).toBeGreaterThan(0)
  expect(opened).toEqual([])
  expect(status.slice(before).filter(s => s !== undefined)).toEqual([])
  const band = await $.ui.mount(BAND)
  expect(await band.find({ type: 'Text', text: /working/ })).toBeUndefined()
  await band.unmount()
  await $.turn.complete({ answer: 'ok', durationMs: 9, isAborted: false, turnId: 't1', reason: 'answer' })
  link.shown(false)
  await settle(clock)
  expect(status.at(-1)).toBe('conch ✓ done')
})

// /clear starts the mod's state over in the same process, with no
// session.start; the link has said `shown` and won't again.
test('after /clear the card still stands in: the mod is told again', async ($, on) => {
  const { link, clock } = machine(on)
  const told: unknown[] = []
  on('state.set', { plugin: 'conch-status-bridge', key: 'inSidebar' }, (_, e, next) => {
    told.push(e.value)

    return next(e)
  })
  on('classic.SessionStart', () => ({}))
  await $.session.start(start)
  await $.classic.SessionStart({ source: 'startup' })
  await settle(clock)
  expect(told).not.toContain(true)
  link.shown(true)
  await settle(clock)
  expect(told.filter(v => v === true).length).toBe(1)
  await $.classic.SessionStart({ source: 'clear' })
  await settle(clock)
  expect(told.filter(v => v === true).length).toBe(2)
  // Back in the terminal: nothing to say again.
  link.shown(false)
  await settle(clock)
  await $.classic.SessionStart({ source: 'clear' })
  await settle(clock)
  expect(told.filter(v => v === true).length).toBe(2)
})
