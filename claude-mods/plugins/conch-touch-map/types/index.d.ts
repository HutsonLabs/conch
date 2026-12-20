export type TouchKind = 'read' | 'edited' | 'created'

export type Touch = {
  path: string
  // Each kind this session did to the file, first one first.
  kinds: TouchKind[]
  // Last touched, in $.clock.now() milliseconds.
  at: number
  count: number
}

declare module 'claude-code' {
  interface PluginState {
    'conch-touch-map': {
      files: Shaped<Touch[]>
      cwd: string
    }
  }
}
