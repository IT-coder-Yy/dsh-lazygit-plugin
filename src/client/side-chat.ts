import { t, messageText, useLanguage } from './i18n'
import type { AnyRecord } from './view-model'
import { rpc } from './rpc'
const React = require('react')
export const sideChatSessions = new Set<string>()

export async function openSideChat(sessionId: string): Promise<string> {
  const response = await rpc({ action: 'side-chat', sessionId })
  if (!response.ok) throw new Error(response.error || '无法打开 Git 助手')
  sideChatSessions.add(response.sessionId)
  return response.sessionId
}

/** Same native Conversation factory used by DSH's sidebar subagent chat. */
const chatViews = (view: AnyRecord) => view.renderSlot('conversation.session', { view: 'chat' })
export function EmbeddedChat(props: AnyRecord): unknown {
  const session = props.useSession((value: AnyRecord) => value)
  const phase = session.openState === 'loading' ? 'settling' : 'active'
  return props.renderFactorySlot('conversation.content', { variant: 'embedded', phase, hero: false }, {
    slots: { views: chatViews },
  })
}

export function SideChat({ sessionId, sessions, SessionProvider, renderSlot, collapsed }: AnyRecord): unknown {
  useLanguage()
  const [reference, setReference] = React.useState(null)
  const [error, setError] = React.useState('')
  const [retry, setRetry] = React.useState(0)
  React.useEffect(() => {
    let cancelled = false
    let retained: AnyRecord | undefined
    setError('')
    setReference(null)
    openSideChat(sessionId).then(async id => {
      if (cancelled) return
      retained = sessions.retain(id, { source: 'lazygit', facets: { conversation: true } })
      await retained!.ready
      if (!cancelled) setReference(retained)
    }).catch(reason => { if (!cancelled) setError(String(reason.message || reason)) })
    return () => { cancelled = true; retained?.release() }
  }, [sessionId, sessions, retry])
  React.useEffect(() => {
    if (!reference) return
    let active = true
    const timer = setInterval(() => {
      openSideChat(sessionId).then(() => { if (active) setError('') })
        .catch(reason => { if (active) setError('上下文同步失败：' + String(reason.message || reason)) })
    }, 5000)
    return () => { active = false; clearInterval(timer) }
  }, [sessionId, reference])
  return React.createElement('section', { className: 'gg-side-chat', hidden: collapsed, 'aria-label': t('Git 侧边聊天') },
    React.createElement('div', { className: 'gg-chat-head' }, t('Git 助手 · 主会话上下文自动同步')),
    error ? React.createElement('div', { role: 'alert', className: 'gg-workbench-error' }, messageText(error),
      React.createElement('button', { className: 'gg-btn', onClick: () => setRetry(retry + 1) }, t('重试'))) : null,
    reference ? React.createElement(SessionProvider, { session: reference }, renderSlot('lazygit.chat', {}))
      : !error ? React.createElement('div', { className: 'gg-idletext' }, t('正在恢复 Git 助手…')) : null,
  )
}
