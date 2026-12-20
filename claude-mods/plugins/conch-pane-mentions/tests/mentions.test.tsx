import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, PromptAutocompleteInput, PromptAutocompleteResult } from 'claude-code'

const PANES = [
  { id: 'self', title: 'claude', cwd: '/w', command: 'claude' },
  { id: 'p2', title: 'Tests', cwd: '/w', command: 'bun test --watch' },
  { id: 'p3', title: 'nas', cwd: '~/stacks', command: 'ssh nas' },
]

const BAND = {
  plugin: 'conch-pane-mentions',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 4,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 4 },
    view: {},
  },
} as const

function machine(on: On, env: Record<string, string>) {
  const runs: string[][] = []
  mock.clock(on, { now: 1_000_000 })
  mock.env(on, env)
  on('process.run', (_, e) => {
    runs.push([...e.argv])
    const [, verb, , pane] = e.argv
    const stdout = verb === 'panes' ? JSON.stringify(PANES) : verb === 'read' && pane === 'p2' ? '1 fail\n✗ minimap > scrolls\n' : ''

    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('prompt.submit', (_, e) => ({ text: e.text, ...(e.context === undefined ? {} : { context: e.context }) }))
  on('prompt.autocomplete', () => ({ suggestions: [] }))

  return runs
}

// The kit raises prompt.autocomplete like any event; its typings leave the noun out.
const autocomplete = ($: Engine, e: PromptAutocompleteInput) =>
  ($.prompt as unknown as { autocomplete: (e: PromptAutocompleteInput) => Promise<PromptAutocompleteResult> }).autocomplete(e)

const submit = (text: string) => ({ text, wait: false, origin: { kind: 'composer' } }) as never

test('@pane:<name> attaches that pane\'s screen as context, and the band shows a chip', async ($, on) => {
  const runs = machine(on, { CONCH_PANE_ID: 'self' })
  const entered = await $.prompt.submit(submit('why does @pane:tests fail?'))

  expect(entered.context?.length).toBe(1)
  expect(entered.context?.[0]).toContain('<conch-pane name="tests" id="p2" title="Tests" command="bun test --watch" cwd="/w">')
  expect(entered.context?.[0]).toContain('✗ minimap > scrolls')
  expect(runs).toContainEqual(['conch', 'read', '--pane', 'p2', '--scrollback', '200'])

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect(await ui.find({ type: 'Button', key: 'chip-p2' })).toBeDefined()
    await ui.unmount()
  }
})

test('autocomplete lists the other panes by name', async ($, on) => {
  machine(on, { CONCH_PANE_ID: 'self' })
  const done = await autocomplete($, { text: 'see @pane:', cursor: 10, token: '@pane:', start: 4 })

  expect(done.suggestions.map(s => s.text)).toEqual(['@pane:tests', '@pane:nas'])
  expect(done.suggestions[0]?.description).toBe('bun test --watch · /w')
})

test('an unknown pane attaches nothing', async ($, on) => {
  machine(on, { CONCH_PANE_ID: 'self' })
  const entered = await $.prompt.submit(submit('look at @pane:nope'))
  expect(entered.context).toBeUndefined()
})

test('outside Conch the mention is left alone and nothing runs', async ($, on) => {
  const runs = machine(on, {})
  const entered = await $.prompt.submit(submit('look at @pane:tests'))

  expect(entered.context).toBeUndefined()
  expect(runs).toEqual([])
  const done = await autocomplete($, { text: '@pane:', cursor: 6, token: '@pane:', start: 0 })
  expect(done.suggestions).toEqual([])
})
