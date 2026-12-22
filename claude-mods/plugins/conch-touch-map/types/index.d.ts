export type TouchKind = 'read' | 'edited' | 'created'

export type Touch = {
  path: string
  // Each kind this session did to the file, first one first.
  kinds: TouchKind[]
  // Last touched, in $.clock.now() milliseconds.
  at: number
  count: number
  // The last thing done to it, in a few words: `read · 318 lines`, `+6 −6`,
  // `new · 31 lines`, `bash sed -i`.
  note?: string
  // Touched by a Bash command (a redirect, cat, sed -i) at least once.
  isBash?: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'conch-touch-map': {
      files: Shaped<Touch[]>
      cwd: string
      // The person closed the touch map: the first touch no longer opens it.
      isPaneClosed: boolean
      // A card in Conch's sidebar stands in for the row and the pane.
      inSidebar: boolean
    }
  }
}
