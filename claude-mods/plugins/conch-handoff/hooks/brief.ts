// The handoff itself, with no engine in it: what the conversation held
// (counted from its rows, not asked of the model), the prompts that have
// Claude write its part, the check on what it wrote, and the file.
import type { AgentInfo, SessionMessage } from 'claude-code'

import { bashTouches } from './bash'

export const SECTIONS = [
  '## Goal',
  '## What was asked',
  '## Conversation summary',
  '## Where it stands',
  '## Next steps',
  '## Rules and decisions',
] as const

// Opens the prompt that asks for the handoff: the rows from it on are the
// mod's own and are not counted.
export const WRITE_MARK = 'Write a handoff for a fresh chat'

export const WRITE_PROMPT = [
  `${WRITE_MARK} that will carry on this work in the same directory without this conversation.`,
  'Reply with Markdown alone and call no tools: the reply is saved as it is, and no length limit applies to it. Use these six headings, as they are here, in this order:',
  ...SECTIONS,
  '',
  'Under Goal: what the person wants in the end.',
  'Under What was asked: every request they made, in order, in their words where it matters, and whether it is done.',
  'Under Conversation summary: what was tried, found and changed, and why.',
  'Under Where it stands: exactly where the work is now, what is finished and checked, what is half done, any call that was cut off, and background commands still running.',
  'Under Next steps: an ordered list. Write "None" if the work is finished, and name anything that needs the person\'s answer.',
  "Under Rules and decisions: the person's rules, preferences and decisions, and dead ends not to repeat.",
  '',
  'This request is not part of the work: leave it out. Name files by path. Never write out a password, token or key: say where it is kept.',
  'Lists of the files, skills, links, tools and running subagents are added for you.',
].join('\n')

export function rewritePrompt(missing: readonly string[]): string {
  return `${WRITE_MARK} again: the last reply left out ${missing.join(', ')}. Reply with the whole handoff as Markdown, every heading included, and call no tools.`
}

// The sections the reply lacks, or has with nothing under them.
export function missingSections(text: string): string[] {
  const lines = text.split('\n').map(line => line.trim())

  return SECTIONS.filter(section => {
    const at = lines.findIndex(line => line.toLowerCase().startsWith(section.toLowerCase()))

    if (at < 0) {
      return true
    }
    const next = lines.findIndex((line, i) => i > at && /^##? /.test(line))

    return !lines.slice(at + 1, next < 0 ? undefined : next).some(line => line !== '')
  })
}

// The most complete of the replies a turn held, the later of two alike. A
// Stop hook of the person's can have Claude reply again, shorter, after the
// handoff itself.
export function bestOf(replies: readonly string[]): string {
  return replies.reduce((best, reply) => (missingSections(reply).length <= missingSections(best).length && reply.trim() !== '' ? reply : best), '')
}

export type FileFact = { path: string; kind: 'read' | 'edited' | 'created'; count: number }

export type Facts = {
  prompts: number
  replies: number
  calls: number
  files: FileFact[]
  skills: string[]
  links: string[]
  tools: [name: string, count: number][]
}

const RANK = { read: 0, edited: 1, created: 2 } as const

function touchesOf(tool: string, input: Record<string, unknown>, cwd: string): { path: string; kind: FileFact['kind'] }[] {
  if (tool === 'Bash') {
    return typeof input.command === 'string' ? bashTouches(input.command, cwd, () => true) : []
  }
  const path = typeof input.file_path === 'string' ? input.file_path : input.notebook_path

  if (typeof path !== 'string') {
    return []
  }

  return tool === 'Read' || tool === 'NotebookRead'
    ? [{ path, kind: 'read' }]
    : tool === 'Write'
      ? [{ path, kind: 'created' }]
      : tool === 'Edit' || tool === 'MultiEdit' || tool === 'NotebookEdit'
        ? [{ path, kind: 'edited' }]
        : []
}

const SECRET_QUERY = /[?&#][^=&#]*(?:token|key|secret|sig|signature|password|auth|credential)[^=&#]*=/i

// The links in a text, without a login or a query that carries a credential.
export function linksOf(text: string): string[] {
  return (text.match(/https?:\/\/[^\s<>"'`)\]}\\]+/g) ?? []).map(found => {
    const link = found.replace(/[.,;:!?*_]+$/, '').replace(/^(https?:\/\/)[^/@]*@/, '$1')

    return SECRET_QUERY.test(link) ? link.replace(/[?#].*$/, '') : link
  })
}

const isPerson = (row: SessionMessage) =>
  row.role === 'user' &&
  row.text.trim() !== '' &&
  !row.text.startsWith('<task-notification>') &&
  !/^The \S+ plugin sent a message/.test(row.text)

// What the rows hold. `others` are subagents' rows: their files, skills,
// links and tools count, their messages do not.
export function factsOf(rows: readonly SessionMessage[], cwd: string, others: readonly SessionMessage[] = []): Facts {
  const files = new Map<string, FileFact>()
  const tools = new Map<string, number>()
  const skills = new Set<string>()
  const links = new Set<string>()

  for (const row of [...rows, ...others]) {
    for (const link of linksOf(row.text)) {
      links.add(link)
    }

    for (const [, name] of row.role === 'user' ? row.text.matchAll(/<command-name>\/?([^<]+)<\/command-name>/g) : []) {
      skills.add(`/${name ?? ''}`)
    }

    for (const use of row.toolUses) {
      tools.set(use.tool, (tools.get(use.tool) ?? 0) + 1)

      if (use.isError === true) {
        continue
      }

      if (use.tool === 'Skill' && typeof use.input.skill === 'string') {
        skills.add(use.input.skill)
      }

      if (typeof use.input.url === 'string') {
        linksOf(use.input.url).forEach(link => links.add(link))
      }

      for (const { path, kind } of touchesOf(use.tool, use.input, cwd)) {
        const was = files.get(path)
        files.set(path, {
          path,
          kind: was !== undefined && RANK[was.kind] > RANK[kind] ? was.kind : kind,
          count: (was?.count ?? 0) + 1,
        })
      }
    }
  }

  return {
    prompts: rows.filter(isPerson).length,
    replies: rows.filter(row => row.role === 'assistant' && row.text.trim() !== '').length,
    calls: rows.reduce((n, row) => n + row.toolUses.length, 0),
    files: [...files.values()].sort((a, b) => RANK[b.kind] - RANK[a.kind] || b.count - a.count || (a.path < b.path ? -1 : 1)),
    skills: [...skills],
    links: [...links],
    tools: [...tools.entries()].sort((a, b) => b[1] - a[1]),
  }
}

// The rows ahead of the mod's own request for the handoff.
export function withoutRequest(rows: readonly SessionMessage[]): SessionMessage[] {
  const at = rows.findIndex(row => row.role === 'user' && row.text.includes(WRITE_MARK))

  return at < 0 ? [...rows] : rows.slice(0, at)
}

// The conversation's last messages as they are, for a handoff Claude did not
// finish writing.
export function tailOf(rows: readonly SessionMessage[]): string {
  return [
    "## The conversation's last messages",
    ...rows
      .filter(row => row.text.trim() !== '')
      .slice(-12)
      .map(row => `**${row.role}:** ${row.text.length > 2000 ? `${row.text.slice(0, 1999)}…` : row.text}`),
  ].join('\n\n')
}

const MAX_ROWS = 60

function listed(items: readonly string[]): string[] {
  const more = items.length - MAX_ROWS

  return items.length === 0 ? ['None.'] : [...items.slice(0, MAX_ROWS).map(item => `- ${item}`), ...(more > 0 ? [`- … and ${more} more`] : [])]
}

export type Brief = {
  number: number
  at: string
  session: string
  cwd: string
  transcript?: string
  tokens: number
  window: number
  text: string
  facts: Facts
  agents: readonly Pick<AgentInfo, 'id' | 'description' | 'type' | 'status' | 'name'>[]
  earlier: readonly string[]
}

const isLive = (agent: Pick<AgentInfo, 'status'>) => !['completed', 'failed', 'killed'].includes(agent.status)
const isLost = (agent: Pick<AgentInfo, 'status'>) => agent.status === 'failed'

export function compose(b: Brief): string {
  const f = b.facts
  const live = b.agents.filter(isLive)
  const lost = b.agents.filter(isLost)
  const name = (a: Brief['agents'][number]) => `\`${a.id}\` ${a.description} (${a.type}${a.name === undefined ? '' : `, named ${a.name}`}): ${a.status}`

  return [
    `# Handoff ${b.number}`,
    '',
    `Written ${b.at} in ${b.cwd}, at ${Math.round(b.tokens / 1000)}k of ${Math.round(b.window / 1000)}k tokens, from session ${b.session}.`,
    ...(b.transcript === undefined ? [] : [`The whole conversation, for a detail this leaves out: ${b.transcript}`]),
    ...(b.earlier.length === 0 ? [] : [`The handoff before this one: ${b.earlier.at(-1) ?? ''}`]),
    '',
    b.text.trim(),
    '',
    '## Running subagents',
    ...(live.length === 0
      ? ['None.']
      : [
          'Started by the chat before this one and still at work. Their results arrive here by themselves: do not start them again. SendMessage reaches one by its id.',
          ...listed(live.map(name)),
        ]),
    ...(lost.length === 0 ? [] : ['', 'Ended without finishing; start again what is still needed:', ...listed(lost.map(name))]),
    '',
    `## Messages (${f.prompts + f.replies})`,
    `${f.prompts} from the person, ${f.replies} replies, ${f.calls} tool calls.`,
    '',
    `## Files touched (${f.files.length})`,
    ...listed(f.files.map(file => `${file.kind} \`${file.path}\`${file.count > 1 ? ` (${file.count}×)` : ''}`)),
    '',
    `## Skills and commands used (${f.skills.length})`,
    ...listed(f.skills),
    '',
    `## Links (${f.links.length})`,
    ...listed(f.links),
    '',
    `## Tools used (${f.tools.length})`,
    f.tools.length === 0 ? 'None.' : f.tools.map(([tool, n]) => `${tool} ${n}`).join(', '),
    '',
  ].join('\n')
}

export function continuePrompt(text: string, path: string | undefined): string {
  return [
    `This chat carries on an earlier one that was running out of context. Its handoff is below${path === undefined ? '' : `, saved at ${path}`}.`,
    'Go on from "Next steps" now, under the same rules. If nothing is left to do, or the next step needs the person\'s answer, say so in a line or two and stop.',
    '',
    text,
  ].join('\n')
}

// 20261221-172309-3f9c2a1e.md, in UTC.
export function fileName(ms: number, session: string): string {
  const [day = '', time = ''] = new Date(ms).toISOString().split('T')

  return `${day.replaceAll('-', '')}-${time.slice(0, 8).replaceAll(':', '')}-${session.replace(/[^\w]/g, '').slice(0, 8) || 'session'}.md`
}

export const isHandoffFile = (name: string) => /^\d{8}-\d{6}-\w{1,8}\.md$/.test(name)

// A folder name per project: its path with every separator a dash.
export function projectSlug(root: string): string {
  return root.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'root'
}
