import { expect, mock, test } from 'claude-code/testing'
import { mockLink, settle } from './link'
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
  const clock = mock.clock(on, { now: 1_000_000 })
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

  return clock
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

test('in Conch\'s sidebar: the card hears of every file, and the terminal draws no row and opens no pane', async ($, on) => {
  const link = mockLink(on)
  const opened: { id: string; focus?: true }[] = []
  const closed: string[] = []
  on('ui.close', (_, e) => {
    closed.push(e.id)

    return { value: undefined }
  })
  const clock = machine(on, opened)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await settle(clock)
  expect(link.opened).toEqual([['conch', 'mod', 'link', 'conch-touch-map']])
  expect(link.reports.at(-1)).toEqual({ total: 0, files: [] })

  // No card yet: the terminal has it all.
  await $.tool.call({ tool: 'Read', file_path: '/w/a.ts' })
  await settle(clock)
  expect(opened).toEqual([{ id: 'touch-map' }])
  expect(link.reports.at(-1)).toMatchObject({ total: 1, files: [{ path: 'a.ts', kinds: ['read'], count: 1 }] })
  const row = async () => {
    const band = await $.ui.mount({ ...SITE, component: 'AbovePrompt', surface: 'terminal' })
    const found = await band.find({ type: 'Text', text: /R \d/ })
    await band.unmount()

    return found
  }
  expect(await row()).toBeDefined()

  // A card stands in: the row goes, and the pane the mod opened itself.
  link.shown(true)
  await settle(clock)
  expect(await row()).toBeUndefined()
  expect(closed).toEqual(['touch-map'])
  await $.tool.call({ tool: 'Read', file_path: '/w/b-sk-abc123.ts' })
  await settle(clock)
  expect(link.reports.at(-1)).toMatchObject({ total: 2 })
  // Nothing that reads as a credential leaves in a report.
  expect(JSON.stringify(link.reports)).not.toContain('sk-abc123')

  // The person's own ask still opens it.
  await $.command.run({ command: 'touch-map', args: '' } as never)
  expect(opened.at(-1)).toEqual({ id: 'touch-map', focus: true })

  // The window goes, or the link does: back in the terminal.
  link.shown(false)
  await settle(clock)
  expect(await row()).toBeDefined()
  link.shown(true)
  await settle(clock)
  link.end()
  await settle(clock)
  expect(await row()).toBeDefined()
})

test('under a conch without `mod link`, or in no pane of its own, nothing is linked', async ($, on) => {
  const link = mockLink(on, { panes: JSON.stringify([{ id: 'hut_sh_here', pid: 1, here: true }, { id: 'x', pid: 2, mods: 1 }]) })
  const clock = machine(on, [])
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await settle(clock)
  expect(link.opened).toEqual([])
})

test('under an older conch in its pane, it asks again and links once a newer one is there', async ($, on) => {
  let mods: number | undefined
  const link = mockLink(on, { panes: () => JSON.stringify([{ id: 'hut_sh_here', pid: 1, here: true, mods }]) })
  const clock = machine(on, [])
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await settle(clock)
  expect(link.opened).toEqual([])
  mods = 1
  await settle(clock, 31_000)
  expect(link.opened.length).toBe(1)
})

const STATUS = { ...SITE, component: 'StatusLine', surface: 'terminal' } as const

test('a background session links by its job, in no pane, and writes its id in the status line while it has the beacon', async ($, on) => {
  const seen: (string | null)[] = []
  on('ui.render', { component: 'StatusLine' }, (_, e, next) => {
    seen.push(e.props.text)

    return next(e)
  })
  let jobs: number | undefined
  const link = mockLink(on, { job: 'd7fe4c93', panes: () => JSON.stringify([{ id: 'hut_sh_other', pid: 1, jobs }]) })
  const clock = machine(on, [])
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await settle(clock)
  // A conch from before `--job` is never given it.
  expect(link.opened).toEqual([])
  jobs = 1
  await settle(clock, 31_000)
  expect(link.opened).toEqual([['conch', 'mod', 'link', 'conch-touch-map', '--job', 'd7fe4c93']])

  const line = async () => {
    seen.length = 0
    const row = await $.ui.mount({ ...STATUS, props: { text: '~/w main', isManaged: false, isWorking: false } } as never)
    await row.unmount()

    return seen.at(-1)
  }
  expect(await line()).toBe('~/w main')
  link.beacon(true)
  await settle(clock)
  expect(await line()).toBe('\u001b[2mconch:d7fe4c93\u001b[22m ~/w main')
  // Cards or none: the next pane to open it reads it too.
  link.shown(true)
  await settle(clock)
  expect(await line()).toContain('conch:d7fe4c93')
  link.end()
  await settle(clock)
  expect(await line()).toBe('~/w main')
})

test('a session in a pane never writes an id', async ($, on) => {
  const link = mockLink(on)
  const clock = machine(on, [])
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  link.beacon(true)
  await settle(clock)
  expect(link.opened).toEqual([['conch', 'mod', 'link', 'conch-touch-map']])
})
