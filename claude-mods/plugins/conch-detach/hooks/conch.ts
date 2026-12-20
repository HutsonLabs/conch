// The Conch CLI from a mod: every call is best effort. Outside Conch (no pane
// id in the environment), without `conch` on PATH, or when a command fails,
// each helper answers undefined and the mod carries on with nothing shown.
//
// The source of truth is claude-mods/shared/conch.ts; kit copies it verbatim
// into each plugin's hooks/conch.ts (.devkit.toml [[copy]]), since a plugin
// may import only its own files.
import type { EngineInterface } from 'claude-code'

type Engine = EngineInterface

// The pane this session runs in: CONCH_PANE_ID, or the older names a pane
// still exports (TERMHUT_PANE_ID through 26.12.15, HUT_PANE for the ctl CLI).
// (Each is read by its literal name: validate lists the variables a mod reads.)
// Set once a `conch` run could not start (not on PATH): no more tries this load.
let isMissing = false

export async function conchPane($: Engine): Promise<string | undefined> {
  try {
    const value =
      (await $.env.get('CONCH_PANE_ID')) ||
      (await $.env.get('TERMHUT_PANE_ID')) ||
      (await $.env.get('HUT_PANE'))

    return value === undefined || value === '' ? undefined : value
  } catch {
    return undefined
  }
}

export type ConchRun = { stdout: string }

// Runs `conch <args>` and answers its stdout on exit 0. `anywhere` runs it
// outside a Conch pane too (for `conch agent run`, which needs no pane).
export async function conch(
  $: Engine,
  args: readonly string[],
  options: { anywhere?: boolean; timeoutMs?: number; cwd?: string } = {},
): Promise<ConchRun | undefined> {
  if (isMissing) {
    return undefined
  }

  if (options.anywhere !== true && (await conchPane($)) === undefined) {
    return undefined
  }

  try {
    const ran = await $.process.run(['conch', ...args], {
      timeoutMs: options.timeoutMs ?? 5000,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    })

    return ran.exitCode === 0 ? { stdout: ran.stdout } : undefined
  } catch (error) {
    // A run that could not start: `conch` is not installed here.
    if (/ENOENT|not found|no such file/i.test(String(error))) {
      isMissing = true
    }

    return undefined
  }
}

export type ConchPane = { id: string; title: string; cwd: string; command: string }

export async function conchPanes($: Engine): Promise<ConchPane[]> {
  const ran = await conch($, ['panes', '--json'])

  if (ran === undefined) {
    return []
  }

  try {
    const list: unknown = JSON.parse(ran.stdout)

    if (!Array.isArray(list)) {
      return []
    }

    return list.flatMap(row => {
      if (typeof row !== 'object' || row === null) {
        return []
      }
      const { id, title, cwd, command } = row as Record<string, unknown>

      if (typeof id !== 'string') {
        return []
      }

      return [
        {
          id,
          title: typeof title === 'string' ? title : '',
          cwd: typeof cwd === 'string' ? cwd : '',
          command: typeof command === 'string' ? command : '',
        },
      ]
    })
  } catch {
    return []
  }
}

// A pane's screen as plain text (`conch read --pane <id>`).
export async function conchRead(
  $: Engine,
  pane: string,
  scrollback = 0,
): Promise<string | undefined> {
  const args = ['read', '--pane', pane]

  if (scrollback > 0) {
    args.push('--scrollback', String(scrollback))
  }

  return (await conch($, args))?.stdout
}

export type ConchState = 'idle' | 'working' | 'done' | 'blocked' | 'error'
export type ConchKind = 'permission' | 'question' | 'auth'

// The calling pane's program status, as OSC 7501 sets it.
export async function conchStatus(
  $: Engine,
  state: ConchState,
  detail: { kind?: ConchKind; title?: string; msg?: string } = {},
): Promise<boolean> {
  const args = ['status', state]

  if (detail.kind !== undefined) {
    args.push('--kind', detail.kind)
  }

  if (detail.title !== undefined && detail.title !== '') {
    args.push('--title', oneLine(detail.title, 80))
  }

  if (detail.msg !== undefined && detail.msg !== '') {
    args.push('--msg', oneLine(detail.msg, 160))
  }

  return (await conch($, args)) !== undefined
}

export function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ').trim()

  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}
