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

// A push or a release the card's button started.
export type DeskRun = {
  kind: string
  // Epoch milliseconds.
  startedAt: number
  finishedAt?: number
  state: 'running' | 'ok' | 'failed'
  note: string
  log: string
}

export type DeskContext = {
  repo: string
  // The main checkout, and the branch work lands on.
  root: string
  branch: string
  // The worktree this session works in, and whether it has work to land.
  worktree: string | null
  isUnlanded: boolean
  // Commits on that branch origin lacks; null where git can't say.
  unpushed: number | null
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
      runs: Shaped<DeskRun[]>
      // The failed jobs put aside.
      quietJobs: string[]
    }
  }
}
