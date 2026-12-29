// One thing an agent did: its tool call in a few words.
export type Step = { at: number; label: string }

// What the mod keeps of a subagent. The engine drops an ended one's task after
// a while; the card keeps it until it is cleared.
export type Seen = {
  id: string
  parent?: string
  description: string
  type: string
  status: string
  startedAt: number
  endedAt?: number
  model?: string
  tokens: number
  window?: number
  // The task it was given, and the last thing it said.
  task?: string
  answer?: string
  // Its latest steps, and how many there were in all.
  steps: Step[]
  calls: number
  // The files it edited or created.
  files: string[]
  // The last sign of life.
  lastAt: number
}

declare module 'claude-code' {
  interface PluginState {
    'conch-subagents': {
      seen: Shaped<Seen[]>
      // Whether Conch shows the card now: conch-quiet hides the engine's own
      // rows only then.
      isShown: boolean
    }
  }
}
