import type { ReactElement } from 'react'
import { messageText } from './i18n'
const { createElement } = require('react') as typeof import('react')

export function renderFeedback(kind: 'error' | 'info' | 'stash', message: string, diagnostics?: string): ReactElement {
  const stash = kind === 'stash'
  const props = stash
    ? { className: 'gg-stash-message' }
    : { className: kind === 'error' ? 'gg-workbench-error' : 'gg-idletext', style: { whiteSpace: 'pre-wrap' } }
  return createElement(stash ? 'div' : 'pre', { role: 'status', ...props },
    messageText(message), message && diagnostics && '\n', diagnostics && createElement('code', null, diagnostics),
  )
}
