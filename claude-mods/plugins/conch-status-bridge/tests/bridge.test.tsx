import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const BAND = {
  plugin: 'conch-status-bridge',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: true,
    maxRows: 4,
    bodyColumns: 120,
    scroll: { offset: 0, bodyRows: 4 },
    view: {},
  },
} as const

const TIMELINE = {
  plugin: 'conch-status-bridge',
  component: 'Pane',
  requestId: 'turn',
  props: { bodyColumns: 50, title: 'Turn timeline', isFocused: false, placement: 'dock', scroll: { offset: 0, bodyRows: 20 }, view: {} },
} as const

type Pane = { id: string; title: string; cwd: string; command: string; pid?: number; here?: boolean }

// This session's pane, as a conch that lists shells marks it.
const HERE: Pane[] = [
  { id: 'hut_x_sh_p1', title: 'claude', cwd: '/w', command: 'claude', pid: 4101, here: true },
  { id: 'hut_x_sh_p2', title: 'zsh', cwd: '/w', command: 'zsh', pid: 4102 },
]

// The engine beneath: `runs` collects each `conch` argv, `ui` the status
// line, the panes opened and closed.
function machine(on: On, env: Record<string, string>, panes: Pane[] = HERE) {
  const runs: string[][] = []
  const ui = { status: [] as (string | undefined)[], opened: [] as { id: string; focus?: true }[], open: new Set<string>() }
  const clock = mock.clock(on, { now: 1_000_000 })
  mock.env(on, env)
  on('process.run', (_, e) => {
    runs.push([...e.argv])
    const stdout = e.argv[1] === 'panes' ? JSON.stringify(panes) : ''

    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('command.register', (_, e) => ({ value: { name: e.name } }) as never)
  on('ui.status', (_, e) => {
    ui.status.push(e.text)

    return { value: undefined }
  })
  on('ui.open', (_, e) => {
    ui.opened.push({ id: e.id, ...(e.focus === undefined ? {} : { focus: e.focus }) })
    ui.open.add(e.id)

    return { value: { isPlaced: true } }
  })
  on('ui.panes', () => ({ value: [...ui.open].map(id => ({ id, title: id, isShown: true, isFocused: false, isPlaced: true })) }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('session.state', (_, e) => ({ status: e.status }))
  on('tool.call', () => ({ result: { stdout: '', stderr: '', interrupted: false } }))

  return { runs, ui, clock }
}

// A command the person typed, as the engine raises it.
const typed = (command: string, args = '') =>
  ({ command, args, origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 180 } }) as never

const statusCalls = (runs: string[][]) => runs.filter(r => r[1] === 'status').map(r => r.slice(1).join(' '))
const start = { cwd: '/w', surface: 'terminal', isInteractive: true } as const
const complete = (answer: string, reason: 'answer' | 'error' = 'answer') =>
  ({ answer, durationMs: 9, isAborted: false, turnId: 't1', reason }) as const

test('a turn drives the pane status, the band, the status line and the timeline', async ($, on) => {
  const { runs, ui } = machine(on, { CONCH_PANE_ID: 'sh_p1' })
  await $.session.start(start)
  await $.turn.start({ text: 'fix the flaky test please', turnId: 't1' })
  await $.tool.call({ tool: 'Bash', command: 'npm test' })

  // The timeline opens by itself as the turn starts (unasked: no focus).
  expect(ui.opened).toEqual([{ id: 'turn' }])

  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const text = (await band.findAll({ type: 'Text' })).map(t => t.text).join('')
  expect(text).toContain('working · Bash: npm test')
  expect(text).toContain('0:00')
  expect(text).toContain('Conch: tab ◐ · notch · Sessions')
  expect((await band.find({ type: 'Box' }))?.props.backgroundColor).toBe('#2e2a14')
  await band.unmount()

  await $.session.state({ status: 'waiting', waitingFor: 'permission prompt' })
  await $.session.state({ status: 'busy' })
  await $.turn.complete(complete('Fixed it.\nMore.'))

  const states = statusCalls(runs)
  // The pane is the one conch marks as this process's own, checked (--here).
  expect(states[0]).toBe('status idle --pane hut_x_sh_p1 --here')
  expect(states).toContain('status working --pane hut_x_sh_p1 --here --title fix the flaky test please --msg Bash: npm test')
  expect(states).toContain(
    'status blocked --pane hut_x_sh_p1 --here --kind permission --title fix the flaky test please --msg Bash: npm test needs permission',
  )
  expect(states).toContain('status done --pane hut_x_sh_p1 --here --title fix the flaky test please --msg Fixed it.')
  expect(ui.status).toContain('conch ● working')
  expect(ui.status).toContain('conch ◆ blocked · permission')
  expect(ui.status.at(-1)).toBe('conch ✓ done')

  for (const surface of ['terminal', 'desktop'] as const) {
    const pane = await $.ui.mount({ ...TIMELINE, surface })
    const lines = (await pane.findAll({ type: 'Text' })).map(t => t.text)
    expect(lines.join('\n')).toContain('mirrored to Conch as it happens')
    expect(lines.join('\n')).toContain('⇢ 7501 working')
    expect(lines.join('\n')).toContain('⇢ 7501 blocked · permission')
    expect(lines.join('\n')).toContain('✓ done · Fixed it.')
    await pane.unmount()
  }
})

test('a pane id this process only inherited (a background job) claims no pane', async ($, on) => {
  const { runs, ui } = machine(on, { CONCH_PANE_ID: 'sh_p2' }, HERE.map(p => ({ ...p, here: undefined })))
  await $.session.start(start)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.turn.complete(complete('ok'))

  // Asked which pane is ours (for the status, and for the sidebar's link);
  // told nothing after.
  expect(runs.length).toBeGreaterThan(0)
  expect(runs.every(argv => argv.join(' ') === 'conch panes --json')).toBe(true)
  expect(ui.status.at(-1)).toBe('conch ✓ done')
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const text = (await band.findAll({ type: 'Text' })).map(t => t.text).join('')
  expect(text).toContain('done · ok')
  expect(text).not.toContain('Conch:')
  await band.unmount()
})

test('an older conch, which lists no shells, is taken at the environment\'s word', async ($, on) => {
  const { runs } = machine(on, { CONCH_PANE_ID: 'sh_p1' }, HERE.map(({ pid: _, here: __, ...p }) => p))
  await $.session.start(start)
  await $.turn.start({ text: 'go', turnId: 't1' })

  expect(statusCalls(runs)).toContain('status working --title go')
})

test('collision-guard waiting on the person blocks the turn as a question', async ($, on) => {
  const { runs, ui, clock } = machine(on, { CONCH_PANE_ID: 'sh_p1' })
  let held: { path: string } | null = null
  on('state.get', { plugin: 'conch-collision-guard', key: 'pending' }, () => ({ value: { value: held, version: 1 } }) as never)
  await $.session.start(start)
  await $.turn.start({ text: 'faster reconnect', turnId: 't1' })

  held = { path: '/w/ui/src/terminals.js' }
  await clock.advance(1000)
  expect(statusCalls(runs)).toContain(
    'status blocked --pane hut_x_sh_p1 --here --kind question --title faster reconnect --msg collision · terminals.js waits for your Allow / Deny',
  )
  expect(ui.status.at(-1)).toBe('conch ◆ blocked · question')
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.findAll({ type: 'Text' })).map(t => t.text).join('')).toContain('blocked · question · collision · terminals.js')
  await band.unmount()

  held = null
  await clock.advance(1000)
  expect(ui.status.at(-1)).toBe('conch ● working')
})

test('the timeline opens once by itself, and /timeline brings it to the front', async ($, on) => {
  const { ui } = machine(on, { CONCH_PANE_ID: 'sh_p1' })
  await $.session.start(start)
  await $.turn.start({ text: 'one', turnId: 't1' })
  await $.turn.complete(complete('ok'))
  // Still open: the next turn leaves it be.
  await $.turn.start({ text: 'two', turnId: 't2' })
  expect(ui.opened).toEqual([{ id: 'turn' }])

  // /timeline opens it, asked, with focus: the surface brings it to the front.
  const ran = await $.command.run(typed('turn-timeline'))
  expect(ui.opened.at(-1)).toEqual({ id: 'turn', focus: true })
  expect(JSON.stringify(ran)).toContain('Turn timeline opened.')
})

test('an error ends the turn as error, and the band says so', async ($, on) => {
  machine(on, { CONCH_PANE_ID: 'sh_p1' })
  await $.session.start(start)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.turn.complete(complete('', 'error'))

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect((await ui.findAll({ type: 'Text' })).map(t => t.text).join('')).toContain('error · the turn ended on an error')
    expect((await ui.find({ type: 'Box' }))?.props.backgroundColor).toBe('#3a1616')
    await ui.unmount()
  }
})

test('outside Conch nothing is run, and the band still shows', async ($, on) => {
  const { runs } = machine(on, {})
  await $.session.start(start)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call({ tool: 'Read', file_path: '/w/src/main.rs' })

  expect(runs).toEqual([])
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.findAll({ type: 'Text' })).map(t => t.text).join('')).toContain('working · Read: main.rs')
  await ui.unmount()
})

test('a failing conch is silent', async ($, on) => {
  mock.clock(on, { now: 1_000_000 })
  mock.env(on, { CONCH_PANE_ID: 'p1' })
  on('process.run', () => {
    throw new Error('spawn conch ENOENT')
  })
  on('command.register', (_, e) => ({ value: { name: e.name } }) as never)
  on('ui.status', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: false, reason: 'narrow' } }))
  on('ui.panes', () => ({ value: [] }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  await $.session.start(start)
  await $.turn.start({ text: 'go', turnId: 't1' })

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.findAll({ type: 'Text' })).map(t => t.text).join('')).toContain('working')
  await ui.unmount()
})
