// What stays of the lines under the prompt. No `$` here, so this reads (and
// tests) alone.

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g

// A status line as plain words, for the card.
export function plain(text: string): string {
  return text.replace(ANSI, '').replace(/\s+/g, ' ').trim()
}

// The `conch:<job>` mark a background session's mods write there: how Conch
// knows whose cards to show (hooks/sidebar.ts). It is all that stays.
export function beaconOf(text: string | null): string | null {
  const id = /conch:([0-9a-f]{8})\b/.exec(text === null ? '' : plain(text))?.[1]

  return id === undefined ? null : `\u001b[2mconch:${id}\u001b[22m`
}

// Hints that only teach a key. Anything else in the line stays, known or not:
// the permission mode, `esc to interrupt`, a notice from a later release.
const NOISE = [
  /^\? for shortcuts$/i,
  /^(?:←|→|↑|↓)\s+(?:for|to)\s.*$/i,
  /^ctrl\+t to (?:show|hide) (?:tasks|todos)$/i,
  /^(?:shift\+)?↓ to (?:manage|expand)$/i,
]

export function quietHint(hint: string): string {
  return hint
    .split(' · ')
    .map(part => part.replace(/\s*\(shift\+tab to cycle\)/i, '').trim())
    .filter(part => part !== '' && !NOISE.some(noise => noise.test(part)))
    .join(' · ')
}
