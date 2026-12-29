// The report: the person's own status line, as plain words.
export type QuietReport = { line: string }

declare module 'claude-code' {
  interface PluginState {
    // Read only: whether the Subagents card stands in for the engine's rows.
    'conch-subagents': {
      isShown: boolean
    }
  }
}
