import type { LazyGitAction, LazyGitRequest, LazyGitResponse } from '../shared/contracts'
import { isAbortError } from './view-model'

function responseError(response: Response): Error {
  if (response.status === 401) return new Error('请重新登录 DSH 后重试')
  if (response.status === 403) return new Error('DSH 拒绝了 Git 工作台的访问请求')
  return new Error(response.ok ? 'Git 工作台响应格式无效' : `Git 工作台请求失败（HTTP ${response.status}）`)
}

export function rpc<A extends LazyGitAction>(body: LazyGitRequest<A>, signal?: AbortSignal): Promise<LazyGitResponse<A>> {
  // DSH's document base preserves reverse-proxy prefixes as well as root deployments.
  return fetch('lazygit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  }).then(async response => {
    // Newer DSH versions can reject requests before the plugin's JSON handler runs.
    if (response.ok === false && !response.headers.get('content-type')?.includes('application/json')) throw responseError(response)
    let result
    try { result = await response.json() } catch (error) {
      if (isAbortError(error)) throw error
      // JSON parse errors may contain fragments of the response body.
      throw responseError(response)
    }
    if (result?.ok === false) {
      if (response.status === 401 && result.error === 'unauthorized') throw responseError(response)
      if (response.status === 403 && result.error === 'forbidden') throw responseError(response)
    }
    return result as LazyGitResponse<A>
  })
}
