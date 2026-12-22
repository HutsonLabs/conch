// One edit in the shared journal (~/.conch/mods/edits.jsonl), one per line.
export type CollisionEdit = {
  path: string
  session: string
  // The session's name: its title (/rename, or the one Claude Code gave it)
  // where it has one, else its first prompt.
  title: string
  // When, in milliseconds since the epoch.
  at: number
  tool: string
  // What changed, cut short: the edit's old and new text, or the write's size.
  summary: string
}

export type CollisionPending = {
  path: string
  tool: string
  other: CollisionEdit
}

// What became of the last collision, shown on the band for a while.
export type CollisionDecision = {
  verdict: 'allow' | 'deny' | 'paused'
  path: string
  // Who the file was left to (or stepped on).
  other: string
  at: number
}

declare module 'claude-code' {
  interface PluginState {
    'conch-collision-guard': {
      pending: CollisionPending | null
      // The other session's change the pane shows.
      shown: CollisionEdit | null
      title: string
      decision: CollisionDecision | null
      // A card in Conch's sidebar stands in for the band and the pane.
      inSidebar: boolean
    }
  }
}
