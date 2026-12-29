import { expect, mock, test } from 'claude-code/testing'
import { mockLink, settle } from './link'
import type { On } from 'claude-code'

import { blank, fitted, rowsOf, stepOf, trimmed } from '../hooks/agents'

const start = { cwd: '/w', surface: 'terminal', isInteractive: true } as const
const NOW = 1_000_000

test('a step in a few words', () => {
  expect(stepOf({ tool: 'Bash', command: 'bun test\n  a' })).toBe('Bash: bun test a')
  expect(stepOf({ tool: 'Read', file_path: '/w/src/cli.rs' })).toBe('Read: cli.rs')
  expect(stepOf({ tool: 'mcp__docs__search', query: 'x' })).toBe('search: x')
  expect(stepOf({ tool: 'TaskList' })).toBe('TaskList')
})

test('ten ended ones are kept, and every live one', () => {
  const list = Array.from({ length: 14 }, (_, i) => ({ ...blank(`a${i}`, i), ...(i < 12 ? { status: 'completed', endedAt: i } : {}) }))
  expect(trimmed(list).map(a => a.id)).toEqual(list.slice(2).map(a => a.id))
})

test('a report stays under what Conch takes: the transcript\'s oldest rows go first', () => {
  const rows = Array.from({ length: 40 }, (_, i) => ({ who: 'agent' as const, text: `${i} ${'é'.repeat(900)}`, tools: [] }))
  const out = fitted({ agents: [], transcript: { id: 'a', rows }, problem: null })
  expect(JSON.stringify(out).length).toBeLessThan(40_000)
  expect(out.transcript?.rows.at(-1)).toEqual(rows.at(-1))
  const agents = Array.from({ length: 24 }, (_, i) => ({ id: `a${i}`, task: 'x'.repeat(1200), answer: 'x'.repeat(1500), steps: [1, 2, 3], files: [] }))
  const short = fitted({ agents, transcript: null, problem: null })
  expect([short.agents.length, JSON.stringify(short).length < 40_000]).toEqual([24, true])
})

test('a transcript is who said what, with the tools they used', () => {
  expect(rowsOf([
    { role: 'user', text: 'look', toolUses: [] },
    { role: 'assistant', text: '', toolUses: [{ tool_use_id: 'x', tool: 'Read', input: { file_path: '/w/a.ts' } }] },
    { role: 'assistant', text: ' ', toolUses: [] },
  ] as never)).toEqual([{ who: 'you', text: 'look', tools: [] }, { who: 'agent', text: '', tools: ['Read: a.ts'] }])
})

function machine(on: On) {
  const link = mockLink(on)
  const clock = mock.clock(on, { now: NOW })
  const live = { status: 'running' }
  const sent: unknown[] = []
  const stopped: unknown[] = []
  let isRefused = false
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/w' }))
  on('agent.spawn', () => ({ model: 'm', agentId: 'a1' }))
  on('agent.list', () => ({ value: [{ id: 'a1', description: 'find the flake', type: 'Explore', status: live.status, startTime: NOW, model: 'claude-haiku-5-5' }] }) as never)
  on('session.messages', () => ({ value: [{ role: 'assistant', text: 'looking', toolUses: [] }] }) as never)
  on('session.send', (_, e) => {
    sent.push([e.to, e.text])

    return isRefused ? { isDelivered: false, reason: 'it has ended' } : { isDelivered: true }
  })
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('tool.call', (_, e) => {
    if (e.tool === 'TaskStop') {
      stopped.push((e as unknown as { task_id: string }).task_id)
      live.status = 'killed'
    }

    return { result: {} }
  })

  return { link, clock, live, sent, stopped, refuse: () => { isRefused = true } }
}

test('what a subagent does is on the card, and the person\'s own calls are not', async ($, on) => {
  const { link, clock, live } = machine(on)
  await $.session.start(start)
  await settle(clock)
  expect(link.reports.at(-1)).toEqual({ agents: [], transcript: null, problem: null })
  await $.agent.spawn({ prompt: 'find why it flakes', description: 'find the flake', subagentType: 'Explore' } as never)
  await $.tool.call({ tool: 'Read', file_path: '/w/mine.ts' })
  await $.tool.call({ tool: 'Edit', file_path: '/w/src/a.ts', old_string: 'x', new_string: 'y', agentId: 'a1' } as never)
  await $.tool.call({ tool: 'Bash', command: 'bun test', agentId: 'a1' } as never)
  await settle(clock, 3000)
  expect(link.reports.at(-1)).toMatchObject({
    agents: [{ id: 'a1', description: 'find the flake', type: 'Explore', status: 'running', task: 'find why it flakes', calls: 2, files: ['src/a.ts'], endedAt: null }],
  })
  const [agent] = link.reports.at(-1)?.agents as { steps: { label: string }[] }[]
  expect(agent?.steps.map(s => s.label)).toEqual(['Edit: a.ts', 'Bash: bun test'])

  await $.turn.complete({ turnId: 't', reason: 'answer', answer: 'It was the clock.', durationMs: 1, isAborted: false, agentId: 'a1' } as never)
  live.status = 'completed'
  await settle(clock, 3000)
  expect(link.reports.at(-1)).toMatchObject({ agents: [{ status: 'completed', answer: 'It was the clock.' }] })
  link.act('clear')
  await settle(clock)
  expect(link.reports.at(-1)).toMatchObject({ agents: [] })
})

test('the card reads, messages and stops a subagent of this session, and no other', async ($, on) => {
  const { link, clock, sent, stopped, refuse } = machine(on)
  await $.session.start(start)
  await $.agent.spawn({ prompt: 'p', description: 'd', subagentType: 'Explore' } as never)
  link.act('transcript', 'a1')
  await settle(clock)
  expect(link.reports.at(-1)).toMatchObject({ transcript: { id: 'a1', rows: [{ who: 'agent', text: 'looking' }] } })
  link.act('transcript', 'a1')
  link.act('say', 'a1 try the clock')
  link.act('say', 'a9 hello')
  link.act('say', 'a1')
  link.act('stop', 'a9')
  await settle(clock)
  expect(link.reports.at(-1)).toMatchObject({ transcript: null, problem: null })
  expect(sent).toEqual([['a1', 'try the clock']])
  expect(stopped).toEqual([])
  refuse()
  link.act('say', 'a1 again')
  await settle(clock)
  expect(link.reports.at(-1)?.problem).toContain('it has ended')
  link.act('stop', 'a1')
  await settle(clock)
  expect(stopped).toEqual(['a1'])
  expect(link.reports.at(-1)).toMatchObject({ agents: [{ status: 'killed' }], problem: null })
})
