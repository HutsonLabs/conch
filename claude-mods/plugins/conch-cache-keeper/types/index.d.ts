export type MeterLimit = { kind: string; percentUsed: number; resetsAt?: string }

export type MeterCache = {
  isWarm: boolean
  // When it goes cold, in $.clock.now() milliseconds.
  expiresAt?: number
  ttl: '5m' | '1h'
  recacheTokens?: number
  lastMissCauses?: string[]
}

// What the engine last measured: only figures it reported, none invented.
export type Meter = {
  context: { tokens?: number; window: number; percent?: number }
  limits: MeterLimit[]
  costUsd?: number
  cache?: MeterCache
}

declare module 'claude-code' {
  interface PluginState {
    'conch-cache-keeper': {
      meter: Meter | null
      now: number
      // A card in Conch's sidebar stands in for the mod's rows and status line.
      inSidebar: boolean
    }
  }
}
