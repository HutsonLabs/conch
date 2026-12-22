// What kit's commands print, read, and the words the desk makes of it. No `$`
// here, so this reads (and tests) alone.
import type { Job, LongReply, Pin } from '../types'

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

export function names(v: unknown): string[] {
  return rows(v).flatMap(r => (typeof r.name === 'string' ? [r.name] : []))
}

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

// How long an ended job stays in the band, in seconds.
export const LINGER = 30

// The jobs worth a row above the prompt: under way, or just ended.
export function current(jobs: { now: number; list: Job[] } | null): Job[] {
  return (jobs?.list ?? []).filter(j => j.state === 'running' || (j.finished !== undefined && (jobs?.now ?? 0) - j.finished < LINGER))
}

export function took(job: Job, now: number): string {
  const s = Math.max(0, Math.floor((job.finished ?? now) - job.started))

  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s` : `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`
}

const TITLE: Record<string, string> = { merge: 'landing', release: 'release', verify: 'verify', run: 'run' }

// `landing agent-a1 · rebasing onto main · 12s`
export function jobLine(job: Job, now: number): string {
  const what = job.state === 'running' ? job.step : [job.state, job.note].filter(t => t !== '').join(': ')

  return [`${TITLE[job.kind] ?? job.kind} ${job.name}`, what, took(job, now)].filter(t => t !== '').join(' · ')
}

// ---- long replies ----

const HEAD = 120
const SHOW_LINES = 12
const SHOW_CHARS = 1200

const headOf = (text: string) => text.trim().slice(0, HEAD)

// The reply kit's Stop hook asks for again, from the block that asks it: over
// the cap, and saved whole. Any other block (a landing that failed) is not
// this, nor is one with more in it.
export function longReply(block: string | undefined, reply: string | undefined): LongReply | undefined {
  const m = /^kit: your reply was (.+?); it's saved in full at (\/.+\.md)\. Reply again in at most \d+ lines: [^\n]*Don't repeat the content\.$/.exec(block?.trim() ?? '')

  return m === null || reply === undefined || reply.trim() === ''
    ? undefined
    : { head: headOf(reply), path: m[2] ?? '', over: m[1] ?? '', isOpen: false }
}

export function replyOf(replies: readonly LongReply[], text: string): LongReply | undefined {
  const head = headOf(text)

  return head === '' ? undefined : replies.findLast(r => r.head === head)
}

// The start of a long text, cut between lines (a paragraph as long as a page,
// between words), a code block left open by the cut closed. The whole text
// where the cut would save nothing worth a click.
export function folded(text: string): string {
  const lines = text.trim().split('\n')
  let out = lines.slice(0, SHOW_LINES).join('\n')

  if (out.length > SHOW_CHARS) {
    const cut = out.slice(0, SHOW_CHARS)
    out = cut.slice(0, Math.max(cut.lastIndexOf('\n'), cut.lastIndexOf(' '), SHOW_CHARS / 2))
  }

  if (lines.length <= SHOW_LINES + 3 && out.length > text.trim().length * 0.8) {
    return text
  }
  const fence = out.split('\n').reduce<string | undefined>((open, l) => {
    const mark = /^\s*(`{3,}|~{3,})/.exec(l)?.[1]

    return mark === undefined ? open : open === undefined ? mark : mark.startsWith(open) ? undefined : open
  }, undefined)

  return fence === undefined ? `${out.trimEnd()}\n\n…` : `${out.trimEnd()}\n${fence}\n\n…`
}
