import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const T0 = 1_700_000_000_000
const JOURNAL = '/h/.conch/mods/edits.jsonl'

const OTHER = {
  path: '/w/src/terminals.js',
  session: 'other-session-id',
  title: 'refactor the terminal list',
  at: T0 - 5 * 60_000,
  tool: 'Edit',
  summary: '- const a = 1\n+ const a = 2',
}

type Disk = { text?: string; version: number; writes: string[] }

function machine(
  on: On,
  disk: Disk,
  options: { answers?: string[]; logs?: string[] } = {},
) {
  mock.clock(on, { now: T0 })
  mock.env(on, { HOME: '/h' })
  on('session.id', () => ({ value: 'my-session-id' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('ui.log', (_, e) => {
    options.logs?.push(e.text)

    return { value: undefined }
  })
  on('process.run', () => ({ value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('fs.stat', (_, e) => {
    if (e.path !== JOURNAL || disk.text === undefined) {
      throw new Error('ENOENT')
    }

    return { value: { kind: 'file', size: disk.text.length, mtimeMs: T0, isLink: false, version: disk.version } }
  })
  on('fs.read', (_, e) => {
    if (e.path !== JOURNAL || disk.text === undefined) {
      throw new Error('ENOENT')
    }

    return { value: disk.text }
  })
  on('fs.write', (_, e) => {
    const isFree = e.ifVersion === 0 ? disk.text === undefined : e.ifVersion === disk.version

    if (!isFree) {
      return { value: { isSet: false, version: disk.version } }
    }
    disk.text = e.text
    disk.version += 1
    disk.writes.push(e.text)

    return { value: { isSet: true, version: disk.version } }
  })
  // $.ui.ask is the engine's AskUserQuestion dialog: the person answers there.
  on('tool.call', { tool: 'AskUserQuestion' }, (_, e) => {
    const q = (e as unknown as { questions: { question: string }[] }).questions[0]?.question ?? ''

    return { result: { answers: { [q]: options.answers?.shift() ?? 'Deny' } } } as never
  })
  on('tool.call', () => ({ result: {} }))
}

const edit = { tool: 'Edit', file_path: '/w/src/terminals.js', old_string: 'x', new_string: 'y' } as const

test('a successful edit is journaled with this session and its title', async ($, on) => {
  const disk: Disk = { version: 0, writes: [] }
  machine(on, disk)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.prompt.submit({ text: 'tidy the terminal list', wait: false, origin: { kind: 'composer' } } as never)
  await $.tool.call({ ...edit })

  const rows = (disk.text ?? '').trim().split('\n').map(line => JSON.parse(line))
  expect(rows).toEqual([
    {
      path: '/w/src/terminals.js',
      session: 'my-session-id',
      title: 'tidy the terminal list',
      at: T0,
      tool: 'Edit',
      summary: '- x\n+ y',
    },
  ])
})

test('headless: an edit another session made minutes ago pauses once, then goes', async ($, on) => {
  const disk: Disk = { text: `${JSON.stringify(OTHER)}\n`, version: 7, writes: [] }
  machine(on, disk)
  on('session.surfaces', () => ({ value: [] }))
  await $.session.start({ cwd: '/w', surface: null, isInteractive: false })

  const first = await $.tool.call({ ...edit })
  expect(first.deny).toContain('paused once for a fresh read')
  expect(first.deny).toContain('refactor the terminal list')
  expect(disk.writes).toEqual([])

  const second = await $.tool.call({ ...edit })
  expect(second.deny).toBeUndefined()
  expect(disk.writes).toHaveLength(1)
})

test('with no card the engine\'s question asks; Show diff logs the diff a line to a row', async ($, on) => {
  const disk: Disk = { text: `${JSON.stringify({ ...OTHER, summary: '- const a = 1\n- const b = 1\n+ const a = 2' })}\n`, version: 1, writes: [] }
  const logs: string[] = []
  machine(on, disk, { answers: ['Show diff', 'Deny'], logs })
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })

  const denied = await $.tool.call({ ...edit })
  expect(denied.deny).toContain('the person declined this edit')
  expect(logs).toEqual([
    "'refactor the terminal list' changed /w/src/terminals.js 5m ago (+1 −2):",
    '  - const a = 1',
    '  - const b = 1',
    '  + const a = 2',
  ])
  // Every row one line: nothing for the transcript to draw as U+FFFD.
  expect(logs.every(line => !line.includes('\n'))).toBe(true)
})

test('the session\'s title names it in the journal over its first prompt', async ($, on) => {
  const disk: Disk = { version: 0, writes: [] }
  machine(on, disk)
  on('classic.UserPromptSubmit', () => ({}) as never)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.prompt.submit({ text: 'tidy the terminal list', wait: false, origin: { kind: 'composer' } } as never)
  await $.classic.UserPromptSubmit({ prompt: 'tidy it', session_title: 'Terminal list cleanup' } as never)
  await $.tool.call({ ...edit })

  expect(JSON.parse((disk.text ?? '').trim()).title).toBe('Terminal list cleanup')
})

test('interactive: Allow lets the edit through', async ($, on) => {
  const disk: Disk = { text: `${JSON.stringify(OTHER)}\n`, version: 1, writes: [] }
  machine(on, disk, { answers: ['Allow'] })
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })

  const ran = await $.tool.call({ ...edit })
  expect(ran.deny).toBeUndefined()
  expect(disk.writes).toHaveLength(1)
})

test('an old edit, or this session\'s own, does not pause', async ($, on) => {
  const old = { ...OTHER, at: T0 - 31 * 60_000 }
  const mine = { ...OTHER, session: 'my-session-id' }
  const disk: Disk = { text: `${JSON.stringify(old)}\n${JSON.stringify(mine)}\n`, version: 1, writes: [] }
  machine(on, disk)
  await $.session.start({ cwd: '/w', surface: null, isInteractive: false })

  const ran = await $.tool.call({ ...edit })
  expect(ran.deny).toBeUndefined()
})

test('without HOME the guard steps aside', async ($, on) => {
  mock.clock(on, { now: T0 })
  mock.env(on, {})
  on('tool.call', () => ({ result: {} }))
  const ran = await $.tool.call({ ...edit })
  expect(ran.deny).toBeUndefined()
})
