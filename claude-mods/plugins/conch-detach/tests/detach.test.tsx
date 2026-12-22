import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { agentIdOf, progressOf, resumePrompt } from '../hooks/register'
import { mockLink, settle } from './link'

const BAND = {
  plugin: 'conch-detach',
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

const BRIEF = '## Goal\nBisect the minimap flake\n## Next steps\n1. run 1161'

function machine(on: On, options: { isConch: boolean; isForked: boolean; hasResume?: boolean; pane?: string; failing?: string }) {
  mock.clock(on, { now: 1_000_000 })
  mock.env(on, { HOME: '/h', ...(options.pane === undefined ? {} : { CONCH_PANE_ID: options.pane }) })
  const opened: { id: string; title?: string; focus?: true }[] = []
  const status: (string | undefined)[] = []
  on('ui.open', (_, e) => {
    opened.push({ id: e.id, ...(e.title === undefined ? {} : { title: e.title }), ...(e.focus === undefined ? {} : { focus: e.focus }) })

    return { value: { isPlaced: true } }
  })
  on('ui.status', (_, e) => {
    status.push(e.text)

    return { value: undefined }
  })
  on('fs.stat', () => {
    throw new Error('ENOENT')
  })
  const runs: string[][] = []
  const writes: { path: string; text: string }[] = []
  on('session.cwd', () => ({ value: '/w' }))
  on('session.id', () => ({ value: 'sess-1' }))
  on('session.info', () => ({ value: { transcriptPath: '/h/.claude/projects/w/sess-1.jsonl' } }))
  on('session.messages', () => ({ value: [{ role: 'user', text: 'bisect the flake', toolUses: [] }] }))
  on('model.fork', () => ({
    value: options.isForked
      ? { isAnswered: true, text: BRIEF, usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }
      : { isAnswered: false, reason: 'nothing-to-fork' },
  }))
  on('fs.write', (_, e) => {
    writes.push({ path: e.path, text: e.text })

    return { value: undefined }
  })
  on('ui.toast', () => ({ value: undefined }))
  on('process.run', (_, e) => {
    runs.push([...e.argv])

    if (e.argv[0] === 'conch' && !options.isConch) {
      throw new Error('spawn conch ENOENT')
    }

    if (e.argv.includes('--resume') && options.hasResume !== true) {
      return { value: { exitCode: 2, stdout: '', stderr: "error: unexpected argument '--resume'", isStdoutTruncated: false, isStderrTruncated: false } }
    }
    if (e.argv[1] === 'agent' && options.failing !== undefined) {
      return { value: { exitCode: 1, stdout: '', stderr: options.failing, isStdoutTruncated: false, isStderrTruncated: false } }
    }
    const here = [{ id: 'hut_x_sh_p1', title: 'claude', cwd: '/w', command: 'claude', pid: 7, here: true }]
    const stdout =
      e.argv[1] === 'agent' ? 'ag-7f3 · spawned · pid 9 · ~/.conch/agents/ag-7f3/\n✓ detached\n' : e.argv[1] === 'panes' ? JSON.stringify(here) : ''

    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })

  return { runs, writes, opened, status }
}

test('the agent id and its progress are read from Conch\'s output', () => {
  expect(agentIdOf('ag-7f3 · spawned · pid 9 · ~/.conch/agents/ag-7f3/\n✓ detached')).toBe('ag-7f3')
  expect(agentIdOf('hut: no HOME')).toBeUndefined()
  expect(
    progressOf(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'On it.' }, { type: 'tool_use', name: 'Bash', input: { command: 'make' } }] } })),
  ).toEqual([
    { kind: 'say', text: 'On it.' },
    { kind: 'tool', text: 'Bash: make' },
  ])
  expect(progressOf(JSON.stringify({ type: 'result', subtype: 'success', result: 'Found it: run 1170.' }))).toEqual([
    { kind: 'done', text: 'Found it: run 1170.' },
  ])
  expect(progressOf('not json')).toEqual([])
})

test('/detach resumes this conversation in a Conch agent', async ($, on) => {
  const { runs, writes } = machine(on, { isConch: true, isForked: true, hasResume: true })
  const ran = await $.command.run({ command: 'detach', args: 'stop at the first flaky run' } as never)

  expect(ran.text).toContain('Detached to Conch agent ag-7f3 ("bisect the flake"). It resumed this conversation')
  expect(runs).toEqual([
    ['conch', 'agent', 'run', '--resume', 'sess-1', '--cwd', '/w', '--label', 'bisect the flake', '--prompt', resumePrompt('stop at the first flaky run')],
  ])
  expect(writes).toEqual([])
  expect(resumePrompt('x')).toContain('Their note on detaching: x')
})

test('where conch cannot resume, /detach writes a brief and starts an agent with it', async ($, on) => {
  const { runs, writes } = machine(on, { isConch: true, isForked: true })
  const ran = await $.command.run({ command: 'detach', args: 'stop at the first flaky run' } as never)

  expect(ran.text).toContain('Detached to Conch agent ag-7f3 ("Bisect the minimap flake")')
  const brief = writes[0]
  expect(brief?.path).toBe('/h/.conch/mods/detach/sess-1-1000000.md')
  expect(brief?.text).toContain('detached from session sess-1')
  expect(brief?.text).toContain("## The person's note on detaching\nstop at the first flaky run")
  expect(brief?.text).toContain(BRIEF)
  expect(runs).toContainEqual([
    'conch', 'agent', 'run', '--cwd', '/w', '--prompt-file', '/h/.conch/mods/detach/sess-1-1000000.md', '--label', 'Bisect the minimap flake',
  ])

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect(await ui.find({ type: 'Button', key: 'open' })).toBeDefined()
    expect(await ui.find({ type: 'Button', key: 'follow' })).toBeDefined()
    expect((await ui.find({ type: 'Text', text: /ag-7f3/ }))?.text).toBe(' ⇱ ag-7f3')
    await ui.unmount()
  }
})

test('without a summary the brief carries the transcript\'s tail', async ($, on) => {
  const { writes } = machine(on, { isConch: true, isForked: false })
  await $.command.run({ command: 'detach', args: '' } as never)
  expect(writes[0]?.text).toContain('**user:** bisect the flake')
})

test('without Conch the session stays and says why', async ($, on) => {
  machine(on, { isConch: false, isForked: true })
  const ran = await $.command.run({ command: 'detach', args: '' } as never)

  expect(ran.text).toContain('Conch could not start an agent')
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ type: 'Button', key: 'open' })).toBeUndefined()
  await ui.unmount()
})

test('a successful /detach opens the follow pane and pins the status line', async ($, on) => {
  const { opened, status } = machine(on, { isConch: true, isForked: true, hasResume: true })
  await $.command.run({ command: 'detach', args: '' } as never)

  // The person's /detach: asked, so placed at any width, and at the front.
  expect(opened).toEqual([{ id: 'detach', title: 'ag-7f3 · following', focus: true }])
  expect(status.at(-1)).toBe('⇱ detached · ag-7f3')
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Button', key: 'follow' }))?.props.label).toBe('Following')
  await ui.unmount()
})

test('conch failing says why, apart from conch missing', async ($, on) => {
  machine(on, { isConch: true, isForked: true, hasResume: true, failing: 'hut: --cwd /w: No such file or directory (os error 2)' })
  const ran = await $.command.run({ command: 'detach', args: '' } as never)
  expect(ran.text).toContain('Conch could not start an agent: --cwd /w: No such file or directory (os error 2).')
})

test('Open, pressed in a Conch pane, opens the agent in a new Conch pane', async ($, on) => {
  const { runs } = machine(on, { isConch: true, isForked: true, hasResume: true, pane: 'sh_p1' })
  await $.command.run({ command: 'detach', args: '' } as never)
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  await ui.press({ key: 'open' })
  await ui.unmount()

  const split = runs.find(r => r[1] === 'split')
  expect(split?.slice(0, 5)).toEqual(['conch', 'split', '--', 'sh', '-c'])
  expect(split?.at(-1)).toBe('/h/.conch/agents/ag-7f3/out.ndjson')
})

test('a background session gets no detach card: it is detached already', async ($, on) => {
  const link = mockLink(on, { job: 'd7fe4c93', panes: JSON.stringify([{ id: 'x', pid: 1, jobs: 1 }]) })
  const clock = mock.clock(on, { now: 1_000_000 })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: { command: 'detach' } }))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await settle(clock)
  expect(link.opened).toEqual([])
})
