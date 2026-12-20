// A Conch pane a prompt named with @pane:<name>, as attached.
export type MentionedPane = {
  // What the prompt said after @pane:.
  name: string
  id: string
  title: string
  command: string
  cwd: string
  // The screen text attached (or last previewed).
  screen: string
  at: number
}

declare module 'claude-code' {
  interface PluginState {
    'conch-pane-mentions': {
      // The panes the last prompt attached: the band's chips.
      attached: MentionedPane[]
      // The pane the preview shows.
      preview: MentionedPane | null
    }
  }
}
