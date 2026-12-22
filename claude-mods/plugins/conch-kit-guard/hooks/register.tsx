import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, Timer } from 'claude-code'

import type { KitBanner, KitDecision } from '../types'
import { RULES, denyText, gitWrites, jjCommand, joinPath, upTheTree } from './guard'
import { BAND, INK, clip } from './look'
import { drawBeacon, openByItself, paneAsked, pinStatus, sidebarChanged, startSidebar } from './sidebar'

const PLUGIN = 'conch-kit-guard'
const PANE = 'kit-guard'
// The banner folds to a line this long after the session starts (or at the
// first prompt, whichever comes first).
const FOLD_MS = 2500

const banner = atom({ plugin: 'conch-kit-guard', key: 'banner' } as const, null)
const isFolded = atom({ plugin: 'conch-kit-guard', key: 'isFolded' } as const, false)
const lastDeny = atom({ plugin: 'conch-kit-guard', key: 'lastDeny' } as const, null)
const decisions = atom({ plugin: 'conch-kit-guard', key: 'decisions' } as const, [], {
  shape: 'decisions-1',
})
const isPaneClosed = atom({ plugin: 'conch-kit-guard', key: 'isPaneClosed' } as const, false)

// A card in Conch's sidebar stands in for the mod's rows, panes and status line.
const inSidebar = atom({ plugin: 'conch-kit-guard', key: 'inSidebar' } as const, false)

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

// `@ kxryzmor · agent-aa50@ · trunk main`: where this workspace stands, read
// without snapshotting the working copy (no lock taken, nothing changed).
export function changeLine(at: string, trunk: string): string | undefined {
  const [change, copies] = at.trim().split('\t')

  if (change === undefined || change === '') {
    return undefined
  }
  const parts = [`@ ${change}`]

  if (copies !== undefined && copies.trim() !== '') {
    parts.push(copies.trim())
  }

  if (trunk.trim() !== '') {
    parts.push(`trunk ${trunk.trim().replace(/\*$/, '')}`)
  }

  return parts.join(' · ')
}

async function jjChange($: Engine, cwd: string): Promise<string | undefined> {
  try {
    const at = await $.process.run(
      ['jj', 'log', '-r', '@', '--no-graph', '--ignore-working-copy', '-T', 'change_id.shortest(8) ++ "\\t" ++ working_copies ++ "\\n"'],
      { timeoutMs: 5000, cwd },
    )
    const trunk = await $.process.run(['jj', 'log', '-r', 'trunk()', '--no-graph', '--ignore-working-copy', '-T', 'bookmarks ++ "\\n"'], {
      timeoutMs: 5000,
      cwd,
    })

    return at.exitCode === 0 ? changeLine(at.stdout, trunk.exitCode === 0 ? trunk.stdout : '') : undefined
  } catch {
    return undefined
  }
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

// "a, b, c +4" within `room` columns.
function listLine(items: readonly string[], room: number): string {
  let line = ''

  for (const [i, item] of items.entries()) {
    const more = items.length - i
    const next = line === '' ? item : `${line} · ${item}`
    const tail = more > 1 ? ` +${more - 1}` : ''

    if (next.length + tail.length > room && line !== '') {
      return `${line} +${more}`
    }
    line = next
  }

  return line
}

let foldTimer: Timer | undefined

async function fold($: Engine): Promise<void> {
  foldTimer?.cancel()
  foldTimer = undefined

  if (!(await read($, isFolded))) {
    await update($, isFolded, () => true)
  }
}

const denied = (d: KitDecision) => ({ command: d.command, jj: d.jj ?? null, instead: d.instead ?? null, at: d.at })

// Counts, not names, of what kit keeps.
async function card($: Engine): Promise<Record<string, unknown>> {
  const info = await read($, banner)
  const deny = await read($, lastDeny)
  const cwd = await $.session.cwd()
  const list = (await read($, decisions)).filter(d => d.verdict === 'deny')

  return {
    state: info?.isJj === true ? 'on' : 'idle',
    repo: cwd.split('/').pop() ?? cwd,
    path: cwd.replace(/^\/(?:Users|home)\/[^/]+/, '~'),
    change: info?.change ?? '',
    machines: info?.machines.length ?? 0,
    secrets: info?.secrets.length ?? 0,
    deny: deny === null ? null : denied(deny),
    decisions: list.slice(-6).map(denied),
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
  on('state.set', { plugin: 'conch-kit-guard', key: ['banner', 'lastDeny', 'decisions'] }, async ($, e, next) => {
    const done = await next(e)
    sidebarChanged()

    return done
  }).catch(($, e, next) => next(e))

  // Whether kit is on this machine at all; null until session.start knows.
  let isKit: boolean | null = null
  const jjDirs = new Map<string, boolean>()

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.command.register({
      name: 'kit-guard',
      description: 'Show the kit guard: its git→jj rules and recent decisions',
    })
    const [hosts, secrets] = await Promise.all([kitJson($, ['hosts']), kitJson($, ['secret', 'list'])])
    isKit = hosts !== undefined || secrets !== undefined

    if (!isKit) {
      await update($, banner, () => null)

      return started
    }
    const isJj = await hasJj($, e.cwd, jjDirs)
    const change = isJj ? await jjChange($, e.cwd) : undefined
    const info: KitBanner = {
      machines: names(hosts),
      secrets: names(secrets),
      isJj,
      ...(change === undefined ? {} : { change }),
    }
    await update($, banner, () => info)
    await update($, isFolded, () => false)
    pinStatus($, isJj ? '⛭ kit guard on' : '⛭ kit guard idle (no .jj)')
    if (e.isInteractive) {
      startSidebar($, {
        mod: 'conch-kit-guard',
        report: () => card($),
        act: action => onCard($, action),
        onShown: async isShown => {
          await update($, inSidebar, () => isShown)
        },
      })
    }

    // A moment to read, then a line.
    foldTimer?.cancel()
    foldTimer = $.clock.after(FOLD_MS, () => {
      void fold($)
    })

    return started
  })

  on('prompt.submit', async ($, e, next) => {
    await update($, lastDeny, () => null)
    await fold($)

    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) {
      await fold($)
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
        const jj = jjCommand(write)
        const decision: KitDecision = {
          at: await $.clock.now(),
          verdict: 'deny',
          sub: write.sub,
          command: clip(write.segment, 200),
          instead: write.instead,
          ...(jj === undefined ? {} : { jj }),
        }
        await update($, decisions, list => [...list, decision].slice(-50))
        await update($, lastDeny, () => decision)

        // The guard's pane opens by itself on a deny (where the terminal has
        // room; narrower, the band's deny row carries it), unless closed.
        if (!(await read($, isPaneClosed))) {
          await openByItself($, { id: PANE, title: 'kit guard' }).catch(() => undefined)
        }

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
    await update($, isPaneClosed, () => false)
    paneAsked(PANE)
    // Asked: placed at any width; `focus` brings its tab to the front.
    const opened = await $.ui.open({ id: PANE, title: 'kit guard', focus: true })

    return { text: opened.isPlaced ? 'kit guard pane opened.' : `kit guard: ${RULES.length} git→jj rules.` }
  })

  on('ui.close', async ($, e, next) => {
    if (e.id === PANE && e.origin.kind === 'person') {
      await update($, isPaneClosed, () => true)
    }

    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const info = await read($, banner)

    if (info === null || e.props.hasSurvey || (await read($, inSidebar))) {
      return next(e)
    }
    const { Box, Button, Text } = $.ui.resolve(e)
    const width = e.props.bodyColumns
    const room = Math.max(20, width - 2)
    const deny = await read($, lastDeny)
    const guard = info.isJj ? 'guard on' : 'guard idle (no .jj here)'
    const at = info.change?.split(' · ')[0]
    const denyRow =
      deny === null ? null : (
        <Box gap={1} width={width}>
          <Text>
            <Text color={INK.yellow}>{'  ↳ in a jj repo:'}</Text>
            <Text bold>{` ${clip(deny.jj ?? `git ${deny.sub} → ${deny.instead ?? ''}`, Math.max(16, room - 48))}`}</Text>
          </Text>
          {deny.jj !== undefined && (
            <Button
              key="use"
              label="⇥ Use"
              variant="primary"
              hotkey="u"
              onPress={async () => {
                // Into the prompt as a shell line (`!`), for the person to send.
                await $.prompt.fill({ text: `!${deny.jj ?? ''}`, mode: 'replace' })
                await update($, lastDeny, () => null)
              }}
            />
          )}
          {deny.jj !== undefined && (
            <Button key="copy" label="Copy jj command" hotkey="c" onPress={() => $.ui.copy({ text: deny.jj ?? '' })} />
          )}
          <Button key="dismiss" label="Dismiss" role="dismiss" onPress={() => update($, lastDeny, () => null)} />
        </Box>
      )

    if (await read($, isFolded)) {
      const parts = [`${info.machines.length} machines`, `${info.secrets.length} secrets`, ...(info.isJj && at !== undefined ? [`jj ${at}`] : []), guard]

      return (
        <Box flexDirection="column" width={width}>
          <Box backgroundColor={BAND.quiet} width={width}>
            <Text>
              <Text color={INK.green}>{' ⛭ '}</Text>
              kit
              <Text dimColor>{clip(` · ${parts.join(' · ')}`, room - 6)}</Text>
            </Text>
          </Box>
          {denyRow}
        </Box>
      )
    }

    return (
      <Box flexDirection="column" width={width}>
        <Box backgroundColor={BAND.quiet} justifyContent="space-between" width={width}>
          <Text>
            <Text color={INK.green}>{' ⛭ '}</Text>
            <Text bold>kit</Text>
            <Text dimColor>{` · ${guard}`}</Text>
          </Text>
          {room > 70 && <Text dimColor>folds to a line in a moment </Text>}
        </Box>
        <Box backgroundColor={BAND.quiet} width={width}>
          <Text>
            <Text dimColor>{'   machines  '}</Text>
            {listLine(info.machines, room - 14)}
          </Text>
        </Box>
        <Box backgroundColor={BAND.quiet} width={width}>
          <Text>
            <Text dimColor>{'   secrets   '}</Text>
            {listLine(info.secrets, room - 30)}
            <Text dimColor> (names only)</Text>
          </Text>
        </Box>
        {info.isJj && info.change !== undefined && (
          <Box backgroundColor={BAND.quiet} width={width}>
            <Text>
              <Text dimColor>{'   repo      '}</Text>
              {clip(`jj · ${info.change}`, room - 14)}
            </Text>
          </Box>
        )}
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
        {info?.change !== undefined && <Text dimColor>{clip(`jj · ${info.change}`, room)}</Text>}
        {RULES.map(rule => (
          <Text>
            <Text color={INK.red}>{' ✗ '}</Text>
            <Text dimColor>{clip(`git ${rule.sub} → ${rule.instead}`, room - 3)}</Text>
          </Text>
        ))}
        <Text>
          <Text color={INK.green}>{' ✓ '}</Text>
          <Text dimColor>read-only git (status, diff, log, show)</Text>
        </Text>
        <Text bold>Recent decisions</Text>
        {list.length === 0 && <Text dimColor> none yet</Text>}
        {list
          .slice(-12)
          .reverse()
          .map(d => (
            <Box flexDirection="column">
              <Text color={d.verdict === 'deny' ? INK.red : INK.green}>
                {clip(` ${d.verdict === 'deny' ? '✗' : '✓'} ${Math.round((now - d.at) / 60000)}m  ${d.command}`, room)}
              </Text>
              {d.jj !== undefined && <Text dimColor>{clip(`   → ${d.jj}`, room)}</Text>}
            </Box>
          ))}
        <Text dimColor>in-process · no kit call per hook</Text>
      </Box>
    )
  })
}
