import { atom, read, update } from 'claude-code'
import type { Child, EngineInterface, Register, Timer } from 'claude-code'

import type { CollisionDecision, CollisionEdit, CollisionPending } from '../types'
import { BAND, INK, ago, clip } from './look'
import { drawBeacon, isInSidebar, keepShown, sidebarChanged, startSidebar } from './sidebar'

const PANE = 'collision'
const WINDOW_MS = 30 * 60_000
const KEEP_MS = 24 * 60 * 60_000
// How long the band says what became of a collision.
const DECISION_MS = 20_000
// The most diff lines logged to the transcript where no pane can show them.
const LOG_LINES = 24
// How long an edit waits on its card, in all, before the terminal asks as
// well: the engine gives a tool call's hook twenty minutes of such a wait and
// then runs the call without it, while its own panes and questions wait for
// ever.
const CARD_MS = 15 * 60_000
// The diff's lines on the card.
const CARD_LINES = 14

const pending = atom({ plugin: 'conch-collision-guard', key: 'pending' } as const, null)
const shown = atom({ plugin: 'conch-collision-guard', key: 'shown' } as const, null)
const title = atom({ plugin: 'conch-collision-guard', key: 'title' } as const, '')
const decision = atom({ plugin: 'conch-collision-guard', key: 'decision' } as const, null)

// A card in Conch's sidebar stands in for the band and the pane.
const inSidebar = atom({ plugin: 'conch-collision-guard', key: 'inSidebar' } as const, false)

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

// `+3 −2`: the summary's added and removed lines.
export function diffstat(summary: string): string {
  const rows = summary.split('\n')

  return `+${rows.filter(r => r.startsWith('+ ')).length} −${rows.filter(r => r.startsWith('- ')).length}`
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

// How the band and the pane name the other session: its title, else its id.
export function whoOf(other: CollisionEdit): string {
  return other.title === '' ? `session ${other.session.slice(0, 8)}` : `'${other.title}'`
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
    `(${whoOf(p.other)}, ${p.other.tool}). Re-read the file before changing it, ` +
    'and check with the person whether the two sessions should both be editing it.'
  )
}

let isInteractive = true
// Collisions already answered: the other edit's path, session and time.
const answered = new Set<string>()
let decisionTimer: Timer | undefined
// The last decision, for the card (the band's own goes after a while).
let lastDecision: CollisionDecision | undefined
// Where the edit that waits is asked about now. `card`: on the card, the
// child the wait reads its answer from. `pane`: in the terminal's pane.
// `question`: in the engine's dialog, which only the terminal can answer.
let asking: { on: 'card'; child: Child } | { on: 'pane'; isLast: boolean } | { on: 'question' } | undefined

// The band says what became of it, for a while (and until the next prompt).
async function decided($: Engine, p: CollisionPending, verdict: CollisionDecision['verdict']): Promise<void> {
  const at = await $.clock.now()
  lastDecision = { verdict, path: p.path, other: whoOf(p.other), at }
  await update($, decision, () => ({ verdict, path: p.path, other: whoOf(p.other), at }))
  sidebarChanged()
  decisionTimer?.cancel()
  decisionTimer = $.clock.after(DECISION_MS, () => {
    void update($, decision, was => (was?.at === at ? null : was))
  })
}

// Their change in the transcript, a row per line, where no pane can show it.
function logDiff($: Engine, p: CollisionPending, now: number): void {
  const rows = p.other.summary.split('\n')
  $.ui.log(`${whoOf(p.other)} changed ${p.path} ${ago(now - p.other.at)} (${diffstat(p.other.summary)}):`)

  for (const row of rows.slice(0, LOG_LINES)) {
    $.ui.log(`  ${row}`)
  }

  if (rows.length > LOG_LINES) {
    $.ui.log(`  … ${rows.length - LOG_LINES} more lines`)
  }
}

// The answer given on the card, or `gone` when no card is there to give one
// (any more, or within the time a wait on it may take). The wait is a read
// of a held `cat`: what answers writes the word into it.
async function askCard($: Engine, ms: number): Promise<'allow' | 'deny' | 'gone'> {
  const { token } = await $.process.open({ argv: ['cat'] })
  const mine = { on: 'card' as const, child: token }
  asking = mine
  const timer = $.clock.after(ms, () => void answerCard($, 'gone').catch(() => undefined))
  sidebarChanged()

  try {
    // The card may have gone while the child started.
    while (isInSidebar()) {
      const piece = await $.process.read({ token })

      if ('exit' in piece) {
        return 'gone'
      }
      const word = 'text' in piece ? piece.text.trim().split('\n')[0] : ''

      if (word === 'allow' || word === 'deny' || word === 'gone') {
        return word
      }
    }

    return 'gone'
  } finally {
    timer.cancel()
    asking = undefined
    await $.process.close({ token }).catch(() => undefined)
  }
}

async function answerCard($: Engine, word: 'allow' | 'deny' | 'gone'): Promise<void> {
  if (asking?.on === 'card') {
    await $.process.send({ token: asking.child, text: `${word}\n` })
  }
}

// A card came: a pane asking in the terminal hands over to it. A card went:
// the terminal asks.
async function onCardShown($: Engine, isShown: boolean): Promise<void> {
  await update($, inSidebar, () => isShown)

  if (!isShown) {
    await answerCard($, 'gone')
  } else if (asking?.on === 'pane' && !asking.isLast) {
    await $.ui.close({ id: PANE, value: 'card' })
  }
}

// The card's Allow and Deny, wherever the edit is asked about.
async function onCard($: Engine, action: string): Promise<void> {
  if (action !== 'allow' && action !== 'deny') {
    return
  }

  if (asking?.on === 'card') {
    await answerCard($, action)
  } else if (asking?.on === 'pane') {
    await $.ui.close({ id: PANE, value: action })
  }
}

async function card($: Engine): Promise<Record<string, unknown>> {
  const p = await read($, pending)
  const now = await $.clock.now()

  return {
    pending:
      p === null
        ? null
        : {
            path: p.path,
            by: p.other.title === '' ? `session ${p.other.session.slice(0, 8)}` : p.other.title,
            session: p.other.session.slice(0, 8),
            tool: p.tool,
            mins: Math.max(0, Math.round((now - p.other.at) / 60_000)),
            stat: diffstat(p.other.summary),
            diff: p.other.summary
              .split('\n')
              .slice(0, CARD_LINES)
              .map(line => clip(line, 160)),
            // The engine's dialog is up: no button can answer that one.
            inTerminal: asking?.on === 'question',
          },
    last:
      lastDecision === undefined
        ? null
        : { verdict: lastDecision.verdict, path: lastDecision.path, by: lastDecision.other.replace(/^'(.*)'$/, '$1'), at: lastDecision.at },
  }
}

// The person's answer. On the card while one stands in for the mod, and in
// the terminal otherwise, moving between them as windows come and go, so an
// edit never waits where nobody can answer it. In the terminal: the band's
// and the pane's buttons close the pane with it. Where the pane can't be
// placed (a narrow terminal: an open made from a tool call is unasked), the
// engine's own question asks instead, and its Show diff opens the pane as the
// person's ask, else logs the diff a line to a row. With nobody to ask (a
// background session no surface watches): `headless`.
async function decide($: Engine, p: CollisionPending): Promise<'allow' | 'deny' | 'headless'> {
  const until = (await $.clock.now()) + CARD_MS
  const file = p.path.split('/').pop() ?? p.path

  for (;;) {
    const left = until - (await $.clock.now())

    if (isInSidebar() && left > 0) {
      // Without its child there is no waiting on a card: the terminal asks.
      const said = await askCard($, left).catch(() => 'failed' as const)

      if (said === 'allow' || said === 'deny') {
        return said
      }

      if (said === 'gone') {
        continue
      }
    }

    if (!isInteractive && (await $.session.surfaces().catch(() => [])).length === 0) {
      return 'headless'
    }
    asking = { on: 'pane', isLast: isInSidebar() }
    const opened = await $.ui.open({ id: PANE, title: `Their diff · ${file}`, wait: true, focus: true }).finally(() => {
      asking = undefined
    })

    if (opened.isPlaced && opened.value === 'card') {
      continue
    }

    if (opened.isPlaced) {
      return opened.value === 'allow' ? 'allow' : 'deny'
    }
    // Left open, the undrawn pane would show up later, answering nothing.
    await $.ui.close({ id: PANE }).catch(() => undefined)

    return askInDialog($, p, file)
  }
}

async function askInDialog($: Engine, p: CollisionPending, file: string): Promise<'allow' | 'deny'> {
  asking = { on: 'question' }
  sidebarChanged()

  try {
    const question = `${file} was changed by ${whoOf(p.other)} ${ago((await $.clock.now()) - p.other.at)}. Edit it anyway?`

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
      const diff = await $.ui.open({ id: PANE, title: `Their diff · ${file}`, wait: true, focus: true }).catch(() => undefined)

      if (diff?.isPlaced === true && (diff.value === 'allow' || diff.value === 'deny')) {
        return diff.value
      }

      if (diff?.isPlaced !== true) {
        await $.ui.close({ id: PANE }).catch(() => undefined)
        logDiff($, p, await $.clock.now())
      }
    }
  } finally {
    asking = undefined
  }
}

export const register: Register = on => {
  drawBeacon(on)
  keepShown(on)
  on('state.set', { plugin: 'conch-collision-guard', key: ['pending', 'decision'] }, async ($, e, next) => {
    const done = await next(e)
    sidebarChanged()

    return done
  }).catch(($, e, next) => next(e))

  on('session.start', async ($, e, next) => {
    isInteractive = e.isInteractive

    if (e.isInteractive) {
      startSidebar($, {
        mod: 'conch-collision-guard',
        report: () => card($),
        act: action => onCard($, action),
        onShown: isShown => onCardShown($, isShown),
      })
    }

    return next(e)
  })

  // The session's title, where Claude Code has one (/rename, or its own),
  // names it in other sessions' collisions; else its first prompt does.
  on('classic.UserPromptSubmit', async ($, e, next) => {
    const named = typeof e.session_title === 'string' ? e.session_title.replace(/\s+/g, ' ').trim() : ''

    if (named !== '') {
      await update($, title, () => clip(named, 60))
    }

    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    if ((await read($, title)) === '' && e.command === undefined && e.isMeta !== true) {
      const first = e.text.replace(/\s+/g, ' ').trim()
      await update($, title, () => clip(first, 60))
    }

    if (e.isMeta !== true) {
      await update($, decision, () => null)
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
      await update($, shown, () => other)
      await update($, decision, () => null)
      await update($, pending, () => p)
      let verdict: 'allow' | 'deny' | 'headless'

      try {
        verdict = await decide($, p)
      } finally {
        await update($, pending, () => null)
      }
      answered.add(key)

      if (verdict === 'deny') {
        await decided($, p, 'deny')

        return { deny: denyText(p, now, 'the person declined this edit') }
      }

      if (verdict === 'headless') {
        // No one to ask: the first try is refused so the model re-reads the
        // file; the retry goes through. The band and a toast say so, for
        // whoever looks at this session later.
        await decided($, p, 'paused')
        $.ui.toast(`collision-guard paused one edit of ${p.path.split('/').pop() ?? p.path}: no one to ask in this background session; the retry goes through`)

        return { deny: denyText(p, now, 'paused once for a fresh read (a background session: no one to ask)') }
      }
      await decided($, p, 'allow')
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
    const d = await read($, decision)

    if ((p === null && d === null) || e.props.hasSurvey || (await read($, inSidebar))) {
      return next(e)
    }
    const { Box, Button, Text } = $.ui.resolve(e)
    const width = e.props.bodyColumns
    const room = Math.max(20, width - 2)

    if (p === null && d !== null) {
      const file = room > 90 ? d.path : (d.path.split('/').pop() ?? d.path)
      const look =
        d.verdict === 'deny'
          ? { bg: BAND.red, glyph: '✗', ink: INK.red, text: `Denied — left ${file} to ${d.other}` }
          : d.verdict === 'allow'
            ? { bg: BAND.green, glyph: '✓', ink: INK.green, text: `Allowed — edited ${file} over ${d.other}'s change` }
            : { bg: BAND.amber, glyph: '⏸', ink: INK.amberBright, text: `Paused once — ${file} was changed by ${d.other}; no one to ask here, the retry goes through` }

      return (
        <Box backgroundColor={look.bg} width={width}>
          <Text>
            <Text color={look.ink}>{` ${look.glyph} `}</Text>
            <Text color={d.verdict === 'deny' ? INK.redText : INK.amberText}>{clip(look.text, room - 4)}</Text>
          </Text>
        </Box>
      )
    }

    if (p === null) {
      return next(e)
    }
    const now = await $.clock.now()
    const stat = diffstat(p.other.summary)
    const isWide = room > 100
    const file = isWide ? p.path : (p.path.split('/').pop() ?? p.path)
    const words = `${isWide ? 'was edited by' : 'edited by'} ${whoOf(p.other)} ${ago(now - p.other.at)}`

    return (
      <Box flexDirection="column" width={width}>
        <Box backgroundColor={BAND.amber} justifyContent="space-between" width={width}>
          <Text>
            <Text color={INK.amberBright} bold>{` ⚠ ${clip(file, Math.max(12, room - words.length - stat.length - 8))}`}</Text>
            <Text color={INK.amberText}>{` ${clip(words, room - file.length - stat.length - 8)}`}</Text>
          </Text>
          <Text color={INK.amberDim}>{`${stat} `}</Text>
        </Box>
        <Box backgroundColor={BAND.amberRow} gap={1} width={width}>
          <Text> </Text>
          <Button key="allow" label="Allow" variant="primary" hotkey="a" onPress={() => $.ui.close({ id: PANE, value: 'allow' })} />
          <Button key="deny" label="Deny" hotkey="d" onPress={() => $.ui.close({ id: PANE, value: 'deny' })} />
          <Button key="diff" label="Show diff" hotkey="s" onPress={() => $.ui.open({ id: PANE, focus: true })} />
          {room > 80 && <Text color={INK.amberDim}>edit anyway · leave it to them · their change →</Text>}
        </Box>
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    const p = await read($, pending)
    const other = p?.other ?? (await read($, shown))
    const now = await $.clock.now()
    const room = Math.max(16, e.props.bodyColumns - 2)

    if (other === null) {
      return <Text dimColor>No collision.</Text>
    }

    return (
      <Box flexDirection="column">
        <Text bold>{clip(other.title === '' ? `session ${other.session.slice(0, 8)}` : other.title, room)}</Text>
        <Text dimColor>{clip(`session ${other.session.slice(0, 8)} · ${other.tool} · ${ago(now - other.at)}`, room)}</Text>
        <Text dimColor>{clip(`${other.path} · ${diffstat(other.summary)}`, room)}</Text>
        <Text> </Text>
        {other.summary.split('\n').map(line => (
          <Text
            backgroundColor={line.startsWith('+ ') ? 'diffAddedDimmed' : line.startsWith('- ') ? 'diffRemovedDimmed' : undefined}
            color={line.startsWith('@@') ? INK.violet : undefined}
            wrap="truncate"
          >
            {line === '' ? ' ' : line}
          </Text>
        ))}
        <Text> </Text>
        {p !== null ? (
          <Box gap={1}>
            <Button key="pane-allow" label="Allow the edit" variant="primary" hotkey="a" onPress={() => $.ui.close({ id: PANE, value: 'allow' })} />
            <Button key="pane-deny" label="Deny" hotkey="d" onPress={() => $.ui.close({ id: PANE, value: 'deny' })} />
          </Box>
        ) : (
          <Text dimColor>their change, not yet landed</Text>
        )}
      </Box>
    )
  })
}
