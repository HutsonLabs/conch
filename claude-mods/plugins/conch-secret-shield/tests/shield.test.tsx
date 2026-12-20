import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { leakOf, redactKnown } from '../hooks/shield'

const BAND = {
  plugin: 'conch-secret-shield',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 4,
    bodyColumns: 120,
    scroll: { offset: 0, bodyRows: 4 },
    view: {},
  },
} as const

// Built at run time so no credential-shaped literal sits in the source.
const GH = ['ghp', '_', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('')

test('commands that print a secret are caught', () => {
  const leaks = [
    'kit secret get ghcr',
    'kit secret get ghcr; echo',
    'kit secret get ghcr | cat',
    'kit secret get ghcr | tee /tmp/x',
    'echo "$(kit secret get ghcr)"',
    'printf %s `kit secret get ghcr`',
    'TOKEN=$(kit secret get ghcr) && echo $TOKEN',
    'export T="$(kit secret get ghcr)"; printf "%s\\n" "$T"',
    'cat .env',
    'cat ./config/.env.local',
    'head -5 ~/.aws/credentials',
    'grep API .env.production',
    'printenv',
    'printenv GITHUB_TOKEN',
    'env',
    'env | grep KEY',
    'env | sort',
    'echo $ANTHROPIC_API_KEY',
    'gh auth token',
    'security find-generic-password -s foo -w',
    'cat ~/.ssh/id_ed25519',
  ]

  for (const command of leaks) {
    expect(leakOf(command), command).toBeDefined()
  }
})

test('commands that keep the secret out of the transcript pass', () => {
  const fine = [
    'TOKEN="$(kit secret get ghcr)" docker login -u me --password-stdin <<< "$TOKEN"',
    'kit secret get ghcr | docker login ghcr.io -u me --password-stdin',
    'kit secret get ghcr > /tmp/token',
    'curl -H "Authorization: Bearer $(kit secret get spaces)" https://example.invalid',
    'kit secret run ghcr=TOKEN -- ./push.sh',
    'kit secret list',
    'cat .env.example',
    'cat README.md',
    'env | cut -d= -f1',
    'env | wc -l',
    'printenv PATH',
    'env FOO=1 npm test',
    'echo $HOME',
    'source .env && npm run dev',
    'grep -q TOKEN .env',
    'cat ~/.ssh/id_ed25519.pub',
    'git status',
  ]

  for (const command of fine) {
    expect(leakOf(command), command).toBeUndefined()
  }
})

test('known credential formats are masked, prose is not', () => {
  const masked = redactKnown(`token: ${GH}\nAPI_KEY=abc123def456ghi789\nAPI_KEY=os.environ\nplain text`)
  expect(masked.text).toBe('token: [redacted:github-token]\nAPI_KEY=[redacted]\nAPI_KEY=os.environ\nplain text')
  expect(masked.kinds).toEqual(['github-token', 'assignment'])
  expect(redactKnown('nothing to see').kinds).toEqual([])
})

function machine(on: On) {
  mock.clock(on, { now: 1_000_000 })
  const toasts: string[] = []
  on('ui.toast', (_, e) => {
    toasts.push(String(e.text))

    return { value: undefined }
  })
  on('ui.log', () => ({ value: undefined }))
  on('session.redact', (_, e) => ({ value: e.text }))
  on('tool.call', () => ({ result: { stdout: 'ran', stderr: '', interrupted: false } }))
  on('prompt.submit', (_, e) => ({ text: e.text }))

  return toasts
}

test('a leaking command is denied, and the band turns red until the next prompt', async ($, on) => {
  const status: (string | undefined)[] = []
  on('ui.status', (_, e) => {
    status.push(e.text)

    return { value: undefined }
  })
  machine(on)
  const denied = await $.tool.call({ tool: 'Bash', command: 'cat .env' })
  expect(denied.deny).toContain('would print a secret')
  // Nothing in it the engine's credential finder would mask (`shield: value`, `NAME="…"`).
  expect(denied.deny).not.toMatch(/secret[\w-]*:|[A-Z]+="/i)

  const ran = await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(ran.deny).toBeUndefined()

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    const rows = (await ui.findAll({ type: 'Box' })).filter(b => b.props.backgroundColor !== undefined)
    // Two red rows, no border.
    expect(rows.map(b => b.props.backgroundColor)).toEqual(['#5f0000', '#5f0000'])
    expect((await ui.findAll({ type: 'Box' })).some(b => b.props.borderStyle !== undefined)).toBe(false)
    expect((await ui.find({ type: 'Text' }))?.text).toBe(' ✗ secret-shield blocked `cat .env` prints a file of credentials')
    expect((await ui.find({ type: 'Text', text: /pass it inline/ }))?.text).toContain('kit secret run NAME=VAR -- cmd')
    await ui.unmount()
  }
  expect(status.at(-1)).toBe('◈ shield · 1 blocked · 0 masked')

  await $.prompt.submit({ text: 'next', wait: false, origin: { kind: 'composer' } } as never)
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ type: 'Text' })).toBeUndefined()
  await ui.unmount()
})

test('a secret in tool output is masked before it is stored, with a toast', async ($, on) => {
  const toasts = machine(on)
  const session = mock.session(on)
  await $.session.append({
    message: {
      type: 'user',
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'tu1', content: `found ${GH} in the log` }],
    },
    door: 'tool-result',
    origin: { kind: 'tool', tool: 'Bash' },
    uuid: 'u1',
  } as never)

  const rows = session.appended()
  expect(JSON.stringify(rows.at(-1)?.message.content)).toContain('found [redacted:github-token] in the log')
  expect(JSON.stringify(rows.at(-1)?.message.content)).not.toContain(GH)
  expect(toasts).toEqual(['secret shield: masked 1 secret in Bash output'])
})
