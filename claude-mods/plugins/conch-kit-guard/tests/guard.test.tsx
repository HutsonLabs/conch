import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { gitWrites, jjCommand } from '../hooks/guard'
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

const HOSTS = JSON.stringify([{ name: 'm5max' }, { name: 'nas' }])
const SECRETS = JSON.stringify([{ name: 'ghcr', note: 'x', stored: 'file' }])

// The engine beneath: kit installed (or not), a repo with .jj at /repo.
function machine(on: On, options: { isKit: boolean; jjAt?: string }) {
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

    return ok(e.argv.includes('hosts') ? HOSTS : SECRETS)
  })
  on('fs.exists', (_, e) => ({ value: options.jjAt !== undefined && e.path === `${options.jjAt}/.jj` }))
  on('session.cwd', () => ({ value: '/repo/sub' }))
  on('command.register', () => ({ value: { command: 'kit-guard' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('tool.call', () => ({ result: { stdout: 'ran' } }))

  return { clock, opened, fills, copies }
}

test('which git commands write, and which read', () => {
  expect(gitWrites('git status && git diff').map(w => w.sub)).toEqual([])
  expect(gitWrites('git log --oneline | head').map(w => w.sub)).toEqual([])
  expect(gitWrites('git add . && git commit -m "x; y"').map(w => w.sub)).toEqual(['add', 'commit'])
  expect(gitWrites('FOO=1 git -C ../other push origin main')[0]).toMatchObject({ sub: 'push', dir: '../other' })
  expect(gitWrites('cd /tmp/x && git stash')[0]).toMatchObject({ sub: 'stash', dir: '/tmp/x' })
  expect(gitWrites('git stash list').map(w => w.sub)).toEqual([])
  expect(gitWrites('git branch -a').map(w => w.sub)).toEqual([])
  expect(gitWrites('git branch feature').map(w => w.sub)).toEqual(['branch'])
  expect(gitWrites('echo $(git rev-parse HEAD)').map(w => w.sub)).toEqual([])
  expect(gitWrites('echo "git commit is denied"').map(w => w.sub)).toEqual([])
  expect(gitWrites('/usr/bin/git checkout -- file.txt').map(w => w.sub)).toEqual(['checkout'])
})

test('a git write in a jj repo is denied with the jj command', async ($, on) => {
  machine(on, { isKit: true, jjAt: '/repo' })
  await $.session.start({ cwd: '/repo/sub', surface: 'terminal', isInteractive: true })

  const denied = await $.tool.call({ tool: 'Bash', command: 'git commit -am wip' })
  expect(denied.deny).toContain('jj commit -m MSG')

  const pushed = await $.tool.call({ tool: 'Bash', command: 'git push' })
  expect(pushed.deny).toContain('kit push')

  const read = await $.tool.call({ tool: 'Bash', command: 'git status' })
  expect(read.deny).toBeUndefined()
})

test('outside a jj repo git writes pass', async ($, on) => {
  machine(on, { isKit: true })
  await $.session.start({ cwd: '/repo/sub', surface: 'terminal', isInteractive: true })

  const ran = await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })
  expect(ran.deny).toBeUndefined()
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
  expect(denied.deny).toContain('`jj commit -m "fix(minimap): await the first frame"`')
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

test('the jj command a git write maps to', () => {
  const one = (command: string) => {
    const w = gitWrites(command)[0]

    return w === undefined ? undefined : jjCommand(w)
  }
  // The message is quoted again for a shell: `$` and `"` escaped.
  expect(one("git commit -m 'costs $5 \"now\"'")).toBe('jj commit -m "costs \\$5 \\"now\\""')
  expect(one('git push origin main')).toBe('kit push')
  expect(one('git checkout feature')).toBe('jj new feature')
  expect(one('git checkout -- file.txt')).toBeUndefined()
  expect(one('git add .')).toBeUndefined()
  expect(changeLine('kxryzmor\tagent-aa50@\n', 'main*\n')).toBe('@ kxryzmor · agent-aa50@ · trunk main')
})
