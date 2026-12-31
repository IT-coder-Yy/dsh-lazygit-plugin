import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { cpSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { workbenchFont } from '../test/helpers.js'

// Run against an independently installed release, never the user's DSH_HOME.
assert.ok(process.env.DSH_INSTALL_DIR, '请设置 DSH_INSTALL_DIR，指向单独安装 @deepseek-ai/dsh 的 npm prefix')
const installation = createRequire(join(resolve(process.env.DSH_INSTALL_DIR), 'package.json'))
const anchor = installation.resolve('@deepseek-ai/dsh/package.json')
const version = JSON.parse(readFileSync(anchor, 'utf8')).version
if (process.env.DSH_VERSION) assert.equal(version, process.env.DSH_VERSION)
const requireDsh = createRequire(anchor)
const load = name => import(pathToFileURL(requireDsh.resolve(name)).href)
const project = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'lazygit-dsh-compat-')))
const repo = join(root, 'repo')
mkdirSync(repo)
// Do not inherit the caller's hooks, signing keys or process-local Git overrides.
for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key]
process.env.GIT_CONFIG_GLOBAL = join(root, '.gitconfig')
process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.GIT_TERMINAL_PROMPT = '0'
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
process.env.DSH_HOME = join(root, 'home')
process.env.DSH_TELEMETRY_DISABLED = '1'
// Make the default model selectable without real credentials or a remote model endpoint.
process.env.DEEPSEEK_API_KEY = 'dsh-compat-placeholder'
process.env.DEEPSEEK_BASE_URL = 'http://127.0.0.1:9'
// Only disposable test repositories are used; no external sandbox binary is required.
process.env.DSH_PERMISSION_MODE = 'danger-full-access'
process.chdir(root)
let runtime
// DSH prints the short-lived login URL even when the browser is not auto-opened.
const log = console.log
console.log = (...args) => log(...args.map(arg => typeof arg === 'string' ? arg.replace(/([?&]token=)[^&\s]+/g, '$1[redacted]') : arg))
try {
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Compatibility Test')
  git('config', 'user.email', 'compat@example.invalid')
  git('config', 'commit.gpgsign', 'false')
  git('config', 'core.autocrlf', 'false')
  writeFileSync(join(repo, 'file.txt'), 'initial\n')
  git('add', '.')
  git('commit', '-qm', 'initial')
  git('branch', 'compat-base')
  git('branch', '--set-upstream-to=compat-base', 'main')
  const { runProfile, prepareProfile } = await load('@deepseek-ai/dsh/profile-boot')
  const { createLaunchEnvironmentSnapshot } = await load('@deepseek-ai/dsh-launch-environment')
  prepareProfile('web')
  // Exercise the shipped entry points without requiring Windows symlink privileges.
  const plugin = join(process.env.DSH_HOME, 'profiles/web/node_modules/dsh-lazygit-plugin')
  mkdirSync(plugin, { recursive: true })
  for (const file of ['package.json', 'lib', 'lazygit.cordis.yml', 'assets/fonts']) {
    cpSync(join(project, file), join(plugin, file), { recursive: true })
  }
  runtime = await runProfile({
    environment: createLaunchEnvironmentSnapshot([{ source: 'process', values: process.env }]),
    profile: 'web', patchFiles: [join(plugin, 'lazygit.cordis.yml')], args: ['--port', '0', '--no-open'],
  })
  const { ctx } = runtime
  assert.ok(ctx.get('permissionPresets'), '完整权限预设服务应正常加载')
  const server = ctx.get('webServer')
  const connection = ctx.get('connection')
  const base = `http://127.0.0.1:${server.port}/`
  const entries = []
  if (typeof connection.authenticatedUrl === 'function') entries.push({ url: connection.authenticatedUrl(base) })
  else ctx.emit(server, 'webserver/entry-url', base, entries)
  const entryUrl = entries.find(({ url }) => {
    const candidate = new URL(url)
    return candidate.origin === new URL(base).origin && candidate.pathname === '/' && candidate.searchParams.has('token')
  })?.url
  assert.ok(entryUrl, 'DSH 应提供本地 Web 登录入口')
  const login = await fetch(entryUrl, { redirect: 'manual' })
  const cookie = login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
  assert.ok(cookie, 'DSH 应颁发浏览器认证 cookie')
  assert.equal((await fetch(base + 'lazygit', { method: 'POST' })).status, 401)
  assert.equal((await fetch(base + 'lazygit', {
    method: 'POST', headers: { cookie, 'Sec-Fetch-Site': 'cross-site' },
  })).status, 403)
  const post = (url, body) => fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', cookie },
    body: JSON.stringify(body), signal: AbortSignal.timeout(90_000),
  })
  const controller = ctx.get('sessionController')
  const workspace = process.env.DSH_BROWSER_DIR && ctx.get('workspaceController')
    ? (await ctx.get('workspaceController').create({ path: repo })).workspace
    : undefined
  const { sessionId } = await controller.create(workspace ? { workspaceId: workspace.workspaceId } : { cwd: repo })
  if (process.env.DSH_BROWSER_DIR) await controller.rename({ sessionId, title: 'Git Compatibility Test' })
  const fontPath = workbenchFont().url
  for (const query of ['', '?v=compat']) {
    const fontUrl = base + fontPath + query
    assert.equal((await fetch(fontUrl, { method: 'HEAD' })).status, 401)
    const font = await fetch(fontUrl, { method: 'HEAD', headers: { cookie } })
    assert.equal(font.status, 200)
    assert.ok(font.headers.get('content-type') === 'font/ttf', '字体响应类型应为 font/ttf')
    assert.equal((await post(fontUrl, { action: 'state', sessionId })).status, 405)
  }
  const { agent, error } = await controller.resolveAgent(sessionId)
  assert.ok(error == null, 'resolveAgent 加载主会话失败')
  const action = async (name, extra = {}) => {
    const body = { action: name, sessionId, ...extra }
    const response = await post(base + 'lazygit', body)
    // Response bodies and JSON parser errors can contain credentials.
    const context = `${body.action} HTTP ${response.status}`
    if (response.status !== 200) assert.fail(`${context} 请求失败`)
    try { return await response.json() }
    catch { assert.fail(`${context} 无法解析 JSON 响应`) }
  }
  const invokeTool = async (name, args, caller) => {
    const registry = caller.ctx.get('tools'), callId = randomUUID(), signal = AbortSignal.timeout(30_000)
    // Both generations of batch registries must receive exactly one call.
    try {
      return typeof registry.executable === 'function' || typeof registry.getAll === 'function'
        ? (await registry.execute({ agent: caller, signal, calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }] })).results[0].result
        : await registry.execute({ callId, name, arguments: args, agent: caller, signal })
    } catch { assert.fail(`${name} 工具调用异常`) }
  }
  const openChat = async () => {
    const chat = await action('side-chat')
    assert.ok(chat?.ok === true, 'side-chat 创建侧聊失败')
    assert.ok(typeof chat.sessionId === 'string' && chat.sessionId !== sessionId, 'side-chat 应创建独立会话')
    const child = await controller.resolveAgent(chat.sessionId)
    assert.ok(child.error == null, 'side-chat 加载侧聊失败')
    return { chat, child }
  }
  const ptcChat = agent.ctx.get('agentPresets')?.composedPreset?.(agent.ctx) === 'ptc' ? await openChat() : undefined
  const tool = async (name, args = {}, caller = ptcChat ? ptcChat.child.agent : agent) => {
    const result = await invokeTool(name, args, caller)
    assert.ok(result?.isError === false, `${name} 工具调用失败`)
    assert.ok(result.value?.ok === true, `${name} 工具返回失败`)
    return result.value
  }
  const data = async (name, extra) => {
    const result = await action(name, extra)
    assert.ok(result?.ok === true, `${name} 操作失败`)
    return result.data
  }
  // Pass only booleans to assert. A custom message alone still prints actual and expected.
  const checkRoot = (name, result, expected) => {
    assert.ok(typeof result?.topLevel === 'string' && resolve(result.topLevel) === expected, `${name} 仓库目录不匹配`)
  }
  const checkDiff = (name, result) => {
    assert.ok(typeof result?.diff === 'string' && result.diff.includes('+changed'), `${name} 缺少预期的文件改动`)
  }
  checkRoot('get-summary', await data('get-summary'), repo)
  checkRoot('git_repo_state', await tool('git_repo_state'), repo)
  assert.ok((await data('get-commit-edit-state'))?.head === git('rev-parse', 'HEAD').trim(), 'get-commit-edit-state 的 HEAD 不匹配')
  assert.ok(isDeepStrictEqual((await data('get-conflicts'))?.files, []), 'get-conflicts 应返回空文件列表')
  const branches = (await data('get-branches'))?.branches
  assert.ok(Array.isArray(branches) && branches.every(branch => branch != null), 'get-branches 应返回分支列表')
  assert.ok(branches.find(branch => branch.current)?.name === 'main', 'get-branches 当前分支应为 main')
  writeFileSync(join(repo, 'file.txt'), 'changed\n')
  checkDiff('get-diff', await data('get-diff', { path: 'file.txt' }))
  checkDiff('git_diff', await tool('git_diff', { path: 'file.txt' }))
  if (process.env.DSH_BROWSER_DIR) {
    const { checkBrowser } = await import('./check-dsh-browser.mjs')
    await checkBrowser({ entryUrl, sessionId, repo })
  }
  await data('create-stash', { operationId: randomUUID(), message: 'compat', paths: ['file.txt'] })
  assert.ok(readFileSync(join(repo, 'file.txt'), 'utf8') === 'initial\n', 'create-stash 应还原原始文件')
  const stashes = await data('get-stashes')
  assert.ok(Array.isArray(stashes) && stashes[0] != null, 'get-stashes 应包含刚创建的储藏')
  const [stash] = stashes
  await data('pop-stash', { operationId: randomUUID(), selector: stash.selector, hash: stash.hash })
  assert.ok(readFileSync(join(repo, 'file.txt'), 'utf8') === 'changed\n', 'pop-stash 应恢复文件改动')
  assert.ok(isDeepStrictEqual(await data('get-stashes'), []), 'get-stashes 应返回空列表')
  const message = "test: Git's 中文 ‘兼容’ \"hello world\" $HOME"
  await data('stage-all', { operationId: randomUUID() })
  await data('commit', { operationId: randomUUID(), message })
  assert.ok(git('log', '-1', '--format=%s').trim() === message, 'commit 提交标题不匹配')
  assert.ok((await data('get-commits'))?.[0]?.subject === message, 'get-commits 提交标题不匹配')
  const sync = await data('get-sync-state')
  assert.ok(sync?.upstream === 'compat-base', 'get-sync-state 上游分支不匹配')
  assert.ok(sync.ahead === 1, 'get-sync-state 应领先一个提交')
  assert.ok(sync.rebaseInProgress === false, 'get-sync-state 应无进行中的变基')
  const { token } = await data('get-commit-edit-state')
  const amended = 'test: amend\n\n' + 'x'.repeat(40 * 1024)
  await data('amend-message', { operationId: randomUUID(), token, confirmRisk: true, message: amended })
  assert.ok(git('log', '-1', '--format=%B').trim() === amended, '长提交说明应完整保留')
  const ready = await tool('git_propose', { command: 'git branch compat-created', intent: '创建测试分支', explanation: '兼容性测试' })
  assert.equal(git('branch', '--list', 'compat-created').trim(), '')
  await data('execute', { proposalId: ready.proposalId })
  assert.equal(git('branch', '--list', 'compat-created').trim(), 'compat-created')
  const { chat, child } = ptcChat ?? await openChat()
  assert.ok((await action('side-chat'))?.sessionId === chat.sessionId, 'side-chat 应复用原侧聊')
  const registry = child.agent.ctx.get('tools')
  const tools = (registry.getAll ? registry.getAll(child.agent) : registry.schemas(child.agent)).map(entry => entry.name)
  for (const name of ['git_propose', 'git_repo_state', 'git_diff']) assert.ok(tools.includes(name), name)
  for (const name of ['bash', 'pwsh', 'write', 'run_code']) assert.ok(!tools.includes(name), name)
  // Agent-local registrations can still be listed. The execution guard must deny them.
  const guards = ctx.get('tools')
  if (typeof guards.checkGuards === 'function') {
    const allowed = ['git_propose', 'git_repo_state', 'git_diff', 'read', 'read_image']
    for (const name of new Set(['bash', 'pwsh', 'write', 'run_code', ...tools.filter(name => !allowed.includes(name))])) {
      const denial = guards.checkGuards({ name, agent: child.agent })
      assert.ok(/点击执行/.test(denial?.reason ?? denial), name)
    }
  } else if (tools.includes('subagent')) {
    // Older registries expose no separate guard check. Empty arguments cannot start a task.
    const denied = await invokeTool('subagent', {}, child.agent)
    assert.ok(denied?.isError === true, 'subagent 应被拒绝')
    assert.ok(/点击执行/.test(JSON.stringify(denied)), 'subagent 应要求点击执行')
  }
  checkRoot('侧聊 git_repo_state', await tool('git_repo_state', {}, child.agent), repo)
  const entry = ctx.get('clientModules').graph().entries.find(item => item.id === 'dsh-lazygit-plugin')
  assert.ok(entry, '客户端应进入真实 DSH 模块加载图')
  const bundle = await fetch(new URL(entry.url, base), { headers: { cookie } })
  assert.equal(bundle.status, 200)
  assert.ok((await bundle.text()).includes('dsh-lazygit-plugin'), '客户端模块内容不匹配')
  const directories = ctx.get('workingDirectory')
  if (!['0.2.0-rc.1', '0.2.0-rc.2', '0.2.1-alpha.1'].includes(version)) assert.ok(directories, '新版工作目录服务应正常加载')
  if (directories) {
    const proposal = await tool('git_propose', { command: 'git branch stale-compat', intent: '检查旧建议', explanation: '兼容性测试' })
    const worktree = join(repo, 'worktree')
    git('worktree', 'add', '-qb', 'compat-worktree', worktree)
    await directories.set(agent, worktree)
    assert.ok(agent.session.header.cwd === repo, '切换工作目录应保留会话初始目录')
    // Older releases keep the original project as the writable root.
    const expectedRoot = /^0\.2\.[012]-/.test(version) ? repo : worktree
    assert.ok(ctx.get('sandboxPolicy').resolve({ session: agent.session }).workspaceRoot === expectedRoot, 'sandboxPolicy 工作区根目录不匹配')
    checkRoot('get-summary', await data('get-summary'), worktree)
    checkRoot('git_repo_state', await tool('git_repo_state'), worktree)
    checkRoot('侧聊 git_repo_state', await tool('git_repo_state', {}, child.agent), worktree)
    assert.ok((await action('state')).proposal === null, '切换工作目录应隐藏旧建议')
    for (const name of ['mark-copied', 'verify', 'execute']) {
      const stale = await action(name, { proposalId: proposal.proposalId })
      assert.ok(stale.ok === false && /工作目录已变化/.test(stale.error), name + ' 应拒绝旧建议')
    }
    assert.equal(git('branch', '--list', 'stale-compat').trim(), '')
    assert.ok((await action('side-chat'))?.sessionId === chat.sessionId, '切换工作目录后 side-chat 应复用原侧聊')
  }
  if (ptcChat) assert.ok(isDeepStrictEqual(agent.ctx.get('tools').getAll(agent).map(entry => entry.name), ['run_code']), 'PTC 主会话应只开放 run_code')
  console.log(`DSH ${version}：Host 加载、客户端分发、认证、Git 读写、助手会话${directories ? '、worktree 切换与旧建议拦截' : '、旧目录接口'}通过。`)
} finally {
  console.log = log
  try { await runtime?.shutdown.shutdown(process.exitCode ?? 0) }
  finally { process.chdir(project); rmSync(root, { recursive: true, force: true, maxRetries: 5 }) }
}
