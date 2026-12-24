import { describe, expect, mock, test } from 'claude-code/testing'
import type { On, SessionMessage } from 'claude-code'

import { answersOf } from '../hooks/register'
import { Conversation, boxHash, bytes, isPasted, pack, rowsFor, toolDiff, userPart } from '../hooks/rows'
import { mockLink, settle } from './link'

const start = { cwd: '/Users/me/code/conch', surface: 'terminal', isInteractive: true } as const
const mask = async (text: string) => text.replace(/sk-[a-z0-9-]+/g, '[REDACTED]')
const none = { thinking: new Map<string, string>(), meta: new Set<string>() }
const said = (role: 'user' | 'assistant', text: string, uuid: string, more: Partial<SessionMessage> = {}): SessionMessage => ({
  role,
  text,
  toolUses: [],
  uuid,
  ...more,
})

describe('the rows', () => {
  test('a conversation: who said what, thinking, a call and its answer, secrets out', async () => {
    const c = new Conversation()
    await c.add(
      [
        said('user', 'use sk-live-1 please\nthanks', 'u1'),
        said('assistant', '', 'a1'),
        said('assistant', '', 'a2', { toolUses: [{ tool_use_id: 't1', tool: 'Edit', input: { file_path: '/w/a.ts', old_string: 'a', new_string: 'b\nc' } }] }),
        said('user', 'a reminder', 'm1'),
      ],
      { thinking: new Map([['a1', 'hm, sk-live-2']]), meta: new Set(['m1']) },
      mask,
    )
    expect(c.rows.map(r => r.who)).toEqual(['user', 'claude', 'claude'])
    expect(c.rows[0]?.parts[0]).toEqual({ k: 'text', text: 'use [REDACTED] please\nthanks' })
    expect(c.rows[1]?.parts[0]).toEqual({ k: 'think', text: 'hm, [REDACTED]' })
    expect(c.rows[2]?.parts[0]).toMatchObject({ k: 'tool', name: 'Edit', line: '/w/a.ts', st: 'run', diff: ['-a', '+b', '+c'] })
    const before = c.rev
    await c.add([said('user', '', 'u2', { toolResults: [{ tool_use_id: 't1', text: 'done', isError: false, result: {} }] })], none, mask)
    expect(c.rows).toHaveLength(3)
    expect(c.rows[2]?.parts[0]).toMatchObject({ st: 'ok', out: 'done' })
    // Only the changed row goes out again.
    expect(rowsFor(c, { since: before, floor: 0 }, 30_000)).toMatchObject({ rows: [{ n: 2 }], upto: c.rev })
    expect(c.last).toBe('u2')
  })

  test('what the engine writes as the user reads as the person knows it', () => {
    expect(userPart('<bash-input>ls</bash-input>')).toEqual({ k: 'text', text: '!ls' })
    expect(userPart('<bash-stdout>a\u001b[31mb</bash-stdout><bash-stderr></bash-stderr>')).toEqual({ k: 'note', text: 'ab' })
    expect(userPart('<command-name>/x</command-name><command-args>y</command-args>')).toEqual({ k: 'text', text: '/x y' })
    expect(userPart('<system-reminder>no</system-reminder>')).toBeUndefined()
    expect(userPart('[Request interrupted by user]')).toEqual({ k: 'note', text: 'Request interrupted by user' })
    expect(toolDiff('Write', { content: 'x\n'.repeat(60) })).toMatchObject({ cutDiff: 20 })
  })

  test('rows are sent as far as they fit, the oldest change first, and one too big is cut to fit', async () => {
    const c = new Conversation()
    await c.add(Array.from({ length: 50 }, (_, i) => said('assistant', `${i} ${'字'.repeat(900)}`, `a${i}`)), none, mask)
    let since = 0
    const got: number[] = []

    for (let i = 0; i < 20 && since < c.rev; i += 1) {
      const { rows, upto } = rowsFor(c, { since, floor: 10 }, 20_000)
      expect(bytes(JSON.stringify(rows))).toBeLessThan(20_200)
      got.push(...rows.map(r => r.n as number))
      since = upto
    }
    expect(got).toEqual(Array.from({ length: 40 }, (_, i) => i + 10))
    expect(rowsFor(c, { since, floor: 10, page: { from: 0, to: 10 } }, 20_000).rows[0]).toMatchObject({ n: 9 })
    const big = new Conversation()
    await big.add([said('assistant', '字'.repeat(19_000), 'b')], none, mask)
    const { rows, upto } = rowsFor(big, { since: 0, floor: 0 }, 9000)
    expect(rows).toHaveLength(1)
    expect(bytes(JSON.stringify(rows))).toBeLessThan(9100)
    expect(upto).toBe(big.rev)
  })

  test('text is packed without control characters or a split pair', () => {
    const out = pack(`a\tb\r\nc${'😀'.repeat(1500)}`)
    expect(out.length).toBeGreaterThan(1)
    expect(out.every(t => t.length <= 1900 && !/[\u0000-\u001f]/.test(t))).toBe(true)
    expect(out.join('').replaceAll('\u2028', '\n').replaceAll('\ue009', '\t')).toBe(`a\tb\nc${'😀'.repeat(1500)}`)
    expect(out.every(t => !/[\ud800-\udbff]$/.test(t))).toBe(true)
  })

  test('the box holds the paste, blanks aside, or its stand-in, and nothing else', () => {
    const hash = boxHash('a\tb  \n\nc')
    expect(isPasted('a    b  \n\nc', hash)).toBe(true)
    expect(isPasted('[Pasted text #1 +39 lines]', hash)).toBe(true)
    expect(isPasted('', hash)).toBe(false)
    expect(isPasted('x a b c', hash)).toBe(false)
  })

  test('picks become answers, and half an answer is none', () => {
    const qs = [
      { question: 'Tea?', header: 'T', options: [{ label: 'Tea' }, { label: 'Coffee' }] },
      { question: 'With?', header: 'W', multiSelect: true, options: [{ label: 'Milk' }, { label: 'Sugar' }] },
    ]
    expect(answersOf(qs, '[[1],[0,1]]')).toEqual({ 'Tea?': 'Coffee', 'With?': 'Milk, Sugar' })
    expect(answersOf(qs, '["Water",[0]]')).toEqual({ 'Tea?': 'Water', 'With?': 'Milk' })
    expect(answersOf(qs, '[[1],[]]')).toBeUndefined()
    expect(answersOf(qs, '[[9],[0]]')).toBeUndefined()
    expect(answersOf(qs, 'nope')).toBeUndefined()
  })
})

function machine(on: On, options: Parameters<typeof mockLink>[1] = {}) {
  const link = mockLink(on, options)
  const clock = mock.clock(on, { now: 1_000_000 })
  const at = { rows: [] as SessionMessage[], box: '', state: { status: 'idle' } as { status: string; waitingFor?: string }, aborted: [] as string[], reads: 0 }
  let answer: ((text: string) => void) | undefined
  const words: string[] = []
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'sess-1' }))
  on('session.model', () => ({ value: 'claude-opus-5-6' }))
  on('session.info', () => ({ value: { transcriptPath: '', state: at.state } }) as never)
  on('session.messages', (_, e) => {
    at.reads += 1
    const from = e.after === undefined ? 0 : at.rows.findIndex(r => r.uuid === e.after) + 1

    return { value: at.rows.slice(from) }
  })
  on('session.state', (_, e) => ({ status: e.status }))
  on('prompt.read', () => ({ value: { text: at.box, cursor: 0 } }))
  on('turn.abort', (_, e) => {
    at.aborted.push(e.turnId)

    return { value: undefined }
  })
  on('command.list', () => ({ value: [{ name: 'context', description: 'Show usage', source: 'builtin' }] }) as never)
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.close', () => ({ value: undefined }))
  on('process.open', { argv: 'cat' }, () => ({ value: { token: { cat: 1 } as never, pid: 9 } }))
  on('process.close', () => ({ value: undefined }))
  on('process.send', { subject: { argv: 'cat' } }, (_, e) => {
    if (answer === undefined) {
      words.push(e.text)
    } else {
      answer(e.text)
      answer = undefined
    }

    return { value: undefined }
  })
  on('process.read', { subject: { argv: 'cat' } }, async () => ({
    value: { stream: 'stdout' as const, text: words.shift() ?? (await new Promise<string>(resolve => (answer = resolve))) },
  }))
  on('tool.call', () => ({ result: { fromTerminal: true } }) as never)

  return { link, clock, at }
}

describe('the session', () => {
  test('says little until a chat opens, then the rows, then only what is new', async ($, on) => {
    const { link, clock, at } = machine(on)
    at.rows = [said('user', 'hello', 'u1'), said('assistant', 'hi', 'a1')]
    await $.session.start(start)
    await settle(clock)
    expect(link.reports.at(-1)).toEqual({ v: 1, session: 'sess-1', cwd: start.cwd, state: 'idle', waitingFor: null, open: false })
    expect(at.reads).toBe(0)
    link.act('watch', 'w1:0:0')
    await settle(clock, 1000)
    const first = link.reports.at(-1) as { epoch: number; upto: number; rows: { n: number }[] }
    expect(first).toMatchObject({ open: true, total: 2, first: 0, model: 'claude-opus-5-6' })
    expect(first.rows.map(r => r.n)).toEqual([0, 1])
    link.act('watch', `w1:${first.epoch}:${first.upto}`)
    await settle(clock, 1000)
    expect(link.reports.at(-1)).toMatchObject({ rows: [], base: first.upto })
    at.rows.push(said('user', 'more', 'u2'))
    await $.session.state({ status: 'busy' })
    await settle(clock, 1000)
    expect(link.reports.at(-1)).toMatchObject({ state: 'busy', rows: [{ n: 2 }], epoch: first.epoch })
    // A built-in command's output, which only its append has.
    const row = (text: string, uuid: string) =>
      $.session.append({ message: { type: 'system', name: 'local_command', content: [{ type: 'text', text }] }, origin: { kind: 'engine' }, uuid } as never)
    await row('<command-name>/context</command-name><command-args></command-args>', 's1')
    await row('<local-command-stdout>\u001b[1m39k of 400k\u001b[22m</local-command-stdout>', 's2')
    await settle(clock, 1000)
    const { rows } = link.reports.at(-1) as { rows: { who: string; parts: { t: string[] }[] }[] }
    expect(rows.slice(-2).map(r => [r.who, r.parts[0]?.t[0]])).toEqual([
      ['user', '/context'],
      ['note', '39k of 400k'],
    ])
    // The view went without a word: back to saying little.
    await settle(clock, 20_000)
    expect(link.reports.at(-1)).toMatchObject({ open: false })
  })

  test('a background session is a chat too, linked by its job', async ($, on) => {
    const { link, clock, at } = machine(on, { job: '2d474550', panes: JSON.stringify([{ id: 'hut_sh_a', title: '', cwd: '/w', command: 'claude', pid: 1, jobs: 1 }]) })
    at.rows = [said('user', 'hello', 'u1')]
    await $.session.start(start)
    await settle(clock)
    expect(link.opened).toEqual([['conch', 'mod', 'link', 'conch-chat', '--job', '2d474550']])
    link.act('watch', 'w1:0:0')
    await settle(clock, 1000)
    expect(link.reports.at(-1)).toMatchObject({ open: true, total: 1 })
    link.act('ready', 'n1')
    await settle(clock)
    expect(link.reports.at(-1)).toMatchObject({ reply: { nonce: 'n1', ok: true } })
  })

  test('a prompt may be typed only into an empty prompt box, and Enter follows only its own text', async ($, on) => {
    const { link, clock, at } = machine(on)
    await $.session.start(start)
    await settle(clock)
    link.act('watch', 'w1:0:0')
    const ask = async (action: string, target: string) => {
      link.act('watch', 'w1:0:0')
      link.act(action, target)
      await settle(clock, 3000)

      return (link.reports.at(-1) as { reply: unknown }).reply
    }
    expect(await ask('ready', 'n1')).toEqual({ nonce: 'n1', ok: true })
    at.box = 'half a dra'
    expect(await ask('ready', 'n2')).toEqual({ nonce: 'n2', ok: false, why: 'draft' })
    at.box = ''
    at.state = { status: 'waiting', waitingFor: 'dialog open' }
    expect(await ask('ready', 'n3')).toEqual({ nonce: 'n3', ok: false, why: 'dialog' })
    at.state = { status: 'busy' }
    expect(await ask('ready', 'n4')).toEqual({ nonce: 'n4', ok: true })
    // Pasted into something that isn't the box.
    expect(await ask('check', `n5:${boxHash('hello')}`)).toEqual({ nonce: 'n5', ok: false, why: 'elsewhere' })
    at.box = 'hello'
    expect(await ask('check', `n6:${boxHash('hello')}`)).toEqual({ nonce: 'n6', ok: true })
  })

  test('a question is asked in the chat only while every view is a chat, and Stop ends the turn', async ($, on) => {
    const { link, clock, at } = machine(on)
    const question = { questions: [{ question: 'Tea?', header: 'T', multiSelect: false, options: [{ label: 'Tea', description: '' }, { label: 'Coffee', description: '' }] }] }
    await $.session.start(start)
    await settle(clock)
    link.act('watch', 'w1:0:0')
    await settle(clock)
    expect(await $.tool.call({ tool: 'AskUserQuestion', ...question })).toMatchObject({ result: { fromTerminal: true } })
    link.shown(true)
    await settle(clock)
    const held = $.tool.call({ tool: 'AskUserQuestion', ...question })
    await settle(clock, 1000)
    const { ask } = link.reports.at(-1) as { ask: { id: string; qs: unknown[] } }
    expect(ask.qs).toMatchObject([{ q: ['Tea?'], opts: [{ l: 'Tea' }, { l: 'Coffee' }] }])
    link.act('answer', `${ask.id}:[[1]]`)
    await settle(clock)
    expect(await held).toMatchObject({ result: { answers: { 'Tea?': 'Coffee' } } })
    // The chat goes while one waits: the terminal asks.
    const next = $.tool.call({ tool: 'AskUserQuestion', ...question })
    await settle(clock)
    link.shown(false)
    await settle(clock)
    expect(await next).toMatchObject({ result: { fromTerminal: true } })
    await $.turn.start({ text: 'go', turnId: 't9' })
    link.act('stop')
    await settle(clock)
    expect(at.aborted).toEqual(['t9'])
  })
})
