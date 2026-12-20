// The mods' look on the terminal: the design's colors (design/app/mods.ts,
// xterm-256 indices there) as the hex a Box or Text takes, the tinted band
// rows' backgrounds, and the small text helpers every band uses.
//
// The source of truth is claude-mods/shared/look.ts; kit copies it verbatim
// into each plugin's hooks/look.ts (.devkit.toml [[copy]]).

// Ink: the design's ORANGE 209, GRAY 244, GREEN 114, RED 203, YELLOW 221,
// BLUE 75, VIOLET 141, and the light tints its bands write on.
export const INK = {
  orange: '#ff875f',
  gray: '#808080',
  green: '#87d787',
  red: '#ff5f5f',
  yellow: '#ffd75f',
  blue: '#5fafff',
  violet: '#af87ff',
  // 229, 230, 223: an amber band's bright, body and dim text.
  amberBright: '#ffffaf',
  amberText: '#ffffd7',
  amberDim: '#ffd7af',
  // 224, 217: a red band's text and its dim second line.
  redText: '#ffd7d7',
  redDim: '#ffafaf',
} as const

// Band rows: 235 (the quiet gray), 94 and 58 (amber, and its button row), 52
// (red), 22 (green), 24 (blue), 236 (a chip).
export const BAND = {
  quiet: '#262626',
  amber: '#875f00',
  amberRow: '#5f5f00',
  red: '#5f0000',
  green: '#005f00',
  blue: '#005f87',
  chip: '#303030',
  // A state's tint for the status band: the quiet gray leaning to its color.
  working: '#2e2a14',
  blocked: '#3a2510',
  done: '#16301a',
  error: '#3a1616',
} as const

export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text
}

// m:ss, or h:mm:ss past the hour.
export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const m = Math.floor(s / 60)

  return m >= 60
    ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
    : `${m}:${String(s % 60).padStart(2, '0')}`
}

// "just now", "4m ago", "2h ago".
export function ago(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000))

  return m === 0 ? 'just now' : m < 60 ? `${m}m ago` : `${Math.round(m / 60)}h ago`
}
