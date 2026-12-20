// Which Bash calls the dock takes over, and how it names and reads them. No
// `$` here, so the rules read (and test) alone.

// Long-running servers and watchers.
const SERVER =
  /\b(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:dev|start|serve|preview|watch)\b|npx\s+(?:vite|next|serve|http-server)\b|vite(?:\s|$)|next\s+(?:dev|start)\b|webpack(?:-dev-server|\s+serve)\b|astro\s+dev\b|remix\s+dev\b|nuxt\s+dev\b|python3?\s+-m\s+http\.server\b|flask\s+run\b|uvicorn\b|gunicorn\b|hypercorn\b|rails\s+s(?:erver)?\b|bundle\s+exec\s+rails\s+s|php\s+-S\b|cargo\s+(?:run|watch)\b|go\s+run\b|air(?:\s|$)|docker\s+compose\s+up\b(?!.*\s-d\b)|nodemon\b|http-server\b|live-server\b|serve\s|tauri\s+dev\b|kit\s+trace\s+serve\b|jekyll\s+serve\b|hugo\s+server\b|mkdocs\s+serve\b|deno\s+(?:task\s+dev|run\b.*--watch)|tsc\s+.*--watch|bun\s+--watch|node\s+.*--watch)/

export const DEFAULT_READY =
  '(ready|listening|started|server running|serving|compiled|watching for|Local:|https?://(localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0|\\[::1?\\]):\\d+)'

export type Takeover = { command: string; name: string }

// The command the dock should run itself, or undefined to leave the call be.
export function takeover(command: string, isBackground: boolean): Takeover | undefined {
  let base = command.trim()
  const isAmp = /(^|[^&])&\s*$/.test(base)

  if (isAmp) {
    base = base.replace(/&\s*$/, '').trim()
  }

  if (!isAmp && !isBackground) {
    return undefined
  }
  // The dock keeps the log: drop a trailing redirect to a file, and nohup.
  base = base
    .replace(/\s*(?:2>&1\s*)?(?:>>?|&>)\s*\S+(?:\s+2>&1)?\s*$/, '')
    .replace(/^nohup\s+/, '')
    .trim()

  if (base === '' || !SERVER.test(base)) {
    return undefined
  }

  return { command: base, name: nameOf(base) }
}

// Interpreters whose script, not themselves, names what runs.
const INTERPRETERS = /^(?:python[\d.]*|node|nodejs|bun|deno|ruby|php|perl|uv|poetry)$/

// A short name, from what the command runs: the script of `npm run dev`
// (dev), the module of `python3 -m http.server` (http.server), the script an
// interpreter runs (`node server.js`: server), a runner's package (`npx
// vite`: vite), else the program. The port it serves on goes beside the name
// in the chip (portOf), not in it, so the name stays one word to pass to the
// dock's tools.
export function nameOf(command: string): string {
  const script = /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([\w:.-]+)/.exec(command)

  if (script?.[1] !== undefined && script[1] !== 'run' && !/\.[cm]?[jt]sx?$/.test(script[1])) {
    return script[1].replace(/[^\w.-]/g, '-')
  }
  const words = command
    .replace(/^(?:cd\s+\S+\s*&&\s*)/, '')
    .split(/\s+/)
    .filter(w => w !== '' && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w))
  const clean = (word: string) => (word.split('/').pop() ?? word).replace(/\.[cm]?[jt]sx?$|\.py$|\.rb$/, '').replace(/[^\w.-]/g, '-') || 'proc'
  const first = words[0] ?? 'proc'

  if (/^(npx|bunx|pnpx|uvx)$/.test(first)) {
    return clean(words[1] ?? first)
  }

  if (INTERPRETERS.test(clean(first))) {
    const module = words.indexOf('-m')

    if (module >= 0 && words[module + 1] !== undefined) {
      return clean(words[module + 1] ?? first)
    }
    const run = words.slice(1).find(w => !w.startsWith('-') && !['run', 'exec', 'serve'].includes(w))

    return clean(run ?? first)
  }

  return clean(first)
}

// The port a command asks for, when it says: `--port 5173`, `-p 3000`,
// `PORT=8080 …`, `:8765`, or `http.server 8765`'s bare number.
export function portOf(command: string): number | undefined {
  const said =
    /(?:--port[= ]|-p\s+|\bPORT=)(\d{2,5})\b/.exec(command)?.[1] ??
    /(?:localhost|127\.0\.0\.1|0\.0\.0\.0)?:(\d{2,5})\b/.exec(command)?.[1] ??
    /\bhttp\.server\s+(\d{2,5})\b/.exec(command)?.[1] ??
    /\bphp\s+-S\s+\S*:(\d{2,5})\b/.exec(command)?.[1]
  const port = said === undefined ? undefined : Number(said)

  return port !== undefined && port > 0 && port < 65536 ? port : undefined
}

// The port a URL it printed names.
export function urlPort(url: string | undefined): number | undefined {
  const port = url === undefined ? undefined : /:(\d{2,5})(?:\/|$)/.exec(url)?.[1]

  return port === undefined ? undefined : Number(port)
}

export function uniqueName(want: string, taken: readonly string[]): string {
  if (!taken.includes(want)) {
    return want
  }

  for (let i = 2; ; i += 1) {
    if (!taken.includes(`${want}-${i}`)) {
      return `${want}-${i}`
    }
  }
}

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\r/g

// Splits a stream's pieces into lines: what is complete, and what is left over.
export function feed(carry: string, text: string): { lines: string[]; carry: string } {
  const all = (carry + text.replace(ANSI, '')).split('\n')
  const rest = all.pop() ?? ''

  return { lines: all, carry: rest }
}

export function urlOf(line: string): string | undefined {
  return /(https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(?::\d+)?[^\s'")]*)/.exec(line)?.[1]
}

export function safeRegex(source: string): RegExp | undefined {
  try {
    return new RegExp(source, 'i')
  } catch {
    return undefined
  }
}
