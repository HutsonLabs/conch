import { expect, mock, test } from 'claude-code/testing'
import { mockLink, settle } from './link'
import type { On } from 'claude-code'

import { ACTIONS, current, parseJobs, parsePins, pinPrompt } from '../hooks/desk'

const NOW = Date.parse('2026-12-22T12:00:00Z')
const start = { cwd: '/repo', surface: 'terminal', isInteractive: true } as const

const PIN = { id: 'fa258b', at: '2026-12-22T11:59:00Z', page: '/app/', target: 'Toggle sidebar', text: 'change this icon', state: 'open' }
const JOB = { kind: 'merge', name: 'agent-a', pid: 1, started: 1000, step: 'rebasing onto main', state: 'running' }

type Kit = { pins: unknown[]; jobs: { now: number; jobs: unknown[] } | null; isMissing?: true; noRelease?: true }

function machine(on: On, kit: Kit) {
  const link = mockLink(on)
  const clock = mock.clock(on, { now: NOW })
  const submits: string[] = []
  const fills: { text: string; mode?: string }[] = []
  const ran: string[] = []
  const box = { draft: '' }
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('prompt.read', () => ({ value: { text: box.draft, cursor: 0 } }) as never)
  on('prompt.fill', (_, e) => {
    fills.push({ text: e.text, mode: e.mode })

    return { isFilled: true } as never
  })
  on('prompt.submit', (_, e) => {
    submits.push(e.text)

    return { text: e.text }
  })
  on('process.run', { argv: 'kit' }, (_, e) => {
    const args = e.argv.slice(1).join(' ')
    ran.push(args)

    if (kit.isMissing) {
      throw new Error('spawn kit ENOENT')
    }
    const ok = (v: unknown, exitCode = 0) => ({
      value: { exitCode, stdout: typeof v === 'string' ? v : JSON.stringify(v), stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
    })

    switch (args) {
      case '--version':
        return ok('kit 1')
      case 'status --json':
        return ok({ name: 'conch', ...(kit.noRelease ? {} : { release: 'scripts/release.sh' }), trace: 'http://127.0.0.1:4747/' })
      case 'jobs --json':
        return kit.jobs === null ? ok('', 2) : ok(kit.jobs)
      case 'trace comments --open':
        return ok(kit.pins)
      default:
        throw new Error(`kit ${args}`)
    }
  })

  return { link, clock, submits, fills, ran, box }
}

test('pins: open ones nobody is at work on', () => {
  const said = (over: Record<string, unknown>) => parsePins(JSON.stringify([{ ...PIN, ...over }]), NOW)
  expect(said({})).toEqual([{ id: 'fa258b', page: '/app/', target: 'Toggle sidebar', text: 'change this icon', at: Date.parse(PIN.at) }])
  expect(said({ state: 'done' })).toEqual([])
  expect(said({ claimed_by: 'a', claimed_at: '2026-12-22T11:00:00Z' })).toEqual([])
  // kit lets a claim go after two hours.
  expect(said({ claimed_by: 'a', claimed_at: '2026-12-22T09:00:00Z' })?.length).toBe(1)
  expect(said({ id: 'x; rm -rf /' })).toEqual([])
  expect(parsePins('', NOW)).toBeUndefined()
  // One quoted line, whatever the comment holds.
  const [pin] = said({ text: 'one\n\n`two`' }) ?? []
  expect(pin && pinPrompt(pin)).toContain('\n> one `two`\n')
  expect(pin && pinPrompt(pin)).toContain('kit trace claim fa258b')
})

test('jobs: under way, or just ended', () => {
  const jobs = parseJobs(JSON.stringify({ now: 1012.5, jobs: [JOB, { ...JOB, kind: 'run', name: 'x', state: 'failed', note: 'exited · exit 3', finished: 1005 }, { kind: 'y' }] }))
  expect(jobs?.list.length).toBe(2)
  expect(current(jobs ?? null).map(j => j.name)).toEqual(['agent-a', 'x'])
  expect(current({ now: 1036, list: jobs?.list ?? [] }).length).toBe(1)
  expect(parseJobs('')).toBeUndefined()
  expect(current(null)).toEqual([])
})

test('without kit the mod does nothing', async ($, on) => {
  const { clock, ran, link } = machine(on, { pins: [PIN], jobs: null, isMissing: true })
  await $.session.start(start)
  await settle(clock, 20_000)
  expect(ran).toEqual(['--version'])
  expect(link.opened).toEqual([])
})

test('pins and jobs are on the card; Work on this goes into the prompt, after what was typed', async ($, on) => {
  const kit: Kit = { pins: [], jobs: { now: 1005, jobs: [JOB] } }
  const { clock, link, fills, box } = machine(on, kit)
  await $.session.start(start)
  await settle(clock, 6000)
  kit.pins = [PIN]
  await settle(clock, 18_000)
  expect(link.reports.at(-1)).toMatchObject({
    repo: 'conch',
    actions: ['merge', 'push', 'release'],
    pins: [{ id: 'fa258b', page: '/app/', text: 'change this icon', isNew: true }],
    jobs: [{ kind: 'merge', name: 'agent-a', state: 'running', note: 'rebasing onto main', startedAt: 1_000_000, finishedAt: null }],
  })
  box.draft = 'half a thought'
  link.act('work', 'fa258b')
  await settle(clock)
  expect(fills[0]?.mode).toBe('append')
  expect(fills[0]?.text).toContain('kit trace claim fa258b')
  expect(link.reports.at(-1)).toMatchObject({ pins: [{ isNew: false }] })
})

test('Merge, Push and Release ask Claude, once each, and no other word does', async ($, on) => {
  const { clock, link, submits } = machine(on, { pins: [], jobs: null })
  await $.session.start(start)
  await settle(clock, 6000)

  for (const action of ['merge', 'push', 'release', 'constructor', 'tag']) {
    link.act(action)
    await settle(clock)
  }
  expect(submits).toEqual([ACTIONS.merge, ACTIONS.push, ACTIONS.release])
  expect(submits.map(t => /`(kit \w+)`/.exec(t)?.[1])).toEqual(['kit merge', 'kit push', 'kit release'])
})

test('a repo that says no release is offered none', async ($, on) => {
  const { clock, link } = machine(on, { pins: [], jobs: null, noRelease: true })
  await $.session.start(start)
  await settle(clock, 6000)
  expect(link.reports.at(-1)?.actions).toEqual(['merge', 'push'])
})
