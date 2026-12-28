import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { KitDecision } from '../types'
import { mentionsVcs, parseDenied, parseRules } from './guard'
import type { Denied } from './guard'
import { clip } from './text'
import { drawBeacon, sidebarChanged, startSidebar } from './sidebar'

const PLUGIN = 'conch-kit-guard'

// kit's rules; null while a kit that can say them isn't known.
const rules = atom({ plugin: 'conch-kit-guard', key: 'rules' } as const, null)
const lastDeny = atom({ plugin: 'conch-kit-guard', key: 'lastDeny' } as const, null)
const decisions = atom({ plugin: 'conch-kit-guard', key: 'decisions' } as const, [], {
  shape: 'decisions-1',
})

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

const denied = (d: KitDecision) => ({ command: d.command, jj: d.jj ?? null, instead: d.instead ?? null, at: d.at })

async function card($: Engine): Promise<Record<string, unknown>> {
  const deny = await read($, lastDeny)

  return {
    deny: deny === null ? null : denied(deny),
    decisions: (await read($, decisions)).slice(-6).map(denied),
  }
}

// The card's Use (the jj command into the prompt, for the person to send)
// and Dismiss.
async function onCard($: Engine, action: string): Promise<void> {
  if (action === 'use') {
    const jj = ((await read($, lastDeny)) ?? (await read($, decisions)).filter(d => d.verdict === 'deny').at(-1))?.jj

    if (jj !== undefined) {
      await $.prompt.fill({ text: `!${jj}`, mode: 'replace' })
    }
  }

  if (action === 'use' || action === 'dismiss') {
    await update($, lastDeny, () => null)
  }
}

export const register: Register = on => {
  drawBeacon(on)
  on('state.set', { plugin: 'conch-kit-guard', key: ['lastDeny', 'decisions'] }, async ($, e, next) => {
    const done = await next(e)
    sidebarChanged()

    return done
  }).catch(($, e, next) => next(e))

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await loadRules($)

    // Without a kit that can say its rules there is nothing to show.
    if (e.isInteractive && (await read($, rules)) !== null) {
      startSidebar($, {
        mod: 'conch-kit-guard',
        report: () => card($),
        act: action => onCard($, action),
      })
    }

    return started
  })

  on('prompt.submit', async ($, e, next) => {
    await update($, lastDeny, () => null)

    return next(e)
  })

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    // A subagent may work in a folder of its own (a worktree), which a mod is
    // not told: kit's own hook, beneath, has it and decides alone.
    if (e.agentId !== undefined || !mentionsVcs(e.command) || (await read($, rules)) === null) {
      return next(e)
    }
    const denied = await askKit($, e.command)

    if (denied === undefined) {
      return next(e)
    }
    const decision: KitDecision = {
      at: await $.clock.now(),
      verdict: 'deny',
      sub: denied.sub,
      command: clip(denied.segment, 200),
      instead: denied.instead,
      ...(denied.jj === undefined ? {} : { jj: denied.jj }),
    }
    await update($, decisions, list => [...list, decision].slice(-50))
    await update($, lastDeny, () => decision)

    return { deny: denied.reason }
  }).catch(($, e, next) => {
    // One that couldn't ask lets the command through: kit's own PreToolUse
    // hook still stands beneath.
    $.ui.log(`${PLUGIN}: guard failed, the command was not checked`, { to: 'debug' })

    return next(e)
  })

}
