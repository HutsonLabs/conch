// The conversation as Conch's chat view draws it: the engine's rows cut down
// to who said what, each tool call one part with its outcome, and packed to
// fit a report (`hut_proto::mods`: 48 KB, 2000 characters a string, 256 items
// a list, six levels, no control characters). No `$` here, so it tests alone.
import type { SessionMessage } from 'claude-code'

export type Said = { k: 'text' | 'think' | 'note'; text: string }
export type Part =
  | Said
  | { k: 'tool'; id: string; name: string; line: string; st: 'run' | 'ok' | 'err'; out: string; diff: string[]; cutDiff: number }

export type Row = {
  // Its place in the conversation, from 0; never reused within an epoch.
  n: number
  // Goes up each time the row changes: what a view has is told by it.
  rev: number
  who: 'user' | 'claude' | 'note'
  parts: Part[]
}

// A report's strings lose control characters on the way (a report is drawn
// as text wherever it goes), so line breaks and tabs travel as these.
const LINE = '\u2028'
const TAB = '\ue009'
export const CHUNK = 1900
// What a row shows before "Show all".
export const TEXT_MAX = 12_000
export const OUT_MAX = 1200
// The most "Show all" brings.
export const OPEN_MAX = 20_000
const DIFF_LINES = 40
const DIFF_COLS = 200

export const pack = (text: string): string[] => {
  const s = text.replace(/\r\n?/g, '\n').replaceAll('\n', LINE).replaceAll('\t', TAB)
  const out: string[] = []

  for (let i = 0; i < s.length; ) {
    let end = Math.min(s.length, i + CHUNK)
    // Never through a surrogate pair.
    const last = s.charCodeAt(end - 1)

    if (end < s.length && last >= 0xd800 && last < 0xdc00) {
      end -= 1
    }
    out.push(s.slice(i, end))
    i = end
  }

  return out
}

// UTF-8 bytes, as the report's limit counts them.
export function bytes(text: string): number {
  let n = 0

  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i)
    n += c < 0x80 ? 1 : c < 0x800 ? 2 : c >= 0xd800 && c < 0xe000 ? 2 : 3
  }

  return n
}

const cutLine = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

// What a call is about, as one line (ui/src/claudeLog.js toolLine's order).
const KEYS = ['command', 'file_path', 'notebook_path', 'pattern', 'url', 'query', 'path', 'description', 'prompt', 'skill']

export function toolLine(input: Record<string, unknown>): string {
  const key = KEYS.find(k => typeof input[k] === 'string' && (input[k] as string).trim() !== '')
  const text = String(key === undefined ? (Object.values(input).find(v => typeof v === 'string') ?? '') : input[key]).trim()
  const [first = ''] = text.split('\n')

  return cutLine(first.replace(/\s+/g, ' ').trim() + (first.length < text.length ? ' …' : ''), 160)
}

const lines = (text: unknown, mark: string) =>
  typeof text === 'string' && text !== '' ? text.replace(/\n$/, '').split('\n').map(l => cutLine(`${mark}${l}`, DIFF_COLS)) : []

// An edit's change, from what it was asked to do.
export function toolDiff(tool: string, input: Record<string, unknown>): { diff: string[]; cutDiff: number } {
  let all: string[] = []

  if (tool === 'Edit') {
    all = [...lines(input.old_string, '-'), ...lines(input.new_string, '+')]
  } else if (tool === 'MultiEdit' && Array.isArray(input.edits)) {
    all = (input.edits as Record<string, unknown>[]).flatMap(e => [...lines(e?.old_string, '-'), ...lines(e?.new_string, '+')])
  } else if (tool === 'Write') {
    all = lines(input.content, '+')
  } else if (tool === 'NotebookEdit') {
    all = lines(input.new_source, '+')
  }

  return { diff: all.slice(0, DIFF_LINES), cutDiff: Math.max(0, all.length - DIFF_LINES) }
}

const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g
export const plain = (text: string) => text.replace(ANSI, '')

const tag = (text: string, name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text)?.[1]

// A user row's text as the person knows it, or what the engine wrote there
// itself (a shell command's output, a finished task) as a note; undefined
// for text that is only the model's.
export function userPart(raw: string): Said | undefined {
  const text = plain(raw)
  const ran = tag(text, 'bash-input')

  if (ran !== undefined) {
    return { k: 'text', text: `!${ran}` }
  }

  if (/^\s*<bash-std(out|err)>/.test(text)) {
    const out = [tag(text, 'bash-stdout'), tag(text, 'bash-stderr')].filter(Boolean).join('\n').trim()

    return out === '' ? undefined : { k: 'note', text: out }
  }
  const command = tag(text, 'command-name')

  if (command !== undefined) {
    return { k: 'text', text: [command.trim(), tag(text, 'command-args')?.trim()].filter(Boolean).join(' ') }
  }

  if (/^\s*<local-command-stdout>/.test(text)) {
    const out = (tag(text, 'local-command-stdout') ?? '').trim()

    return out === '' ? undefined : { k: 'note', text: out }
  }

  if (/^\s*<task-notification>/.test(text)) {
    return { k: 'note', text: tag(text, 'summary')?.trim() || 'A background task reported.' }
  }

  if (/^\s*<local-command-/.test(text)) {
    return undefined
  }
  const said = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim()
  const stopped = /^\[(Request interrupted[^\]]*)\]$/.exec(said)

  if (stopped !== null) {
    return { k: 'note', text: stopped[1] ?? '' }
  }

  return said === '' ? undefined : { k: 'text', text: said }
}

// What only a row's append says, by the row's id: its thinking, and that the
// person doesn't see it.
export type Extra = { thinking: Map<string, string>; meta: Set<string> }

// The whole conversation, kept as rows. `mask` takes credentials out of a
// text before it is kept, whole, so no cut can split one.
export class Conversation {
  // Changes when the rows start over (/clear, a compaction, a rewind).
  epoch = 0
  rev = 0
  rows: Row[] = []
  // The last engine row read, to read on from.
  last: string | undefined
  // More was said before the rows kept.
  hasEarlier = false
  private tools = new Map<string, { row: Row; part: Extract<Part, { k: 'tool' }> }>()

  reset(epoch: number): void {
    this.epoch = epoch
    this.rows = []
    this.tools.clear()
    this.last = undefined
    this.hasEarlier = false
  }

  push(who: Row['who'], parts: Part[]): Row {
    this.rev += 1
    const row = { n: this.rows.length, rev: this.rev, who, parts }
    this.rows.push(row)

    return row
  }

  async add(messages: readonly SessionMessage[], extra: Extra, mask: (text: string) => Promise<string>): Promise<void> {
    for (const m of messages) {
      this.last = m.uuid ?? this.last

      for (const r of m.toolResults ?? []) {
        this.settle(r.tool_use_id, r.isError === true, await mask(plain(r.text).slice(0, OPEN_MAX)))
      }

      if (m.uuid !== undefined && extra.meta.has(m.uuid)) {
        continue
      }

      if (m.role === 'user') {
        const part = userPart(m.text)

        if (part !== undefined) {
          this.push(part.k === 'note' ? 'note' : 'user', [{ ...part, text: await mask(part.text.slice(0, OPEN_MAX)) }])
        }
        continue
      }
      const parts: Part[] = []
      const thought = m.uuid === undefined ? undefined : extra.thinking.get(m.uuid)

      if (thought !== undefined && thought.trim() !== '') {
        parts.push({ k: 'think', text: await mask(thought.trim().slice(0, OPEN_MAX)) })
      }

      if (m.text.trim() !== '') {
        parts.push({ k: 'text', text: await mask(m.text.trim().slice(0, OPEN_MAX)) })
      }

      for (const use of m.toolUses) {
        const { diff, cutDiff } = toolDiff(use.tool, use.input)
        parts.push({
          k: 'tool',
          id: use.tool_use_id,
          name: use.tool.slice(0, 80),
          line: await mask(toolLine(use.input)),
          st: use.text === undefined ? 'run' : use.isError === true ? 'err' : 'ok',
          out: use.text === undefined ? '' : await mask(plain(use.text).slice(0, OPEN_MAX)),
          diff: diff.length === 0 ? [] : (await mask(diff.join('\n'))).split('\n'),
          cutDiff,
        })
      }

      if (parts.length > 0) {
        const row = this.push('claude', parts)

        for (const part of parts) {
          if (part.k === 'tool') {
            this.tools.set(part.id, { row, part })
          }
        }
      }
    }
  }

  private settle(id: string, isError: boolean, out: string): void {
    const at = this.tools.get(id)

    if (at !== undefined && at.part.st === 'run') {
      at.part.st = isError ? 'err' : 'ok'
      at.part.out = out
      this.rev += 1
      at.row.rev = this.rev
    }
  }

  // Calls still marked running once the turn is over never got an answer.
  endTurn(): void {
    for (const { row, part } of this.tools.values()) {
      if (part.st === 'run') {
        part.st = 'err'
        this.rev += 1
        row.rev = this.rev
      }
    }
  }
}

const cut = (text: string, max: number) => ({ t: pack(text.slice(0, max)), ...(text.length > max ? { more: text.length - max } : {}) })

export function wirePart(p: Part, scale = 1): Record<string, unknown> {
  if (p.k !== 'tool') {
    return { k: p.k, ...cut(p.text, Math.floor(TEXT_MAX * scale)) }
  }

  return {
    k: 'tool',
    name: p.name,
    line: p.line.replaceAll('\t', ' '),
    st: p.st,
    ...cut(p.out, Math.floor(OUT_MAX * scale)),
    ...(p.diff.length > 0 && scale > 0.2 ? { d: p.diff.map(l => l.replaceAll('\t', TAB)) } : {}),
    ...(p.cutDiff > 0 ? { dm: p.cutDiff } : {}),
  }
}

export const wireRow = (r: Row, scale = 1) => ({ n: r.n, rev: r.rev, who: r.who, parts: r.parts.slice(0, 60).map(p => wirePart(p, scale)) })

// The rows to send: those newer than `since`, from `floor` on, oldest change
// first, and then the page asked for, newest first, as far as `room` bytes
// go. `upto` is what a view that had `since` has after this.
export function rowsFor(
  c: Conversation,
  want: { since: number; floor: number; page?: { from: number; to: number } },
  room: number,
): { rows: Record<string, unknown>[]; upto: number } {
  const rows: Record<string, unknown>[] = []
  let left = room
  let upto = c.rev
  let before = want.since
  const fits = (row: Row) => {
    let wire = wireRow(row)
    let size = bytes(JSON.stringify(wire)) + 1

    if (rows.length >= 200 || (size > left && rows.length > 0)) {
      return false
    }

    // One row always goes, or a big one would hold up everything after it:
    // cut further, till it fits.
    for (let scale = 0.5; size > left && scale > 0.01; scale /= 2) {
      wire = wireRow(row, scale)
      size = bytes(JSON.stringify(wire)) + 1
    }
    left -= size
    rows.push(wire)

    return true
  }

  for (const row of c.rows.slice(want.floor).filter(r => r.rev > want.since).sort((a, b) => a.rev - b.rev)) {
    if (!fits(row)) {
      upto = before

      break
    }
    before = row.rev
  }

  if (want.page !== undefined && upto === c.rev) {
    for (const row of c.rows.slice(want.page.from, want.page.to).reverse()) {
      if (!fits(row)) {
        break
      }
    }
  }

  return { rows, upto }
}

// What the prompt box holds once `text` was pasted into it: blanks aside
// (a tab becomes spaces), or the engine's stand-in for a long paste.
export const boxHash = (text: string): string => {
  let h = 0x811c9dc5
  let n = 0

  for (const ch of text) {
    if (!/\s/.test(ch)) {
      h = Math.imul(h ^ (ch.codePointAt(0) ?? 0), 0x01000193) >>> 0
      n += 1
    }
  }

  return `${n}.${h.toString(16)}`
}

export const isPasted = (box: string, hash: string) => boxHash(box) === hash || /^\s*\[Pasted text #\d+(?: \+\d+ lines)?\]\s*$/.test(box)
