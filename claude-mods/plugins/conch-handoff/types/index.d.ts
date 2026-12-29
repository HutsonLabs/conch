// watching: under the start of the range. draining: past it, the turn may end
// but no new subagent starts. stopping: at the end of the range, the turn is
// being ended between two steps. writing: Claude is writing the handoff.
// swapping: the file is being saved and the fresh chat started.
export type Phase = 'watching' | 'draining' | 'stopping' | 'writing' | 'swapping'

export type Handoff = {
  phase: Phase
  // No automatic handoff: the default, until /handoff on (kept for later
  // sessions). `/handoff now` works either way.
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
  // Why the last try was put off, until the next one begins.
  putOff?: string
  // New subagents refused since the range began.
  held: number
}

declare module 'claude-code' {
  interface PluginState {
    'conch-handoff': {
      handoff: Shaped<Handoff>
    }
  }
}
