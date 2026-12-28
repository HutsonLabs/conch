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

declare module 'claude-code' {
  interface PluginState {
    'conch-kit-guard': {
      lastDeny: KitDecision | null
      decisions: Shaped<KitDecision[]>
      // kit's rules (`kit hook guard --rules`); null where kit can't say them.
      rules: { rules: { sub: string; instead: string }[]; reads: string[] } | null
    }
  }
}
