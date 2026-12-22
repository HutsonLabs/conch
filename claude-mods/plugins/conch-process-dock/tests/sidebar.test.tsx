import { expect, mock, test } from 'claude-code/testing'
import { mockLink, settle } from './link'
import type { On } from 'claude-code'

const start = { cwd: '/Users/me/code/conch', surface: 'terminal', isInteractive: true } as const
const BAND = {
  plugin: 'conch-process-dock',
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
  on('process.signal', () => {
    isKilled = true
    kill?.()

    return { value: undefined }
  })
  on('process.close', () => ({ value: undefined }))

  return { link, clock, status, opened }
}

test('in the sidebar: the process is on the card, and its Stop stops it', async ($, on) => {
  const { link, clock, status, opened } = machine(on)
  await $.session.start(start)
  await settle(clock)
  expect(link.reports.at(-1)).toEqual({ procs: [] })
  link.shown(true)
  await settle(clock)
  const running = $.tool.run({ tool: 'Bash', command: 'npm run dev &', tool_use_id: 'tu1' })
  await settle(clock, 1200)
  await running
  await settle(clock)
  expect(link.reports.at(-1)).toMatchObject({ procs: [{ id: 'dev', cmd: 'npm run dev', port: 5173, pid: 42, status: 'ready' }] })
  expect(opened).toEqual([])
  expect(status.filter(s => s !== undefined)).toEqual([])
  const band = await $.ui.mount(BAND)
  expect(await band.find({ type: 'Button', key: 'stop-dev' })).toBeUndefined()
  await band.unmount()
  // Not one the dock has: nothing happens.
  link.act('stop', 'other')
  await settle(clock)
  expect(link.reports.at(-1)).toMatchObject({ procs: [{ status: 'ready' }] })
  link.act('stop', 'dev')
  await settle(clock, 2000)
  expect(link.reports.at(-1)).toMatchObject({ procs: [{ id: 'dev', status: 'stopped' }] })
})
