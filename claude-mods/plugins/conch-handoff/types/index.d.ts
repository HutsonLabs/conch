// watching: under the start of the range. draining: past it, the turn may end
// but no new subagent starts. stopping: at the end of the range, the turn is
// being ended between two steps. writing: Claude is writing the handoff.
// swapping: the file is being saved and the fresh chat started.
export type Phase = 'watching' | 'draining' | 'stopping' | 'writing' | 'swapping'

export type Handoff = {
  phase: Phase
  // The person's /handoff off: nothing starts until /handoff on, or a fresh
  // session of their own.
  isOff: boolean
  // Why handing off can't work in this session (no terminal to swap in).
  blocked?: string
  // The context's fill at the last look, and the range it is held against.
  tokens: number
  window: number
  start: number
  latest: number
  // The fill a fresh chat started with, once it is known.
  floor?: number
  // Handoffs since the person last started a session themselves, and their files.
  count: number
  trail: string[]
  // New subagents refused since the range began.
  held: number
}

declare module 'claude-code' {
  interface PluginState {
    'conch-handoff': {
      handoff: Shaped<Handoff>
      // A card in Conch's sidebar stands in for the mod's rows and status line.
      inSidebar: boolean
    }
  }
}
