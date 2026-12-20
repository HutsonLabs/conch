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
}

declare module 'claude-code' {
  interface PluginState {
    'conch-status-bridge': {
      status: BridgeStatus
      now: number
    }
  }
}
