import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, Timer } from 'claude-code'

import type { AgentLine, DetachedAgent } from '../types'
import { conch, conchPane, conchTry, oneLine } from './conch'
import { INK, clip } from './look'
import { drawBeacon, keepShown, pinStatus, sidebarChanged, startSidebar } from './sidebar'

const PANE = 'detach'
const agent = atom({ plugin: 'conch-detach', key: 'agent' } as const, null)

// A card in Conch's sidebar stands in for the mod's rows, panes and status line.
const inSidebar = atom({ plugin: 'conch-detach', key: 'inSidebar' } as const, false)

type Engine = EngineInterface

const BRIEF_PROMPT = [
  'Write a handoff brief for another Claude Code agent who will continue this conversation in the same',
  'working directory, without this transcript. Plain Markdown, under 600 words, with these sections:',
  '## Goal (what the person asked for, in their words where it matters)',
  '## Done so far (files changed, commands run, findings)',
  '## In progress (exactly where the work stands now)',
  '## Next steps (an ordered list)',
  '## Constraints (the person\'s rules and preferences stated in this conversation)',
  'Answer with the brief alone. You have no tools: answer straight away.',
].join('\n')

export function resumePrompt(note: string): string {
  return [
    'The person detached this conversation from their terminal into a detached Conch agent: they may have quit it.',
    'Carry on where we left off and keep going until the task is done; they may check in later.',
    ...(note === '' ? [] : [`Their note on detaching: ${note}`]),
  ].join(' ')
}

// `ag-7f3 · spawned · pid 123 · ~/.conch/agents/ag-7f3/` → ag-7f3
export function agentIdOf(stdout: string): string | undefined {
  return /^(\S+) · spawned/m.exec(stdout)?.[1]
}

// The agent's folder as Conch printed it (`~/.conch/agents/ag-7f3/`, under
// ~/.term-hut on an older Conch), else where Conch keeps agents now.
export function agentDirOf(stdout: string, id: string, home: string): string {
  const printed = /^\S+ · spawned · .*· (\S+)\s*$/m.exec(stdout)?.[1]?.replace(/\/+$/, '')

  if (printed?.startsWith('~/') === true) {
    return `${home}${printed.slice(1)}`
  }

  return printed?.startsWith('/') === true ? printed : `${home}/.conch/agents/${id}`
}

// One stream-json line of the agent's out.ndjson as progress lines.
export function progressOf(line: string): AgentLine[] {
  let row: Record<string, unknown>

  try {
    row = JSON.parse(line) as Record<string, unknown>
  } catch {
    return []
  }

  if (row.type === 'assistant') {
    const content = (row.message as { content?: unknown } | undefined)?.content

    return (Array.isArray(content) ? content : []).flatMap((block: Record<string, unknown>): AgentLine[] => {
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
        return [{ kind: 'say' as const, text: oneLine(block.text, 300) }]
      }

      if (block.type === 'tool_use' && typeof block.name === 'string') {
        const input = (block.input ?? {}) as Record<string, unknown>
        const arg = [input.command, input.file_path, input.pattern, input.description].find(x => typeof x === 'string')

        return [{ kind: 'tool' as const, text: oneLine(`${block.name}${arg === undefined ? '' : `: ${String(arg)}`}`, 120) }]
      }

      return []
    })
  }

  if (row.type === 'result') {
    const isError = row.is_error === true || (typeof row.subtype === 'string' && row.subtype.startsWith('error'))
    const text = typeof row.result === 'string' ? oneLine(row.result, 300) : String(row.subtype ?? 'finished')

    return [{ kind: isError ? 'error' : 'done', text }]
  }

  return []
}

async function home($: Engine): Promise<string | undefined> {
  try {
    const h = await $.env.get('HOME')

    return h === undefined || h === '' ? undefined : h
  } catch {
    return undefined
  }
}

// The brief: the model's own summary of the conversation (a fork over the
// transcript, served from the prompt cache), else the last messages as they are.
async function brief($: Engine): Promise<string> {
  try {
    const forked = await $.model.fork({ prompt: BRIEF_PROMPT, effort: 'low' })

    if (forked.isAnswered && forked.text.trim() !== '') {
      return forked.text.trim()
    }
  } catch {
    // Fall through to the transcript.
  }
  const messages = await $.session.messages()

  return [
    '## Recent conversation (the summary could not be written; this is the transcript\'s tail)',
    ...messages.slice(-12).map(m => `**${m.role}:** ${m.text.length > 1500 ? `${m.text.slice(0, 1499)}…` : m.text}`),
  ].join('\n\n')
}

function statusOf(last: AgentLine | undefined): DetachedAgent['status'] {
  return last?.kind === 'done' ? 'done' : last?.kind === 'error' ? 'error' : 'working'
}

let poller: Timer | undefined
let offset = 0
let carry = ''

// Reads what the agent wrote since the last poll.
async function poll($: Engine): Promise<void> {
  const a = await read($, agent)

  if (a === null) {
    return
  }
  const path = `${a.dir}/out.ndjson`
  let added: AgentLine[] = []

  try {
    const stat = await $.fs.stat(path)

    if (stat.size < offset) {
      offset = 0
    }

    if (stat.size > offset) {
      const start = Math.max(offset, stat.size - 256 * 1024)
      const text = await $.fs.read(path, { as: 'text', offset: start, length: stat.size - start })
      offset = stat.size
      const lines = (carry + text).split('\n')
      carry = lines.pop() ?? ''
      added = lines.flatMap(progressOf)
    }
  } catch {
    return
  }

  if (added.length === 0) {
    return
  }
  const last = added.at(-1)
  await update($, agent, was =>
    was === null || was.id !== a.id
      ? was
      : {
          ...was,
          lines: [...was.lines, ...added].slice(-200),
          status: statusOf(last),
        },
  )
  // Said here too: a write from a timer raises no state.set of the mod's own.
  sidebarChanged()

  if (last?.kind === 'done' || last?.kind === 'error') {
    $.ui.toast(`Conch agent ${a.id} ${last.kind === 'done' ? 'finished' : 'stopped on an error'}`)
  }
}

function follow($: Engine, isOn: boolean): void {
  poller?.cancel()
  poller = isOn ? $.clock.every(2000, () => void poll($)) : undefined
}

async function openInConch($: Engine, a: DetachedAgent): Promise<boolean> {
  if ((await conchPane($)) === undefined) {
    return false
  }
  // The agent's replies as they come (its raw stream where jq is missing).
  const out = `${a.dir}/out.ndjson`
  const show =
    `command -v jq >/dev/null && tail -n +1 -f "$0" | jq -r --unbuffered 'select(.type=="assistant") | .message.content[]? | ` +
    `if .type=="text" then .text elif .type=="tool_use" then "→ " + .name else empty end' || tail -n +1 -f "$0"`

  return (await conch($, ['split', '--', 'sh', '-c', show, out])) !== undefined
}

async function openPane($: Engine, a: DetachedAgent): Promise<void> {
  await update($, agent, was => (was === null ? was : { ...was, isFollowing: true }))
  follow($, true)
  await poll($)
  // Only ever the person's (their /detach, their Follow): placed at any
  // width, and `focus` brings its tab to the front when it is already open.
  await $.ui.open({ id: PANE, title: `${a.id} · following`, focus: true })
}

async function card($: Engine): Promise<Record<string, unknown>> {
  const a = await read($, agent)

  return { agent: a === null ? null : { id: a.id, label: a.label, status: a.status, last: a.lines.at(-1)?.text ?? null } }
}

export const register: Register = on => {
  drawBeacon(on)
  keepShown(on)
  on('state.set', { plugin: 'conch-detach', key: 'agent' }, async ($, e, next) => {
    const done = await next(e)
    sidebarChanged()

    return done
  }).catch(($, e, next) => next(e))

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.command.register({
      name: 'detach',
      argumentHint: '[note for the agent]',
      description: 'Hand this conversation to a detached Conch agent that keeps working after you quit',
    })
    const a = await read($, agent)

    if (a?.isFollowing === true) {
      follow($, true)
    }

    if (e.isInteractive) {
      startSidebar($, {
        mod: 'conch-detach',
        // A background session is detached already.
        isForegroundOnly: true,
        report: () => card($),
        onShown: async isShown => {
          await update($, inSidebar, () => isShown)
        },
      })
    }

    return started
  })

  on('command.run', { command: 'detach' }, async ($, e) => {
    const h = await home($)
    const cwd = await $.session.cwd()
    const id = await $.session.id()

    if (h === undefined) {
      return { text: 'detach: no HOME to find the agent in.' }
    }
    const note = e.args.trim()
    const t = await $.clock.now()
    const first = (await $.session.messages()).find(m => m.role === 'user' && m.text.trim() !== '')
    let label = oneLine(first?.text ?? 'detached session', 60)
    let how: string

    // The agent resumes this very conversation where Conch can (--resume).
    let ran = await conchTry($, ['agent', 'run', '--resume', id, '--cwd', cwd, '--label', label, '--prompt', resumePrompt(note)], {
      anywhere: true,
      timeoutMs: 30_000,
    })
    let briefPath: string | undefined

    if (ran.isOk && agentIdOf(ran.stdout) !== undefined) {
      how = 'It resumed this conversation and carries on from here.'
    } else if (!ran.isOk && ran.reason === 'missing') {
      return { text: 'detach: Conch could not start an agent: the conch CLI is not on PATH here. This session goes on as before.' }
    } else {
      // An older conch: a fresh agent with a handoff brief instead.
      const info = await $.session.info()
      const text = await brief($)
      label = oneLine((text.match(/## Goal\s*\n+([^\n]+)/)?.[1] ?? label).replace(/^[-*]\s*/, ''), 60)
      const prompt = [
        `You are continuing a Claude Code conversation that the person detached from session ${id} into this Conch agent.`,
        `Working directory: ${cwd}. The full transcript, if you need a detail the brief leaves out: ${info.transcriptPath}`,
        'Pick up at "Next steps" and keep going until the goal is met; the person may check in later.',
        ...(note === '' ? [] : ['', `## The person's note on detaching`, note]),
        '',
        text,
      ].join('\n')
      const dir = `${h}/.conch/mods/detach`
      briefPath = `${dir}/${id}-${t}.md`

      try {
        await $.process.run(['mkdir', '-p', dir], { timeoutMs: 5000 })
        await $.fs.write(briefPath, prompt)
      } catch {
        return { text: `detach: could not write the handoff brief to ${briefPath}.` }
      }
      ran = await conchTry($, ['agent', 'run', '--cwd', cwd, '--prompt-file', briefPath, '--label', label], {
        anywhere: true,
        timeoutMs: 30_000,
      })
      how = `It started from a handoff brief of this conversation (${briefPath}).`
    }
    const stdout = ran.isOk ? ran.stdout : ''
    const agentId = agentIdOf(stdout)

    if (agentId === undefined) {
      const why = ran.isOk ? 'it printed no agent id' : oneLine(ran.stderr.replace(/^(?:conch|hut):\s*/, ''), 200)

      return {
        text: `detach: Conch could not start an agent: ${why}.${briefPath === undefined ? '' : ` The brief is at ${briefPath}.`} This session goes on as before.`,
      }
    }
    const a: DetachedAgent = {
      id: agentId,
      label,
      dir: agentDirOf(stdout, agentId, h),
      ...(briefPath === undefined ? {} : { briefPath }),
      startedAt: t,
      isFollowing: false,
      status: 'working',
      lines: [],
    }
    offset = 0
    carry = ''
    await update($, agent, () => a)
    $.ui.toast(`Moved to Conch agent ${agentId}: it keeps working after you quit`)
    pinStatus($, `⇱ detached · ${agentId}`)
    // The person's /detach: the follow pane opens at any width.
    await openPane($, a).catch(() => undefined)

    return {
      text: [
        `Detached to Conch agent ${agentId} ("${label}"). ${how}`,
        `Quit this session so the two don't both work on it. Its output: ${a.dir}/out.ndjson.`,
        'Open shows it in a Conch pane, Follow here; Conch lists it under Sessions.',
      ].join('\n'),
    }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const a = await read($, agent)

    if (a === null || e.props.hasSurvey || (await read($, inSidebar))) {
      return next(e)
    }
    const { Box, Button, Text } = $.ui.resolve(e)
    const mark = a.status === 'done' ? '✓' : a.status === 'error' ? '✗' : '⇱'
    const room = e.props.bodyColumns

    return (
      <Box gap={1}>
        <Text color={a.status === 'error' ? INK.red : INK.green}>{` ${mark} ${a.id}`}</Text>
        <Button
          key="open"
          label="Open"
          variant="primary"
          hotkey="o"
          onPress={async () => {
            // The person's press: a Conch pane may open for it (`conch split`);
            // outside Conch, the follow pane instead.
            if (!(await openInConch($, a))) {
              await openPane($, a)
            }
          }}
        />
        <Button key="follow" label={a.isFollowing ? 'Following' : 'Follow'} hotkey="f" onPress={() => openPane($, a)} />
        {room > 60 && (
          <Text dimColor>
            {a.status !== 'working' ? a.status : a.isFollowing ? `following ${a.id} in the pane` : 'open it in Conch · follow it here'}
          </Text>
        )}
        <Button
          key="dismiss"
          label="✕"
          role="dismiss"
          onPress={async () => {
            follow($, false)
            pinStatus($, undefined)
            await update($, agent, () => null)
          }}
        />
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const a = await read($, agent)

    if (a === null) {
      return <Text dimColor>No detached agent. /detach hands this conversation to one.</Text>
    }
    const rows = Math.max(3, (e.viewport?.rows ?? 24) - 5)
    const room = Math.max(16, e.props.bodyColumns - 2)

    return (
      <Box flexDirection="column">
        <Text>
          <Text color={a.status === 'error' ? INK.red : a.status === 'done' ? INK.green : INK.yellow}>● </Text>
          {a.status}
          <Text dimColor>{` · ${a.lines.filter(l => l.kind === 'tool').length} tool calls`}</Text>
        </Text>
        <Text dimColor>{clip(a.label, room)}</Text>
        {a.lines.length === 0 && <Text dimColor>Waiting for its first words…</Text>}
        {a.lines.slice(-rows).map(line => (
          <Text color={line.kind === 'error' ? INK.red : line.kind === 'done' ? INK.green : undefined} dimColor={line.kind === 'tool'} wrap="truncate">
            {line.kind === 'tool' ? `→ ${line.text}` : line.text}
          </Text>
        ))}
        <Text dimColor>{clip(`${a.dir.replace(/^\/(?:Users|home)\/[^/]+/, '~')}/out.ndjson`, room)}</Text>
      </Box>
    )
  })
}
