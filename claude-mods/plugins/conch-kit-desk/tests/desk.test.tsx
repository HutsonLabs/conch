import { expect, mock, test } from 'claude-code/testing'
import { mockLink, settle } from './link'
import type { On } from 'claude-code'

import { current, folded, jobLine, longReply, parseJobs, parsePins, pinPrompt, replyOf } from '../hooks/desk'

const NOW = Date.parse('2026-12-22T12:00:00Z')
const start = { cwd: '/repo', surface: 'terminal', isInteractive: true } as const
const props = { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 4, bodyColumns: 120, scroll: { offset: 0, bodyRows: 4 }, view: {} }
const BAND = { plugin: 'conch-kit-desk', component: 'AbovePrompt', surface: 'terminal', props } as const
const PANE = {
  plugin: 'conch-kit-desk',
  component: 'Pane',
  requestId: 'kit-desk',
  surface: 'terminal',
  props: { title: 'kit desk', isFocused: false, bodyColumns: 120, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
} as const
const reply = (text: string) => ({ plugin: 'conch-kit-desk', component: 'AssistantMessage', surface: 'terminal', props: { text, isFirstOfReply: true } }) as const

const PIN = { id: 'fa258b', at: '2026-12-22T11:59:00Z', page: '/app/', target: 'Toggle sidebar', text: 'change this icon', state: 'open' }
const JOB = { kind: 'merge', name: 'agent-a', pid: 1, started: 1000, step: 'rebasing onto main', state: 'running' }
const LONG = Array.from({ length: 62 }, (_, i) => `line ${i + 1}`).join('\n')
const ASK =
  "kit: your reply was 62 lines (limit 40); it's saved in full at /repo/.responses/20261222-120000-abc.md. Reply again in at most 40 lines: the outcome, anything the user must act on, and the path /repo/.responses/20261222-120000-abc.md. Don't repeat the content."

type Kit = { pins: unknown[]; jobs: { now: number; jobs: unknown[] } | null; hasGuard?: true; isMissing?: true; block?: string }

function machine(on: On, kit: Kit) {
  const link = mockLink(on)
  const clock = mock.clock(on, { now: NOW })
  const toasts: string[] = []
  const fills: { text: string; mode?: string }[] = []
  const ran: string[] = []
  const box = { draft: '' }
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('command.register', (_, e) => ({ value: { name: e.name } }) as never)
  on('command.list', () => ({ value: kit.hasGuard ? [{ name: 'kit-guard', description: '', source: 'plugin', plugin: 'conch-kit-guard' }] : [] }) as never)
  on('ui.status', () => ({ value: undefined }))
  on('ui.close', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', (_, e) => {
    toasts.push(e.text)

    return { value: undefined }
  })
  on('prompt.read', () => ({ value: { text: box.draft, cursor: 0 } }) as never)
  on('prompt.fill', (_, e) => {
    fills.push({ text: e.text, mode: e.mode })

    return { isFilled: true } as never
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
      case 'hosts --json':
        return ok([{ name: 'nas', user: 'x' }])
      case 'secret list --json':
        return ok([{ name: 'ghcr', note: 'x' }])
      case 'status --json':
        return ok({ name: 'conch', release: 'scripts/release.sh', trace: 'http://127.0.0.1:4747/' })
      case 'jobs --json':
        return kit.jobs === null ? ok('', 2) : ok(kit.jobs)
      case 'trace comments --open':
        return ok(kit.pins)
      default:
        throw new Error(`kit ${args}`)
    }
  })
  on('classic.Stop', () => (kit.block === undefined ? {} : { block: kit.block, additionalContext: ['kept'] }) as never)

  return { link, clock, toasts, fills, ran, box }
}

const text = async (ui: { findAll: (q: { type: 'Text' }) => Promise<{ text: string }[]> }) => (await ui.findAll({ type: 'Text' })).map(t => t.text).join('\n')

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
  expect(current(jobs ?? null).map(j => jobLine(j, 1012.5))).toEqual(['landing agent-a · rebasing onto main · 12s', 'run x · failed: exited · exit 3 · 5s'])
  expect(current({ now: 1036, list: jobs?.list ?? [] }).length).toBe(1)
  expect(parseJobs('')).toBeUndefined()
  expect(current(null)).toEqual([])
})

test("only kit's own ask for a shorter reply is one", () => {
  expect(longReply(ASK, LONG)).toEqual({ head: LONG.slice(0, 120), path: '/repo/.responses/20261222-120000-abc.md', over: '62 lines (limit 40)', isOpen: false })
  expect(longReply("kit: your worktree work isn't in main yet.", LONG)).toBeUndefined()
  expect(longReply(`${ASK}\nand run the tests`, LONG)).toBeUndefined()
  expect(longReply(`first\n${ASK}`, LONG)).toBeUndefined()
  // The reply isn't known, so it couldn't be folded.
  expect(longReply(ASK, undefined)).toBeUndefined()
  expect(longReply(undefined, LONG)).toBeUndefined()
  expect(replyOf([], LONG)).toBeUndefined()
})

test('a fold keeps the start, whole lines and closed code', () => {
  expect(folded(LONG)).toBe(`${LONG.split('\n').slice(0, 12).join('\n')}\n\n…`)
  expect(folded('short\ntext')).toBe('short\ntext')
  const code = `intro\n\`\`\`ts\n${LONG}\n\`\`\`\nend`
  expect(folded(code)).toContain('line 10\n```\n\n…')
  const page = folded('word '.repeat(1000))
  expect(page.length).toBeLessThan(1210)
  expect(page).toMatch(/word\n\n…$/)
})

test('a new pin is announced, and Work on this puts it in the prompt', async ($, on) => {
  const kit: Kit = { pins: [PIN], jobs: { now: 1, jobs: [] } }
  const { clock, toasts, fills, box } = machine(on, kit)
  await $.session.start(start)
  await settle(clock, 6000)
  let ui = await $.ui.mount(BAND)
  // There from the start: no news.
  expect(await ui.find({ type: 'Button', key: 'work' })).toBeUndefined()
  await ui.unmount()
  kit.pins = [PIN, { ...PIN, id: 'bbbbbb', text: 'make it blue' }]
  await settle(clock, 18_000)
  expect(toasts).toEqual(['New pin on /app/: make it blue'])
  ui = await $.ui.mount(BAND)
  expect(await text(ui)).toContain('pin on /app/: make it blue')
  await ui.press({ key: 'work' })
  expect(fills[0]).toEqual({ mode: 'replace', text: expect.stringContaining('> make it blue') })
  expect(await ui.find({ type: 'Button', key: 'work' })).toBeUndefined()
  await ui.unmount()

  // What the person had typed stays theirs.
  box.draft = 'half a thought'
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'work-fa258b' })
  expect(fills[1]?.mode).toBe('append')
  await pane.unmount()
})

test('a landing shows as it goes and goes away', async ($, on) => {
  const kit: Kit = { pins: [], jobs: { now: 1005, jobs: [JOB] } }
  const { clock } = machine(on, kit)
  await $.session.start(start)
  await settle(clock, 6000)
  const drawn = async () => {
    const ui = await $.ui.mount(BAND)
    const said = await text(ui)
    await ui.unmount()

    return said
  }
  expect(await drawn()).toContain('landing agent-a · rebasing onto main · 5s')
  kit.jobs = { now: 1010, jobs: [{ ...JOB, state: 'ok', note: 'landed on main @ 0123abcd', finished: 1009 }] }
  await settle(clock, 6000)
  expect(await drawn()).toContain('landing agent-a · ok: landed on main @ 0123abcd · 9s')
  kit.jobs = { now: 1040, jobs: kit.jobs.jobs }
  await settle(clock, 6000)
  expect(await drawn()).not.toContain('landing')
})

test("the pane says what the session has, less what kit guard's banner says", async ($, on) => {
  const kit: Kit = { pins: [], jobs: null }
  const { clock } = machine(on, kit)
  await $.session.start(start)
  await settle(clock, 3000)
  let pane = await $.ui.mount(PANE)
  expect(await text(pane)).toMatch(/machines {2}nas[\s\S]*secrets {3}ghcr[\s\S]*kit release · scripts\/release.sh[\s\S]*http:\/\/127.0.0.1:4747\/[\s\S]*this kit has no `kit jobs`/)
  await pane.unmount()
  kit.hasGuard = true
  await $.command.run({ command: 'kit-desk', args: '' } as never)
  pane = await $.ui.mount(PANE)
  expect(await text(pane)).not.toMatch(/machines|secrets/)
  await pane.unmount()
})

test('a long reply is folded where it stands, and nothing is asked again', async ($, on) => {
  const kit: Kit = { pins: [], jobs: null, block: ASK }
  machine(on, kit)
  on('ui.render', { component: 'AssistantMessage' }, ($, e) => {
    const { Text } = $.ui.resolve(e)

    return <Text>{e.props.text}</Text>
  })
  await $.session.start(start)
  const stop = { stop_hook_active: false, last_assistant_message: LONG } as const
  const done = await $.classic.Stop(stop)
  expect(done.block).toBeUndefined()
  expect(done.additionalContext).toEqual(['kept'])
  const ui = await $.ui.mount(reply(LONG))
  expect(await text(ui)).toContain('line 12')
  expect(await text(ui)).not.toContain('line 13')
  expect(await text(ui)).toContain('62 lines · /repo/.responses/20261222-120000-abc.md')
  await ui.press({ key: 'fold' })
  expect(await text(ui)).toContain('line 62')
  await ui.unmount()
  const other = await $.ui.mount(reply('another reply'))
  expect(await other.find({ type: 'Button', key: 'fold' })).toBeUndefined()
  await other.unmount()

  // Its other blocks stand.
  kit.block = "kit: your worktree work isn't in main yet."
  expect((await $.classic.Stop(stop)).block).toBe(kit.block)
})

test("where nobody sees the chat, kit's ask stands", async ($, on) => {
  machine(on, { pins: [], jobs: null, block: ASK })
  await $.session.start({ ...start, isInteractive: false })
  expect((await $.classic.Stop({ stop_hook_active: false, last_assistant_message: LONG })).block).toBe(ASK)
})

test('without kit the mod does nothing', async ($, on) => {
  const { clock, ran, link } = machine(on, { pins: [PIN], jobs: null, isMissing: true, block: ASK })
  await $.session.start(start)
  await settle(clock, 20_000)
  expect(ran).toEqual(['--version'])
  expect(link.opened).toEqual([])
  expect((await $.classic.Stop({ stop_hook_active: false, last_assistant_message: LONG })).block).toBe(ASK)
})

test('in the sidebar: pins, jobs and counts on the card, no rows in the terminal', async ($, on) => {
  const kit: Kit = { pins: [], jobs: { now: 1005, jobs: [JOB] } }
  const { clock, link, fills } = machine(on, kit)
  await $.session.start(start)
  await settle(clock, 6000)
  kit.pins = [PIN]
  await settle(clock, 18_000)
  expect(link.reports.at(-1)).toMatchObject({
    repo: 'conch',
    release: 'scripts/release.sh',
    machines: 1,
    pins: [{ id: 'fa258b', page: '/app/', text: 'change this icon', isNew: true }],
    jobs: [{ kind: 'merge', name: 'agent-a', state: 'running', note: 'rebasing onto main', startedAt: 1_000_000, finishedAt: null }],
  })
  // Counts alone: not even a secret's name.
  expect(JSON.stringify(link.reports)).not.toContain('ghcr')
  link.shown(true)
  await settle(clock)
  const band = await $.ui.mount(BAND)
  expect(await text(band)).not.toContain('landing')
  await band.unmount()
  link.act('work', 'fa258b')
  await settle(clock)
  expect(fills[0]?.text).toContain('kit trace claim fa258b')
  expect(link.reports.at(-1)).toMatchObject({ pins: [{ isNew: false }] })
})
