export type DockStatus = 'starting' | 'ready' | 'exited' | 'stopped'

// A process the dock owns.
export type DockProc = {
  name: string
  command: string
  cwd: string
  status: DockStatus
  // The ready pattern's source (a RegExp, case-insensitive).
  ready: string
  // The first local URL it printed.
  url?: string
  startedAt: number
  readyAt?: number
  exitCode?: number | null
  // Lines of output so far.
  lineCount: number
}

declare module 'claude-code' {
  interface PluginState {
    'conch-process-dock': {
      procs: Shaped<DockProc[]>
      // Each process's last lines, by name.
      logs: Record<string, string[]>
      selected: string | null
    }
  }
}
