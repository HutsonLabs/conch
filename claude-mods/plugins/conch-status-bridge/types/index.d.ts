export type BridgeState = 'idle' | 'working' | 'done' | 'blocked' | 'error'

export type BridgeStatus = {
  state: BridgeState
  // permission | question, while blocked.
  kind?: 'permission' | 'question' | 'auth'
  // The turn's task: its prompt's first words.
  title?: string
  // The tool running now, or the last line of the answer when done.
  detail?: string
  // When the turn (or the state) began, in $.clock.now() milliseconds.
  since: number
  // Blocked by another mod waiting on the person (collision-guard),
  // not by the engine: what returns it to working.
  isHeldByMod?: boolean
}

// One mark on the turn's timeline: when, and what Claude did.
export type BridgeMark = {
  at: number
  state: BridgeState
  label: string
}

// collision-guard's pending collision, as far as the bridge reads it: any
// value means its Allow / Deny waits on the person.
export type BridgeCollision = { path: string } | null

declare module 'claude-code' {
  interface PluginState {
    'conch-status-bridge': {
      status: BridgeStatus
      timeline: BridgeMark[]
      // When this turn began, for the timeline's clock.
      turnAt: number
      // Turns this session, and the last tool's label.
      turns: number
      tool: string
    }
    // Read only: another mod that waits on the person blocks the turn.
    'conch-collision-guard': {
      pending: BridgeCollision
    }
  }
}
