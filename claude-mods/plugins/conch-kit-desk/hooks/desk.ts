// What kit's commands print, read, and the words the desk makes of it. No `$`
// here, so this reads (and tests) alone.
import type { DeskContext, Job, Pin } from '../types'

type Row = Record<string, unknown>

export function parse(stdout: string): unknown {
  try {
    return JSON.parse(stdout)
  } catch {
    return undefined
  }
}

const rows = (v: unknown): Row[] => (Array.isArray(v) ? v.filter((r): r is Row => typeof r === 'object' && r !== null) : [])
const line = (v: unknown, max = 300) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '')

// kit's own claim lasts this long (ops/trace.rs CLAIM_TTL).
const CLAIM_MS = 2 * 3600_000

// `kit trace comments --open`: the pins nobody is at work on. (`--open` leaves
// out the done ones alone.)
export function parsePins(stdout: string, now: number): Pin[] | undefined {
  const v = parse(stdout)

  if (!Array.isArray(v)) {
    return undefined
  }

  return rows(v).flatMap(r => {
    const id = line(r.id)

    // The id goes into a command the person is handed.
    if (!/^[A-Za-z0-9-]{1,40}$/.test(id) || r.state !== 'open' || now - Date.parse(line(r.claimed_at)) < CLAIM_MS) {
      return []
    }
    const at = Date.parse(line(r.at))

    return [{ id, page: line(r.page) || '/', target: line(r.target, 160), text: line(r.text, 1000), at: Number.isFinite(at) ? at : 0 }]
  })
}

// What Work on this puts in the prompt, for the person to read and send.
export function pinPrompt(pin: Pin): string {
  return [
    `Work on this kit trace pin (a comment someone left on the page ${pin.page}${pin.target === '' ? '' : `, on "${pin.target}"`}):`,
    '',
    `> ${pin.text === '' ? '(no text)' : pin.text}`,
    '',
    `Claim it first with \`kit trace claim ${pin.id}\`. Once the change has landed, \`kit trace done ${pin.id} "what changed"\`.`,
  ].join('\n')
}

// `kit jobs --json`, times in seconds.
export function parseJobs(stdout: string): { now: number; list: Job[] } | undefined {
  const v = parse(stdout) as { now?: unknown; jobs?: unknown } | undefined

  if (typeof v?.now !== 'number' || !Array.isArray(v.jobs)) {
    return undefined
  }

  return {
    now: v.now,
    list: rows(v.jobs).flatMap(r => {
      const [kind, name, state] = [line(r.kind), line(r.name), line(r.state)]

      return kind === '' || state === '' || typeof r.started !== 'number'
        ? []
        : [
            {
              kind,
              name,
              state,
              step: line(r.step),
              note: line(r.note),
              started: r.started,
              ...(typeof r.finished === 'number' ? { finished: r.finished } : {}),
              ...(typeof r.log === 'string' ? { log: r.log } : {}),
            },
          ]
    }),
  }
}

// How long an ended job is still looked at closely, in seconds.
export const LINGER = 30

// The jobs worth asking about often: under way, or just ended.
export function current(jobs: { now: number; list: Job[] } | null): Job[] {
  return (jobs?.list ?? []).filter(j => j.state === 'running' || (j.finished !== undefined && (jobs?.now ?? 0) - j.finished < LINGER))
}

// The repo as `kit status --json` tells it to a session in `cwd`: its root and
// main branch, and whether the session's own worktree has work to land.
export function parseStatus(stdout: string, cwd: string): Omit<DeskContext, 'unpushed'> | null {
  const v = parse(stdout) as Row | undefined

  if (typeof v !== 'object' || v === null || typeof v.name !== 'string' || v.name === '') {
    return null
  }
  const mine = rows(v.worktrees)
    .filter(w => typeof w.path === 'string' && (cwd === w.path || cwd.startsWith(`${w.path}/`)))
    .sort((a, b) => String(b.path).length - String(a.path).length)[0]

  return {
    repo: v.name,
    root: line(v.root, 1000),
    branch: line(v.integration) || 'main',
    canRelease: typeof v.release === 'string',
    hasTrace: typeof v.trace === 'string',
    worktree: mine === undefined ? null : line(mine.name),
    // `ahead` counts what isn't committed yet too.
    isUnlanded: mine !== undefined && (mine.state === 'ahead' || mine.dirty === true),
  }
}

// How long an ended job stays on the Ship card, in seconds.
const SHOWN = 60

// The jobs the Ship card lists: under way, or ended a moment ago.
export function recent(jobs: { now: number; list: Job[] } | null): Job[] {
  return (jobs?.list ?? []).filter(j => j.state === 'running' || (j.finished !== undefined && (jobs?.now ?? 0) - j.finished < SHOWN))
}

export const jobId = (j: Pick<Job, 'kind' | 'started'>) => `${j.kind}:${Math.round(j.started * 1000)}`

// The failed ones the person has to know of: this session's landing, and
// main's verify. (A release or a push is known by its own run, below.) One that
// failed before the session started is no news.
export function failures(jobs: { list: Job[] } | null, worktree: string | null, since: number): Job[] {
  return (jobs?.list ?? []).filter(
    j => (j.state === 'failed' || j.state === 'lost') && (j.finished ?? j.started) * 1000 >= since && (j.kind === 'verify' || (j.kind === 'merge' && worktree !== null && j.name === worktree)),
  )
}

// What the Merge button asks of Claude: a conflict or a failed check is worked
// on in the chat. The person pressed it, so it is theirs to have asked for.
export const MERGE_PROMPT =
  "Land this session's work in main with `kit merge`. If it isn't finished, or the landing stops on something you can't settle, don't force it: say what is in the way."

// Push and Release run by themselves, without Claude, each into a log. The
// last line of it is how they ended.
export const RUNS: Readonly<Record<string, readonly string[]>> = { push: ['kit', 'push'], release: ['kit', 'release'] }
const ENDED = /(?:^|\n)conch-kit-desk: exit (\d+)\s*$/

// Runs `"$@"` into the log `$0`, apart from the shell that started it: a
// release takes many minutes, and a reload of the mod must not end it.
export const RUN_SCRIPT = `mkdir -p "$(dirname "$0")" && : > "$0" || exit 1
nohup sh -c '"$@"; echo "conch-kit-desk: exit $?"' run "$@" >> "$0" 2>&1 < /dev/null &`

// How a log says its run ended, and the last thing it said.
export function endOf(log: string): { exitCode: number; note: string } | undefined {
  const code = ENDED.exec(log)?.[1]

  return code === undefined ? undefined : { exitCode: Number(code), note: lastLine(log.replace(ENDED, '')) }
}

export const lastLine = (log: string) => line(log.trim().split('\n').pop()?.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, ''))

// What Fix with Claude asks.
export function fixPrompt(job: { kind: string; name: string; note: string; log?: string | undefined }): string {
  return [
    `\`kit ${job.kind}\`${job.name === '' ? '' : ` (${job.name})`} failed${job.note === '' ? '.' : `. It last said:\n\n> ${job.note}\n`}`,
    ...(job.log === undefined ? [] : [`Its log: ${job.log}`]),
    `Find out why and fix it. Don't run \`kit ${job.kind}\` again until I say so.`,
  ].join('\n')
}
