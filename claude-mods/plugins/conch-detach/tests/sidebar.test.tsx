import { expect, mock, test } from 'claude-code/testing'
import { mockLink, settle } from './link'
import type { On } from 'claude-code'

const start = { cwd: '/Users/me/code/conch', surface: 'terminal', isInteractive: true } as const
const BAND = {
  plugin: 'conch-detach',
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
  on('session.messages', () => ({ value: [{ role: 'user', text: 'bisect the flake', toolUses: [] }] }) as never)
  on('fs.stat', () => {
    throw new Error('ENOENT')
  })
  on('process.run', () => ({
    value: { exitCode: 0, stdout: 'ag-7f3 · spawned · pid 12 · ~/.conch/agents/ag-7f3/\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
  }))

  return { link, clock, status, opened }
}

test('in the sidebar: the agent is on the card; /detach, being asked, still opens its pane', async ($, on) => {
  const { link, clock, status, opened } = machine(on)
  await $.session.start(start)
  await settle(clock)
  expect(link.reports.at(-1)).toEqual({ agent: null })
  link.shown(true)
  await settle(clock)
  await $.command.run({ command: 'detach', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 180 } } as never)
  await settle(clock)
  expect(link.reports.at(-1)).toEqual({ agent: { id: 'ag-7f3', label: 'bisect the flake', status: 'working', last: null } })
  expect(opened).toEqual(['detach'])
  expect(status.filter(s => s !== undefined)).toEqual([])
  const band = await $.ui.mount(BAND)
  expect(await band.find({ type: 'Button', key: 'open' })).toBeUndefined()
  await band.unmount()
})
