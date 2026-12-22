import { expect, mock, test } from 'claude-code/testing'
import { mockLink, settle } from './link'
import type { On } from 'claude-code'

const start = { cwd: '/Users/me/code/conch', surface: 'terminal', isInteractive: true } as const
const BAND = {
  plugin: 'conch-kit-guard',
  component: 'AbovePrompt',
  surface: 'terminal',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 4, bodyColumns: 120, scroll: { offset: 0, bodyRows: 4 }, view: {} },
} as const

function machine(on: On) {
  const link = mockLink(on)
  const status: (string | undefined)[] = []
  const opened: string[] = []
  const clock = mock.clock(on, { now: 1_000_000 })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', (_, e) => ({ value: { name: e.name } }) as never)
  on('session.cwd', () => ({ value: '/Users/me/code/conch' }))
  on('session.id', () => ({ value: '0123456789abcdef' }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.status', (_, e) => {
    status.push(e.text)

    return { value: undefined }
  })
  on('ui.open', (_, e) => {
    opened.push(e.id)

    return { value: { isPlaced: true } }
  })
  on('ui.close', () => ({ value: undefined }))
  on('process.run', (_, e) => {
    const said =
      e.argv[0] === 'jj'
        ? e.argv.includes('@')
          ? 'kxryzmor\t\n'
          : 'main\n'
        : e.argv.includes('--rules')
          ? '{"rules": [{"sub": "commit", "instead": "use jj"}], "reads": []}'
          : e.argv.includes('--explain')
            ? '{"verdict": "deny", "reason": "no", "sub": "git commit", "segment": "git commit -m x", "advice": "use jj", "jj": "jj commit -m x"}'
            : JSON.stringify([{ name: 'ghcr-token' }])

    return { value: { exitCode: 0, stdout: said, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('fs.exists', (_, e) => ({ value: e.path === '/Users/me/code/conch/.jj' }))
  on('prompt.fill', (_, e) => {
    filled.push(e.text)

    return { isFilled: true } as never
  })

  return { link, clock, status, opened }
}

const filled: string[] = []

test('in the sidebar: a deny is on the card, and Use puts the jj command in the prompt', async ($, on) => {
  const { link, clock, status, opened } = machine(on)
  await $.session.start(start)
  await settle(clock)
  expect(link.reports.at(-1)).toMatchObject({ state: 'on', repo: 'conch', path: '~/code/conch', machines: 1, secrets: 1, deny: null })
  // Counts alone: not even a secret's name.
  expect(JSON.stringify(link.reports)).not.toContain('ghcr-token')
  link.shown(true)
  await settle(clock)
  expect(status.at(-1)).toBeUndefined()
  const ran = await $.tool.call({ tool: 'Bash', command: 'git commit -m "x"' })
  expect(ran.deny).toBeDefined()
  await settle(clock)
  const deny = link.reports.at(-1)?.deny as { command: string; jj: string }
  expect(deny.command).toContain('git commit')
  expect(opened).toEqual([])
  const band = await $.ui.mount(BAND)
  expect(await band.find({ type: 'Button', key: 'dismiss' })).toBeUndefined()
  await band.unmount()
  link.act('use')
  await settle(clock)
  expect(filled).toEqual([`!${deny.jj}`])
  expect(link.reports.at(-1)?.deny).toBeNull()
})
