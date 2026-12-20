import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { KitBanner, KitDecision } from '../types'
import { RULES, denyText, gitWrites, joinPath, upTheTree } from './guard'

const PLUGIN = 'conch-kit-guard'
const PANE = 'kit-guard'

const banner = atom({ plugin: 'conch-kit-guard', key: 'banner' } as const, null)
const isFolded = atom({ plugin: 'conch-kit-guard', key: 'isFolded' } as const, false)
const lastDeny = atom({ plugin: 'conch-kit-guard', key: 'lastDeny' } as const, null)
const decisions = atom({ plugin: 'conch-kit-guard', key: 'decisions' } as const, [], {
  shape: 'decisions-1',
})

type Engine = EngineInterface

// Names only: kit's own lists, never a value (kit secret list prints none).
async function kitJson($: Engine, args: string[]): Promise<unknown[] | undefined> {
  try {
    const ran = await $.process.run(['kit', ...args, '--json'], { timeoutMs: 8000 })

    if (ran.exitCode !== 0) {
      return undefined
    }
    const list: unknown = JSON.parse(ran.stdout)

    return Array.isArray(list) ? list : undefined
  } catch {
    return undefined
  }
}

function names(list: unknown[] | undefined): string[] {
  return (list ?? []).flatMap(row => {
    const name = typeof row === 'object' && row !== null ? (row as { name?: unknown }).name : undefined

    return typeof name === 'string' ? [name] : []
  })
}

async function hasJj($: Engine, dir: string, cache: Map<string, boolean>): Promise<boolean> {
  const known = cache.get(dir)

  if (known !== undefined) {
    return known
  }
  let found = false

  for (const at of upTheTree(dir)) {
    try {
      if (await $.fs.exists(`${at === '/' ? '' : at}/.jj`)) {
        found = true
        break
      }
    } catch {
      break
    }
  }
  cache.set(dir, found)

  return found
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text
}

// "a, b, c +4" within `room` columns.
function listLine(items: readonly string[], room: number): string {
  let line = ''

  for (const [i, item] of items.entries()) {
    const more = items.length - i
    const next = line === '' ? item : `${line}, ${item}`
    const tail = more > 1 ? ` +${more - 1}` : ''

    if (next.length + tail.length > room && line !== '') {
      return `${line} +${more}`
    }
    line = next
  }

  return line
}

export const register: Register = on => {
  // Whether kit is on this machine at all; null until session.start knows.
  let isKit: boolean | null = null
  const jjDirs = new Map<string, boolean>()

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.command.register({
      name: 'kit-guard',
      description: 'Show the kit guard: its git→jj rules and recent decisions',
    })
    const [hosts, secrets] = await Promise.all([
      kitJson($, ['hosts']),
      kitJson($, ['secret', 'list']),
    ])
    isKit = hosts !== undefined || secrets !== undefined

    if (!isKit) {
      await update($, banner, () => null)

      return started
    }
    const info: KitBanner = {
      machines: names(hosts),
      secrets: names(secrets),
      isJj: await hasJj($, e.cwd, jjDirs),
    }
    await update($, banner, () => info)
    await update($, isFolded, () => false)

    return started
  })

  on('prompt.submit', async ($, e, next) => {
    await update($, lastDeny, () => null)

    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) {
      await update($, isFolded, () => true)
    }

    return next(e)
  })

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    if (isKit === false) {
      return next(e)
    }
    const writes = gitWrites(e.command)

    if (writes.length === 0) {
      return next(e)
    }
    const base = await $.session.cwd()

    for (const write of writes) {
      if (await hasJj($, joinPath(base, write.dir), jjDirs)) {
        const decision: KitDecision = {
          at: await $.clock.now(),
          verdict: 'deny',
          sub: write.sub,
          command: clip(write.segment, 200),
          instead: write.instead,
        }
        await update($, decisions, list => [...list, decision].slice(-50))
        await update($, lastDeny, () => decision)

        return { deny: denyText(write) }
      }
    }
    const allowed: KitDecision = {
      at: await $.clock.now(),
      verdict: 'allow',
      sub: writes[0]?.sub ?? 'git',
      command: clip(e.command, 200),
    }
    await update($, decisions, list => [...list, allowed].slice(-50))

    return next(e)
  }).catch(($, e, next) => {
    // A guard that broke lets the command through: kit's own PreToolUse hook,
    // where installed, still stands beneath.
    $.ui.log(`${PLUGIN}: guard failed, the command was not checked`, { to: 'debug' })

    return next(e)
  })

  on('command.run', { command: 'kit-guard' }, async $ => {
    const opened = await $.ui.open({ id: PANE, title: 'kit guard' })

    return { text: opened.isPlaced ? 'kit guard pane opened.' : `kit guard: ${RULES.length} git→jj rules.` }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const info = await read($, banner)

    if (info === null || e.props.hasSurvey) {
      return next(e)
    }
    const { Box, Text } = $.ui.resolve(e)
    const room = Math.max(20, e.props.bodyColumns - 2)
    const deny = await read($, lastDeny)
    const guard = info.isJj ? 'guard on (jj repo)' : 'guard idle (no .jj here)'
    const denyRow =
      deny === null ? null : (
        <Text color="warning">
          {clip(`✗ git ${deny.sub} denied → ${deny.instead ?? ''}`, room)}
        </Text>
      )

    if (await read($, isFolded)) {
      return (
        <Box flexDirection="column">
          <Text dimColor>
            {clip(`kit · ${info.machines.length} machines · ${info.secrets.length} secrets · ${guard}`, room)}
          </Text>
          {denyRow}
        </Box>
      )
    }

    return (
      <Box flexDirection="column">
        <Text>
          <Text color="claude">kit</Text>
          <Text dimColor> · {guard}</Text>
        </Text>
        <Text dimColor>{`machines  ${listLine(info.machines, room - 10)}`}</Text>
        <Text dimColor>{`secrets   ${listLine(info.secrets, room - 24)}  (names only)`}</Text>
        {denyRow}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const info = await read($, banner)
    const list = await read($, decisions)
    const room = Math.max(20, e.props.bodyColumns - 2)
    const now = await $.clock.now()

    return (
      <Box flexDirection="column">
        <Text bold>Rules</Text>
        {info === null && <Text dimColor>kit is not installed here: the guard is off.</Text>}
        {info !== null && !info.isJj && <Text dimColor>No .jj above this folder: git writes pass.</Text>}
        {RULES.map(rule => (
          <Text dimColor>{clip(`git ${rule.sub} → ${rule.instead}`, room)}</Text>
        ))}
        <Text bold>Recent decisions</Text>
        {list.length === 0 && <Text dimColor>None yet.</Text>}
        {list
          .slice(-12)
          .reverse()
          .map(d => (
            <Text color={d.verdict === 'deny' ? 'error' : 'success'}>
              {clip(`${d.verdict === 'deny' ? '✗' : '✓'} ${Math.round((now - d.at) / 60000)}m  ${d.command}`, room)}
            </Text>
          ))}
      </Box>
    )
  })
}
