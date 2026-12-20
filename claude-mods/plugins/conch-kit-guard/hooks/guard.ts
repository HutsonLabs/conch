// kit's jj guard as plain functions: which git commands write, and the jj
// command to use instead. No `$` here, so the rules read (and test) alone.

export type GitWrite = {
  // The git subcommand as typed (`commit`, `push`).
  sub: string
  // The segment of the command line that holds it.
  segment: string
  // The directory it runs in, when the line says (`git -C dir`, `cd dir &&`).
  dir?: string
  // What to run instead.
  instead: string
}

// Each git write and its jj counterpart, from the jj skill's table.
export const RULES: readonly { sub: string; instead: string }[] = [
  { sub: 'commit', instead: 'jj commit -m MSG (or jj describe -m MSG, then jj new); --amend: edit the files and jj describe -m' },
  { sub: 'add', instead: 'nothing to stage: jj tracks every file in @ (rm / mv as usual)' },
  { sub: 'rebase', instead: 'jj rebase -b @ -o "trunk()" (reorder: jj rebase -r REV -A/-B REV)' },
  { sub: 'reset', instead: 'jj restore [PATH...] for files, jj abandon REV for a change' },
  { sub: 'checkout', instead: 'jj new REV (start on top) or jj edit REV; files: jj restore PATH' },
  { sub: 'switch', instead: 'jj new REV (or jj edit REV)' },
  { sub: 'restore', instead: 'jj restore PATH (from @-; --from REV for another source)' },
  { sub: 'stash', instead: 'jj new (the edits are already a change; come back with jj edit REV)' },
  { sub: 'push', instead: 'kit push (never jj git push)' },
  { sub: 'pull', instead: 'jj git fetch, then jj rebase -b @ -o "trunk()"' },
  { sub: 'merge', instead: 'jj new @ REV (a merge change); landing is kit merge' },
  { sub: 'cherry-pick', instead: 'jj duplicate REV -B @' },
  { sub: 'revert', instead: 'jj revert -r REV -B @' },
  { sub: 'rm', instead: 'plain rm: jj records the deletion' },
  { sub: 'mv', instead: 'plain mv: jj records the rename' },
  { sub: 'clean', instead: 'jj restore (tracked files), or rm the untracked ones' },
  { sub: 'branch', instead: 'jj bookmark create|delete|rename NAME' },
  { sub: 'tag', instead: 'jj tag (or leave tagging to kit release)' },
  { sub: 'am', instead: 'jj new, then apply the patch with the files' },
]

// Subcommands whose read-only forms pass: `git stash list`, `git branch`.
const READ_FORMS: Record<string, (args: readonly string[]) => boolean> = {
  stash: args => ['list', 'show'].includes(args[0] ?? ''),
  branch: args =>
    args.length === 0 ||
    args.every(a => /^(-a|-r|-v|-vv|--all|--remotes|--list|-l|--show-current|--contains|--merged|--no-merged|--format=.*|--sort=.*|--color.*|--no-color)$/.test(a)),
  tag: args => args.length === 0 || args.every(a => /^(-l|--list|-n\d*|--contains|--sort=.*|--format=.*)$/.test(a)),
}

// git's own options that take a value in the next word.
const GIT_OPTS_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env'])

// Words that run the next word as the command.
const WRAPPERS = new Set(['sudo', 'command', 'exec', 'time', 'nice', 'nohup', 'env', 'xargs'])

// The words of one shell segment, quotes taken off; good enough to find a
// command's name and its first arguments (no expansion is attempted).
export function words(segment: string): string[] {
  const out: string[] = []
  let word = ''
  let quote: '"' | "'" | undefined
  let isWord = false

  for (const ch of segment) {
    if (quote !== undefined) {
      if (ch === quote) {
        quote = undefined
      } else {
        word += ch
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch
      isWord = true
    } else if (/\s/.test(ch)) {
      if (isWord) {
        out.push(word)
      }
      word = ''
      isWord = false
    } else {
      word += ch
      isWord = true
    }
  }

  if (isWord) {
    out.push(word)
  }

  return out
}

// A command line's simple commands: split at ; && || | & and newlines, and
// the insides of $( ) and backticks counted as commands of their own.
export function segments(command: string): string[] {
  const inner: string[] = []
  const outer = command
    .replace(/\$\(([^()]*)\)/g, (_, body: string) => {
      inner.push(body)

      return ' '
    })
    .replace(/`([^`]*)`/g, (_, body: string) => {
      inner.push(body)

      return ' '
    })

  return [...outer.split(/&&|\|\||[;|&\n]/), ...inner.flatMap(segments)]
    .map(s => s.trim())
    .filter(s => s !== '')
}

// The git writes a Bash command line would run.
export function gitWrites(command: string): GitWrite[] {
  const found: GitWrite[] = []
  let cdDir: string | undefined

  for (const segment of segments(command)) {
    let argv = words(segment)

    // Leading assignments (FOO=bar git commit) and wrappers.
    while (argv.length > 0) {
      const head = argv[0] ?? ''

      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(head) || WRAPPERS.has(head)) {
        argv = argv.slice(1)
      } else {
        break
      }
    }

    const name = (argv[0] ?? '').split('/').pop()

    if (name === 'cd') {
      cdDir = argv[1]
      continue
    }

    if (name !== 'git') {
      continue
    }

    let i = 1
    let dir = cdDir

    while (i < argv.length && (argv[i] ?? '').startsWith('-')) {
      const opt = argv[i] ?? ''

      if (opt === '-C') {
        dir = argv[i + 1]
      }
      i += GIT_OPTS_WITH_VALUE.has(opt) ? 2 : 1
    }

    const sub = argv[i]
    const rule = RULES.find(r => r.sub === sub)

    if (sub === undefined || rule === undefined) {
      continue
    }

    const rest = argv.slice(i + 1)

    if (READ_FORMS[sub]?.(rest) === true) {
      continue
    }

    found.push({ sub, segment, ...(dir === undefined ? {} : { dir }), instead: rule.instead })
  }

  return found
}

const quote = (text: string) => `"${text.replace(/(["\\$`])/g, '\\$1')}"`

// The one jj (or kit) command to run in this write's place, where the git
// command says enough to write it (`git commit -am "x"` → `jj commit -m "x"`);
// undefined where the counterpart needs a choice the command doesn't make.
export function jjCommand(write: Pick<GitWrite, 'sub' | 'segment'>): string | undefined {
  const argv = words(write.segment)
  const at = argv.findIndex(w => w === write.sub)
  const rest = at < 0 ? [] : argv.slice(at + 1)
  const positional = rest.filter(w => !w.startsWith('-'))

  switch (write.sub) {
    case 'commit': {
      const m = rest.findIndex(w => w === '-m' || w === '--message' || /^-[a-z]*m$/.test(w))
      const message = m >= 0 ? rest[m + 1] : rest.find(w => w.startsWith('--message='))?.slice('--message='.length)

      return message === undefined || message === '' ? undefined : `jj commit -m ${quote(message)}`
    }
    case 'push':
      return 'kit push'
    case 'pull':
      return 'jj git fetch && jj rebase -b @ -o "trunk()"'
    case 'stash':
      return 'jj new'
    case 'checkout':
    case 'switch':
      return positional.length === 1 && !rest.includes('--') ? `jj new ${positional[0]}` : undefined
    case 'restore':
      return positional.length > 0 ? `jj restore ${positional.join(' ')}` : undefined
    case 'branch':
      return positional.length === 1 ? `jj bookmark create ${positional[0]} -r @` : undefined
    case 'cherry-pick':
      return positional.length === 1 ? `jj duplicate ${positional[0]} -B @` : undefined
    case 'revert':
      return positional.length === 1 ? `jj revert -r ${positional[0]} -B @` : undefined
    default:
      return undefined
  }
}

export function denyText(write: GitWrite): string {
  return (
    `conch-kit-guard: \`git ${write.sub}\` writes history behind jj's back in this jj repo ` +
    `(it can lose work). Use instead: ${jjCommand(write) === undefined ? write.instead : `\`${jjCommand(write)}\` (${write.instead})`}. ` +
    'Read-only git (status, diff, log, show) is fine.'
  )
}

// Joins a directory onto a base the way a shell would (no symlinks resolved).
export function joinPath(base: string, dir: string | undefined): string {
  if (dir === undefined || dir === '') {
    return base
  }

  const raw = dir.startsWith('/') ? dir : `${base.replace(/\/+$/, '')}/${dir}`
  const parts: string[] = []

  for (const part of raw.split('/')) {
    if (part === '' || part === '.') {
      continue
    }

    if (part === '..') {
      parts.pop()
    } else {
      parts.push(part)
    }
  }

  return `/${parts.join('/')}`
}

// The folder and each one above it, nearest first.
export function upTheTree(dir: string): string[] {
  const out: string[] = []
  let at = joinPath('/', dir)

  for (;;) {
    out.push(at)

    if (at === '/') {
      return out
    }
    at = at.slice(0, at.lastIndexOf('/')) || '/'
  }
}
