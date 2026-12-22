export type KitDecision = {
  at: number
  verdict: 'deny' | 'allow'
  // `git commit`, `jj squash`.
  sub: string
  command: string
  instead?: string
  // The one command to run in its place, where the git command says enough.
  jj?: string
}

export type KitBanner = {
  machines: string[]
  secrets: string[]
  isJj: boolean
  // The repo's jj change line: `@ kxryzmor · agent-aa50@ · trunk main`.
  change?: string
}

declare module 'claude-code' {
  interface PluginState {
    'conch-kit-guard': {
      banner: KitBanner | null
      isFolded: boolean
      lastDeny: KitDecision | null
      decisions: Shaped<KitDecision[]>
      // kit's rules (`kit hook guard --rules`); null where kit can't say them.
      rules: { rules: { sub: string; instead: string }[]; reads: string[] } | null
      // The person closed the guard's pane: a deny no longer opens it.
      isPaneClosed: boolean
      // A card in Conch's sidebar stands in for the mod's rows and status line.
      inSidebar: boolean
    }
  }
}
