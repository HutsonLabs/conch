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
  on('session.messages', () => ({ value: [{ role: 'user', text: 'bisect the flake', toolUses: [] }] }) as never)
  on('fs.stat', () => {
    throw new Error('ENOENT')
  })
  on('process.run', () => ({
    value: { exitCode: 0, stdout: 'ag-7f3 · spawned · pid 12 · ~/.conch/agents/ag-7f3/\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
  }))

  return { link, clock, status, opened }
}

test('in the sidebar: /detach puts the agent on the card, and nothing in the terminal', async ($, on) => {
  const { link, clock, status, opened } = machine(on)
  await $.session.start(start)
  await settle(clock)
  expect(link.reports.at(-1)).toEqual({ agent: null, isStarting: false, problem: null })
  link.shown(true)
  await settle(clock)
  await $.command.run({ command: 'detach', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 180 } } as never)
  await settle(clock)
  expect(link.reports.at(-1)).toEqual({ agent: { id: 'ag-7f3', label: 'bisect the flake', status: 'working', last: null }, isStarting: false, problem: null })
  expect([opened, status]).toEqual([[], []])
})

test('the card\'s Detach starts the agent, and End this session comes only after it', async ($, on) => {
  const { link, clock } = machine(on)
  const ran: string[] = []
  on('command.run', { command: 'exit' }, (_, e) => {
    ran.push(e.command)

    return { text: '' }
  })
  await $.session.start(start)
  await settle(clock)
  link.act('end')
  await settle(clock)
  expect(ran).toEqual([])
  link.act('detach')
  await settle(clock)
  expect(link.reports.at(-1)).toMatchObject({ agent: { id: 'ag-7f3', status: 'working' }, isStarting: false, problem: null })
  link.act('end')
  await settle(clock)
  expect(ran).toEqual(['exit'])
})

test('a Detach that starts nothing says why on the card', async ($, on) => {
  on('process.run', { argv: 'agent' }, () => ({
    value: { exitCode: 1, stdout: '', stderr: 'conch: no such session', isStdoutTruncated: false, isStderrTruncated: false },
  }))
  on('model.fork', () => {
    throw new Error('no model')
  })
  on('session.info', () => ({ value: { transcriptPath: '/h/t.jsonl' } }) as never)
  on('fs.write', () => ({ value: undefined }))
  const { link, clock } = machine(on)
  await $.session.start(start)
  await settle(clock)
  link.act('detach')
  await settle(clock)
  expect(link.reports.at(-1)).toMatchObject({ agent: null, isStarting: false })
  expect(link.reports.at(-1)?.problem).toContain('no such session')
})
