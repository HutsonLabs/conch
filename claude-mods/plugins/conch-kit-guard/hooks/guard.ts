// What kit's guard says, read. The rules are kit's alone
// (src-tauri/crates/hut-kit/src/hooks/guard.rs): `kit hook guard --explain`
// gives its decision on a command, `--rules` the list. No `$` here, so this
// reads (and tests) alone.

export type Rules = { rules: { sub: string; instead: string }[]; reads: string[] }

// A command kit's guard denies for what it does to a jj repo.
export type Denied = {
  // kit's own deny text, whole.
  reason: string
  // `git commit`, `jj squash`.
  sub: string
  // The one command of the line that is to blame.
  segment: string
  instead: string
  // What to run in its place, where the command says enough.
  jj?: string
}

function parse(stdout: string): Record<string, unknown> | undefined {
  try {
    const v: unknown = JSON.parse(stdout)

    return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

const word = (v: unknown) => (typeof v === 'string' ? v : '')

// Whether a command is worth asking kit about: a process is started for it.
export function mentionsVcs(command: string): boolean {
  return /\b(git|jj)\b/.test(command)
}

// `--rules`' answer; undefined from a kit from before it, which prints nothing.
export function parseRules(stdout: string): Rules | undefined {
  const v = parse(stdout)

  if (v === undefined || !Array.isArray(v.rules)) {
    return undefined
  }
  const rules = v.rules.flatMap((r: { sub?: unknown; instead?: unknown } | null) =>
    typeof r?.sub === 'string' ? [{ sub: r.sub, instead: word(r.instead) }] : [],
  )

  return rules.length === 0 ? undefined : { rules, reads: Array.isArray(v.reads) ? v.reads.filter(r => typeof r === 'string') : [] }
}

// `--explain`'s deny of a git write in a jj repo, or of a jj command. Not its
// other denies (a build on a full disk, a write outside the repo): those are
// kit's own hook's to say.
export function parseDenied(stdout: string): Denied | undefined {
  const v = parse(stdout)
  const [reason, sub, advice] = [word(v?.reason), word(v?.sub), word(v?.advice)]

  if (v?.verdict !== 'deny' || reason === '' || (advice === '' && !/^jj\b/.test(sub))) {
    return undefined
  }

  return {
    reason,
    sub,
    segment: word(v.segment) || sub,
    instead: advice || reason,
    ...(word(v.jj) === '' ? {} : { jj: word(v.jj) }),
  }
}

// The folder and each one above it, nearest first.
export function upTheTree(dir: string): string[] {
  const parts = dir.split('/').filter(part => part !== '')

  return [...parts.map((_, i) => `/${parts.slice(0, parts.length - i).join('/')}`), '/']
}
