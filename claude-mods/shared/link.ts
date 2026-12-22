// A stand-in for `conch mod link` in the mods' tests: the pane is this one,
// what the mod reports is kept, and the test says the lines the link would.
// Called before the test's own mocks: the first hook on an event is asked
// first.
//
// The source of truth is claude-mods/shared/link.ts; kit copies it verbatim
// into each plugin's tests/link.ts (.devkit.toml [[copy]]).
import type { On } from 'claude-code'

export function mockLink(on: On, options: { panes?: string | (() => string); job?: string } = {}) {
  const reports: Record<string, unknown>[] = []
  const opened: string[][] = []
  const lines: string[] = []
  let wake: (() => void) | undefined
  let isEnded = false

  // Matched by what they run, so a test's own mocks of the same calls stand
  // beside them (an array matches by any element).
  on('env.get', { name: 'CONCH_PANE_ID' }, () => ({ value: 'sh_here' }))
  // `job`: a background session's.
  on('env.get', { name: 'CLAUDE_CODE_SESSION_KIND' }, () => ({ value: options.job === undefined ? undefined : 'bg' }))
  on('env.get', { name: 'CLAUDE_JOB_DIR' }, () => ({ value: options.job === undefined ? undefined : `/h/.claude/jobs/${options.job}` }))
  on('process.run', { argv: 'panes' }, () => ({
    value: {
      exitCode: 0,
      stdout: (typeof options.panes === 'function' ? options.panes() : options.panes) ?? JSON.stringify([{ id: 'hut_sh_here', title: '', cwd: '/w', command: 'zsh', pid: 1, here: true, mods: 1 }]),
      stderr: '',
      isStdoutTruncated: false,
      isStderrTruncated: false,
    },
  }))
  on('process.open', { argv: 'conch' }, (_, e) => {
    opened.push([...e.argv])

    return { value: { token: `conch-link-${opened.length}` as never, pid: 7 } }
  })
  on('process.send', { subject: { argv: 'conch' } }, (_, e) => {
    reports.push((JSON.parse(e.text) as { report: Record<string, unknown> }).report)

    return { value: undefined }
  })
  on('process.read', { subject: { argv: 'conch' } }, async () => {
    while (lines.length === 0 && !isEnded) {
      await new Promise<void>(resolve => {
        wake = resolve
      })
    }
    const text = lines.shift()

    return text === undefined
      ? { value: { exit: { code: 0, signal: null } } }
      : { value: { stream: 'stdout' as const, text } }
  })
  on('session.redact', (_, e) => ({ value: e.text.replace(/sk-[a-z0-9-]+/g, '[REDACTED]') }))

  const say = (line: Record<string, unknown>) => {
    lines.push(`${JSON.stringify(line)}\n`)
    wake?.()
  }

  return {
    reports,
    opened,
    shown: (isShown: boolean) => say({ shown: isShown }),
    act: (action: string, target?: string) => say({ act: { action, target: target ?? null } }),
    beacon: (has: boolean) => say({ beacon: has }),
    end: () => {
      isEnded = true
      wake?.()
    },
  }
}

// Lets the promises under a mocked clock run.
export async function settle(clock: { advance: (ms: number) => Promise<unknown> }, ms = 600): Promise<void> {
  for (let i = 0; i < 24; i += 1) {
    await clock.advance(ms / 24)
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0)
    })
  }
}
