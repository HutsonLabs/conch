import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import { mentionsVcs, parseDenied, parseRules } from './guard'
import type { Denied } from './guard'

const PLUGIN = 'conch-kit-guard'

// kit's rules; null while a kit that can say them isn't known.
const rules = atom({ plugin: 'conch-kit-guard', key: 'rules' } as const, null)

type Engine = EngineInterface

async function loadRules($: Engine): Promise<void> {
  const ran = await $.process.run(['kit', 'hook', 'guard', '--rules'], { stdin: '', timeoutMs: 5000 }).catch(() => undefined)
  const said = ran?.exitCode === 0 ? parseRules(ran.stdout) : undefined
  await update($, rules, () => said ?? null)
}

// kit's guard on a command, from the folder its own hook would be given.
// Undefined where it allows it, and where it couldn't be asked: the hook
// beneath still decides then.
async function askKit($: Engine, command: string): Promise<Denied | undefined> {
  const cwd = await $.session.cwd()
  const stdin = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd })
  const ran = await $.process.run(['kit', 'hook', 'guard', '--explain'], { stdin, timeoutMs: 5000 })

  return ran.exitCode === 0 ? parseDenied(ran.stdout) : undefined
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await loadRules($)

    return started
  })

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    // A subagent may work in a folder of its own (a worktree), which a mod is
    // not told: kit's own hook, beneath, has it and decides alone.
    if (e.agentId !== undefined || !mentionsVcs(e.command) || (await read($, rules)) === null) {
      return next(e)
    }
    const denied = await askKit($, e.command)

    // Claude reads kit's reason, the jj command in it, and goes on by itself.
    return denied === undefined ? next(e) : { deny: denied.reason }
  }).catch(($, e, next) => {
    // One that couldn't ask lets the command through: kit's own PreToolUse
    // hook still stands beneath.
    $.ui.log(`${PLUGIN}: guard failed, the command was not checked`, { to: 'debug' })

    return next(e)
  })

}
