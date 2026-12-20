import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { gitWrites } from '../hooks/guard'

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
  mock.clock(on, { now: 1_000_000 })
  on('ui.log', () => ({ value: undefined }))
  on('process.run', (_, e) => {
    if (!options.isKit) {
      throw new Error('spawn kit ENOENT')
    }
    const out = e.argv.includes('hosts') ? HOSTS : SECRETS

    return { value: { exitCode: 0, stdout: out, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('fs.exists', (_, e) => ({ value: options.jjAt !== undefined && e.path === `${options.jjAt}/.jj` }))
  on('session.cwd', () => ({ value: '/repo/sub' }))
  on('command.register', () => ({ value: { command: 'kit-guard' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('tool.call', () => ({ result: { stdout: 'ran' } }))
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

test('the banner lists machines and secret names, then folds to a line', async ($, on) => {
  machine(on, { isKit: true, jjAt: '/repo' })
  on('turn.complete', (_, e) => ({ text: e.answer }))
  await $.session.start({ cwd: '/repo/sub', surface: 'terminal', isInteractive: true })

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect((await ui.find({ type: 'Text', text: /^machines/ }))?.text).toContain('m5max, nas')
    expect((await ui.find({ type: 'Text', text: /^secrets/ }))?.text).toContain('ghcr')
    await ui.unmount()
  }

  await $.turn.complete({ answer: 'hi', durationMs: 5, isAborted: false, turnId: 't1', reason: 'answer' })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /^kit ·/ }))?.text).toBe(
    'kit · 2 machines · 1 secrets · guard on (jj repo)',
  )
  await ui.unmount()
})
