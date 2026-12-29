import { expect, mock, test } from 'claude-code/testing'
import { mockLink, settle } from './link'
import type { On } from 'claude-code'

const start = { cwd: '/Users/me/code/conch', surface: 'terminal', isInteractive: true } as const
function machine(on: On) {
  const link = mockLink(on)
  const status: (string | undefined)[] = []
  const opened: string[] = []
  const submits: string[] = []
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
  on('tool.register', (_, e) => ({ value: { name: e.name } }) as never)
  on('process.open', () => ({ value: { token: 'p' as never, pid: 42 } }))
  let isKilled = false
  let kill: (() => void) | undefined
  let reads = 0
  on('process.read', async () => {
    reads += 1

    if (reads === 1) {
      return { value: { stream: 'stdout' as const, text: 'Local: http://localhost:5173/ ready\n' } }
    }

    if (!isKilled) {
      await new Promise<void>(resolve => {
        kill = resolve
      })
    }

    return { value: { exit: { code: null, signal: 'SIGTERM' } } }
  })
  on('prompt.submit', (_, e) => {
    submits.push(e.text)

    return { text: e.text }
  })
  on('process.signal', () => {
    isKilled = true
    kill?.()

    return { value: undefined }
  })
  on('process.close', () => ({ value: undefined }))

  // It goes down by itself.
  const crash = () => kill?.()

  return { link, clock, status, opened, submits, crash }
}

test('in the sidebar: the process is on the card, and its Stop stops it', async ($, on) => {
  const { link, clock, status, opened } = machine(on)
  await $.session.start(start)
  await settle(clock)
  expect(link.reports.at(-1)).toEqual({ log: null, procs: [] })
  link.shown(true)
  await settle(clock)
  const running = $.tool.run({ tool: 'Bash', command: 'npm run dev &', tool_use_id: 'tu1' })
  await settle(clock, 1200)
  await running
  await settle(clock)
  expect(link.reports.at(-1)).toMatchObject({ procs: [{ id: 'dev', cmd: 'npm run dev', port: 5173, pid: 42, status: 'ready' }] })
  expect([opened, status]).toEqual([[], []])
  // Not one the dock has: nothing happens.
  link.act('stop', 'other')
  await settle(clock)
  expect(link.reports.at(-1)).toMatchObject({ procs: [{ status: 'ready' }] })
  link.act('stop', 'dev')
  await settle(clock, 2000)
  expect(link.reports.at(-1)).toMatchObject({ procs: [{ id: 'dev', status: 'stopped' }] })
})

test('its log opens on the card; one that went down is Claude\'s to fix, once, or let go', async ($, on) => {
  const { link, clock, submits, crash } = machine(on)
  await $.session.start(start)
  await settle(clock)
  const running = $.tool.run({ tool: 'Bash', command: 'npm run dev &', tool_use_id: 'tu1' })
  await settle(clock, 1200)
  await running
  link.act('log', 'dev')
  await settle(clock)
  expect(link.reports.at(-1)).toMatchObject({ log: { id: 'dev', lines: ['Local: http://localhost:5173/ ready'] }, procs: [{ url: 'http://localhost:5173/' }] })
  // Up: there is nothing to fix, and it is not let go.
  link.act('fix', 'dev')
  link.act('forget', 'dev')
  await settle(clock)
  expect([submits.length, (link.reports.at(-1)?.procs as unknown[]).length]).toEqual([0, 1])

  crash()
  await settle(clock)
  expect(link.reports.at(-1)).toMatchObject({ procs: [{ status: 'exited', signal: 'SIGTERM', isHandled: false }] })
  link.act('fix', 'dev')
  await settle(clock)
  expect(submits[0]).toContain('was ended by SIGTERM')
  expect(submits[0]).toContain('Local: http://localhost:5173/ ready')
  expect(link.reports.at(-1)).toMatchObject({ procs: [{ isHandled: true }] })
  link.act('forget', 'dev')
  await settle(clock)
  expect(link.reports.at(-1)).toEqual({ log: null, procs: [] })
})
