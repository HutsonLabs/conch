// The Conch CLI from a mod: every call is best effort. Outside Conch (no pane
// id in the environment, or one this process only inherited), without
// `conch` on PATH, or when a command fails, each helper answers undefined and
// the mod carries on with nothing shown.
//
// The source of truth is claude-mods/shared/conch.ts; kit copies it verbatim
// into each plugin's hooks/conch.ts (.devkit.toml [[copy]]), since a plugin
// may import only its own files.
import type { EngineInterface } from 'claude-code'

type Engine = EngineInterface

// Set once a `conch` run could not start (not on PATH): no more tries this load.
let isMissing = false

// The pane id in the environment: CONCH_PANE_ID, or the older names a pane
// still exports (TERMHUT_PANE_ID through 26.12.15, HUT_PANE for the ctl CLI).
// (Each is read by its literal name: validate lists the variables a mod reads.)
// Only a claim: a daemon or background job a pane started inherits it.
export async function envPane($: Engine): Promise<string | undefined> {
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

// What a run came to: its stdout, or why not (`missing`: no conch here;
// `failed`: it ran and said no, `stderr` saying why).
export type ConchResult = { isOk: true; stdout: string } | { isOk: false; reason: 'missing' | 'failed'; stderr: string }

async function runConch(
  $: Engine,
  args: readonly string[],
  options: { timeoutMs?: number; cwd?: string } = {},
): Promise<ConchResult> {
  if (isMissing) {
    return { isOk: false, reason: 'missing', stderr: 'conch is not on PATH' }
  }

  try {
    const ran = await $.process.run(['conch', ...args], {
      timeoutMs: options.timeoutMs ?? 5000,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    })

    return ran.exitCode === 0
      ? { isOk: true, stdout: ran.stdout }
      : { isOk: false, reason: 'failed', stderr: ran.stderr.trim() || `conch exited ${String(ran.exitCode)}` }
  } catch (error) {
    // A run that could not start: `conch` is not installed here.
    if (/ENOENT|not found|no such file/i.test(String(error))) {
      isMissing = true

      return { isOk: false, reason: 'missing', stderr: 'conch is not on PATH' }
    }

    return { isOk: false, reason: 'failed', stderr: String(error) }
  }
}

export type ConchPane = {
  id: string
  title: string
  cwd: string
  command: string
  // The pane's shell, and its terminal, where conch says (27.1 and later).
  pid?: number
  tty?: string
  // The pane this process really runs in (`conch panes --json`'s `here`).
  isHere: boolean
  // The name a mention uses: unique among the panes listed (paneNames).
  name: string
}

export function parsePanes(stdout: string): ConchPane[] {
  let list: unknown

  try {
    list = JSON.parse(stdout)
  } catch {
    return []
  }

  if (!Array.isArray(list)) {
    return []
  }
  const rows = list.flatMap(row => {
    if (typeof row !== 'object' || row === null) {
      return []
    }
    const { id, title, cwd, command, pid, tty, here } = row as Record<string, unknown>

    if (typeof id !== 'string') {
      return []
    }

    return [
      {
        id,
        title: typeof title === 'string' ? title : '',
        cwd: typeof cwd === 'string' ? cwd : '',
        command: typeof command === 'string' ? command : '',
        ...(typeof pid === 'number' ? { pid } : {}),
        ...(typeof tty === 'string' ? { tty } : {}),
        isHere: here === true,
        name: '',
      },
    ]
  })
  const names = paneNames(rows)

  return rows.map((row, i) => ({ ...row, name: names[i] ?? row.id }))
}

// The pane list as conch tells it, as asked for its own sake, or undefined
// when conch could not be asked (outside Conch the list is empty).
async function listPanes($: Engine): Promise<ConchResult> {
  return runConch($, ['panes', '--json'])
}

type Verified = { pane: string | undefined; isChecked: boolean }
let verified: Promise<Verified> | undefined

// Which pane this Claude really runs in. A conch that lists each pane's shell
// (`pid`) also marks the one this process descends from (`here`): that is
// the pane, and with none marked this process runs in no pane (a background
// job, a daemon a pane started), whatever its environment claims. An older
// conch can't say, so there the environment is taken at its word.
async function verify($: Engine): Promise<Verified> {
  const claimed = await envPane($)

  if (claimed === undefined) {
    return { pane: undefined, isChecked: false }
  }
  const listed = await listPanes($)

  if (!listed.isOk) {
    return { pane: listed.reason === 'missing' ? undefined : claimed, isChecked: false }
  }
  const rows = parsePanes(listed.stdout)

  if (!rows.some(row => row.pid !== undefined)) {
    return { pane: claimed, isChecked: false }
  }

  return { pane: rows.find(row => row.isHere)?.id, isChecked: true }
}

export async function conchPane($: Engine): Promise<string | undefined> {
  verified ??= verify($)

  return (await verified).pane
}

// Whether `row` is pane `id`: its holder id, or the app's pane key (`sh_…`,
// CONCH_PANE_ID) that the holder id ends in.
export function isPane(row: { id: string }, id: string): boolean {
  return row.id === id || (id.startsWith('sh_') && row.id.endsWith(`_${id}`))
}

// Runs `conch <args>` and answers its stdout on exit 0. `anywhere` runs it
// outside a Conch pane too (for `conch agent run`, which needs no pane).
export async function conch(
  $: Engine,
  args: readonly string[],
  options: { anywhere?: boolean; timeoutMs?: number; cwd?: string } = {},
): Promise<ConchRun | undefined> {
  const ran = await conchTry($, args, options)

  return ran.isOk ? { stdout: ran.stdout } : undefined
}

// As `conch`, saying why a run came to nothing: `outside` (no pane here),
// `missing` (no conch), `failed` (conch said no).
export async function conchTry(
  $: Engine,
  args: readonly string[],
  options: { anywhere?: boolean; timeoutMs?: number; cwd?: string } = {},
): Promise<ConchResult | { isOk: false; reason: 'outside'; stderr: string }> {
  if (options.anywhere !== true && (await conchPane($)) === undefined) {
    return { isOk: false, reason: 'outside', stderr: 'not in a Conch pane' }
  }

  return runConch($, args, options)
}

// Every pane conch can address but this one, each with a unique name; the
// reason when conch could not be asked.
export async function conchPanes($: Engine): Promise<ConchPane[]> {
  const got = await conchPanesTry($)

  return got.isOk ? got.panes : []
}

export async function conchPanesTry(
  $: Engine,
): Promise<{ isOk: true; panes: ConchPane[] } | { isOk: false; reason: 'outside' | 'missing' | 'failed'; stderr: string }> {
  const own = await conchPane($)

  if (own === undefined) {
    return { isOk: false, reason: 'outside', stderr: 'not in a Conch pane' }
  }
  const listed = await listPanes($)

  if (!listed.isOk) {
    return listed
  }

  return { isOk: true, panes: parsePanes(listed.stdout).filter(row => !row.isHere && !isPane(row, own)) }
}

// A word a mention can carry: lowercase letters, digits, `_`, `.`, `-`.
export function slugOf(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 32)
    .replace(/[-.]+$/, '')
}

// A unique, stable name per pane: its title as a word (else its command's,
// else `pane`); panes that share one add their folder's name, and any still
// alike the last four characters of their id, which never change.
export function paneNames(panes: readonly { id: string; title: string; cwd: string; command: string }[]): string[] {
  const base = panes.map(p => slugOf(p.title) || slugOf(p.command.split(/\s+/)[0] ?? '') || 'pane')
  const count = (list: string[], name: string) => list.filter(x => x === name).length
  const withDir = base.map((name, i) => {
    if (count(base, name) < 2) {
      return name
    }
    const dir = slugOf((panes[i]?.cwd ?? '').replace(/\/+$/, '').split('/').pop() ?? '')

    return dir === '' || dir === name ? name : `${name}-${dir}`
  })

  return withDir.map((name, i) => {
    if (count(withDir, name) < 2) {
      return name
    }
    const id = panes[i]?.id ?? ''

    return `${name}-${id.slice(-4).toLowerCase()}`
  })
}

// A pane's screen as plain text (`conch read --pane <id>`).
export async function conchRead(
  $: Engine,
  pane: string,
  scrollback = 0,
): Promise<string | undefined> {
  const read = await conchReadTry($, pane, scrollback)

  return read.isOk ? read.stdout : undefined
}

export async function conchReadTry($: Engine, pane: string, scrollback = 0) {
  const args = ['read', '--pane', pane]

  if (scrollback > 0) {
    args.push('--scrollback', String(scrollback))
  }

  return conchTry($, args)
}

export type ConchState = 'idle' | 'working' | 'done' | 'blocked' | 'error'
export type ConchKind = 'permission' | 'question' | 'auth'

// The calling pane's program status, as OSC 7501 sets it: the pane checked
// as this process's own where conch can say (`--here`), so a background job
// never retitles the tab of the pane that started its daemon.
export async function conchStatus(
  $: Engine,
  state: ConchState,
  detail: { kind?: ConchKind; title?: string; msg?: string } = {},
): Promise<boolean> {
  const pane = await conchPane($)

  if (pane === undefined) {
    return false
  }
  const args = ['status', state]

  if ((await verified)?.isChecked === true) {
    args.push('--pane', pane, '--here')
  }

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
