declare module 'claude-code' {
  interface PluginState {
    'conch-kit-guard': {
      // kit's rules (`kit hook guard --rules`); null where kit can't say them.
      rules: { rules: { sub: string; instead: string }[]; reads: string[] } | null
    }
  }
}
