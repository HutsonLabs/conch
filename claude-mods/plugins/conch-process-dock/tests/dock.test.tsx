import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { feed, nameOf, portOf, takeover } from '../hooks/dock'
import { label, lostOnReload, statusText } from '../hooks/register'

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
  expect(takeover('python3 -m http.server 8000', true)).toEqual({ command: 'python3 -m http.server 8000', name: 'http.server' })
  expect(takeover('cd ui && npx vite --port 5173 &', false)?.name).toBe('vite')
  // Not backgrounded, not a server, or a chain that only ends in &&:
  expect(takeover('npm run dev', false)).toBeUndefined()
  expect(takeover('sleep 100 &', false)).toBeUndefined()
  expect(takeover('npm test', true)).toBeUndefined()
  expect(takeover('make && make install', false)).toBeUndefined()
  expect(nameOf('pnpm start')).toBe('start')
})

test('a process is named for what it runs, and its port read from the command', () => {
  expect(nameOf('python3 -m http.server 8765')).toBe('http.server')
  expect(portOf('python3 -m http.server 8765')).toBe(8765)
  expect(nameOf('node server.js')).toBe('server')
  expect(nameOf('PORT=3000 bun run dev')).toBe('dev')
  expect(portOf('PORT=3000 bun run dev')).toBe(3000)
  expect(nameOf('uvicorn app:api --reload')).toBe('uvicorn')
  expect(portOf('npx vite --port 5173')).toBe(5173)
  expect(portOf('php -S localhost:8080')).toBe(8080)
  expect(portOf('npm run dev')).toBeUndefined()
  expect(label({ name: 'http.server', port: 8765 })).toBe('http.server :8765')
  expect(statusText([{ name: 'dev', status: 'ready', port: 5173 } as never, { name: 'api', status: 'starting' } as never])).toBe(
    '● dev :5173 · ◌ api starting',
  )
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
  const ui = { status: [] as (string | undefined)[], opened: [] as { id: string; title?: string; focus?: true }[], toasts: [] as string[] }
  on('session.cwd', () => ({ value: '/w' }))
  on('ui.toast', (_, e) => {
    ui.toasts.push(e.text)

    return { value: undefined }
  })
  on('ui.status', (_, e) => {
    ui.status.push(e.text)

    return { value: undefined }
  })
  on('ui.open', (_, e) => {
    ui.opened.push({ id: e.id, ...(e.title === undefined ? {} : { title: e.title }), ...(e.focus === undefined ? {} : { focus: e.focus }) })

    return { value: { isPlaced: true } }
  })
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

  return { clock, opened, signals, ui }
}

const typed = (command: string, args = '') =>
  ({ command, args, origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 180 } }) as never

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

test('a takeover opens the log pane by itself; the chip row shows pid and uptime; the status line names it', async ($, on) => {
  const { clock, ui } = machine(on)
  const running = $.tool.run({ tool: 'Bash', command: 'python3 -m http.server 8765 &', tool_use_id: 'tu3' })
  await clock.advance(1000)
  await running

  // Unasked (no focus): the surface places it where it has room.
  expect(ui.opened).toEqual([{ id: 'process-dock', title: 'http.server · python3 -m http.server 8765' }])
  // Ready on its URL's port, which here the command named too.
  expect(ui.status).toContain('◌ http.server starting')
  expect(ui.status.at(-1)).toBe('● http.server :5173')

  await clock.advance(42_000)
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const text = (await band.findAll({ type: 'Text' })).map(t => t.text).join(' ')
  expect(text).toContain('● http.server :5173 ready')
  expect(text).toContain('pid 42 · up 0:43')
  const chip = await band.find({ type: 'Text', text: /● http.server/ })
  expect(chip?.props.backgroundColor).toBe('#005f00')
  await band.unmount()

  // /dock brings the pane to the front: asked, with focus.
  await $.command.run(typed('dock'))
  expect(ui.opened.at(-1)).toEqual({ id: 'process-dock', title: 'http.server · python3 -m http.server 8765', focus: true })

  const pane = await $.ui.mount({ plugin: 'conch-process-dock', component: 'Pane', requestId: 'process-dock', surface: 'terminal', props: { bodyColumns: 60, title: 'dock', placement: 'dock' } } as never)
  const lines = (await pane.findAll({ type: 'Text' })).map(t => t.text).join('\n')
  expect(lines).toContain('VITE v5 ready in 300 ms')
  expect(lines).toContain('✓ ready · :5173')
  await pane.unmount()
})

test('a plain Bash call is left alone', async ($, on) => {
  machine(on)
  on('tool.run', () => ({ result: { stdout: 'ok', stderr: '', interrupted: false } }))
  const ran = await $.tool.run({ tool: 'Bash', command: 'ls', tool_use_id: 'tu2' })
  expect(JSON.stringify(ran.result)).toContain('ok')
})

test('what a reload of the mod ended is started again, and only that', () => {
  const up = { name: 'http.server', command: 'python3 -m http.server 8765', cwd: '/w', ready: 'serving', startedAt: 0, lineCount: 1 }
  const list = [
    { ...up, status: 'ready' as const },
    { ...up, name: 'dev', status: 'exited' as const, exitCode: null, exitSignal: 'SIGTERM', endedAt: 99_000 },
    { ...up, name: 'old', status: 'exited' as const, exitCode: null, exitSignal: 'SIGTERM', endedAt: 1_000 },
    { ...up, name: 'crash', status: 'exited' as const, exitCode: 1, exitSignal: null, endedAt: 99_000 },
    { ...up, name: 'quit', status: 'stopped' as const },
    { ...up, name: 'held', status: 'ready' as const },
  ]
  // Up in the old load but held by none now, or ended by a signal just now: lost.
  expect(lostOnReload(list, name => name === 'held', 100_000).map(p => p.name)).toEqual(['http.server', 'dev'])
})

test('a reload ends a docked server under the dock: the new load starts it again', async ($, on) => {
  const { clock, opened, ui } = machine(on)
  on('command.register', () => ({ value: { command: 'dock' } }))
  on('tool.register', (_, e) => ({ value: { tool: e.name } as never }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  // What the last load stored: the server up, its child gone with that load.
  // (Read as the earlier load left it until this load writes it.)
  let isWritten = false
  on('state.set', { plugin: 'conch-process-dock', key: 'procs' }, (_, e, next) => {
    isWritten = true

    return next(e)
  })
  on('state.get', { plugin: 'conch-process-dock', key: 'procs' }, (_, e, next) => {
    if (isWritten) {
      return next(e)
    }

    return {
      value: {
        value: {
          shape: 'procs-1',
          value: [{ name: 'http.server', command: 'python3 -m http.server 8765', cwd: '/w/site', status: 'ready', ready: 'ready', startedAt: 1, pid: 7, lineCount: 1 }],
        },
        version: 1,
      },
    }
  })
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await clock.advance(1000)

  expect(opened).toEqual([{ argv: ['/bin/sh', '-c', 'python3 -m http.server 8765'], cwd: '/w/site' }])
  expect(ui.toasts).toContain('dock: restarted http.server (the mod reloaded, which ends the processes it held)')
  expect(ui.status.at(-1)).toBe('● http.server :5173')
  // Nothing more to start at the next session.start.
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await clock.advance(1000)
  expect(opened.length).toBe(1)
})
