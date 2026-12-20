import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, PromptAutocompleteInput, PromptAutocompleteResult, PromptEditInput } from 'claude-code'

import { paneNames } from '../hooks/conch'

// Three Claude panes and two shells, as a busy workspace has them; `self` is
// this session's own (conch marks it `here`).
const PANES = [
  { id: 'hut_x_sh_self', title: 'claude', cwd: '/w/conch', command: 'claude', pid: 11, here: true },
  { id: 'hut_x_sh_c2', title: 'claude', cwd: '/w/conch', command: 'claude', pid: 12 },
  { id: 'hut_x_sh_c3', title: 'claude', cwd: '/w/devkit', command: 'claude', pid: 13 },
  { id: 'hut_x_sh_z1', title: 'zsh', cwd: '/w/conch', command: 'zsh', pid: 14 },
  { id: 'hut_x_sh_z2', title: 'zsh', cwd: '/srv/nas', command: 'zsh', pid: 15 },
  { id: 'hut_x_sh_t1', title: 'Tests', cwd: '/w', command: 'bun test --watch', pid: 16 },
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

function machine(on: On, env: Record<string, string>, failing?: string) {
  const runs: string[][] = []
  const opened: { id: string; title?: string; focus?: true }[] = []
  const toasts: string[] = []
  mock.clock(on, { now: 1_000_000 })
  mock.env(on, env)
  on('process.run', (_, e) => {
    runs.push([...e.argv])
    const [, verb, , pane] = e.argv

    if (failing !== undefined && verb === 'read') {
      return { value: { exitCode: 81, stdout: '', stderr: failing, isStdoutTruncated: false, isStderrTruncated: false } }
    }
    const stdout = verb === 'panes' ? JSON.stringify(PANES) : verb === 'read' && pane === 'hut_x_sh_t1' ? '1 fail\n✗ minimap > scrolls\n' : ''

    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('prompt.submit', (_, e) => ({ text: e.text, ...(e.context === undefined ? {} : { context: e.context }) }))
  on('prompt.autocomplete', () => ({ suggestions: [] }))
  on('prompt.edit', (_, e) => ({ text: e.text.slice(0, e.start) + e.inputText + e.text.slice(e.end), cursor: e.start + e.inputText.length }))
  on('command.register', (_, e) => ({ value: { name: e.name } }) as never)
  on('ui.open', (_, e) => {
    opened.push({ id: e.id, ...(e.title === undefined ? {} : { title: e.title }), ...(e.focus === undefined ? {} : { focus: e.focus }) })

    return { value: { isPlaced: true } }
  })
  on('ui.panes', () => ({ value: [] }))
  on('ui.toast', (_, e) => {
    toasts.push(e.text)

    return { value: undefined }
  })

  return { runs, opened, toasts }
}

// The kit raises prompt.autocomplete like any event; its typings leave the noun out.
const autocomplete = ($: Engine, e: PromptAutocompleteInput) =>
  ($.prompt as unknown as { autocomplete: (e: PromptAutocompleteInput) => Promise<PromptAutocompleteResult> }).autocomplete(e)

// prompt.edit too: a key the person typed in the box.
const edit = ($: Engine, e: PromptEditInput) =>
  ($.prompt as unknown as { edit: (e: PromptEditInput) => Promise<unknown> }).edit(e)

const submit = (text: string) => ({ text, wait: false, origin: { kind: 'composer' } }) as never
const typed = (command: string, args = '') =>
  ({ command, args, origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 180 } }) as never
const bandText = async ($: Engine, surface: 'terminal' | 'desktop' = 'terminal') => {
  const ui = await $.ui.mount({ ...BAND, surface })
  const text = (await ui.findAll({ type: 'Text' })).map(t => t.text).join('')
  await ui.unmount()

  return text
}

test('panes that share a title get unique, stable names', () => {
  // Same title: the folder tells them apart; same folder too: the id's tail.
  expect(paneNames(PANES)).toEqual(['claude-conch-self', 'claude-conch-h_c2', 'claude-devkit', 'zsh-conch', 'zsh-nas', 'tests'])
  // The same panes in another order keep their names.
  expect(paneNames([...PANES].reverse())).toEqual(paneNames(PANES).reverse())
})

test('@pane:<name> attaches that pane\'s screen, opens the preview and shows a chip', async ($, on) => {
  const { runs, opened } = machine(on, { CONCH_PANE_ID: 'sh_self' })
  const entered = await $.prompt.submit(submit('why does @pane:tests fail?'))

  expect(entered.context?.length).toBe(1)
  expect(entered.context?.[0]).toContain('<conch-pane name="tests" id="hut_x_sh_t1" title="Tests" command="bun test --watch" cwd="/w">')
  expect(entered.context?.[0]).toContain('✗ minimap > scrolls')
  expect(runs).toContainEqual(['conch', 'read', '--pane', 'hut_x_sh_t1', '--scrollback', '200'])
  // Sent by the person: the preview opens (placed at any width).
  expect(opened).toEqual([{ id: 'pane-preview', title: 'pane:tests · attached' }])

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect(await ui.find({ type: 'Button', key: 'chip-hut_x_sh_t1' })).toBeDefined()
    await ui.unmount()
  }

  // A later prompt with no mention clears the chip.
  await $.prompt.submit(submit('thanks, now run it again'))
  expect(await bandText($)).toBe('')
})

test('the chip shows while the mention is typed, before the prompt is sent', async ($, on) => {
  machine(on, { CONCH_PANE_ID: 'sh_self' })
  // The first key warms the pane list; the chip names the pane from then on.
  await edit($, { origin: { kind: 'composer' }, text: 'fix this @pane:test', cursor: 19, start: 19, end: 19, inputText: 's' })
  await edit($, { origin: { kind: 'composer' }, text: 'fix this @pane:tests', cursor: 20, start: 20, end: 20, inputText: ' ' })
  const text = await bandText($)
  expect(text).toContain('⧉ pane:tests')
  expect(text).toContain('attached on send · ⌫ removes')
})

test('autocomplete lists the other panes by their unique names', async ($, on) => {
  machine(on, { CONCH_PANE_ID: 'sh_self' })
  const done = await autocomplete($, { text: 'see @pane:', cursor: 10, token: '@pane:', start: 4 })

  expect(done.suggestions.map(s => s.text)).toEqual([
    '@pane:claude-conch-h_c2',
    '@pane:claude-devkit',
    '@pane:zsh-conch',
    '@pane:zsh-nas',
    '@pane:tests',
  ])
  expect(done.suggestions.at(-1)?.description).toBe('bun test --watch · /w')
})

test('an unknown pane and a failing conch are told apart', async ($, on) => {
  const { toasts } = machine(on, { CONCH_PANE_ID: 'sh_self' }, 'conch: pane hut_x_sh_t1\'s holder went away')
  const none = await $.prompt.submit(submit('look at @pane:nope'))
  expect(none.context).toBeUndefined()
  expect(toasts.at(-1)).toBe('pane-mentions: @pane:nope: no pane named nope')

  const failed = await $.prompt.submit(submit('look at @pane:tests'))
  expect(failed.context).toBeUndefined()
  expect(toasts.at(-1)).toBe('pane-mentions: @pane:tests: conch failed: pane hut_x_sh_t1\'s holder went away')
  expect(await bandText($)).toContain('conch failed')
})

test('/pane-preview with no name lists the panes; with one it brings the preview to the front', async ($, on) => {
  const { opened } = machine(on, { CONCH_PANE_ID: 'sh_self' })
  const listed = await $.command.run(typed('pane-preview'))
  expect(JSON.stringify(listed)).toContain('Panes @pane: can attach (5)')
  expect(JSON.stringify(listed)).toContain('@pane:zsh-nas')
  expect(opened).toEqual([])

  const shown = await $.command.run(typed('pane-preview', 'tests'))
  expect(JSON.stringify(shown)).toContain('Previewing pane:tests.')
  expect(opened).toEqual([{ id: 'pane-preview', title: 'pane:tests · preview', focus: true }])
})

test('outside Conch the mention is left alone and nothing runs', async ($, on) => {
  const { runs } = machine(on, {})
  const entered = await $.prompt.submit(submit('look at @pane:tests'))

  expect(entered.context).toBeUndefined()
  expect(runs).toEqual([])
  const done = await autocomplete($, { text: '@pane:', cursor: 6, token: '@pane:', start: 0 })
  expect(done.suggestions).toEqual([])
})

test('a background job that inherited a pane id is outside Conch', async ($, on) => {
  const { runs } = machine(on, { CONCH_PANE_ID: 'sh_c2' })
  // conch marks no pane `here` for it: as though PANES had none.
  PANES[0] = { ...PANES[0]!, here: false }
  try {
    const entered = await $.prompt.submit(submit('look at @pane:tests'))
    expect(entered.context).toBeUndefined()
    expect(runs).toEqual([['conch', 'panes', '--json']])
  } finally {
    PANES[0] = { ...PANES[0]!, here: true }
  }
})
