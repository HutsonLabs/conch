// The files a Bash command reads or writes, where its words say so plainly:
// a redirect into a file (`> f`, `>> f`, `tee f`), an in-place edit (`sed -i
// … f`), or a file named to a reader (`cat f`, `head f`, `tail f`, `less f`,
// `wc f`). Anything less plain (a variable, a glob, a subshell, a path made
// at run time) is left out rather than guessed. No `$` here, so it reads (and
// tests) alone.

export type BashTouch = { path: string; kind: 'read' | 'edited' | 'created'; how: string }

const READERS = new Set(['cat', 'head', 'tail', 'less', 'more', 'wc', 'bat'])
// Not files: devices, fd duplications, process substitutions.
const NOT_A_FILE = /^(?:\/dev\/|&|\d*>|<\()/

// The command's segments (split at `;`, `&&`, `||`, `|`, newlines), outside quotes.
function segments(command: string): string[] {
  const out: string[] = []
  let at = ''
  let quote: '"' | "'" | undefined

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] ?? ''

    if (quote !== undefined) {
      at += ch

      if (ch === quote) {
        quote = undefined
      }
      continue
    }

    if (ch === '"' || ch === "'") {
      quote = ch
      at += ch
    } else if (ch === ';' || ch === '\n' || ch === '|' || (ch === '&' && command[i + 1] === '&')) {
      out.push(at)
      at = ''

      if ((ch === '&' || ch === '|') && command[i + 1] === ch) {
        i += 1
      }
    } else {
      at += ch
    }
  }
  out.push(at)

  return out.map(s => s.trim()).filter(s => s !== '')
}

// A segment's words, quotes taken off; undefined when it holds anything a
// shell would expand (then nothing in it is counted).
function words(segment: string): string[] | undefined {
  if (/[$`*?[\]{}]|<\(|>\(/.test(segment.replace(/'[^']*'/g, "''"))) {
    return undefined
  }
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

function join(base: string, path: string): string {
  if (path.startsWith('/')) {
    return path
  }
  const parts = `${base}/${path}`.split('/')
  const out: string[] = []

  for (const part of parts) {
    if (part === '..') {
      out.pop()
    } else if (part !== '.' && part !== '') {
      out.push(part)
    }
  }

  return `/${out.join('/')}`
}

const isFile = (word: string | undefined): word is string => word !== undefined && word !== '' && !word.startsWith('-') && !NOT_A_FILE.test(word)

// What `command`, run in `cwd`, plainly reads and writes; `exists` says
// whether a file was there before it ran (a redirect into a new file creates it).
export function bashTouches(command: string, cwd: string, exists: (path: string) => boolean): BashTouch[] {
  let dir = cwd
  const out: BashTouch[] = []
  // A write into a file that was not there creates it (sed -i never does).
  const add = (path: string, kind: BashTouch['kind'], how: string) => {
    const full = join(dir, path)
    const kindNow = kind === 'edited' && how !== 'bash sed -i' && !exists(full) ? 'created' : kind

    out.push({ path: full, kind: kindNow, how })
  }

  for (const segment of segments(command)) {
    const w = words(segment)

    if (w === undefined || w.length === 0) {
      continue
    }

    // `cd dir` moves where the later segments' relative paths start.
    if (w[0] === 'cd') {
      if (w.length === 2 && isFile(w[1])) {
        dir = join(dir, w[1])
      }
      continue
    }

    // Redirects into a file, anywhere in the segment: `> f`, `>f`, `>> f`, `2> f`.
    for (let i = 0; i < w.length; i += 1) {
      const m = /^(\d?)(>>|>\|?)(.*)$/.exec(w[i] ?? '')

      if (m === null || m[1] === '2') {
        continue
      }
      const target = m[3] !== '' ? m[3] : w[i + 1]

      if (isFile(target)) {
        add(target, 'edited', m[2] === '>>' ? 'bash >>' : 'bash >')
      }
    }
    // The command itself, its redirects taken out.
    const args = w.filter((word, i) => !/^\d?(>>|>\|?|<)/.test(word) && !/^\d?(>>|>\|?|<)$/.test(w[i - 1] ?? ''))
    const program = args[0] ?? ''

    if (READERS.has(program)) {
      // `head -n 20 f`: an option's value is no file.
      const files = args.slice(1).filter((word, i, all) => isFile(word) && !/^-[nc]$/.test(all[i - 1] ?? '') && !/^\d+$/.test(word))

      for (const file of files) {
        add(file, 'read', `bash ${program}`)
      }
    } else if (program === 'tee') {
      for (const file of args.slice(1).filter(isFile)) {
        add(file, 'edited', 'bash tee')
      }
    } else if (program === 'sed' && args.some(a => /^-i/.test(a) || a === '--in-place')) {
      // sed -i [suffix] [-e script | script] files…: the files are the words
      // after the script.
      const rest = args.slice(1)
      let i = 0
      let hasScript = false

      while (i < rest.length) {
        const a = rest[i] ?? ''

        if (a === '-e' || a === '-f') {
          hasScript = true
          i += 2
        } else if (a.startsWith('-')) {
          // BSD `-i ''`: the empty suffix is its own word.
          i += a === '-i' && rest[i + 1] === '' ? 2 : 1
        } else if (!hasScript) {
          hasScript = true
          i += 1
        } else {
          break
        }
      }

      for (const file of rest.slice(i).filter(isFile)) {
        add(file, 'edited', 'bash sed -i')
      }
    }
  }

  return out
}
