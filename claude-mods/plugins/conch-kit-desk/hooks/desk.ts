// What kit's commands print, read, and the words the desk makes of it. No `$`
// here, so this reads (and tests) alone.
import type { Job, Pin } from '../types'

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

// Quick Actions' kit buttons, as what Claude is asked. The person pressed one,
// so it is theirs to have asked for.
export const ACTIONS: Readonly<Record<string, string>> = {
  merge: "Land this session's work in main with `kit merge`. If it isn't finished, or the landing stops on something you can't settle, don't force it: say what is in the way.",
  push: 'Push main to origin with `kit push`, and say what went out.',
  release:
    "Cut a release with `kit release`, from the repo's main checkout. It pushes main first and waits for the release to finish. Say which version came out, or what failed.",
}
