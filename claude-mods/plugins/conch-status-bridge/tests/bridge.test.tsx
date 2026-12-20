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
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 4 },
    view: {},
  },
} as const

// The engine beneath; `runs` collects each `conch` argv.
function machine(on: On, env: Record<string, string>) {
  const runs: string[][] = []
  mock.clock(on, { now: 1_000_000 })
  mock.env(on, env)
  on('process.run', (_, e) => {
    runs.push([...e.argv])

    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('session.state', (_, e) => ({ status: e.status }))
  on('tool.call', () => ({ result: { stdout: '', stderr: '', interrupted: false } }))

  return runs
}

test('a turn drives the pane status and the band', async ($, on) => {
  const runs = machine(on, { CONCH_PANE_ID: 'p1' })
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'fix the flaky test please', turnId: 't1' })
  await $.tool.call({ tool: 'Bash', command: 'npm test' })

  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const text = (await band.findAll({ type: 'Text' })).map(t => t.text).join('')
  expect(text).toContain('working · Bash: npm test')
  expect(text).toContain('0:00')
  await band.unmount()

  await $.session.state({ status: 'waiting', waitingFor: 'permission prompt' })
  await $.session.state({ status: 'busy' })
  await $.turn.complete({ answer: 'Fixed it.\nMore.', durationMs: 9, isAborted: false, turnId: 't1', reason: 'answer' })
  await $.session.end({ reason: 'other' } as never).catch(() => undefined)

  const states = runs.map(r => r.slice(1).join(' '))
  expect(states[0]).toBe('status idle')
  expect(states).toContain('status working --title fix the flaky test please')
  expect(states).toContain('status working --title fix the flaky test please --msg Bash: npm test')
  expect(states).toContain(
    'status blocked --kind permission --title fix the flaky test please --msg Bash: npm test needs permission',
  )
  expect(states).toContain('status done --title fix the flaky test please --msg Fixed it.')
  expect(runs.every(r => r[0] === 'conch')).toBe(true)
})

test('an error ends the turn as error, and the band says so', async ($, on) => {
  machine(on, { CONCH_PANE_ID: 'p1' })
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.turn.complete({ answer: '', durationMs: 9, isAborted: false, turnId: 't1', reason: 'error' })

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect((await ui.findAll({ type: 'Text' })).map(t => t.text).join('')).toContain('error · the turn ended on an error')
    await ui.unmount()
  }
})

test('outside Conch nothing is run, and the band still shows', async ($, on) => {
  const runs = machine(on, {})
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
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
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'go', turnId: 't1' })

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.findAll({ type: 'Text' })).map(t => t.text).join('')).toContain('working')
  await ui.unmount()
})
