import { expect, mock, test } from 'claude-code/testing'
import { mockLink, settle } from './link'
import type { On } from 'claude-code'

const start = { cwd: '/Users/me/code/conch', surface: 'terminal', isInteractive: true } as const
function machine(on: On) {
  const link = mockLink(on, {
    panes: JSON.stringify([
      { id: 'hut_sh_here', title: 'claude', cwd: '/w', command: 'claude', pid: 1, here: true, mods: 1 },
      { id: 'hut_sh_t', title: 'Tests', cwd: '/w', command: 'bun test', pid: 2 },
    ]),
  })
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
  mock.env(on, {})
  on('process.run', (_, e) => ({
    value: { exitCode: 0, stdout: e.argv[1] === 'read' ? 'line one\nTOP SECRET SCREEN\n' : '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
  }))
  on('ui.panes', () => ({ value: [] }))
  on('prompt.edit', (_, e) => ({ text: e.text.slice(0, e.start) + e.inputText + e.text.slice(e.end), cursor: e.start + e.inputText.length }))
  on('prompt.submit', (_, e) => ({ text: e.text, ...(e.context === undefined ? {} : { context: e.context }) }))

  return { link, clock, status, opened }
}

test('in the sidebar: a mention is on the card by name, its screen only in the prompt', async ($, on) => {
  const { link, clock, opened } = machine(on)
  await $.session.start(start)
  await settle(clock)
  link.shown(true)
  await settle(clock)
  // Named on the card while it is typed.
  await ($.prompt as unknown as { edit: (e: unknown) => Promise<unknown> }).edit({ origin: { kind: 'composer' }, text: 'see @pane:test', cursor: 14, start: 14, end: 14, inputText: 's' })
  await settle(clock)
  expect(link.reports.at(-1)).toMatchObject({ draft: 'tests', attached: [] })
  const sent = (await $.prompt.submit({ text: 'see @pane:tests', wait: false, origin: { kind: 'composer' } } as never)) as unknown as { context?: string[] }
  expect(sent.context?.join('')).toContain('TOP SECRET SCREEN')
  await settle(clock)
  expect(link.reports.at(-1)).toMatchObject({ draft: null, attached: [{ pane: 'tests', lines: 2 }], problem: null })
  expect(JSON.stringify(link.reports)).not.toContain('TOP SECRET')
  expect(opened).toEqual([])
  await $.prompt.submit({ text: 'and @pane:nope', wait: false, origin: { kind: 'composer' } } as never)
  await settle(clock)
  expect(link.reports.at(-1)?.problem).toContain('no pane named nope')
})
