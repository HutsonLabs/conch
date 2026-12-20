import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { feed, nameOf, takeover } from '../hooks/dock'

const BAND = {
  plugin: 'conch-process-dock',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 4,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 4 },
    view: {},
  },
} as const

test('which Bash calls are taken over', () => {
  expect(takeover('npm run dev &', false)).toEqual({ command: 'npm run dev', name: 'dev' })
  expect(takeover('nohup bun run dev > /tmp/dev.log 2>&1 &', false)).toEqual({ command: 'bun run dev', name: 'dev' })
  expect(takeover('python3 -m http.server 8000', true)).toEqual({ command: 'python3 -m http.server 8000', name: 'python3' })
  expect(takeover('cd ui && npx vite --port 5173 &', false)?.name).toBe('vite')
  // Not backgrounded, not a server, or a chain that only ends in &&:
  expect(takeover('npm run dev', false)).toBeUndefined()
  expect(takeover('sleep 100 &', false)).toBeUndefined()
  expect(takeover('npm test', true)).toBeUndefined()
  expect(takeover('make && make install', false)).toBeUndefined()
  expect(nameOf('pnpm start')).toBe('start')
})

test('output is split into lines with colour codes dropped', () => {
  const first = feed('', '\u001b[32mVITE\u001b[0m ready\n  Local: http://localhost:5173/\npart')
  expect(first).toEqual({ lines: ['VITE ready', '  Local: http://localhost:5173/'], carry: 'part' })
  expect(feed(first.carry, 'ial\n')).toEqual({ lines: ['partial'], carry: '' })
})

// A child that prints its ready line, then waits for a signal.
function machine(on: On) {
  const clock = mock.clock(on, { now: 1_000_000 })
  const opened: { argv: readonly string[]; cwd?: string }[] = []
  const signals: string[] = []
  let reads = 0
  let killed: (() => void) | undefined
  const isKilled = new Promise<void>(resolve => {
    killed = resolve
  })
  on('session.cwd', () => ({ value: '/w' }))
  on('ui.toast', () => ({ value: undefined }))
  on('process.open', (_, e) => {
    opened.push({ argv: e.argv, ...(e.cwd === undefined ? {} : { cwd: e.cwd }) })

    return { value: { token: `child-${opened.length}` as never, pid: 42 } }
  })
  on('process.read', async () => {
    reads += 1

    if (reads === 1) {
      return { value: { stream: 'stdout' as const, text: '  VITE v5 ready in 300 ms\n  ➜  Local: http://localhost:5173/\n' } }
    }
    // Then nothing until stopped.
    await isKilled

    return { value: { exit: { code: null, signal: 'SIGTERM' } } }
  })
  on('process.signal', (_, e) => {
    signals.push(e.signal)
    killed?.()

    return { value: undefined }
  })
  on('process.close', () => ({ value: undefined }))

  return { clock, opened, signals }
}

test('a backgrounded dev server becomes a docked process with Restart and Stop', async ($, on) => {
  const { clock, opened, signals } = machine(on)
  const running = $.tool.run({ tool: 'Bash', command: 'npm run dev &', tool_use_id: 'tu1' })
  await clock.advance(1000)
  const ran = await running

  expect(opened[0]).toEqual({ argv: ['/bin/sh', '-c', 'npm run dev'], cwd: '/w' })
  expect(JSON.stringify(ran.result)).toContain('started as the managed process \\"dev\\" (dev is ready at http://localhost:5173/)')

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect(await ui.find({ type: 'Button', key: 'restart-dev' })).toBeDefined()
    expect(await ui.find({ type: 'Button', key: 'stop-dev' })).toBeDefined()
    await ui.unmount()
  }

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const pressed = ui.press({ key: 'stop-dev' })
  await clock.advance(5000)
  await pressed
  await ui.unmount()
  expect(signals[0]).toBe('SIGTERM')
})

test('a plain Bash call is left alone', async ($, on) => {
  machine(on)
  on('tool.run', () => ({ result: { stdout: 'ok', stderr: '', interrupted: false } }))
  const ran = await $.tool.run({ tool: 'Bash', command: 'ls', tool_use_id: 'tu2' })
  expect(JSON.stringify(ran.result)).toContain('ok')
})
