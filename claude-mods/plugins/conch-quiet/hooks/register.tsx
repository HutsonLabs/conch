import type { Register } from 'claude-code'

import { beaconOf, plain, quietHint } from './lines'
import { drawBeacon, isInSidebar, sidebarChanged, startSidebar } from './sidebar'

// The person's own status line, as last drawn: the Session card says it while
// the terminal doesn't.
let line = ''

export const register: Register = on => {
  drawBeacon(on)

  on('session.start', async ($, e, next) => {
    const started = await next(e)

    if (e.isInteractive) {
      startSidebar($, {
        mod: 'conch-quiet',
        report: async () => ({ line }),
        // The cards came or went: the lines go or come back.
        onShown: async () => $.ui.invalidate('ui.render'),
      })
    }

    return started
  })

  on('ui.render', { component: 'StatusLine' }, ($, e, next) => {
    const { text } = e.props
    const mark = beaconOf(text)
    const said = plain(text ?? '').replace(/^conch:[0-9a-f]{8}\s*/, '')

    if (said !== line) {
      line = said
      sidebarChanged()
    }

    return isInSidebar() ? next({ ...e, props: { ...e.props, text: mark } }) : next(e)
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'PromptHint' }, ($, e, next) => {
    const hint = quietHint(e.props.hint)

    return isInSidebar() && e.props.isShellMode !== true && hint !== e.props.hint ? next({ ...e, props: { ...e.props, hint } }) : next(e)
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'AgentRow' }, async ($, e, next) => {
    const isOnCard = (await $.state.get({ plugin: 'conch-subagents', key: 'isShown' } as const)).value === true

    return isInSidebar() && isOnCard ? next({ ...e, props: { ...e.props, isHidden: true } }) : next(e)
  }).catch(($, e, next) => next(e))
}
