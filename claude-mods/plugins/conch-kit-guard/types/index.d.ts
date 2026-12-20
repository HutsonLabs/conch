export type KitDecision = {
  at: number
  verdict: 'deny' | 'allow'
  sub: string
  command: string
  instead?: string
}

export type KitBanner = {
  machines: string[]
  secrets: string[]
  isJj: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'conch-kit-guard': {
      banner: KitBanner | null
      isFolded: boolean
      lastDeny: KitDecision | null
      decisions: Shaped<KitDecision[]>
    }
  }
}
