export type Pin = {
  id: string
  page: string
  // What it was left on, as the page named it.
  target: string
  text: string
  at: number
}

export type Job = {
  kind: string
  name: string
  // running, ok, failed or lost (its process went without a word).
  state: string
  step: string
  note: string
  started: number
  finished?: number
  log?: string
}

export type DeskContext = {
  repo: string
  // Names alone, as kit lists them.
  machines: string[]
  secrets: string[]
  release?: string
  trace?: string
  // conch-kit-guard is on, and its banner has the machines and secrets.
  isGuardOn: boolean
}

// A reply over kit's cap: kit saved it whole, and it is drawn folded.
export type LongReply = {
  // Its first characters, which find it in the transcript.
  head: string
  path: string
  // `62 lines (limit 40)`, as kit counts it.
  over: string
  isOpen: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'conch-kit-desk': {
      context: DeskContext | null
      pins: Shaped<Pin[]>
      // Pins the band doesn't announce: there at the start, or put aside.
      quietPins: string[]
      // kit's jobs and its clock when it said them; null from a kit without them.
      jobs: Shaped<{ now: number; list: Job[] } | null>
      replies: Shaped<LongReply[]>
      // A card in Conch's sidebar stands in for the mod's rows.
      inSidebar: boolean
    }
  }
}
