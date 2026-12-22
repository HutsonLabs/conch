import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { mentionsVcs, parseDenied, parseRules, upTheTree } from '../hooks/guard'
import { changeLine } from '../hooks/register'

const BAND = {
  plugin: 'conch-kit-guard',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 6,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 6 },
    view: {},
  },
} as const

const PANE = {
  plugin: 'conch-kit-guard',
  component: 'Pane',
  requestId: 'kit-guard',
  surface: 'terminal',
  props: { title: 'kit guard', isFocused: false, bodyColumns: 100, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
} as const

const RULES = JSON.stringify({ rules: [{ sub: 'commit', instead: 'use jj' }], reads: ['status', 'log'] })
const deny = (sub: string, segment: string, advice: string, jj?: string) =>
  JSON.stringify({ verdict: 'deny', reason: `kit: no ${sub}`, sub, segment, advice, ...(jj === undefined ? {} : { jj }) })

const HOSTS = JSON.stringify([{ name: 'm5max' }, { name: 'nas' }])
const SECRETS = JSON.stringify([{ name: 'ghcr', note: 'x', stored: 'file' }])

// The engine beneath: kit installed (or not), a repo with .jj at /repo.
function machine(on: On, options: { isKit: boolean; jjAt?: string; isOld?: true; isBroken?: true }) {
  const asked: { tool_name: string; tool_input: { command: string }; cwd: string }[] = []
  const clock = mock.clock(on, { now: 1_000_000 })
  const opened: { id: string; focus?: true }[] = []
  const fills: string[] = []
  const copies: string[] = []
  on('ui.log', () => ({ value: undefined }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.open', (_, e) => {
    opened.push({ id: e.id, ...(e.focus === undefined ? {} : { focus: e.focus }) })

    return { value: { isPlaced: true } }
  })
  on('prompt.fill', (_, e) => {
    fills.push(e.text)

    return { isFilled: true, cursor: e.text.length } as never
  })
  on('ui.copy', (_, e) => {
    copies.push(e.text)

    return { value: { isCopied: true } } as never
  })
  on('process.run', (_, e) => {
    const ok = (stdout: string) => ({ value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })

    if (e.argv[0] === 'jj') {
      return ok(e.argv.includes('trunk()') ? 'main*\n' : 'kxryzmor\tagent-aa50@\n')
    }

    if (!options.isKit) {
      throw new Error('spawn kit ENOENT')
    }

    // The guard, as the kit binary answers: an older one ignores the flags.
    if (e.argv.includes('--rules')) {
      return ok(options.isOld ? '' : RULES)
    }

    if (e.argv.includes('--explain')) {
      if (options.isBroken) {
        throw new Error('timed out')
      }
      const input = JSON.parse(e.init?.stdin ?? '') as (typeof asked)[number]
      asked.push(input)
      const { command } = input.tool_input
      const message = /-a?m "?([^"]*)"?$/.exec(command)?.[1]

      return ok(command.startsWith('git commit') ? deny('git commit', command, 'use jj', `jj commit -m "${message}"`) : '{"verdict": "allow"}')
    }

    return ok(e.argv.includes('hosts') ? HOSTS : SECRETS)
  })
  on('fs.exists', (_, e) => ({ value: options.jjAt !== undefined && e.path === `${options.jjAt}/.jj` }))
  on('session.cwd', () => ({ value: '/repo/sub' }))
  on('command.register', () => ({ value: { command: 'kit-guard' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('tool.call', () => ({ result: { stdout: 'ran' } }))

  return { clock, opened, fills, copies, asked }
}

test('what kit says, read', () => {
  expect(mentionsVcs('ls && git status')).toBe(true)
  expect(mentionsVcs('jj st')).toBe(true)
  expect(mentionsVcs('cat .gitignore digit')).toBe(false)
  expect(parseRules(RULES)).toEqual({ rules: [{ sub: 'commit', instead: 'use jj' }], reads: ['status', 'log'] })
  expect(parseDenied(deny('git commit', 'git commit -m x', 'use jj', 'jj commit -m x'))).toEqual({
    reason: 'kit: no git commit', sub: 'git commit', segment: 'git commit -m x', instead: 'use jj', jj: 'jj commit -m x',
  })
  // A jj command has no advice apart from the reason.
  expect(parseDenied(JSON.stringify({ verdict: 'deny', reason: 'opens an editor', sub: 'jj describe', segment: 'jj describe' }))).toEqual({
    reason: 'opens an editor', sub: 'jj describe', segment: 'jj describe', instead: 'opens an editor',
  })
  // Allowed, another rule's deny, an older kit's hook output, nothing at all.
  for (const text of [
    '{"verdict": "allow"}',
    JSON.stringify({ verdict: 'deny', reason: 'Only 3 GB free' }),
    JSON.stringify({ verdict: 'deny', reason: 'no local clones', sub: 'git clone', segment: 'git clone ../x' }),
    JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'x' } }),
    '',
    '[]',
  ]) {
    expect(parseDenied(text)).toBeUndefined()
    expect(parseRules(text)).toBeUndefined()
  }
  expect(upTheTree('/a/b/')).toEqual(['/a/b', '/a', '/'])
})

test("kit's deny is the mod's, word for word, and what it allows runs", async ($, on) => {
  const { asked } = machine(on, { isKit: true, jjAt: '/repo' })
  await $.session.start({ cwd: '/repo/sub', surface: 'terminal', isInteractive: true })

  expect((await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })).deny).toBe('kit: no git commit')
  expect((await $.tool.call({ tool: 'Bash', command: 'git status' })).deny).toBeUndefined()
  expect(asked.map(a => a.tool_input.command)).toEqual(['git commit -m x', 'git status'])
  expect(asked[0]).toMatchObject({ tool_name: 'Bash', cwd: '/repo/sub' })

  // kit isn't asked about anything else, nor for a subagent, whose folder only
  // kit's own hook knows.
  await $.tool.call({ tool: 'Bash', command: 'ls -la' })
  expect((await $.tool.call({ tool: 'Bash', command: 'git commit -m x', agentId: 'a1' } as never)).deny).toBeUndefined()
  expect(asked.length).toBe(2)
})

test('an older kit, or one that fails, leaves the command to its own hook, and the pane says so', async ($, on) => {
  const { asked } = machine(on, { isKit: true, jjAt: '/repo', isOld: true })
  await $.session.start({ cwd: '/repo/sub', surface: 'terminal', isInteractive: true })
  expect((await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })).deny).toBeUndefined()
  expect(asked).toEqual([])
  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Text', text: /rules aren't available/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /read-only git/ })).toBeUndefined()
  await ui.unmount()
})

test('a kit that dies on one command lets that one through', async ($, on) => {
  machine(on, { isKit: true, jjAt: '/repo', isBroken: true })
  await $.session.start({ cwd: '/repo/sub', surface: 'terminal', isInteractive: true })
  expect((await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })).deny).toBeUndefined()
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ type: 'Button', key: 'dismiss' })).toBeUndefined()
  await ui.unmount()
})

test("the pane lists kit's rules", async ($, on) => {
  machine(on, { isKit: true, jjAt: '/repo' })
  await $.session.start({ cwd: '/repo/sub', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Text', text: /git commit → use jj/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /read-only git \(status, log\)/ })).toBeDefined()
  await ui.unmount()
})

test('without kit the mod does nothing: no guard, no banner', async ($, on) => {
  machine(on, { isKit: false, jjAt: '/repo' })
  await $.session.start({ cwd: '/repo/sub', surface: 'terminal', isInteractive: true })

  const ran = await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })
  expect(ran.deny).toBeUndefined()

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /machines/ })).toBeUndefined()
  await ui.unmount()
})

test('the banner lists machines, secret names and the jj change, then folds to a line after a moment', async ($, on) => {
  const { clock } = machine(on, { isKit: true, jjAt: '/repo' })
  await $.session.start({ cwd: '/repo/sub', surface: 'terminal', isInteractive: true })

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect((await ui.find({ type: 'Text', text: /machines/ }))?.text).toContain('m5max · nas')
    expect((await ui.find({ type: 'Text', text: /secrets/ }))?.text).toContain('ghcr')
    expect((await ui.find({ type: 'Text', text: /repo/ }))?.text).toContain('jj · @ kxryzmor · agent-aa50@ · trunk main')
    expect((await ui.findAll({ type: 'Box' })).filter(b => b.props.backgroundColor === '#262626').length).toBe(4)
    await ui.unmount()
  }

  await clock.advance(2500)
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /kit/ }))?.text).toBe(' ⛭ kit · 2 machines · 1 secrets · jj @ kxryzmor · guard on')
  await ui.unmount()
})

test('the first prompt folds the banner too', async ($, on) => {
  machine(on, { isKit: true, jjAt: '/repo' })
  on('prompt.submit', (_, e) => ({ text: e.text }))
  await $.session.start({ cwd: '/repo/sub', surface: 'terminal', isInteractive: true })
  await $.prompt.submit({ text: 'hi', wait: false, origin: { kind: 'composer' } } as never)
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /machines {2}/ })).toBeUndefined()
  await ui.unmount()
})

test('a deny shows the jj command with Use, Copy and Dismiss, and opens the pane', async ($, on) => {
  const { opened, fills, copies } = machine(on, { isKit: true, jjAt: '/repo' })
  await $.session.start({ cwd: '/repo/sub', surface: 'terminal', isInteractive: true })
  const denied = await $.tool.call({ tool: 'Bash', command: 'git commit -am "fix(minimap): await the first frame"' })
  expect(denied.deny).toBe('kit: no git commit')
  expect(opened).toEqual([{ id: 'kit-guard' }])

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /in a jj repo/ }))?.text).toBe('  ↳ in a jj repo: jj commit -m "fix(minimap): await the first frame"')
  await ui.press({ key: 'copy' })
  expect(copies).toEqual(['jj commit -m "fix(minimap): await the first frame"'])
  await ui.press({ key: 'use' })
  expect(fills).toEqual(['!jj commit -m "fix(minimap): await the first frame"'])
  // Used: the row goes.
  expect(await ui.find({ type: 'Button', key: 'use' })).toBeUndefined()
  await ui.unmount()
})

test('where the workspace stands', () => {
  expect(changeLine('kxryzmor\tagent-aa50@\n', 'main*\n')).toBe('@ kxryzmor · agent-aa50@ · trunk main')
})
