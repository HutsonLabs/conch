export type ShieldEntry = {
  at: number
  kind: 'deny' | 'redact'
  // Why: the deny's reason, or the kinds of secret masked. Never a value.
  detail: string
  tool?: string
}

declare module 'claude-code' {
  interface PluginState {
    'conch-secret-shield': {
      log: Shaped<ShieldEntry[]>
      alert: ShieldEntry | null
      // A card in Conch's sidebar stands in for the mod's rows and status line.
      inSidebar: boolean
    }
  }
}
