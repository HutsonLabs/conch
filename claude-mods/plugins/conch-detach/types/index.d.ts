// One line of a detached agent's progress, read from its stream.
export type AgentLine = { kind: 'say' | 'tool' | 'done' | 'error'; text: string }

export type DetachedAgent = {
  id: string
  label: string
  // ~/.conch/agents/<id>/
  dir: string
  // The handoff brief it was started with, where it could not resume.
  briefPath?: string
  startedAt: number
  isFollowing: boolean
  status: 'working' | 'done' | 'error'
  lines: AgentLine[]
}

declare module 'claude-code' {
  interface PluginState {
    'conch-detach': {
      agent: DetachedAgent | null
      // A card in Conch's sidebar stands in for the mod's rows and status line.
      inSidebar: boolean
    }
  }
}
