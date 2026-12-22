// A Conch pane a prompt named with @pane:<name>, as attached.
export type MentionedPane = {
  // Its unique name (conch.ts paneNames), what the prompt said after @pane:.
  name: string
  id: string
  title: string
  command: string
  cwd: string
  // The screen text attached (or last previewed).
  screen: string
  at: number
}

// A mention in the draft, before it is sent: the pane it names, if any.
export type DraftMention = { name: string; id?: string; detail: string }

declare module 'claude-code' {
  interface PluginState {
    'conch-pane-mentions': {
      // The panes the last prompt attached: the band's chips.
      attached: MentionedPane[]
      // The mentions in the prompt box now: chips that say what goes on send.
      draft: DraftMention[]
      // Why the last prompt's mentions attached nothing, when they didn't.
      problem: string | null
      // The pane the preview shows.
      preview: MentionedPane | null
      // A card in Conch's sidebar stands in for the mod's rows and status line.
      inSidebar: boolean
    }
  }
}
