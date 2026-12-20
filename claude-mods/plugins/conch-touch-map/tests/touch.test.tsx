import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { bashTouches } from '../hooks/bash'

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

function machine(on: On, opened: { id: string; focus?: true }[] = []) {
  mock.clock(on, { now: 1_000_000 })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/w' }))
  on('command.register', () => ({ value: { command: 'touch-map' } }))
  on('ui.open', (_, e) => {
    opened.push({ id: e.id, ...(e.focus === undefined ? {} : { focus: e.focus }) })

    return { value: { isPlaced: true } }
  })
  // /w/old.ts and /w/log.txt exist; the rest do not.
  on('fs.exists', (_, e) => ({ value: e.path === '/w/old.ts' || e.path === '/w/log.txt' }))
  on('tool.call', (_, e) =>
    'file_path' in e && e.file_path === '/w/missing.ts'
      ? { isError: true, result: undefined, text: 'no such file' }
      : e.tool === 'Read'
        ? { result: { type: 'text', file: { filePath: e.file_path, numLines: 318 } } as never }
        : { result: {} },
  )
}

const texts = async (site: { findAll: (q: { type: 'Text' }) => Promise<{ text: string }[]> }) => (await site.findAll({ type: 'Text' })).map(t => t.text)

test('reads, edits and creations are counted with a note each, failures are not', async ($, on) => {
  machine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Read', file_path: '/w/a.ts' })
  await $.tool.call({ tool: 'Read', file_path: '/w/missing.ts' })
  await $.tool.call({ tool: 'Edit', file_path: '/w/a.ts', old_string: 'x', new_string: 'y\nz' })
  await $.tool.call({ tool: 'Write', file_path: '/w/new.ts', content: 'z\nz\nz' })
  await $.tool.call({ tool: 'Write', file_path: '/w/old.ts', content: 'z' })
  await $.tool.call({ tool: 'Bash', command: 'ls' })

  for (const surface of ['terminal', 'desktop'] as const) {
    const band = await $.ui.mount({ ...SITE, component: 'AbovePrompt', surface })
    const line = (await band.find({ type: 'Text' }))?.text ?? ''
    expect(line).toBe('  R 1 · E 2 · C 1 · /touched Review 3')
    expect(line).not.toContain('⌘')
    await band.unmount()

    const pane = await $.ui.mount({ ...PANE, surface })
    const rows = await texts(pane)
    expect(rows[0]).toBe('3 files · R 1 · E 2 · C 1')
    expect(rows).toContain('✎ old.ts')
    expect(rows).toContain('  rewritten · 1 lines')
    expect(rows).toContain('✚ new.ts')
    expect(rows).toContain('  new · 3 lines')
    expect(rows).toContain('✎ a.ts')
    expect(rows).toContain('  +2 −1 · 2×')
    await pane.unmount()
  }
})

test('Bash reads and writes are counted where the command says them plainly', async ($, on) => {
  machine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'cat README.md | head -n 5 && echo done >> log.txt' })
  await $.tool.call({ tool: 'Bash', command: "sed -i '' 's/a$/b/' src/x.ts; echo hi > out/new.txt 2>&1" })

  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const rows = await texts(pane)
  expect(rows).toContain('◎ README.md')
  expect(rows).toContain('  bash cat')
  expect(rows).toContain('✎ log.txt')
  expect(rows).toContain('  bash >>')
  expect(rows).toContain('✎ src/x.ts')
  expect(rows).toContain('  bash sed -i')
  expect(rows).toContain('✚ out/new.txt')
  await pane.unmount()

  const band = await $.ui.mount({ ...SITE, component: 'AbovePrompt', surface: 'terminal' })
  expect((await band.find({ type: 'Text' }))?.text).toContain('· 4 by Bash')
  await band.unmount()
})

test('what Bash parsing leaves out: expansions, devices, fds, options', () => {
  const there = () => true
  expect(bashTouches('cat $FILE; echo x > /dev/null; ls 2>&1; head -n 20 a.txt', '/w', there)).toEqual([
    { path: '/w/a.txt', kind: 'read', how: 'bash head' },
  ])
  expect(bashTouches('cd sub && tail -f app.log', '/w', there)).toEqual([{ path: '/w/sub/app.log', kind: 'read', how: 'bash tail' }])
  expect(bashTouches('cat *.md "my notes.txt"', '/w', there)).toEqual([])
  expect(bashTouches('printf "%s" x | tee -a ../shared.txt', '/w/a', there)).toEqual([
    { path: '/w/shared.txt', kind: 'edited', how: 'bash tee' },
  ])
  expect(bashTouches('sed -i -e s/x/y/ one.txt two.txt', '/w', there).map(t => t.path)).toEqual(['/w/one.txt', '/w/two.txt'])
})

test('the first touched file opens the map by itself, once', async ($, on) => {
  const opened: { id: string; focus?: true }[] = []
  machine(on, opened)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Read', file_path: '/w/a.ts' })
  await $.tool.call({ tool: 'Read', file_path: '/w/b.ts' })
  expect(opened).toEqual([{ id: 'touch-map' }])
})

test('nothing touched draws no band', async ($, on) => {
  machine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const band = await $.ui.mount({ ...SITE, component: 'AbovePrompt', surface: 'terminal' })
  expect(await band.find({ type: 'Text', text: /R \d/ })).toBeUndefined()
  await band.unmount()
})

test('/touched opens the pane, asked, at the front', async ($, on) => {
  const opened: { id: string; focus?: true }[] = []
  machine(on, opened)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const ran = await $.command.run({ command: 'touch-map', args: '' } as never)
  expect(ran.text).toBe('Touch map opened: 0 read, 0 edited, 0 created.')
  expect(opened).toEqual([{ id: 'touch-map', focus: true }])
})
