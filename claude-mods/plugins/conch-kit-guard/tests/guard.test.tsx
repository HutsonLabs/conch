import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { mentionsVcs, parseDenied, parseRules } from '../hooks/guard'

const RULES = JSON.stringify({ rules: [{ sub: 'commit', instead: 'use jj' }], reads: ['status', 'log'] })
const deny = (sub: string, segment: string, advice: string, jj?: string) =>
  JSON.stringify({ verdict: 'deny', reason: `kit: no ${sub}`, sub, segment, advice, ...(jj === undefined ? {} : { jj }) })

// The engine beneath: kit installed (or not).
function machine(on: On, options: { isKit: boolean; isOld?: true; isBroken?: true }) {
  const asked: { tool_name: string; tool_input: { command: string }; cwd: string }[] = []
  mock.clock(on, { now: 1_000_000 })
  on('ui.log', () => ({ value: undefined }))
  on('process.run', (_, e) => {
    const ok = (stdout: string) => ({ value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })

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

    throw new Error(`kit ${e.argv.join(' ')}`)
  })
  on('session.cwd', () => ({ value: '/repo/sub' }))
  on('command.register', () => ({ value: { command: 'kit-guard' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('tool.call', () => ({ result: { stdout: 'ran' } }))

  return { asked }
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
})

test("kit's deny is the mod's, word for word, and what it allows runs", async ($, on) => {
  const { asked } = machine(on, { isKit: true })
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

test('an older kit, or one that fails, leaves the command to its own hook', async ($, on) => {
  const { asked } = machine(on, { isKit: true, isOld: true })
  await $.session.start({ cwd: '/repo/sub', surface: 'terminal', isInteractive: true })
  expect((await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })).deny).toBeUndefined()
  expect(asked).toEqual([])
})

test('a kit that dies on one command lets that one through', async ($, on) => {
  machine(on, { isKit: true, isBroken: true })
  await $.session.start({ cwd: '/repo/sub', surface: 'terminal', isInteractive: true })
  expect((await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })).deny).toBeUndefined()
})

test('without kit the mod does nothing: no guard', async ($, on) => {
  machine(on, { isKit: false })
  await $.session.start({ cwd: '/repo/sub', surface: 'terminal', isInteractive: true })

  const ran = await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })
  expect(ran.deny).toBeUndefined()
})
