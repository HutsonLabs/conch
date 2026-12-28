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
  // The repo says how it releases, and serves pages pins are left on.
  canRelease: boolean
  hasTrace: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'conch-kit-desk': {
      context: DeskContext | null
      pins: Shaped<Pin[]>
      // Pins that aren't new: there at the start, or put aside.
      quietPins: string[]
      // kit's jobs and its clock when it said them; null from a kit without them.
      jobs: Shaped<{ now: number; list: Job[] } | null>
    }
  }
}
