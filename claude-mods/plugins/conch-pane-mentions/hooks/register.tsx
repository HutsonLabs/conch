import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { DraftMention, MentionedPane } from '../types'
import { conchPanesTry, conchReadTry } from './conch'
import type { ConchPane } from './conch'
import { clip } from './text'
import { drawBeacon, sidebarChanged, startSidebar } from './sidebar'

const SCROLLBACK = 200
const MENTION = /(?:^|\s)@pane:([A-Za-z0-9_.:-]+)/g

const attached = atom({ plugin: 'conch-pane-mentions', key: 'attached' } as const, [])
const draft = atom({ plugin: 'conch-pane-mentions', key: 'draft' } as const, [])
const problem = atom({ plugin: 'conch-pane-mentions', key: 'problem' } as const, null)

type Engine = EngineInterface

// The pane a mention names: its unique name, its id, or the one name it starts.
export function resolvePane(panes: readonly ConchPane[], name: string): ConchPane | undefined {
  const n = name.toLowerCase()
  const exact = panes.find(p => p.id === name || p.name === n)

  if (exact !== undefined) {
    return exact
  }
  const starts = panes.filter(p => p.name.startsWith(n))

  return starts.length === 1 ? starts[0] : undefined
}

export function mentions(text: string): string[] {
  return [...new Set([...text.matchAll(MENTION)].map(m => (m[1] ?? '').replace(/[.:]+$/, '')))].filter(n => n !== '')
}

export function describe(p: Pick<ConchPane, 'command' | 'cwd' | 'id'>): string {
  return [p.command, p.cwd].filter(x => x !== '').join(' · ') || p.id
}

export function contextBlock(p: MentionedPane): string {
  return [
    `<conch-pane name="${p.name}" id="${p.id}" title="${p.title}" command="${p.command}" cwd="${p.cwd}">`,
    'The screen of the Conch terminal pane the person mentioned with @pane, as plain text (scrollback first):',
    p.screen.replace(/\s+$/, ''),
    '</conch-pane>',
  ].join('\n')
}

// Why a conch call came to nothing, in words for the person.
function why(reason: 'outside' | 'missing' | 'failed', stderr: string): string {
  return reason === 'outside'
    ? 'not in a Conch pane'
    : reason === 'missing'
      ? 'the conch CLI is not on PATH'
      : `conch failed: ${clip(stderr.replace(/^conch:\s*/, ''), 120)}`
}

// Panes, cached for a few seconds: autocomplete and the draft ask on every key.
let cache: { at: number; panes: ConchPane[] } | undefined

async function panes($: Engine): Promise<{ panes: ConchPane[]; failure?: string }> {
  const t = await $.clock.now()

  if (cache !== undefined && t - cache.at < 3000) {
    return { panes: cache.panes }
  }
  const got = await conchPanesTry($)

  if (!got.isOk) {
    return { panes: [], failure: why(got.reason, got.stderr) }
  }
  cache = { at: t, panes: got.panes }

  return { panes: got.panes }
}

async function capture($: Engine, pane: ConchPane): Promise<MentionedPane | string> {
  const read = await conchReadTry($, pane.id, SCROLLBACK)

  return read.isOk
    ? { name: pane.name, id: pane.id, title: pane.title, command: pane.command, cwd: pane.cwd, screen: read.stdout, at: await $.clock.now() }
    : why(read.reason, read.stderr)
}

// The draft's mentions, for the card: what each will attach when the prompt goes.
async function noteDraft($: Engine, text: string): Promise<void> {
  const names = text.includes('@pane:') ? mentions(text) : []
  const was = await read($, draft)

  if (names.length === 0) {
    if (was.length > 0) {
      await update($, draft, () => [])
    }

    return
  }
  // The first mention waits for the list once; after that a key reads the
  // cache and a stale one is refreshed behind it, for the next key.
  let failure: string | undefined

  if (cache === undefined) {
    failure = (await panes($)).failure
  } else if ((await $.clock.now()) - cache.at >= 3000) {
    void panes($)
  }
  const list = cache?.panes ?? []
  const next: DraftMention[] = names.map(name => {
    const pane = resolvePane(list, name)

    return pane === undefined ? { name, detail: failure ?? `no pane named ${name}` } : { name: pane.name, id: pane.id, detail: describe(pane) }
  })

  if (JSON.stringify(next) !== JSON.stringify(was)) {
    await update($, draft, () => next)
  }
}

// Names and sizes: never the screen, which goes to the model alone.
async function card($: Engine): Promise<Record<string, unknown>> {
  const typed = await read($, draft)
  const unknown = typed.find(d => d.id === undefined)

  return {
    draft: typed.find(d => d.id !== undefined)?.name ?? null,
    attached: (await read($, attached)).slice(0, 12).map(p => ({
      pane: p.name,
      desc: clip(describe(p), 160),
      lines: p.screen.replace(/\s+$/, '').split('\n').length,
    })),
    problem: unknown?.detail ?? (await read($, problem)),
  }
}

export const register: Register = on => {
  drawBeacon(on)
  on('state.set', { plugin: 'conch-pane-mentions', key: ['attached', 'draft', 'problem'] }, async ($, e, next) => {
    const done = await next(e)
    sidebarChanged()

    return done
  }).catch(($, e, next) => next(e))

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    if (e.isInteractive) {
      startSidebar($, {
        mod: 'conch-pane-mentions',
        report: () => card($),
      })
    }

    return started
  })

  on('prompt.autocomplete', { token: /^@pane:/ }, async ($, e, next) => {
    const beneath = await next(e)
    const typed = e.token.slice('@pane:'.length).toLowerCase()
    const { panes: list } = await panes($)
    const rows = list
      .filter(p => p.name.startsWith(typed) || p.id.startsWith(typed))
      .slice(0, 8)
      .map(p => ({ text: `@pane:${p.name}`, label: `@pane:${p.name}`, description: describe(p) }))

    return { suggestions: [...rows, ...beneath.suggestions] }
  })

  // The card says it as soon as a mention is typed, before the prompt is sent.
  on('prompt.edit', async ($, e, next) => {
    const box = await next(e)

    if (box.text.includes('@pane:') || e.text.includes('@pane:')) {
      await noteDraft($, box.text).catch(() => undefined)
    }

    return box
  })

  on('prompt.change', async ($, e, next) => {
    await noteDraft($, e.text).catch(() => undefined)

    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.command !== undefined || e.isMeta === true) {
      return next(e)
    }
    const names = mentions(e.text)
    await update($, draft, () => [])

    if (names.length === 0) {
      // A later prompt with no mention clears the last one's.
      await update($, attached, () => [])
      await update($, problem, () => null)

      return next(e)
    }
    const listed = await panes($)
    const found: MentionedPane[] = []
    const missed: string[] = []

    for (const name of names) {
      const pane = resolvePane(listed.panes, name)
      const got = pane === undefined ? (listed.failure ?? `no pane named ${name}`) : await capture($, pane)

      if (typeof got === 'string') {
        missed.push(`@pane:${name}: ${got}`)
      } else {
        found.push(got)
      }
    }
    await update($, attached, () => found)
    await update($, problem, () => (missed.length === 0 ? null : missed.join(' · ')))

    // No card may be there to say a mention failed, so Claude is told.
    const context = [...found.map(contextBlock), ...missed.map(m => `<conch-pane-problem>Not attached: ${m}</conch-pane-problem>`)]

    return next({ ...e, context: [...(e.context ?? []), ...context] })
  })

}
