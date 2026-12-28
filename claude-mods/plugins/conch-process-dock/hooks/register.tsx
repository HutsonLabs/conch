import { atom, read, update } from 'claude-code'
import type { Child, EngineInterface, Register, Timer } from 'claude-code'

import type { DockProc } from '../types'
import { DEFAULT_READY, feed, portOf, safeRegex, takeover, uniqueName, urlOf, urlPort } from './dock'
import { BAND, INK, clip, clock } from './look'
import { drawBeacon, keepShown, openByItself, paneAsked, pinStatus, sidebarChanged, startSidebar } from './sidebar'

const PANE = 'process-dock'
const KEEP_LINES = 400

const procs = atom({ plugin: 'conch-process-dock', key: 'procs' } as const, [], { shape: 'procs-1' })
const logs = atom({ plugin: 'conch-process-dock', key: 'logs' } as const, {})
const selected = atom({ plugin: 'conch-process-dock', key: 'selected' } as const, null)
const now = atom({ plugin: 'conch-process-dock', key: 'now' } as const, 0)
const isPaneClosed = atom({ plugin: 'conch-process-dock', key: 'isPaneClosed' } as const, false)

// A card in Conch's sidebar stands in for the mod's rows, panes and status line.
const inSidebar = atom({ plugin: 'conch-process-dock', key: 'inSidebar' } as const, false)

type Engine = EngineInterface

// `dev :5173`: the name, and the port it serves on where known.
export function label(p: Pick<DockProc, 'name' | 'port'>): string {
  return p.port === undefined ? p.name : `${p.name} :${p.port}`
}

// The pinned status line: each live process, newest last.
export function statusText(list: readonly DockProc[]): string | undefined {
  const live = list.filter(p => p.status !== 'stopped')

  if (live.length === 0) {
    return undefined
  }

  return live
    .slice(-3)
    .map(p => (p.status === 'ready' ? `● ${label(p)}` : p.status === 'starting' ? `◌ ${p.name} starting` : `✗ ${p.name} exited`))
    .join(' · ')
}

let ticker: Timer | undefined

// Keeps the status line and the uptime clock in step with the processes.
async function refreshLive($: Engine): Promise<void> {
  const list = await read($, procs)
  pinStatus($, statusText(list))
  const isRunning = list.some(p => p.status === 'starting' || p.status === 'ready')

  if (isRunning && ticker === undefined) {
    const t = await $.clock.now()
    await update($, now, () => t)
    ticker = $.clock.every(1000, () => {
      void $.clock.now().then(t => update($, now, () => t))
    })
  } else if (!isRunning) {
    ticker?.cancel()
    ticker = undefined
  }
}

// The dock's pane opens by itself when it takes a process over, where the
// terminal has room (unasked: from 144 columns, 110 once the person opened
// it; narrower, it waits undrawn and the chip row carries the process).
// Never again once the person closed it.
async function openUnasked($: Engine, name: string): Promise<void> {
  if (await read($, isPaneClosed)) {
    return
  }
  await update($, selected, () => name)
  await openByItself($, { id: PANE, title: await paneTitle($) })
}

// `dev · bun run dev`: the pane's tab names the process it shows.
async function paneTitle($: Engine): Promise<string> {
  const list = await read($, procs)
  const name = await read($, selected)
  const pick = list.find(p => p.name === name) ?? list.at(-1)

  return pick === undefined ? 'Process dock' : clip(`${pick.name} · ${pick.command}`, 60)
}

// What only this load holds: the open child of each name and its lines.
// `startedAt` names the run: what an earlier run (or an earlier load) of the
// same name reports never lands on a later one.
type Running = { token: Child; startedAt: number; lines: string[]; carry: string; isStopping: boolean }
const running = new Map<string, Running>()
let flushTimer: Timer | undefined

async function setProc($: Engine, name: string, change: (p: DockProc) => DockProc): Promise<void> {
  const was = (await read($, procs)).find(p => p.name === name)
  const list = await update($, procs, all => all.map(p => (p.name === name ? change(p) : p)))
  // Said here too: a write from a timer raises no state.set of the mod's own.
  sidebarChanged()
  const is = list.find(p => p.name === name)

  if (was?.status !== is?.status || was?.port !== is?.port) {
    await refreshLive($)
  }
}

// Log lines reach the state (and the pane) at most a few times a second.
function scheduleFlush($: Engine): void {
  flushTimer ??= $.clock.after(400, () => {
    flushTimer = undefined
    const snapshot: Record<string, string[]> = {}

    for (const [name, r] of running) {
      snapshot[name] = r.lines.slice(-KEEP_LINES)
    }
    void update($, logs, was => ({ ...was, ...snapshot }))
  })
}

async function pump($: Engine, name: string, r: Running, ready: RegExp | undefined): Promise<void> {
  for (;;) {
    let piece

    try {
      piece = await $.process.read({ token: r.token })
    } catch {
      // The token ended under the read (the load holding it is going).
      piece = { exit: { code: null, signal: 'lost' } }
    }

    if ('exit' in piece) {
      if (r.carry !== '') {
        r.lines.push(r.carry)
      }

      if (running.get(name) === r) {
        running.delete(name)
      }
      const code = piece.exit.code
      const signal = piece.exit.signal ?? null
      const endedAt = await $.clock.now()
      const isThisRun = (await read($, procs)).find(p => p.name === name)?.startedAt === r.startedAt

      if (!isThisRun) {
        return
      }
      await setProc($, name, p => ({ ...p, status: r.isStopping ? 'stopped' : 'exited', exitCode: code, exitSignal: signal, endedAt, lineCount: r.lines.length }))
      await update($, logs, was => ({ ...was, [name]: r.lines.slice(-KEEP_LINES) }))

      if (!r.isStopping) {
        $.ui.toast(`dock: ${name} exited${code === null ? '' : ` (${code})`}`)
      }

      return
    }
    const text = 'text' in piece ? piece.text : ''
    const fed = feed(r.carry, text)
    r.carry = fed.carry

    if (fed.lines.length === 0) {
      continue
    }
    r.lines.push(...fed.lines)

    if (r.lines.length > KEEP_LINES * 2) {
      r.lines.splice(0, r.lines.length - KEEP_LINES)
    }
    const url = fed.lines.map(urlOf).find(u => u !== undefined)
    const isReady = ready !== undefined && fed.lines.some(line => ready.test(line))
    const t = await $.clock.now()
    await setProc($, name, p => (p.startedAt !== r.startedAt ? p : {
      ...p,
      lineCount: p.lineCount + fed.lines.length,
      ...(p.url === undefined && url !== undefined ? { url, port: urlPort(url) ?? p.port } : {}),
      ...(p.status === 'starting' && isReady ? { status: 'ready' as const, readyAt: t } : {}),
    }))
    scheduleFlush($)
  }
}

export type StartSpec = { name: string; command: string; cwd?: string; ready?: string }

async function start($: Engine, spec: StartSpec): Promise<DockProc> {
  await stop($, spec.name)
  const cwd = spec.cwd ?? (await $.session.cwd())
  const readySource = spec.ready ?? DEFAULT_READY
  const proc: DockProc = {
    name: spec.name,
    command: spec.command,
    cwd,
    status: 'starting',
    ready: readySource,
    startedAt: await $.clock.now(),
    lineCount: 0,
    ...(portOf(spec.command) === undefined ? {} : { port: portOf(spec.command) }),
  }
  // Unbuffered where a runtime allows it, so ready lines arrive as printed.
  const env = { PYTHONUNBUFFERED: '1', NO_COLOR: '1' }
  const opened = await $.process.open({ argv: ['/bin/sh', '-c', spec.command], cwd, env })
  const r: Running = { token: opened.token, startedAt: proc.startedAt, lines: [], carry: '', isStopping: false }
  running.set(spec.name, r)
  const started: DockProc = { ...proc, ...(opened.pid === undefined ? {} : { pid: opened.pid }) }
  await update($, procs, list => [...list.filter(p => p.name !== spec.name), started])
  sidebarChanged()
  await update($, logs, was => ({ ...was, [spec.name]: [] }))
  await refreshLive($)
  void pump($, spec.name, r, safeRegex(readySource))

  return started
}

async function stop($: Engine, name: string): Promise<boolean> {
  const r = running.get(name)

  if (r === undefined) {
    return false
  }
  r.isStopping = true

  try {
    await $.process.signal({ token: r.token, signal: 'SIGTERM', to: 'group' })
  } catch {
    // Gone already.
  }
  // Give it a few seconds, then make sure.
  for (let i = 0; i < 30 && running.has(name); i += 1) {
    await $.clock.sleep(100)
  }

  if (running.has(name)) {
    try {
      await $.process.signal({ token: r.token, signal: 'SIGKILL', to: 'group' })
      await $.process.close({ token: r.token })
    } catch {
      // Gone already.
    }
    running.delete(name)
    await setProc($, name, p => ({ ...p, status: 'stopped' }))
  }

  return true
}

async function restart($: Engine, name: string): Promise<DockProc | undefined> {
  const p = (await read($, procs)).find(x => x.name === name)

  return p === undefined ? undefined : start($, { name: p.name, command: p.command, cwd: p.cwd, ready: p.ready })
}

// How soon after an ending by a signal a fresh load counts it as its own.
const REVIVE_MS = 15_000

// The processes a load that went away was running. A reload of the mod (an
// edit of its folder) or a lost hooks worker ends every child the old load
// held (`$.process.open`'s rule) and runs session.start again in the new one:
// what the old load still listed as up, or saw end by a signal it did not
// send just now, was ended under the person, not by them.
export function lostOnReload(list: readonly DockProc[], isHeld: (name: string) => boolean, now: number): DockProc[] {
  return list.filter(
    p =>
      !isHeld(p.name) &&
      (p.status === 'starting' ||
        p.status === 'ready' ||
        (p.status === 'exited' && p.exitCode === null && p.exitSignal != null && p.endedAt !== undefined && now - p.endedAt < REVIVE_MS)),
  )
}

// Starts again what the last load lost, so editing a mod never leaves the
// person's dev server down behind a stale "ready" or an "exited" it didn't do.
async function revive($: Engine): Promise<void> {
  const lost = lostOnReload(await read($, procs), name => running.has(name), await $.clock.now())

  for (const p of lost) {
    await restart($, p.name)
  }

  if (lost.length > 0) {
    $.ui.toast(`dock: restarted ${lost.map(p => p.name).join(', ')} (the mod reloaded, which ends the processes it held)`)
  }
}

function tail(lines: readonly string[], n: number): string {
  return lines.slice(-n).join('\n')
}

function describe(p: DockProc): string {
  const where = p.url === undefined ? '' : ` at ${p.url}`

  return p.status === 'exited' ? `${p.name} exited (${p.exitCode ?? 'signal'})` : `${p.name} is ${p.status}${where}`
}

// Waits until the log matches or the time is up; the matching line, if any.
async function waitFor($: Engine, name: string, pattern: RegExp, timeoutMs: number): Promise<string | undefined> {
  const until = (await $.clock.now()) + timeoutMs

  for (;;) {
    const lines = running.get(name)?.lines ?? (await read($, logs))[name] ?? []
    const hit = lines.find(line => pattern.test(line))

    if (hit !== undefined) {
      return hit
    }

    if (!running.has(name) || (await $.clock.now()) >= until) {
      return undefined
    }
    await $.clock.sleep(250)
  }
}

// A plugin tool's result is the text the model reads.
function answer(text: string) {
  return { result: text }
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

async function card($: Engine): Promise<Record<string, unknown>> {
  return {
    procs: (await read($, procs)).slice(-12).map(p => ({
      id: p.name,
      cmd: clip(p.command, 200),
      port: p.port ?? null,
      pid: p.pid ?? null,
      status: p.status,
      since: p.startedAt,
    })),
  }
}

// The card's Restart, Stop and Start: on a process the dock lists.
async function onCard($: Engine, action: string, target: string | undefined): Promise<void> {
  if (target === undefined || !(await read($, procs)).some(p => p.name === target)) {
    return
  }

  if (action === 'stop') {
    await stop($, target)
  } else if (action === 'restart' || action === 'start') {
    await restart($, target)
  }
}

export const register: Register = on => {
  drawBeacon(on)
  keepShown(on)
  on('state.set', { plugin: 'conch-process-dock', key: 'procs' }, async ($, e, next) => {
    const done = await next(e)
    sidebarChanged()

    return done
  }).catch(($, e, next) => next(e))

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.command.register({ name: 'dock', argumentHint: '[name]', description: 'Open the process dock: managed processes and their logs' })
    const named = { name: { type: 'string', description: 'The process name (as dock_start or the Bash takeover named it)' } }
    await $.tool.register({
      name: 'dock_start',
      title: 'Dock: start',
      description:
        'Start a long-running process (dev server, watcher) that the Conch process dock manages: its log is kept, ready detection runs, and the person can restart or stop it. Prefer this over `cmd &` or run_in_background for servers.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'A short name, e.g. "dev"' },
          command: { type: 'string', description: 'The shell command to run' },
          cwd: { type: 'string', description: 'Working directory (default: the session\'s)' },
          ready: { type: 'string', description: 'A regex (case-insensitive) on a log line that means it is ready' },
        },
        required: ['command'],
      },
      isDeferred: false,
      runsCode: true,
    })
    await $.tool.register({
      name: 'dock_wait',
      title: 'Dock: wait',
      description: 'Wait until a docked process logs a line matching a regex (default: its ready pattern), or the timeout passes.',
      inputSchema: {
        type: 'object',
        properties: { ...named, pattern: { type: 'string' }, timeout_sec: { type: 'number', description: 'Default 30' } },
        required: ['name'],
      },
      isDeferred: false,
    })
    await $.tool.register({
      name: 'dock_log',
      title: 'Dock: log',
      description: 'The last lines of a docked process\'s log, with its status. Without a name, lists the docked processes.',
      inputSchema: { type: 'object', properties: { ...named, lines: { type: 'number', description: 'Default 50' } } },
      isDeferred: false,
      isReadOnly: true,
    })
    await $.tool.register({
      name: 'dock_stop',
      title: 'Dock: stop',
      description: 'Stop a docked process (SIGTERM to its group, then SIGKILL).',
      inputSchema: { type: 'object', properties: named, required: ['name'] },
      isDeferred: false,
    })
    if (e.isInteractive) {
      startSidebar($, {
        mod: 'conch-process-dock',
        report: () => card($),
        act: (action, target) => onCard($, action, target),
        onShown: async isShown => {
          await update($, inSidebar, () => isShown)
        },
      })
    }

    // A moment first, for the old load's children to be gone (and their ports free).
    $.clock.after(500, () => {
      void revive($).catch(() => undefined)
    })

    return started
  })

  // A Bash call that backgrounds a server runs as a docked process instead,
  // after the permission check has allowed it.
  on('tool.run', { tool: 'Bash' }, async ($, e, next) => {
    const plan = takeover(e.command, e.run_in_background === true)

    if (plan === undefined) {
      return next(e)
    }
    const names = (await read($, procs)).filter(p => p.status === 'starting' || p.status === 'ready').map(p => p.name)
    const name = uniqueName(plan.name, names)
    const proc = await start($, { name, command: plan.command })
    await openUnasked($, name).catch(() => undefined)
    // A moment for the first lines, so the model reads how it started.
    await waitFor($, name, safeRegex(proc.ready) ?? /$^/, 8000)
    const now = (await read($, procs)).find(p => p.name === name) ?? proc
    const lines = running.get(name)?.lines ?? []

    return {
      result: {
        stdout:
          `conch-process-dock: started as the managed process "${name}" (${describe(now)}), not a shell job; ` +
          `its log is kept by the dock. Use dock_log / dock_wait / dock_stop with name "${name}".` +
          (lines.length === 0 ? '' : `\n--- first output ---\n${tail(lines, 15)}`),
        stderr: '',
        interrupted: false,
      },
    }
  }).catch(($, e, next) => next(e))

  // The dock's own tools, matched by pattern: the build's typings list only
  // the MCP tools connected when the mod last loaded, which these are not yet.
  on('tool.run', { tool: /^mcp__conch-process-dock__dock_start$/ }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>
    const command = str(input.command)

    if (command === undefined) {
      return { deny: 'dock_start needs a command' }
    }
    const want = str(input.name) ?? takeover(`${command} &`, true)?.name ?? 'proc'
    const ready = str(input.ready)

    if (ready !== undefined && safeRegex(ready) === undefined) {
      return { deny: `dock_start: "${ready}" is not a valid regex` }
    }
    const cwd = str(input.cwd)
    const proc = await start($, { name: want, command, ...(cwd === undefined ? {} : { cwd }), ...(ready === undefined ? {} : { ready }) })
    await openUnasked($, want).catch(() => undefined)
    await waitFor($, want, safeRegex(proc.ready) ?? /$^/, 5000)
    const now = (await read($, procs)).find(p => p.name === want) ?? proc

    return answer(`${describe(now)}\n${tail(running.get(want)?.lines ?? [], 20)}`)
  })

  on('tool.run', { tool: /^mcp__conch-process-dock__dock_wait$/ }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>
    const name = str(input.name) ?? ''
    const p = (await read($, procs)).find(x => x.name === name)

    if (p === undefined) {
      return { deny: `dock_wait: no docked process named "${name}"` }
    }
    const pattern = safeRegex(str(input.pattern) ?? p.ready)

    if (pattern === undefined) {
      return { deny: 'dock_wait: the pattern is not a valid regex' }
    }
    const seconds = typeof input.timeout_sec === 'number' ? Math.min(600, Math.max(1, input.timeout_sec)) : 30
    const hit = await waitFor($, name, pattern, seconds * 1000)
    const now = (await read($, procs)).find(x => x.name === name) ?? p

    return answer(
      hit === undefined
        ? `No match in ${seconds}s (${describe(now)}). Last lines:\n${tail(running.get(name)?.lines ?? (await read($, logs))[name] ?? [], 15)}`
        : `Matched: ${hit}\n(${describe(now)})`,
    )
  })

  on('tool.run', { tool: /^mcp__conch-process-dock__dock_log$/ }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>
    const name = str(input.name)
    const list = await read($, procs)

    if (name === undefined) {
      return answer(list.length === 0 ? 'No docked processes.' : list.map(p => `${describe(p)} · ${p.command}`).join('\n'))
    }
    const p = list.find(x => x.name === name)

    if (p === undefined) {
      return { deny: `dock_log: no docked process named "${name}"` }
    }
    const n = typeof input.lines === 'number' ? Math.min(400, Math.max(1, input.lines)) : 50
    const lines = running.get(name)?.lines ?? (await read($, logs))[name] ?? []

    return answer(`${describe(p)} · ${p.command}\n${tail(lines, n)}`)
  })

  on('tool.run', { tool: /^mcp__conch-process-dock__dock_stop$/ }, async ($, e) => {
    const name = str((e as unknown as Record<string, unknown>).name) ?? ''

    return answer((await stop($, name)) ? `Stopped ${name}.` : `${name} was not running.`)
  })

  on('command.run', { command: 'dock' }, async ($, e) => {
    const name = e.args.trim()
    const list = await read($, procs)

    if (name !== '' && list.some(p => p.name === name)) {
      await update($, selected, () => name)
    }
    await update($, isPaneClosed, () => false)
    paneAsked(PANE)
    // Asked: placed at any width, and `focus` brings its tab to the front.
    const opened = await $.ui.open({ id: PANE, title: await paneTitle($), focus: true })

    return { text: opened.isPlaced ? 'Process dock opened.' : `Process dock: ${list.map(describe).join('; ') || 'nothing docked'}.` }
  })

  on('ui.close', async ($, e, next) => {
    if (e.id === PANE && e.origin.kind === 'person') {
      await update($, isPaneClosed, () => true)
    }

    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const list = (await read($, procs)).filter(p => p.status !== 'stopped')

    if (list.length === 0 || e.props.hasSurvey || (await read($, inSidebar))) {
      return next(e)
    }
    const { Box, Button, Text } = $.ui.resolve(e)
    const t = await read($, now)

    return (
      <Box flexDirection="column">
        {list.slice(-3).map(p => {
          const chip =
            p.status === 'ready'
              ? { text: ` ● ${label(p)} ready `, bg: BAND.green, ink: '#87ff87' }
              : p.status === 'exited'
                ? { text: ` ✗ ${p.name} exited${p.exitCode === null || p.exitCode === undefined ? '' : ` ${p.exitCode}`} `, bg: BAND.red, ink: INK.redText }
                : { text: ` ◌ ${label(p)} starting… `, bg: BAND.amberRow, ink: INK.amberBright }
          const facts = [p.pid === undefined ? '' : `pid ${p.pid}`, p.status === 'exited' ? '' : `up ${clock(Math.max(0, t - p.startedAt))}`]
            .filter(x => x !== '')
            .join(' · ')

          return (
            <Box gap={1}>
              <Button
                key={`open-${p.name}`}
                plain
                onPress={async () => {
                  await update($, selected, () => p.name)
                  paneAsked(PANE)
                  await $.ui.open({ id: PANE, title: await paneTitle($), focus: true })
                }}
              >
                <Text backgroundColor={chip.bg} color={chip.ink}>
                  {chip.text}
                </Text>
              </Button>
              <Button key={`restart-${p.name}`} label="Restart" onPress={() => restart($, p.name)} />
              {p.status !== 'exited' && <Button key={`stop-${p.name}`} label="Stop" onPress={() => stop($, p.name)} />}
              <Text dimColor>{facts}</Text>
            </Box>
          )
        })}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    const list = await read($, procs)
    const all = await read($, logs)
    const pick = (await read($, selected)) ?? list.at(-1)?.name ?? null
    const p = list.find(x => x.name === pick)
    const rows = Math.max(3, (e.viewport?.rows ?? 24) - 5 - list.length)
    const room = Math.max(16, e.props.bodyColumns - 2)

    if (list.length === 0) {
      return <Text dimColor>Nothing docked. A backgrounded dev server (`npm run dev &`) or dock_start lands here.</Text>
    }
    const foot =
      p === undefined
        ? undefined
        : p.status === 'ready'
          ? { text: `✓ ready${p.port === undefined ? '' : ` · :${p.port}`}`, ink: INK.green, dim: ` · matched /${clip(p.ready, 24)}/` }
          : p.status === 'starting'
            ? { text: '◌ starting', ink: INK.yellow, dim: ` · waiting for /${clip(p.ready, 24)}/` }
            : p.status === 'exited'
              ? { text: `✗ exited ${p.exitCode ?? ''}`, ink: INK.red, dim: '' }
              : { text: '■ stopped', ink: INK.gray, dim: '' }

    return (
      <Box flexDirection="column">
        {list.length > 1 &&
          list.map(x => (
            <Box gap={1}>
              <Button key={`pick-${x.name}`} plain onPress={() => update($, selected, () => x.name)}>
                <Text color={x.status === 'ready' ? INK.green : x.status === 'exited' ? INK.red : x.status === 'stopped' ? INK.gray : INK.yellow}>
                  {x.name === pick ? '▸' : ' '} {label(x)}
                </Text>
                <Text dimColor>{` ${x.status}`}</Text>
              </Button>
            </Box>
          ))}
        {p !== undefined && <Text dimColor>{clip(`$ ${p.command}`, room)}</Text>}
        <Box mono flexDirection="column">
          {(all[pick ?? ''] ?? []).slice(-rows).map(line => (
            <Text wrap="truncate">{line === '' ? ' ' : line}</Text>
          ))}
        </Box>
        {p !== undefined && foot !== undefined && (
          <Box gap={1}>
            <Text>
              <Text color={foot.ink}>{foot.text}</Text>
              <Text dimColor>{foot.dim}</Text>
            </Text>
            <Button key={`pane-restart-${p.name}`} label="Restart" onPress={() => restart($, p.name)} />
            {(p.status === 'starting' || p.status === 'ready') && <Button key={`pane-stop-${p.name}`} label="Stop" onPress={() => stop($, p.name)} />}
          </Box>
        )}
      </Box>
    )
  })
}
