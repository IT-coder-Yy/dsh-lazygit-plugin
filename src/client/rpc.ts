import type { LazyGitAction, LazyGitRequest, LazyGitResponse } from '../shared/contracts'

const loginRequired = '请重新登录 DSH 后重试'

export function rpc<A extends LazyGitAction>(body: LazyGitRequest<A>, signal?: AbortSignal): Promise<LazyGitResponse<A>> {
  // DSH's document base preserves reverse-proxy prefixes as well as root deployments.
  return fetch('lazygit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  }).then(async response => {
    // Newer DSH versions can reject requests before the plugin's JSON handler runs.
    if (response.ok === false && !response.headers.get('content-type')?.includes('application/json')) {
      if (response.status === 401) throw new Error(loginRequired)
      if (response.status === 403) throw new Error('DSH 拒绝了 Git 工作台的访问请求')
      throw new Error(`Git 工作台请求失败（HTTP ${response.status}）`)
    }
    const result = await response.json()
    if (response.status === 401 && result?.ok === false && result.error === 'unauthorized') throw new Error(loginRequired)
    return result as LazyGitResponse<A>
  })
}
