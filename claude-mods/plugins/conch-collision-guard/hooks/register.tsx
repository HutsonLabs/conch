import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { CollisionEdit, CollisionPending } from '../types'

const PANE = 'collision'
const WINDOW_MS = 30 * 60_000
const KEEP_MS = 24 * 60 * 60_000

const pending = atom({ plugin: 'conch-collision-guard', key: 'pending' } as const, null)
const shown = atom({ plugin: 'conch-collision-guard', key: 'shown' } as const, null)
const title = atom({ plugin: 'conch-collision-guard', key: 'title' } as const, '')

type Engine = EngineInterface
type EditInput = { tool: string } & Record<string, unknown>

const EDITORS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])

export function editedPath(e: EditInput): string | undefined {
  if (!EDITORS.has(String(e.tool))) {
    return undefined
  }

  return typeof e.file_path === 'string' ? e.file_path : typeof e.notebook_path === 'string' ? e.notebook_path : undefined
}

function lines(text: unknown, prefix: string, max: number): string[] {
  if (typeof text !== 'string') {
    return []
  }
  const all = text.split('\n')
  const shownLines = all.slice(0, max).map(line => `${prefix}${line}`)

  return all.length > max ? [...shownLines, `${prefix}… ${all.length - max} more lines`] : shownLines
}

// What an edit changed, short enough to keep in the journal.
export function summaryOf(e: EditInput): string {
  const tool = String(e.tool)
  let out: string[] = []

  if (tool === 'Edit') {
    out = [...lines(e.old_string, '- ', 6), ...lines(e.new_string, '+ ', 6)]
  } else if (tool === 'MultiEdit' && Array.isArray(e.edits)) {
    out = (e.edits as Record<string, unknown>[]).slice(0, 3).flatMap((edit, i) => [
      `@@ edit ${i + 1}`,
      ...lines(edit.old_string, '- ', 3),
      ...lines(edit.new_string, '+ ', 3),
    ])
  } else if (tool === 'Write') {
    const content = typeof e.content === 'string' ? e.content : ''
    out = [`wrote the whole file (${content.split('\n').length} lines)`, ...lines(content, '+ ', 8)]
  } else if (tool === 'NotebookEdit') {
    out = [`notebook cell ${String(e.cell_id ?? '')} (${String(e.edit_mode ?? 'replace')})`, ...lines(e.new_source, '+ ', 6)]
  }
  const text = out.join('\n')

  return text.length > 1500 ? `${text.slice(0, 1499)}…` : text
}

export function parseJournal(text: string): CollisionEdit[] {
  return text.split('\n').flatMap(line => {
    if (line.trim() === '') {
      return []
    }
    try {
      const row = JSON.parse(line) as Partial<CollisionEdit>

      return typeof row.path === 'string' && typeof row.session === 'string' && typeof row.at === 'number'
        ? [{ path: row.path, session: row.session, title: String(row.title ?? ''), at: row.at, tool: String(row.tool ?? ''), summary: String(row.summary ?? '') }]
        : []
    } catch {
      return []
    }
  })
}

// The latest edit of `path` by another session within the window.
export function collision(edits: readonly CollisionEdit[], path: string, me: string, now: number): CollisionEdit | undefined {
  return edits.filter(x => x.path === path && x.session !== me && now - x.at < WINDOW_MS && x.at <= now + 60_000).at(-1)
}

function ago(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000))

  return m === 0 ? 'just now' : `${m} min ago`
}

async function journalPath($: Engine): Promise<string | undefined> {
  try {
    const home = await $.env.get('HOME')

    return home === undefined || home === '' ? undefined : `${home}/.conch/mods/edits.jsonl`
  } catch {
    return undefined
  }
}

async function readJournal($: Engine, path: string): Promise<{ edits: CollisionEdit[]; version?: number }> {
  try {
    const stat = await $.fs.stat(path)
    const text = await $.fs.read(path)

    return { edits: parseJournal(text), ...(stat.version === undefined ? {} : { version: stat.version }) }
  } catch {
    return { edits: [] }
  }
}

// Appends one edit, trimming what is older than a day; a write that lost a
// race with another session's is tried again on the new text.
async function appendJournal($: Engine, path: string, edit: CollisionEdit): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const { edits, version } = await readJournal($, path)
    const keep = edits.filter(x => edit.at - x.at < KEEP_MS).slice(-1000)
    const text = `${[...keep, edit].map(x => JSON.stringify(x)).join('\n')}\n`

    try {
      if (version === undefined) {
        const dir = path.slice(0, path.lastIndexOf('/'))
        await $.process.run(['mkdir', '-p', dir], { timeoutMs: 5000 })
        const wrote = await $.fs.write(path, text, { ifVersion: 0 })

        if (wrote.isSet) {
          return
        }
      } else {
        const wrote = await $.fs.write(path, text, { ifVersion: version })

        if (wrote.isSet) {
          return
        }
      }
    } catch {
      return
    }
  }
}

function denyText(p: CollisionPending, now: number, why: string): string {
  return (
    `conch-collision-guard: ${why}. ${p.path} was changed ${ago(now - p.other.at)} by another session ` +
    `("${p.other.title || p.other.session.slice(0, 8)}", ${p.other.tool}). Re-read the file before changing it, ` +
    'and check with the person whether the two sessions should both be editing it.'
  )
}

let isInteractive = true
// Collisions already answered: the other edit's path, session and time.
const answered = new Set<string>()

// The person's answer: the band's and the pane's buttons close the pane with
// it; where no pane can be placed, the engine's own question asks instead.
async function decide($: Engine, p: CollisionPending): Promise<'allow' | 'deny' | 'headless'> {
  if (!isInteractive) {
    return 'headless'
  }
  const opened = await $.ui.open({ id: PANE, title: `Collision · ${p.path.split('/').pop() ?? p.path}`, wait: true, focus: true })

  if (opened.isPlaced) {
    return opened.value === 'allow' ? 'allow' : 'deny'
  }
  const question = `${p.path.split('/').pop() ?? p.path} was changed by another session ${ago((await $.clock.now()) - p.other.at)}. Edit it anyway?`

  for (;;) {
    let answer: string

    try {
      answer = await $.ui.ask(question, { header: 'Collision', options: ['Allow', 'Deny', 'Show diff'] })
    } catch {
      return 'deny'
    }

    if (answer !== 'Show diff') {
      return answer === 'Allow' ? 'allow' : 'deny'
    }
    $.ui.log(`${p.other.title || p.other.session} changed ${p.path} ${ago((await $.clock.now()) - p.other.at)}:\n${p.other.summary}`)
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    isInteractive = e.isInteractive

    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    if ((await read($, title)) === '' && e.command === undefined && e.isMeta !== true) {
      const first = e.text.replace(/\s+/g, ' ').trim()
      await update($, title, () => (first.length > 60 ? `${first.slice(0, 59)}…` : first))
    }

    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    const path = editedPath(e as EditInput)
    const journal = path === undefined ? undefined : await journalPath($)

    if (path === undefined || journal === undefined) {
      return next(e)
    }
    const me = await $.session.id()
    const now = await $.clock.now()
    const other = collision((await readJournal($, journal)).edits, path, me, now)
    const key = other === undefined ? '' : `${other.path}\u0000${other.session}\u0000${other.at}`

    if (other !== undefined && !answered.has(key)) {
      const p: CollisionPending = { path, tool: String(e.tool), other }
      await update($, pending, () => p)
      await update($, shown, () => other)
      let verdict: 'allow' | 'deny' | 'headless'

      try {
        verdict = await decide($, p)
      } finally {
        await update($, pending, () => null)
      }
      answered.add(key)

      if (verdict === 'deny') {
        return { deny: denyText(p, now, 'the person declined this edit') }
      }

      if (verdict === 'headless') {
        // No one to ask: the first try is refused so the model re-reads the
        // file; the retry goes through.
        return { deny: denyText(p, now, 'paused once for a fresh read') }
      }
    }
    const ran = await next(e)

    if (ran.deny === undefined && ran.isError !== true) {
      const edit: CollisionEdit = {
        path,
        session: me,
        title: await read($, title),
        at: await $.clock.now(),
        tool: String(e.tool),
        summary: summaryOf(e as EditInput),
      }
      await appendJournal($, journal, edit)
    }

    return ran
  }).catch(($, e, next) => {
    // A guard that broke lets the edit through rather than stall every edit.
    $.ui.log('conch-collision-guard: the collision check failed; the edit went ahead unchecked', { to: 'debug' })

    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const p = await read($, pending)

    if (p === null) {
      return next(e)
    }
    const { Box, Button, Text } = $.ui.resolve(e)
    const now = await $.clock.now()
    const room = Math.max(20, e.props.bodyColumns - 36)
    const line = `⚠ ${p.path.split('/').pop() ?? p.path} changed ${ago(now - p.other.at)} by "${p.other.title || p.other.session.slice(0, 8)}"`

    return (
      <Box gap="sm">
        <Text color="warning">{line.length > room ? `${line.slice(0, room - 1)}…` : line}</Text>
        <Button key="allow" label="Allow" variant="primary" onPress={() => $.ui.close({ id: PANE, value: 'allow' })} />
        <Button key="deny" label="Deny" onPress={() => $.ui.close({ id: PANE, value: 'deny' })} />
        <Button key="diff" label="Show diff" onPress={() => $.ui.open({ id: PANE, focus: true })} />
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    const p = await read($, pending)
    const other = p?.other ?? (await read($, shown))
    const now = await $.clock.now()

    if (other === null) {
      return <Text dimColor>No collision.</Text>
    }

    return (
      <Box flexDirection="column">
        <Text color="warning">{`${other.path}`}</Text>
        <Text dimColor>{`changed ${ago(now - other.at)} by "${other.title || '(untitled)'}" · session ${other.session.slice(0, 8)} · ${other.tool}`}</Text>
        {other.summary.split('\n').map(line => (
          <Text color={line.startsWith('+ ') ? 'diffAdded' : line.startsWith('- ') ? 'diffRemoved' : undefined}>{line}</Text>
        ))}
        {p !== null && (
          <Box gap="sm">
            <Button key="pane-allow" label="Allow the edit" variant="primary" onPress={() => $.ui.close({ id: PANE, value: 'allow' })} />
            <Button key="pane-deny" label="Deny" onPress={() => $.ui.close({ id: PANE, value: 'deny' })} />
          </Box>
        )}
      </Box>
    )
  })
}
