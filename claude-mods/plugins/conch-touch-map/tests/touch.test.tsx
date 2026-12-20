import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const SITE = {
  plugin: 'conch-touch-map',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 4,
    bodyColumns: 60,
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const

const PANE = {
  plugin: 'conch-touch-map',
  component: 'Pane',
  requestId: 'touch-map',
  props: { title: 'Touched', isFocused: false, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 20 }, view: {} },
} as const

function machine(on: On, opened: string[] = []) {
  mock.clock(on, { now: 1_000_000 })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: { command: 'touch-map' } }))
  on('ui.open', (_, e) => {
    opened.push(e.id)

    return { value: { isPlaced: true } }
  })
  // /w/old.ts exists; /w/new.ts does not.
  on('fs.exists', (_, e) => ({ value: e.path === '/w/old.ts' }))
  on('tool.call', (_, e) =>
    'file_path' in e && e.file_path === '/w/missing.ts' ? { isError: true, result: undefined, text: 'no such file' } : { result: {} },
  )
}

test('reads, edits and creations are counted, failures are not', async ($, on) => {
  machine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Read', file_path: '/w/a.ts' })
  await $.tool.call({ tool: 'Read', file_path: '/w/missing.ts' })
  await $.tool.call({ tool: 'Edit', file_path: '/w/a.ts', old_string: 'x', new_string: 'y' })
  await $.tool.call({ tool: 'Write', file_path: '/w/new.ts', content: 'z' })
  await $.tool.call({ tool: 'Write', file_path: '/w/old.ts', content: 'z' })
  await $.tool.call({ tool: 'Bash', command: 'ls' })

  for (const surface of ['terminal', 'desktop'] as const) {
    const band = await $.ui.mount({ ...SITE, component: 'AbovePrompt', surface })
    expect((await band.findAll({ type: 'Text' })).map(t => t.text).join('')).toContain('R 1 · E 2 · C 1')
    await band.unmount()

    const pane = await $.ui.mount({ ...PANE, surface })
    const rows = (await pane.findAll({ type: 'Text' })).map(t => t.text)
    expect(rows[0]).toBe('3 files · R 1 · E 2 · C 1')
    expect(rows).toContain('·E· old.ts')
    expect(rows).toContain('C·· new.ts')
    expect(rows).toContain('·ER a.ts')
    await pane.unmount()
  }
})

test('nothing touched draws no band', async ($, on) => {
  machine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const band = await $.ui.mount({ ...SITE, component: 'AbovePrompt', surface: 'terminal' })
  expect(await band.find({ type: 'Text', text: /R \d/ })).toBeUndefined()
  await band.unmount()
})

test('/touched opens the pane', async ($, on) => {
  const opened: string[] = []
  machine(on, opened)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const ran = await $.command.run({ command: 'touch-map', args: '' } as never)
  expect(ran.text).toBe('Touch map opened: 0 read, 0 edited, 0 created.')
  expect(opened).toEqual(['touch-map'])
})
