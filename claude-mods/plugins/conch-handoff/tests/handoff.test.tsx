import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, SessionMessage } from 'claude-code'

import { SECTIONS, WRITE_MARK, bestOf, compose, factsOf, fileName, isHandoffFile, linksOf, missingSections, projectSlug, withoutRequest } from '../hooks/brief'
import { limitsOf, rangeOf } from '../hooks/register'

const T0 = Date.UTC(2026, 11, 21, 17, 23, 9)
const DAY = 86_400_000
const WHOLE = SECTIONS.map(section => `${section}\nsomething`).join('\n')

const use = (tool: string, input: Record<string, unknown>, more: object = {}) => ({ tool_use_id: 'x', tool, input, ...more })
const ROWS: SessionMessage[] = [
  { role: 'user', text: 'fix the flake, see https://example.com/a?id=4.', toolUses: [] },
  {
    role: 'assistant',
    text: 'On it.',
    toolUses: [
      use('Read', { file_path: '/w/a.ts' }),
      use('Edit', { file_path: '/w/a.ts' }),
      use('Write', { file_path: '/w/new.ts' }),
      use('Edit', { file_path: '/w/no.ts' }, { isError: true }),
      use('Bash', { command: 'echo hi > out.txt' }),
      use('Skill', { skill: 'jj' }),
      use('Agent', { prompt: 'look' }, { agentId: 'a1' }),
    ],
  },
  { role: 'user', text: '<task-notification>done</task-notification>', toolUses: [] },
]

type World = { tokens: number; window: number; skip?: string; surfaces?: string[]; status?: string; draft?: string; busy?: boolean; isManual?: boolean }

function machine(on: On, world: World) {
  const clock = mock.clock(on, { now: T0 })
  mock.env(on, { HOME: '/h' })
  // What `/handoff on` left for later sessions.
  let automatic = world.isManual ? '' : 'on'
  const seen = {
    submits: [] as string[],
    loads: 0,
    swaps: 0,
    aborts: [] as string[],
    writes: [] as { path: string; text: string }[],
    removed: [] as string[],
    fills: [] as string[],
    order: [] as string[],
  }
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.end', () => ({ sessionId: 's' }) as never)
  on('command.register', () => ({ value: { command: 'handoff' } }))
  on('session.usage', () => ({ value: { startedAt: T0, context: { tokens: world.tokens, window: world.window }, rateLimits: [] } }) as never)
  on('session.surfaces', () => ({ value: world.surfaces ?? ['terminal'] }) as never)
  on('session.cwd', () => ({ value: '/w' }))
  on('session.root', () => ({ value: '/w' }))
  // The kit has no conversation to swap, so its load always rejects: a new id
  // says the swap was made, as the mod reads it.
  on('session.id', () => ({ value: seen.swaps === 0 ? '3f9c2a1e-aaaa' : `fresh${seen.swaps}` }))
  on('session.info', () => ({ value: { transcriptPath: '/h/t.jsonl', state: { status: world.busy ? 'busy' : (world.status ?? 'idle') } } }) as never)
  on('session.messages', (_, e) => ({
    value: (e as { agentId?: string }).agentId === 'a1'
      ? [{ role: 'assistant', text: '', toolUses: [use('Edit', { file_path: '/w/sub.ts' })] }]
      : [...ROWS, { role: 'user', text: `${WRITE_MARK} …`, toolUses: [] }],
  }) as never)
  on('agent.list', () => ({ value: [{ id: 'a1', description: 'slow fruit', type: 'general-purpose', status: 'running' }, { id: 'a0', description: 'old', type: 'Explore', status: 'completed' }] }) as never)
  on('agent.spawn', () => ({ model: 'm', agentId: 'new' }))
  on('session.load', (_, e, next) => {
    seen.loads += 1

    if (world.skip !== undefined) {
      return { skip: world.skip }
    }

    // A turn is running: the engine refuses the swap.
    if (world.busy) {
      throw new Error('a turn is running')
    }
    seen.order.push('load')
    seen.swaps += 1

    return next(e)
  })
  on('turn.abort', (_, e) => {
    seen.aborts.push((e as { turnId: string }).turnId)

    return { value: undefined } as never
  })
  on('prompt.submit', (_, e) => {
    seen.submits.push(e.text)
    seen.order.push('submit')

    return { text: e.text }
  })
  on('prompt.read', () => ({ value: { text: seen.loads === 0 ? (world.draft ?? '') : '', cursor: 0 } }))
  on('prompt.fill', (_, e) => {
    seen.fills.push(e.text)

    return { isFilled: true } as never
  })
  on('process.run', () => ({ value: { exitCode: 0, stdout: '', stderr: '' } }) as never)
  on('fs.write', (_, e) => {
    if (e.path.endsWith('/automatic')) {
      automatic = String((e as { text?: unknown }).text ?? (e as { content?: unknown }).content)

      return { value: undefined } as never
    }
    seen.writes.push({ path: e.path, text: String((e as { content?: unknown; text?: unknown }).content ?? (e as { text?: unknown }).text) })
    seen.order.push('write')

    return { value: undefined } as never
  })
  on('fs.read', (_, e) => ({ value: e.path.endsWith('/automatic') ? automatic : (seen.writes.find(w => w.path === e.path)?.text ?? '') }) as never)
  on('fs.list', (_, e) => ({
    value: (e as { path?: string }).path === '/h/.conch/mods/handoff'
      ? [{ name: 'w', kind: 'dir', size: 0, mtimeMs: 0, isLink: false }]
      : [
          { name: '20261201-000000-aaaaaaaa.md', kind: 'file', size: 1, mtimeMs: T0 - 20 * DAY, isLink: false },
          { name: '20261220-000000-bbbbbbbb.md', kind: 'file', size: 1, mtimeMs: T0 - DAY, isLink: false },
          { name: 'notes.md', kind: 'file', size: 1, mtimeMs: 0, isLink: false },
        ],
  }) as never)
  on('fs.remove', (_, e) => {
    seen.removed.push(e.path)

    return { value: undefined } as never
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }) as never)
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('tool.call', () => ({ result: {} }))

  return { clock, seen }
}

let answer = ''

function steps(on: On) {
  // eslint-disable-next-line require-yield
  on('turn.step', async function* (_, e) {
    return { turnId: e.turnId, index: e.index, answer, toolUses: [], stopReason: 'end_turn', usage: null } as never
  })
}

async function step($: Engine, turnId: string, index: number, says = 'ok') {
  answer = says
  const stream = $.turn.step({ turnId, index, model: 'm', messageCount: 1 } as never) as unknown as AsyncIterable<unknown>

  for await (const _ of stream) {
    // Drained: the hook runs past its last chunk.
  }
}

const start = ($: Engine, turnId: string, text = 'go') => $.turn.start({ turnId, text } as never)
// The turn of the prompt the mod sent last, as the engine frames it. The
// submit has long resolved by then: it promises only that the prompt entered.
const startOwn = ($: Engine, turnId: string, seen: { submits: string[] }) =>
  start($, turnId, `The conch-handoff plugin sent a message:\n${seen.submits.at(-1) ?? ''}`)
const end = ($: Engine, turnId: string, reason = 'answer') =>
  $.turn.complete({ turnId, reason, answer: 'ok', durationMs: 1, isAborted: reason === 'aborted' } as never)

// A person's turn that ends in the range, up to the request for the handoff.
async function toWriting($: Engine, clock: { advance: (ms: number) => Promise<unknown> }, seen: { submits: string[] }) {
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await start($, 't1')
  await step($, 't1', 0)
  await end($, 't1')
  await clock.advance(400)
  await startOwn($, 't2', seen)
}

test('the range: 300k or 60% of the window, whichever is first, and always ahead of a compaction', () => {
  const limits = limitsOf({})
  expect(rangeOf(1_000_000, limits)).toEqual({ start: 300_000, latest: 750_000 })
  expect(rangeOf(200_000, limits)).toEqual({ start: 120_000, latest: 150_000 })
  // Set to compact at 100k: the range ends before it.
  expect(rangeOf(200_000, limits, 100_000)).toEqual({ start: 85_500, latest: 95_000 })
  expect(limitsOf({ start_tokens: 0, keep_days: 3 })).toMatchObject({ startTokens: 300_000, keepDays: 3 })
})

test('facts: messages, files with what was done to them, skills, links and tools; a failed edit is no edit', () => {
  const facts = factsOf(ROWS, '/w')
  expect([facts.prompts, facts.replies, facts.calls]).toEqual([1, 1, 7])
  expect(facts.files.map(f => `${f.kind} ${f.path} ${f.count}`)).toEqual(['created /w/new.ts 1', 'edited /w/a.ts 2', 'edited /w/out.txt 1'])
  expect(facts.skills).toEqual(['jj'])
  expect(facts.links).toEqual(['https://example.com/a?id=4'])
  expect(facts.tools[0]).toEqual(['Edit', 2])
})

test('a link loses its login and a query that carries a credential', () => {
  expect(linksOf(['go https://me', ':pw', '@h.dev/x and (https://h.dev/y?access_', 'token=abc#z), https://h.dev/z?page=2.'].join(''))).toEqual([
    'https://h.dev/x', 'https://h.dev/y', 'https://h.dev/z?page=2',
  ])
})

test('the check names the headings that are missing or empty, and the best reply of a turn wins', () => {
  expect(missingSections(WHOLE)).toEqual([])
  expect(missingSections(WHOLE.replace('## Next steps\nsomething', '## Next steps\n'))).toEqual(['## Next steps'])
  expect(bestOf([WHOLE, 'It is saved at /x.md'])).toBe(WHOLE)
  expect(bestOf(['## Goal\nx', WHOLE])).toBe(WHOLE)
  expect(bestOf([])).toBe('')
})

test('the file: names, its folder, and what it says of subagents', () => {
  expect(fileName(T0, '3f9c2a1e-aaaa')).toBe('20261221-172309-3f9c2a1e.md')
  expect(isHandoffFile(fileName(T0, '3f9c2a1e-aaaa'))).toBe(true)
  expect(isHandoffFile('notes.md')).toBe(false)
  expect(projectSlug('/Users/me/code/conch')).toBe('Users-me-code-conch')
  expect(withoutRequest([...ROWS, { role: 'user', text: WRITE_MARK, toolUses: [] }])).toEqual(ROWS)
  const text = compose({
    number: 2, at: 'now', session: 's', cwd: '/w', tokens: 1, window: 2, text: WHOLE, facts: factsOf([], '/w'), earlier: ['/one.md'],
    agents: [
      { id: 'a1', description: 'x', type: 't', status: 'running' },
      { id: 'a2', description: 'y', type: 't', status: 'failed' },
      { id: 'a3', description: 'z', type: 't', status: 'completed' },
    ] as never,
  })
  expect(text).toContain('do not start them again')
  expect(text).toContain('start again what is still needed:\n- `a2` y (t): failed')
  expect(text).not.toContain('a3')
  expect(text).toContain('The handoff before this one: /one.md')
})

test('under the range nothing happens', async ($, on) => {
  steps(on)
  const { clock, seen } = machine(on, { tokens: 299_000, window: 1_000_000 })
  await toWriting($, clock, seen)
  expect(seen.submits).toEqual([])
  expect((await $.agent.spawn({ prompt: 'x' } as never)).deny).toBeUndefined()
})

test('in the range the turn goes on without new subagents, and at its end the whole handoff runs by itself', async ($, on) => {
  steps(on)
  const { clock, seen } = machine(on, { tokens: 312_000, window: 1_000_000, draft: 'half a thought' })
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await start($, 't1')
  await step($, 't1', 0)
  expect((await $.agent.spawn({ prompt: 'x' } as never)).deny).toContain('no new subagent starts now')
  await step($, 't1', 1)
  expect(seen.aborts).toEqual([])
  await clock.advance(5000)
  expect(seen.submits).toEqual([])

  await end($, 't1')
  await clock.advance(400)
  await startOwn($, 't2', seen)
  expect(seen.submits).toHaveLength(1)
  expect(seen.submits[0]).toContain(WRITE_MARK)
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny).toContain('without tools')

  // A Stop hook has it reply again, shorter: the handoff is the whole one.
  await step($, 't2', 0, WHOLE)
  await step($, 't2', 1, 'Saved at /x.md')
  await end($, 't2')
  await clock.advance(400)

  expect(seen.order).toEqual(['submit', 'write', 'load', 'submit'])
  const file = seen.writes[0]
  expect(file?.path).toBe('/h/.conch/mods/handoff/w/20261221-172314-3f9c2a1e.md')
  expect(file?.text).toContain('# Handoff 1\n')
  expect(file?.text).toContain(WHOLE)
  expect(file?.text).toContain('- `a1` slow fruit (general-purpose): running')
  // The subagent's own files are in it.
  expect(file?.text).toContain('- edited `/w/sub.ts`')
  expect(seen.submits[1]).toContain(file?.text ?? 'no file')
  expect(seen.fills).toEqual(['half a thought'])
  // Only its own files, past their days.
  expect(new Set(seen.removed)).toEqual(new Set(['/h/.conch/mods/handoff/w/20261201-000000-aaaaaaaa.md']))
  expect((await $.agent.spawn({ prompt: 'x' } as never)).deny).toBeUndefined()
})

test('at the end of the range the turn is ended between two steps, never in one', async ($, on) => {
  steps(on)
  const { clock, seen } = machine(on, { tokens: 760_000, window: 1_000_000 })
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await start($, 't1')
  await step($, 't1', 0)
  expect(seen.aborts).toEqual([])
  await step($, 't1', 1)
  expect(seen.aborts).toEqual(['t1'])
  await end($, 't1', 'aborted')
  await clock.advance(400)
  expect(seen.submits[0]).toContain(WRITE_MARK)
})

test("the person's Esc on their own turn hands nothing off", async ($, on) => {
  steps(on)
  const { clock, seen } = machine(on, { tokens: 312_000, window: 1_000_000 })
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await start($, 't1')
  await step($, 't1', 0)
  await end($, 't1', 'aborted')
  await clock.advance(1000)
  expect(seen.submits).toEqual([])
})

test('an incomplete handoff is asked for once more, then goes on with the last messages', async ($, on) => {
  steps(on)
  const { clock, seen } = machine(on, { tokens: 312_000, window: 1_000_000 })
  await toWriting($, clock, seen)
  await step($, 't2', 0, '## Goal\nfix it')
  await end($, 't2')
  await clock.advance(400)
  await startOwn($, 't3', seen)
  expect(seen.submits[1]).toContain('left out ## What was asked')
  await step($, 't3', 0, 'no')
  await end($, 't3')
  await clock.advance(400)
  expect(seen.loads).toBe(1)
  expect(seen.writes[0]?.text).toContain('## Goal\nfix it')
  expect(seen.writes[0]?.text).toContain("## The conversation's last messages")
  expect(seen.submits).toHaveLength(3)
})

test('where the chat cannot be swapped the work goes on in this one, and it does not try again', async ($, on) => {
  steps(on)
  const { clock, seen } = machine(on, { tokens: 312_000, window: 1_000_000, skip: 'on hold' })
  await toWriting($, clock, seen)
  await step($, 't2', 0, WHOLE)
  await end($, 't2')
  await clock.advance(400)
  expect(seen.submits[1]).toContain('could not be made (on hold). Carry on here')
  await start($, 't4')
  await step($, 't4', 0)
  await end($, 't4')
  await clock.advance(400)
  expect(seen.submits).toHaveLength(2)
})

test('a session with no terminal is left alone', async ($, on) => {
  steps(on)
  const { clock, seen } = machine(on, { tokens: 312_000, window: 1_000_000, surfaces: [] })
  await toWriting($, clock, seen)
  expect(seen.submits).toEqual([])
})

test('it repeats: the next chat hands off too, but not one that merely started out full', async ($, on) => {
  steps(on)
  const world: World = { tokens: 312_000, window: 1_000_000 }
  const { clock, seen } = machine(on, world)
  await toWriting($, clock, seen)
  await step($, 't2', 0, WHOLE)
  await end($, 't2')
  await clock.advance(400)
  expect(seen.loads).toBe(1)

  // The fresh chat opens at 310k: it has to grow by half.
  world.tokens = 310_000
  await start($, 't3')
  await step($, 't3', 0)
  await end($, 't3')
  await clock.advance(400)
  expect(seen.submits).toHaveLength(2)

  world.tokens = 470_000
  await start($, 't4')
  await step($, 't4', 0)
  await end($, 't4')
  await clock.advance(400)
  await startOwn($, 't5', seen)
  await step($, 't5', 0, WHOLE)
  await end($, 't5')
  await clock.advance(400)
  expect(seen.loads).toBe(2)
  expect(seen.writes[1]?.text).toContain('# Handoff 2\n')
  expect(seen.writes[1]?.text).toContain(`The handoff before this one: ${seen.writes[0]?.path ?? ''}`)
})

test('/handoff off stops it until /handoff on, in later sessions too', async ($, on) => {
  steps(on)
  const { clock, seen } = machine(on, { tokens: 312_000, window: 1_000_000 })
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  expect((await $.command.run({ command: 'handoff', args: 'off' } as never)).text).toContain('is off')
  await start($, 't1')
  await step($, 't1', 0)
  await end($, 't1')
  await clock.advance(400)
  expect(seen.submits).toEqual([])
  expect((await $.command.run({ command: 'handoff', args: '' } as never)).text).toContain('is off')
  expect((await $.command.run({ command: 'handoff', args: 'on' } as never)).text).toContain('from 300k')
  await start($, 't2')
  await end($, 't2')
  await clock.advance(400)
  expect(seen.submits).toHaveLength(1)
})

const FULL: World = { tokens: 312_000, window: 1_000_000 }

test('nobody asked for it: the automatic handoff is off, and off is remembered', async ($, on) => {
  steps(on)
  const { clock, seen } = machine(on, { ...FULL, isManual: true })
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await start($, 't1')
  await step($, 't1', 0)
  await end($, 't1')
  await clock.advance(400)
  expect(seen.submits).toEqual([])
  await $.command.run({ command: 'handoff', args: 'on' } as never)
  await $.command.run({ command: 'handoff', args: 'off' } as never)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  expect((await $.command.run({ command: 'handoff', args: '' } as never)).text).toContain('is off')
})

test('/handoff now hands off at any fill', async ($, on) => {
  steps(on)
  const { clock, seen } = machine(on, { tokens: 20_000, window: 1_000_000 })
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  expect((await $.command.run({ command: 'handoff', args: 'now' } as never)).text).toBe('Handing off to a fresh chat.')
  await clock.advance(400)
  expect(seen.submits[0]).toContain(WRITE_MARK)
})

test('/handoff now under the range goes all the way to the fresh chat', async ($, on) => {
  steps(on)
  const { clock, seen } = machine(on, { tokens: 90_000, window: 1_000_000 })
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await start($, 't1')
  await step($, 't1', 0)
  await end($, 't1')
  await $.command.run({ command: 'handoff', args: 'now' } as never)
  await clock.advance(400)
  // A prompt the person had queued runs first, and is not the handoff.
  await start($, 't2')
  await step($, 't2', 0, 'theirs')
  await end($, 't2')
  await clock.advance(400)
  expect(seen.loads).toBe(0)
  await startOwn($, 't3', seen)
  await step($, 't3', 0, WHOLE)
  await end($, 't3')
  await clock.advance(400)
  expect(seen.order).toEqual(['submit', 'write', 'load', 'submit'])
  expect(seen.writes[0]?.text).not.toContain('theirs')
})

test('/handoff now under the range, put off by a turn that got in first, is made when that turn ends', async ($, on) => {
  steps(on)
  const world: World = { tokens: 90_000, window: 1_000_000 }
  const { clock, seen } = machine(on, world)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'handoff', args: 'now' } as never)
  await clock.advance(400)
  await startOwn($, 't1', seen)
  await step($, 't1', 0, WHOLE)
  await end($, 't1')
  world.busy = true
  await start($, 't2')
  await clock.advance(400)
  expect(seen.swaps).toBe(0)
  await step($, 't2', 0)
  world.busy = false
  await end($, 't2')
  await clock.advance(400)
  expect(seen.submits).toHaveLength(2)
  await startOwn($, 't3', seen)
  await step($, 't3', 0, WHOLE)
  await end($, 't3')
  await clock.advance(400)
  expect(seen.swaps).toBe(1)
  // Made once: the fresh chat, under the range, is left alone.
  await start($, 't4')
  await step($, 't4', 0)
  await end($, 't4')
  await clock.advance(400)
  expect(seen.submits).toHaveLength(3)
})
