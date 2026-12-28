// The small text helpers the mods share.
//
// The source of truth is claude-mods/shared/text.ts; kit copies it verbatim
// into the plugins that use it (hooks/text.ts, .devkit.toml [[copy]]).

export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text
}

// "just now", "4m ago", "2h ago".
export function ago(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000))

  return m === 0 ? 'just now' : m < 60 ? `${m}m ago` : `${Math.round(m / 60)}h ago`
}
