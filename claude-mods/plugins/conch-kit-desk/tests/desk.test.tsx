import { expect, mock, test } from 'claude-code/testing'
import { mockLink, settle } from './link'
import type { On } from 'claude-code'

import { MERGE_PROMPT, current, endOf, failures, parseJobs, parsePins, parseStatus, pinPrompt } from '../hooks/desk'

const NOW = Date.parse('2026-12-22T12:00:00Z')
const start = { cwd: '/repo', surface: 'terminal', isInteractive: true } as const

const PIN = { id: 'fa258b', at: '2026-12-22T11:59:00Z', page: '/app/', target: 'Toggle sidebar', text: 'change this icon', state: 'open' }
const JOB = { kind: 'merge', name: 'agent-a', pid: 1, started: 1000, step: 'rebasing onto main', state: 'running' }

type Kit = { pins: unknown[]; jobs: { now: number; jobs: unknown[] } | null; isMissing?: true; noRelease?: true; isClean?: true; unpushed?: string }

function machine(on: On, kit: Kit) {
  const link = mockLink(on)
  const clock = mock.clock(on, { now: NOW })
  const submits: string[] = []
  const fills: { text: string; mode?: string }[] = []
  const ran: string[] = []
  const box = { draft: '' }
  const runs: { argv: readonly string[]; cwd?: string | undefined }[] = []
  // What the last started run has logged.
  const logs = { text: '' }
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
  mock.env(on, { HOME: '/h' })
  on('fs.read', () => ({ value: logs.text }) as never)
  const plain = (stdout: string, exitCode = 0) => ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
  on('process.run', { argv: 'rev-list' }, () => plain(`${kit.unpushed ?? '2'}\n`))
  on('process.run', (_, e) => {
    if (e.argv[0] === 'sh') {
      runs.push({ argv: e.argv.slice(3), cwd: e.init?.cwd })

      return plain('')
    }

    if (e.argv[0] !== 'kit') {
      throw new Error(e.argv.join(' '))
    }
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
        return ok({ name: 'conch', root: '/main', worktrees: [{ path: '/repo', name: 'agent-a', state: kit.isClean ? 'empty' : 'ahead' }], ...(kit.noRelease ? {} : { release: 'scripts/release.sh' }), trace: 'http://127.0.0.1:4747/' })
      case 'jobs --json':
        return kit.jobs === null ? ok('', 2) : ok(kit.jobs)
      case 'trace comments --open':
        return ok(kit.pins)
      default:
        throw new Error(`kit ${args}`)
    }
  })

  return { link, clock, submits, fills, ran, box, runs, logs }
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
    // Its landing is under way: Merge has nothing to add.
    actions: ['push', 'release'],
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

test('the repo: the worktree the session is in, and what it has to land', () => {
  const said = (state: string, cwd: string) =>
    parseStatus(JSON.stringify({ name: 'conch', root: '/main', worktrees: [{ path: '/main', name: 'main', state: 'empty' }, { path: '/main/.worktrees/a', name: 'a', state }] }), cwd)
  expect(said('ahead', '/main/.worktrees/a/ui')).toMatchObject({ root: '/main', branch: 'main', worktree: 'a', isUnlanded: true })
  expect(said('empty', '/main/.worktrees/a')).toMatchObject({ worktree: 'a', isUnlanded: false })
  expect(said('ahead', '/elsewhere')).toMatchObject({ worktree: null, isUnlanded: false })
})

test('failures: this session\'s landing and main\'s verify, and none from before', () => {
  const job = (over: object) => ({ kind: 'merge', name: 'a', state: 'failed', step: '', note: '', started: 100, finished: 110, ...over })
  const list = [job({}), job({ name: 'b' }), job({ kind: 'verify', name: 'main', state: 'lost' }), job({ kind: 'run' }), job({ state: 'ok' }), job({ finished: 90 })]
  expect(failures({ list }, 'a', 100_000).map(j => `${j.kind} ${j.name}`)).toEqual(['merge a', 'verify main'])
  expect(failures(null, 'a', 0)).toEqual([])
})

test('a log says how its run ended', () => {
  expect(endOf('pushing\n')).toBeUndefined()
  expect(endOf('a\n\u001b[31mrejected\u001b[0m\nconch-kit-desk: exit 1\n')).toEqual({ exitCode: 1, note: 'rejected' })
})

test('Merge asks Claude; Push runs kit in the main checkout, and only one at a time', async ($, on) => {
  const { clock, link, submits, runs, logs } = machine(on, { pins: [], jobs: null })
  await $.session.start(start)
  await settle(clock, 6000)
  expect(link.reports.at(-1)).toMatchObject({ worktree: 'agent-a', isUnlanded: true, unpushed: 2, actions: ['merge', 'push', 'release'], failed: [] })

  for (const action of ['merge', 'constructor', 'tag']) {
    link.act(action)
    await settle(clock)
  }
  expect([submits, runs]).toEqual([[MERGE_PROMPT], []])
  link.act('push')
  await settle(clock)
  link.act('release')
  await settle(clock)
  expect(runs).toHaveLength(1)
  expect(runs[0]?.cwd).toBe('/main')
  expect(runs[0]?.argv[0]).toMatch(/^\/h\/\.conch\/mods\/kit-desk\/push-\d+\.log$/)
  expect(runs[0]?.argv.slice(1)).toEqual(['kit', 'push'])
  expect(link.reports.at(-1)).toMatchObject({ actions: ['merge'], jobs: [{ kind: 'push', state: 'running' }] })

  logs.text = 'rejected: main moved\nconch-kit-desk: exit 1\n'
  await settle(clock, 6000)
  const [failure] = link.reports.at(-1)?.failed as { id: string }[]
  expect(failure).toMatchObject({ kind: 'push', note: 'rejected: main moved' })
  link.act('fix', failure?.id)
  await settle(clock)
  expect(submits[1]).toContain('rejected: main moved')
  expect(submits[1]).toContain("Don't run `kit push` again")
  expect(link.reports.at(-1)?.failed).toEqual([])
})

test('only what there is something to press for is offered', async ($, on) => {
  const { clock, link } = machine(on, { pins: [], jobs: null, noRelease: true, isClean: true, unpushed: '0' })
  await $.session.start(start)
  await settle(clock, 6000)
  expect(link.reports.at(-1)?.actions).toEqual([])
})
