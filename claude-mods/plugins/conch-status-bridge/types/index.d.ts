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
  // Blocked by another mod's pane waiting on the person (collision-guard),
  // not by the engine: what returns it to working.
  isHeldByMod?: boolean
}

// One mark on the turn's timeline: when, what Claude did, and what Conch was
// told (`7501 working`), or nothing sent outside Conch.
export type BridgeMark = {
  at: number
  state: BridgeState
  label: string
  sent?: string
}

// collision-guard's pending collision, as far as the bridge reads it: any
// value means its Allow / Deny waits on the person.
export type BridgeCollision = { path: string } | null

declare module 'claude-code' {
  interface PluginState {
    'conch-status-bridge': {
      status: BridgeStatus
      now: number
      timeline: BridgeMark[]
      // When this turn began, for the timeline's clock.
      turnAt: number
      // The person closed the Turn timeline pane: it is not opened unasked again.
      isPaneClosed: boolean
      // This session runs in a Conch pane (checked, not inherited).
      isInConch: boolean
      // A card in Conch's sidebar stands in for the mod's rows and status line.
      inSidebar: boolean
      // Turns this session, and the last tool's label.
      turns: number
      tool: string
    }
    // Read only: another mod's pane that waits on the person blocks the turn.
    'conch-collision-guard': {
      pending: BridgeCollision
    }
  }
}
