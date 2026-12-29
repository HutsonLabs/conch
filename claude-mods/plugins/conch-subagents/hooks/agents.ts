// What the card is told of the subagents. No `$` here, so this reads (and
// tests) alone.
import type { Seen } from '../types'
import { clip } from './text'

export const isLive = (status: string) => ['pending', 'running', 'waiting', 'idle'].includes(status)

// How many ended ones stay on the card.
const KEEP_ENDED = 10

const oneLine = (text: string, max: number) => clip(text.replace(/\s+/g, ' ').trim(), max)
const base = (path: string) => path.split('/').pop() ?? path

// `Bash: bun test`, `Read: cli.rs`.
export function stepOf(e: { tool: string } & Record<string, unknown>): string {
  const text = (key: string) => (typeof e[key] === 'string' && e[key] !== '' ? (e[key] as string) : undefined)
  const path = text('file_path') ?? text('notebook_path')
  const arg = text('command') ?? (path === undefined ? undefined : base(path)) ?? text('pattern') ?? text('url') ?? text('query') ?? text('description')
  const name = e.tool.startsWith('mcp__') ? (e.tool.split('__').pop() ?? e.tool) : e.tool

  return arg === undefined ? name : `${name}: ${oneLine(arg, 90)}`
}

// The file a tool call changes.
export function editedBy(e: { tool: string } & Record<string, unknown>): string | undefined {
  const path = e.file_path ?? e.notebook_path

  return ['Edit', 'MultiEdit', 'Write', 'NotebookEdit'].includes(e.tool) && typeof path === 'string' ? path : undefined
}

export const blank = (id: string, at: number): Seen => ({
  id,
  description: '',
  type: '',
  status: 'running',
  startedAt: at,
  tokens: 0,
  steps: [],
  calls: 0,
  files: [],
  lastAt: at,
})

// The ended ones, the oldest past the few that are kept, let go.
export function trimmed(list: readonly Seen[]): Seen[] {
  const ended = list.filter(a => !isLive(a.status)).sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))
  const gone = new Set(ended.slice(KEEP_ENDED).map(a => a.id))

  return list.filter(a => !gone.has(a.id))
}

export type Row = { who: 'you' | 'agent'; text: string; tools: string[] }

export function rowsOf(messages: readonly { role: string; text: string; toolUses: readonly unknown[] }[]): Row[] {
  return messages.flatMap(m => {
    const tools = m.toolUses.flatMap(use => {
      const { name, tool, input } = use as { name?: unknown; tool?: unknown; input?: unknown }
      const word = typeof name === 'string' ? name : typeof tool === 'string' ? tool : undefined

      return word === undefined ? [] : [stepOf({ ...(typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {}), tool: word })]
    })
    const text = clip(m.text.trim(), 900)

    return text === '' && tools.length === 0 ? [] : [{ who: m.role === 'user' ? ('you' as const) : ('agent' as const), text, tools: tools.slice(0, 8) }]
  })
}

// Conch drops a report over 48 KB whole, so it stays well under: the
// transcript's oldest rows go first, then the agents' longer texts.
const MAX_REPORT = 40_000

export type Report = { agents: Record<string, unknown>[]; transcript: { id: string; rows: Row[] } | null; problem: string | null }

const sizeOf = (r: Report) => new TextEncoder().encode(JSON.stringify(r)).length

export function fitted(report: Report): Report {
  let out = report

  while (sizeOf(out) > MAX_REPORT && out.transcript !== null && out.transcript.rows.length > 1) {
    const { id, rows } = out.transcript
    out = { ...out, transcript: { id, rows: rows.slice(Math.ceil(rows.length / 4)) } }
  }

  if (sizeOf(out) > MAX_REPORT) {
    const short = (v: unknown) => (typeof v === 'string' ? clip(v, 200) : v)
    out = { ...out, agents: out.agents.map(a => ({ ...a, task: short(a.task), answer: short(a.answer), steps: (a.steps as unknown[]).slice(-2), files: (a.files as unknown[]).slice(-5) })) }
  }

  return out
}
