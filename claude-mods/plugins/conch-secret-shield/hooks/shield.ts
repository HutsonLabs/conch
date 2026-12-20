// The secret shield's rules as plain functions: which shell commands would
// print a secret into the transcript, and which values in a tool's output
// look like credentials. Best effort, and no `$`, so each reads (and tests)
// alone.

// A variable whose name says it holds a credential.
const SECRET_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIALS?|AUTH)(_|$)/i

// A file whose contents are credentials.
const SECRET_FILE =
  /(^|\/)(\.env(\.(?!example\b|sample\b|template\b|dist\b|defaults?\b)[\w.-]+)?|\.netrc|\.git-credentials|\.pypirc|\.npmrc|credentials(\.json)?|\.aws\/credentials|id_(rsa|dsa|ecdsa|ed25519)(?!\.pub)|[\w.-]+\.pem|[\w.-]+\.key|\.docker\/config\.json|secrets?\.(json|ya?ml|toml))$/

// Commands that print a file they are given.
const FILE_READERS = new Set(['cat', 'less', 'more', 'head', 'tail', 'bat', 'batcat', 'nl', 'strings', 'xxd', 'od', 'hexdump', 'base64', 'tac', 'sort', 'uniq', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'awk', 'gawk', 'sed', 'column', 'jq', 'yq', 'cut', 'paste', 'diff', 'vimcat', 'view'])

// What passes its input on to the output unchanged, or nearly.
const PASSTHROUGH = new Set(['cat', 'tee', 'head', 'tail', 'less', 'more', 'sort', 'uniq', 'grep', 'egrep', 'fgrep', 'rg', 'xxd', 'od', 'base64', 'hexdump', 'sed', 'awk', 'gawk', 'column', 'tr', 'nl', 'jq', 'yq', 'fold', 'rev', 'tac', 'strings', 'cut'])

const PRINTERS = new Set(['echo', 'printf', 'print', 'cat'])

type Command = { words: string[]; redirectsOut: boolean }
type Pipeline = Command[]

type Parsed = { pipelines: Pipeline[]; subs: string[] }

// Replaces each $( ) and ` ` with a placeholder, recursively collecting the
// insides; quotes are kept as they are.
function lift(command: string, subs: string[]): string {
  let out = ''
  let i = 0
  let quote: '"' | "'" | undefined

  while (i < command.length) {
    const ch = command[i] ?? ''

    if (quote === "'") {
      if (ch === "'") {
        quote = undefined
      }
      out += ch
      i += 1
      continue
    }

    if (ch === "'" && quote === undefined) {
      quote = "'"
      out += ch
      i += 1
      continue
    }

    if (ch === '"') {
      quote = quote === '"' ? undefined : '"'
      out += ch
      i += 1
      continue
    }

    if (ch === '$' && command[i + 1] === '(' && command[i + 2] !== '(') {
      let depth = 1
      let j = i + 2

      while (j < command.length && depth > 0) {
        if (command[j] === '(') {
          depth += 1
        } else if (command[j] === ')') {
          depth -= 1
        }
        j += 1
      }
      subs.push(command.slice(i + 2, j - 1))
      out += `\u0000${subs.length - 1}\u0000`
      i = j
      continue
    }

    if (ch === '`') {
      const end = command.indexOf('`', i + 1)
      const stop = end === -1 ? command.length : end
      subs.push(command.slice(i + 1, stop))
      out += `\u0000${subs.length - 1}\u0000`
      i = stop + 1
      continue
    }
    out += ch
    i += 1
  }

  return out
}

// Splits at top-level operators: `;` `&&` `||` `&` newline end a pipeline,
// `|` joins its commands. Quotes are honoured.
function split(line: string): Pipeline[] {
  const pipelines: Pipeline[] = []
  let pipeline: string[] = []
  let current = ''
  let quote: '"' | "'" | undefined

  const endCommand = () => {
    pipeline.push(current)
    current = ''
  }
  const endPipeline = () => {
    endCommand()
    pipelines.push(pipeline.map(parseCommand).filter(c => c.words.length > 0))
    pipeline = []
  }

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] ?? ''
    const next = line[i + 1]

    if (quote !== undefined) {
      if (ch === quote) {
        quote = undefined
      }
      current += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
    } else if (ch === '|' && next === '|') {
      endPipeline()
      i += 1
    } else if (ch === '&' && next === '&') {
      endPipeline()
      i += 1
    } else if (ch === '|') {
      endCommand()
    } else if (ch === '>' && next === '&') {
      // >&2 and the like stay part of the command.
      current += '>&'
      i += 1
    } else if (ch === '&' && line[i - 1] !== '>') {
      endPipeline()
    } else if (ch === ';' || ch === '\n') {
      endPipeline()
    } else {
      current += ch
    }
  }
  endPipeline()

  return pipelines.filter(p => p.length > 0)
}

function parseCommand(text: string): Command {
  const words: string[] = []
  let redirectsOut = false
  let word = ''
  let isWord = false
  let quote: '"' | "'" | undefined
  const push = () => {
    if (isWord) {
      words.push(word)
    }
    word = ''
    isWord = false
  }

  for (const ch of text) {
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
      push()
    } else {
      word += ch
      isWord = true
    }
  }
  push()

  // Redirections: `> file` / `>> file` / `1> file` send stdout away (to the
  // terminal again only for /dev/stdout, /dev/tty and `>&2`, whose stderr the
  // transcript also shows).
  const kept: string[] = []

  for (let i = 0; i < words.length; i += 1) {
    const w = words[i] ?? ''
    const m = /^(\d*)(&>>?|>>?)(.*)$/.exec(w)

    if (m === null) {
      kept.push(w)
      continue
    }
    let target = m[3] ?? ''

    if (target === '') {
      i += 1
      target = words[i] ?? ''
    }

    if (m[1] === '2') {
      continue
    }

    if (!/^(\/dev\/(stdout|stderr|tty)|&[12])$/.test(target)) {
      redirectsOut = true
    }
  }

  // Leading assignments and wrappers are not the command.
  let start = 0

  while (start < kept.length && /^(sudo|command|exec|time|nice|nohup)$/.test(kept[start] ?? '')) {
    start += 1
  }

  return { words: kept.slice(start), redirectsOut }
}

function parse(command: string): Parsed {
  const subs: string[] = []
  const lifted = lift(command, subs)

  return { pipelines: split(lifted), subs }
}

function name(words: readonly string[]): string {
  return (words[0] ?? '').split('/').pop() ?? ''
}

function holdsSub(word: string): number[] {
  return [...word.matchAll(/\u0000(\d+)\u0000/g)].map(m => Number(m[1]))
}

// Why a single command prints a secret on its stdout, if it does.
function produces(words: readonly string[], secretVars: ReadonlySet<string>, subLeaks: readonly (string | undefined)[]): string | undefined {
  const cmd = name(words)
  const args = words.slice(1)

  if (cmd === 'kit' && args[0] === 'secret' && args[1] === 'get') {
    return `\`kit secret get ${args[2] ?? ''}\` prints the secret's value`
  }

  if (cmd === 'gh' && args[0] === 'auth' && args[1] === 'token') {
    return '`gh auth token` prints the GitHub token'
  }

  if (cmd === 'security' && /^find-(generic|internet)-password$/.test(args[0] ?? '') && args.some(a => a === '-w' || a === '-g')) {
    return '`security find-*-password -w` prints a keychain password'
  }

  if (cmd === 'op' && args[0] === 'read') {
    return '`op read` prints a 1Password secret'
  }

  if (cmd === 'printenv') {
    const names = args.filter(a => !a.startsWith('-'))

    if (names.length === 0) {
      return '`printenv` dumps every environment variable, credentials included'
    }
    const secret = names.find(n => SECRET_NAME.test(n))

    if (secret !== undefined) {
      return `\`printenv ${secret}\` prints a credential`
    }
  }

  if (cmd === 'env' && args.every(a => a.startsWith('-'))) {
    return '`env` dumps every environment variable, credentials included'
  }

  if ((cmd === 'set' || cmd === 'export' || cmd === 'declare' || cmd === 'typeset') && (args.length === 0 || args.every(a => /^-[px]+$/.test(a)))) {
    return `\`${words.join(' ')}\` dumps the shell's variables, credentials included`
  }

  if (FILE_READERS.has(cmd) && !masks(words)) {
    const file = args.find(a => !a.startsWith('-') && SECRET_FILE.test(a.replace(/^~\//, '')))

    if (file !== undefined) {
      return `\`${cmd} ${file}\` prints a file of credentials`
    }
  }

  if (PRINTERS.has(cmd) || cmd === 'printf') {
    for (const a of args) {
      for (const i of holdsSub(a)) {
        const leak = subLeaks[i]

        if (leak !== undefined) {
          return `\`${cmd}\` of $(…) prints what it captured: ${leak}`
        }
      }
      const variable = [...a.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g)]
        .map(m => m[1] ?? '')
        .find(v => secretVars.has(v) || SECRET_NAME.test(v))

      if (variable !== undefined) {
        return `\`${cmd} $${variable}\` prints a credential`
      }
    }
  }

  return undefined
}

// Masking consumers: what passes on only names or counts, never values.
function masks(words: readonly string[]): boolean {
  const cmd = name(words)
  const all = words.join(' ')

  if (cmd === 'wc') {
    return true
  }

  if ((cmd === 'grep' || cmd === 'egrep' || cmd === 'rg') && words.some(w => /^-[a-zA-Z]*[qcl][a-zA-Z]*$/.test(w))) {
    return true
  }

  if (cmd === 'cut' && /-d\s*=|-d'='|-d"="/.test(all) && /-f\s*1\b/.test(all)) {
    return true
  }

  if (cmd === 'sed' && /s\/=\.\*\/\//.test(all)) {
    return true
  }

  if ((cmd === 'awk' || cmd === 'gawk') && /-F\s*=/.test(all) && /print \$1\b/.test(all)) {
    return true
  }

  return false
}

// Why `command` would print a secret into the transcript, or undefined.
export function leakOf(command: string): string | undefined {
  const { pipelines, subs } = parse(command)
  // Whether each $( ) would itself produce a secret (to be captured).
  const subLeaks = subs.map(sub => {
    const inner = parse(sub)

    for (const pipeline of inner.pipelines) {
      const reason = pipeline.length > 0 ? produces(pipeline[0]?.words ?? [], new Set(), []) : undefined

      if (reason !== undefined) {
        return reason
      }
    }

    return undefined
  })
  // A $( ) that itself prints a captured secret to the terminal: `$(kit secret get X >&2)`.
  const innerLeak = subs.map(leakOf).find(r => r !== undefined)

  if (innerLeak !== undefined && /\/dev\/tty|>&2/.test(subs.join(' '))) {
    return innerLeak
  }
  const secretVars = new Set<string>()

  for (const pipeline of pipelines) {
    // `X=$(kit secret get N)` (or export/local X=…) marks X as a secret.
    const first = pipeline[0]?.words ?? []
    const assigns = (['export', 'local', 'readonly', 'declare'].includes(first[0] ?? '') ? first.slice(1) : first).filter(w =>
      /^[A-Za-z_][A-Za-z0-9_]*=/.test(w),
    )

    for (const assign of assigns) {
      const [variable = '', value = ''] = assign.split(/=(.*)/s)

      if (holdsSub(value).some(i => subLeaks[i] !== undefined)) {
        secretVars.add(variable)
      }
    }

    for (const [i, command] of pipeline.entries()) {
      const reason = produces(command.words, secretVars, subLeaks)

      if (reason === undefined) {
        continue
      }
      // Follow the output down the pipe until it is captured or printed.
      let printed = !command.redirectsOut

      for (let j = i + 1; printed && j < pipeline.length; j += 1) {
        const downstream = pipeline[j]

        if (downstream === undefined) {
          break
        }

        if (masks(downstream.words) || !PASSTHROUGH.has(name(downstream.words))) {
          printed = false
        } else if (downstream.redirectsOut && name(downstream.words) !== 'tee') {
          printed = false
        }
      }

      if (printed) {
        return reason
      }
    }
  }

  return undefined
}

// The deny the model reads. Worded so the engine's credential finder (which
// masks a value after `secret…:` or a `NAME="…"` it takes for a credential)
// leaves it whole: a masked deny would read "[REDACTED] command…" and count
// as a mask on the shield's own words.
export function denyText(reason: string): string {
  return (
    `conch-secret-shield blocked this command, which would print a secret into the transcript: ${reason}. ` +
    'Pass the value inline without echoing it instead, e.g. ' +
    '`some-cmd --token "$(kit secret get NAME)"`, or `kit secret run NAME=ENVVAR -- cmd`; ' +
    'to list variables use names only (`env | cut -d= -f1`).'
  )
}

// Known credential formats, each masked as [redacted:<kind>].
const FORMATS: readonly { kind: string; re: RegExp }[] = [
  { kind: 'private-key', re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----/g },
  { kind: 'anthropic-key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { kind: 'openai-key', re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/g },
  { kind: 'github-token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})/g },
  { kind: 'gitlab-token', re: /\bglpat-[A-Za-z0-9_-]{20,}/g },
  { kind: 'aws-key-id', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: 'slack-token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { kind: 'google-key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: 'stripe-key', re: /\b(?:sk|rk)_live_[0-9a-zA-Z]{24,}/g },
  { kind: 'npm-token', re: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { kind: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
]

// NAME=value lines whose name says credential and whose value looks like one.
const ASSIGNMENT =
  /^(\s*(?:export\s+)?[A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY)[A-Za-z0-9_]*\s*[=:]\s*)(["']?)([A-Za-z0-9_\-+/=.]{12,})\2\s*$/gim

// The engine's credential finder ($.session.redact) writes this in place of a
// value. After a `secret…:` label it masks whatever word comes next, so
// `claude plugin test` printing "conch-secret-shield: 0 fail" came back as
// "conch-secret-shield: [REDACTED] fail", and "secrets: inherit" lost its word.
const ENGINE_MASK = '[REDACTED]'
const SECRET_LABEL = /secret[\w-]*:\s*$/i
const TOKEN_CHAR = /[A-Za-z0-9_\-+/=.]/

// A value no credential looks like: a short count, port, year or exit code
// (up to 7 digits), or one plain word (up to 10 letters, no digits, at most
// a leading capital). Keys and tokens are long and mixed.
export function harmless(value: string): boolean {
  return /^\d{1,7}$/.test(value) || /^[A-Za-z][a-z]{0,9}$/.test(value)
}

// `masked` (the engine's redaction of `original`) with each [REDACTED] put
// back where it hid a harmless word right after a `secret…:` label. Every
// other mask stays, `NAME="…"` assignments included, and when the two texts
// can't be lined up word for word the engine's text is kept whole.
export function unmaskHarmless(original: string, masked: string): string {
  const parts = masked.split(ENGINE_MASK)
  const head = parts[0] ?? ''

  if (parts.length === 1 || !original.startsWith(head)) {
    return masked
  }
  let out = head
  let pos = head.length

  for (let i = 1; i < parts.length; i += 1) {
    const next = parts[i] ?? ''
    let end: number

    if (i === parts.length - 1) {
      end = original.length - next.length

      if (!original.endsWith(next) || end <= pos) {
        return masked
      }
    } else {
      end = next === '' ? -1 : original.indexOf(next, pos + 1)

      if (end === -1) {
        return masked
      }
    }
    const value = original.slice(pos, end)
    const isWhole = !TOKEN_CHAR.test(original[end] ?? '')
    const isLabelled = SECRET_LABEL.test(original.slice(Math.max(0, pos - 80), pos))
    // The mod's own [redacted:<kind>] is already a mask: masking it again
    // only counted one secret twice.
    const isOurs = /^\[redacted(?::[a-z-]+)?\]$/.test(value)
    out += (isOurs || (isWhole && isLabelled && harmless(value)) ? value : ENGINE_MASK) + next
    pos = end + next.length
  }

  return out
}

export type Redaction = { text: string; kinds: string[] }

export function redactKnown(text: string): Redaction {
  const kinds: string[] = []
  let out = text

  for (const { kind, re } of FORMATS) {
    out = out.replace(re, () => {
      kinds.push(kind)

      return `[redacted:${kind}]`
    })
  }
  out = out.replace(ASSIGNMENT, (whole, head: string, q: string, value: string) => {
    if (!/[0-9]/.test(value) || !/[A-Za-z]/.test(value) || value.startsWith('[redacted')) {
      return whole
    }
    kinds.push('assignment')

    return `${head}${q}[redacted]${q}`
  })

  return { text: out, kinds }
}
