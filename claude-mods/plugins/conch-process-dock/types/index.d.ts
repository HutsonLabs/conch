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
  // The child's pid, where the engine says.
  pid?: number
  // The port it serves on: what it printed (its URL), else what the command asked for.
  port?: number
  exitCode?: number | null
  // How it ended, where more than its exit code says: the signal that ended
  // it, or `lost` when its output stream failed under the dock.
  exitSignal?: string | null
  endedAt?: number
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
      // The clock the chips' uptime reads, ticking while a process runs.
      now: number
      // The person closed the dock's pane: a takeover no longer opens it.
      isPaneClosed: boolean
      // A card in Conch's sidebar stands in for the mod's rows and status line.
      inSidebar: boolean
    }
  }
}
