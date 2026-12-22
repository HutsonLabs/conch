import { expect, mock, test } from 'claude-code/testing'
import { mockLink, settle } from './link'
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
const edit = { tool: 'Edit', file_path: '/w/src/terminals.js', old_string: 'x', new_string: 'y' } as const

// The link, a `cat` that answers what it is sent, a pane that waits for its
// close, and a journal in which another session just edited the file.
function machine(on: On, options: { isPlaced?: boolean; dialog?: () => Promise<string> } = {}) {
  const link = mockLink(on)
  const words: string[] = []
  const panes: { open: number; closed: unknown[] } = { open: 0, closed: [] }
  let wake: (() => void) | undefined
  let close: ((value: unknown) => void) | undefined
  let ran = 0
  on('process.open', () => ({ value: { token: 'cat' as never, pid: 8 } }))
  on('process.send', (_, e) => {
    words.push(e.text)
    wake?.()

    return { value: undefined }
  })
  on('process.read', async () => {
    while (words.length === 0) {
      await new Promise<void>(resolve => {
        wake = resolve
      })
    }

    return { value: { stream: 'stdout' as const, text: words.shift() ?? '' } }
  })
  on('process.close', () => ({ value: undefined }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  const clock = mock.clock(on, { now: T0 })
  mock.env(on, { HOME: '/h' })
  on('session.id', () => ({ value: 'my-session-id' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  let text = `${JSON.stringify(OTHER)}\n`
  on('fs.stat', () => ({ value: { kind: 'file', size: text.length, mtimeMs: T0, isLink: false, version: 1 } }))
  on('fs.read', (_, e) => ({ value: e.path === JOURNAL ? text : '' }))
  on('fs.write', (_, e) => {
    text = e.text

    return { value: { isSet: true, version: 1 } }
  })
  on('ui.open', async () => {
    panes.open += 1

    if (options.isPlaced === false) {
      return { value: { isPlaced: false, reason: 'narrow' } }
    }
    const value = await new Promise<unknown>(resolve => {
      close = resolve
    })

    return { value: { isPlaced: true, value, origin: { kind: 'plugin' } } as never }
  })
  on('ui.close', (_, e) => {
    panes.closed.push(e.value)
    close?.(e.value)

    return { value: undefined }
  })
  on('tool.call', { tool: 'AskUserQuestion' }, async (_, e) => {
    const q = (e as unknown as { questions: { question: string }[] }).questions[0]?.question ?? ''

    return { result: { answers: { [q]: (await options.dialog?.()) ?? 'Deny' } } } as never
  })
  on('tool.call', () => {
    ran += 1

    return { result: {} }
  })

  return { link, clock, panes, ran: () => ran }
}

const start = { cwd: '/w', surface: 'terminal', isInteractive: true } as const

test('with a card, the edit waits on it: nothing opens in the terminal, and Allow and Deny answer', async ($, on) => {
  const { link, clock, panes, ran } = machine(on)
  await $.session.start(start)
  await settle(clock)
  expect(link.reports.at(-1)).toEqual({ pending: null, last: null })
  link.shown(true)
  await settle(clock)

  const denied = $.tool.call({ ...edit })
  await settle(clock)
  expect(link.reports.at(-1)?.pending).toEqual({
    path: '/w/src/terminals.js',
    by: 'refactor the terminal list',
    session: 'other-se',
    tool: 'Edit',
    mins: 5,
    stat: '+1 −1',
    diff: ['- const a = 1', '+ const a = 2'],
    inTerminal: false,
  })
  expect(panes.open).toBe(0)
  const band = await $.ui.mount({
    plugin: 'conch-collision-guard',
    component: 'AbovePrompt',
    surface: 'terminal',
    props: { hasSurvey: false, isCollapsed: false, isWorking: true, maxRows: 4, bodyColumns: 120, scroll: { offset: 0, bodyRows: 4 }, view: {} },
  })
  expect(await band.find({ type: 'Button', key: 'allow' })).toBeUndefined()
  await band.unmount()
  // A word no button says does nothing.
  link.act('maybe')
  await settle(clock)
  link.act('deny')
  await settle(clock)
  expect((await denied).deny).toContain('the person declined this edit')
  expect(ran()).toBe(0)
  await settle(clock)
  expect(link.reports.at(-1)).toMatchObject({ pending: null, last: { verdict: 'deny', by: 'refactor the terminal list' } })
})

test('Allow on the card lets the edit through', async ($, on) => {
  const { link, clock, ran } = machine(on)
  await $.session.start(start)
  await settle(clock)
  link.shown(true)
  await settle(clock)
  const allowed = $.tool.call({ ...edit })
  await settle(clock)
  link.act('allow')
  await settle(clock)
  expect((await allowed).deny).toBeUndefined()
  expect(ran()).toBe(1)
})

test('the window goes while an edit waits: the terminal asks; it comes back: the card does', async ($, on) => {
  const { link, clock, panes, ran } = machine(on)
  await $.session.start(start)
  await settle(clock)
  link.shown(true)
  await settle(clock)
  const waiting = $.tool.call({ ...edit })
  await settle(clock)
  expect(panes.open).toBe(0)

  link.shown(false)
  await settle(clock)
  expect(panes.open).toBe(1)
  link.shown(true)
  await settle(clock)
  expect(panes.closed).toEqual(['card'])
  expect(ran()).toBe(0)
  link.act('allow')
  await settle(clock)
  expect((await waiting).deny).toBeUndefined()
  expect(ran()).toBe(1)
})

test('an edit nobody answers on the card for a quarter of an hour is asked about in the terminal too, and never goes through by itself', async ($, on) => {
  const { link, clock, panes, ran } = machine(on)
  await $.session.start(start)
  await settle(clock)
  link.shown(true)
  await settle(clock)
  const waiting = $.tool.call({ ...edit })
  await settle(clock)
  await clock.advance(16 * 60_000)
  await settle(clock)
  expect(panes.open).toBe(1)
  expect(ran()).toBe(0)
  // The card's button still answers it.
  link.act('deny')
  await settle(clock)
  expect((await waiting).deny).toContain('the person declined this edit')
  expect(ran()).toBe(0)
})

test('the engine\'s own question can only be answered in the terminal: the card says so', async ($, on) => {
  let answer: ((label: string) => void) | undefined
  const { link, clock } = machine(on, {
    isPlaced: false,
    dialog: () =>
      new Promise<string>(resolve => {
        answer = resolve
      }),
  })
  await $.session.start(start)
  await settle(clock)
  const waiting = $.tool.call({ ...edit })
  await settle(clock)
  link.shown(true)
  await settle(clock)
  expect(link.reports.at(-1)?.pending).toMatchObject({ inTerminal: true })
  answer?.('Allow')
  await settle(clock)
  expect((await waiting).deny).toBeUndefined()
})
