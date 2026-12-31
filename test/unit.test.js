'use strict'
/**
 * Unit tests for pure helpers exported by lib/index.js: command validation,
 * risk classification, expected-state derivation, and related utilities.
 */
const { test } = require('node:test')
const assert = require('node:assert')
const { EventEmitter } = require('node:events')
const { existsSync, readFileSync } = require('node:fs')
const { join } = require('node:path')
const { Writable } = require('node:stream')
const { workbenchFont } = require('./helpers')
const plugin = require('../lib')
const { helpers } = plugin

const { parseCommand, validateCommand, modernizeCommand, classifyRisk, classifyStepsRisk, redactSecrets, redactAndLimit, addPathsOf, deriveChecks } = helpers

test('Host 仅把 Shell/Tools 作为必需服务，WebServer 为可选增强', () => {
  assert.deepStrictEqual(plugin.inject, ['shell', 'tools'])
})

test('Host 组合层只引用 TypeScript 命令策略，不保留重复安全实现', () => {
  const legacyPath = join(__dirname, '../src/host/legacy-host.cjs')
  const source = readFileSync(join(__dirname, '../src/host/plugin.ts'), 'utf8')
  assert.strictEqual(existsSync(legacyPath), false, '旧 CJS Host 源码应已删除')
  assert.match(source, /from '\.\/command-policy'/)
  assert.doesNotMatch(source, /@ts-(?:no)?check/)
  for (const functionName of [
    'parseCommand', 'validateCommand', 'classifyRisk', 'classifyStepsRisk',
    'quoteShellArg', 'redactSecrets', 'redactAndLimit', 'addPathsOf', 'deriveChecks',
  ]) {
    assert.doesNotMatch(source, new RegExp('function\\s+' + functionName + '\\s*\\('))
  }
})

test('Host Action 路由与 Client 生命周期、视图模型保持独立模块边界', () => {
  const host = readFileSync(join(__dirname, '../src/host/plugin.ts'), 'utf8')
  const actions = readFileSync(join(__dirname, '../src/host/actions.ts'), 'utf8')
  const client = readFileSync(join(__dirname, '../src/client/index.ts'), 'utf8')
  const controller = readFileSync(join(__dirname, '../src/client/panel-controller.ts'), 'utf8')
  const viewModel = readFileSync(join(__dirname, '../src/client/view-model.ts'), 'utf8')

  assert.match(host, /from '\.\/actions'/)
  assert.match(host, /registerLazyGitActions\(webServer/)
  assert.doesNotMatch(host, /function\s+(?:readBody|sendJson|dispatchRepositoryAction|dispatchProposalAction)\s*\(/)
  assert.match(actions, /export function registerLazyGitActions/)

  assert.match(client, /from '\.\/panel-controller'/)
  assert.match(client, /from '\.\/view-model'/)
  assert.doesNotMatch(client, /function\s+registerWorkbench\s*\(/)
  assert.doesNotMatch(client, /function\s+(?:buildFileTree|parseReviewRows|deriveCommitGraph)\s*\(/)
  assert.match(controller, /export function registerWorkbench/)
  assert.match(viewModel, /export function buildFileTree/)
  assert.match(viewModel, /export function parseReviewRows/)
  assert.match(viewModel, /export function deriveCommitGraph/)
})

test('Client 与 Host 共用唯一 Action 数据契约', () => {
  const contracts = readFileSync(join(__dirname, '../src/shared/contracts.ts'), 'utf8')
  const client = readFileSync(join(__dirname, '../src/client/index.ts'), 'utf8')
    + readFileSync(join(__dirname, '../src/client/rpc.ts'), 'utf8')
  const repository = readFileSync(join(__dirname, '../src/host/git-repository-service.ts'), 'utf8')
  const proposals = readFileSync(join(__dirname, '../src/host/proposal-service.ts'), 'utf8')

  assert.match(contracts, /interface LazyGitRequestMap/)
  assert.match(contracts, /interface LazyGitResponseMap/)
  assert.match(client, /LazyGitRequest/)
  assert.match(client, /LazyGitResponse/)
  assert.match(repository, /from '\.\.\/shared\/contracts'/)
  assert.match(proposals, /ProposalStatus, ProposalView.*from '\.\.\/shared\/contracts'/)
  for (const source of [repository, proposals]) {
    assert.doesNotMatch(source, /export interface (?:RepositorySummary|ProposalView)\b/)
  }
})

function callHttp(handler, body, extraHeaders = {}, { method = 'POST', peer, url = '/lazygit' } = {}) {
  return new Promise((resolve, reject) => {
    const req = new EventEmitter()
    req.method = method
    req.url = url
    req.headers = { 'content-type': 'application/json', ...extraHeaders }
    req.destroy = () => req.emit('error', new Error('destroyed'))
    const res = {
      status: 0,
      writeHead(status) { this.status = status },
      end(text) { resolve({ status: this.status, body: JSON.parse(text) }) },
    }
    handler(req, res, peer).catch(reject)
    queueMicrotask(() => {
      req.emit('data', Buffer.from(JSON.stringify(body)))
      req.emit('end')
    })
  })
}

test('parseCommand 保留引号内文本并生成安全执行命令', () => {
  const r = parseCommand('git commit -m "fix: a & b; c"')
  assert.strictEqual(r.ok, true)
  assert.deepStrictEqual(r.args, ['git', 'commit', '-m', 'fix: a & b; c'])
  assert.strictEqual(r.normalized, "'git' 'commit' '-m' 'fix: a & b; c'")

  const windowsPath = parseCommand('git add "docs\\guide.md"')
  assert.strictEqual(windowsPath.ok, true)
  assert.strictEqual(windowsPath.args[2], 'docs\\guide.md')
})

test('validateCommand 拒绝非 git 命令', () => {
  assert.strictEqual(validateCommand('rm -rf /').ok, false)
  assert.strictEqual(validateCommand('cd /tmp && git status').ok, false)
  assert.strictEqual(validateCommand('npm test && git push').ok, false)
})

test('validateCommand 拒绝命令连接 / 管道 / 重定向 / shell 展开', () => {
  assert.strictEqual(validateCommand('git status & echo bypass').ok, false)
  assert.strictEqual(validateCommand('git status && git push').ok, false)
  assert.strictEqual(validateCommand('git status; git push').ok, false)
  assert.strictEqual(validateCommand('git log | head -5').ok, false)
  assert.strictEqual(validateCommand('git log > /tmp/x').ok, false)
  assert.strictEqual(validateCommand('git commit -m "$(whoami)"').ok, false)
  assert.strictEqual(validateCommand('git commit -m "`date`"').ok, false)
  assert.strictEqual(validateCommand('git commit -m "${HOME}"').ok, false)
  assert.strictEqual(validateCommand('git add $HOME/file').ok, false)
})

test('validateCommand 拒绝 Git 二次执行入口、外部子命令与内嵌凭证', () => {
  assert.strictEqual(validateCommand('git -c alias.pwn="!echo marker" pwn').ok, false)
  assert.strictEqual(validateCommand('git submodule foreach "echo marker"').ok, false)
  assert.strictEqual(validateCommand('git made-up-command').ok, false)
  assert.strictEqual(validateCommand('git fetch --upload-pack=echo origin').ok, false)
  assert.strictEqual(validateCommand('git fetch ext::sh -c id').ok, false)
  assert.strictEqual(validateCommand('git rebase -x "touch marker" HEAD~1').ok, false)
  assert.strictEqual(validateCommand('git merge -s /tmp/evil topic').ok, false)
  assert.strictEqual(validateCommand('git merge -sevil topic').ok, false)
  assert.strictEqual(validateCommand('git push --exec="sh -c id" origin main').ok, false)
  assert.strictEqual(validateCommand('git grep -O"sh -c id" pattern').ok, false)
  assert.strictEqual(validateCommand('git cat-file --filters HEAD:file').ok, false)
  assert.strictEqual(validateCommand('git remote add origin https://user:token@example.com/repo.git').ok, false)
})

test('modernizeCommand 将语义明确的 checkout 转换为 switch 或 restore', () => {
  assert.deepStrictEqual(modernizeCommand('git checkout -b dev'), { command: 'git switch -c dev', changed: true })
  assert.deepStrictEqual(modernizeCommand('git checkout -B dev main'), { command: 'git switch -C dev main', changed: true })
  assert.deepStrictEqual(modernizeCommand('git checkout -- "docs/a b.md"'), { command: "git restore -- 'docs/a b.md'", changed: true })
  assert.deepStrictEqual(modernizeCommand('git checkout -- "~draft"'), { command: "git restore -- '~draft'", changed: true })
  assert.deepStrictEqual(modernizeCommand('git checkout HEAD~1 -- src/a.ts'), { command: 'git restore --source=HEAD~1 -- src/a.ts', changed: true })
  assert.deepStrictEqual(modernizeCommand('git checkout dev'), { command: 'git checkout dev', changed: false })
})

test('classifyRisk 高风险命令', () => {
  assert.strictEqual(classifyRisk('git reset --hard HEAD~1').level, 'hard')
  assert.strictEqual(classifyRisk('git reset --soft HEAD~1').level, 'hard')
  assert.strictEqual(classifyRisk('git push --force origin main').level, 'hard')
  assert.strictEqual(classifyRisk('git push -f origin main').level, 'hard')
  assert.strictEqual(classifyRisk('git rebase -i HEAD~3').level, 'hard')
  assert.strictEqual(classifyRisk('git clean -fd').level, 'hard')
  assert.strictEqual(classifyRisk('git branch -D old').level, 'hard')
  assert.strictEqual(classifyRisk('git branch -d old').level, 'hard')
  assert.strictEqual(classifyRisk('git checkout -- .').level, 'hard')
  assert.strictEqual(classifyRisk('git checkout -f main').level, 'hard')
  assert.strictEqual(classifyRisk('git restore .').level, 'hard')
  assert.strictEqual(classifyRisk('git restore --source=HEAD --worktree .').level, 'hard')
  assert.strictEqual(classifyRisk('git stash clear').level, 'hard')
  assert.strictEqual(classifyRisk('git branch -f old HEAD~1').level, 'hard')
  assert.strictEqual(classifyRisk('git push origin :main').level, 'hard')
  assert.strictEqual(classifyRisk('git push -d origin main').level, 'hard')
  assert.strictEqual(classifyRisk('git commit --amend -m fix').level, 'hard')
  assert.strictEqual(classifyRisk('git tag -d v1').level, 'hard')
  assert.strictEqual(classifyRisk('git rm file.txt').level, 'hard')
  assert.strictEqual(classifyRisk('git switch -C main').level, 'hard')
  assert.strictEqual(classifyRisk('git pull --rebase').level, 'hard')
})

test('classifyRisk 常规与安全', () => {
  assert.strictEqual(classifyRisk('git status').level, 'safe')
  assert.strictEqual(classifyRisk('git log --oneline -5').level, 'safe')
  assert.strictEqual(classifyRisk('git diff HEAD').level, 'safe')
  assert.strictEqual(classifyRisk('git add -A').level, 'normal')
  assert.strictEqual(classifyRisk('git push origin main').level, 'normal')
  assert.strictEqual(classifyRisk('git checkout -b feat/x').level, 'hard')
  assert.strictEqual(classifyRisk('git restore --staged a.txt').level, 'normal')
  assert.strictEqual(classifyStepsRisk(['git status', 'git log -1']).level, 'safe')
  assert.strictEqual(classifyStepsRisk(['git status', 'git add -A']).level, 'normal')
  assert.strictEqual(classifyStepsRisk(['git status', 'git reset --hard HEAD']).level, 'hard')
})

test('redactSecrets 脱敏 URL 凭证与常见令牌', () => {
  const text = redactSecrets('https://user:pass@example.com/repo.git?token=abc ghp_123456789012345678901234')
  assert.doesNotMatch(text, /user:pass|token=abc|ghp_123/)
  assert.match(text, /https:\/\/\*\*\*@example\.com/)
  assert.match(redactAndLimit('x'.repeat(25000)), /输出已截断/)
  assert.ok(redactAndLimit('x'.repeat(25000)).length < 20100)
})

test('贮藏列表失败时保留 Git 诊断的首尾空白和缩进，并继续脱敏', async () => {
  const repository = new helpers.GitRepositoryService({
    resolve: request => request,
    run: async ({ command }) => command === 'git rev-parse --show-toplevel'
      ? { exitCode: 0, stdout: { text: '/repo\n' } }
      : { exitCode: 1, stderr: { text: '  变更\n\t  fatal: 中文.txt?token=example  \n' } },
  })
  const result = await repository.getStashes('/repo')
  assert.strictEqual(result.code, 'GIT_FAILED')
  assert.strictEqual(result.diagnostics, '  变更\n\t  fatal: 中文.txt?token=[REDACTED]  \n')
})

test('addPathsOf 剔除 add 的 flags 与 -- 分隔符', () => {
  assert.strictEqual(addPathsOf('git add -f docs/a.md frontend/b.ts'), 'docs/a.md frontend/b.ts')
  assert.strictEqual(addPathsOf('git add -- a.txt'), 'a.txt')
  assert.strictEqual(addPathsOf('git add -A'), '')
})

test('deriveChecks 按命令推导预期结果', () => {
  let checks = deriveChecks(['git commit -m "fix: hello"'])
  assert.deepStrictEqual(checks.map((c) => c.type), ['commit-msg'])
  assert.strictEqual(checks[0].value, 'fix: hello')

  checks = deriveChecks(['git switch -c feat/x'])
  assert.deepStrictEqual(checks.map((c) => c.type), ['branch'])
  assert.strictEqual(checks[0].value, 'feat/x')

  checks = deriveChecks(['git add -f a.txt b.txt', 'git commit -m "fix: hello"'])
  assert.deepStrictEqual(checks.map((c) => c.type), ['commit-msg']) // A commit supersedes staged-file verification.

  checks = deriveChecks(['git add -f a.txt'])
  assert.deepStrictEqual(checks.map((c) => c.type), ['staged'])
  assert.deepStrictEqual(checks[0].value, ['a.txt'])

  checks = deriveChecks(['git add -- "docs/a b.md"'])
  assert.deepStrictEqual(checks[0].value, ['docs/a b.md'])

  checks = deriveChecks(['git branch -D old'])
  assert.deepStrictEqual(checks.map((c) => c.type), ['branch-gone'])

  checks = deriveChecks(['git stash push'])
  assert.deepStrictEqual(checks.map((c) => c.type), ['stash-nonempty'])

  checks = deriveChecks(['git push origin main'])
  assert.deepStrictEqual(checks.map((c) => c.type), ['no-ahead'])
})

test('模型工具不暴露执行入口，提议登记成功即结束当前回合', async () => {
  const registered = []
  const tools = { register: (definition) => registered.push(definition) }
  const shell = {
    resolve: (request) => ({ ...request, workdir: request.workdir || '/tmp/repo' }),
    run: async (spec) => ({ exitCode: 0, signal: null, timedOut: false, stdout: { text: spec.command.includes('rev-parse') ? '/tmp/repo\n' : 'ok\n' }, stderr: { text: '' } }),
  }
  const ctx = { get: (key) => key === 'tools' ? tools : key === 'shell' ? shell : null }
  plugin.apply(ctx)
  const byName = (name) => registered.find((definition) => definition.name === name)
  const signal = new AbortController().signal
  let concludeCalls = 0
  const execA = { agent: { id: 'session-a' }, signal, concludeTurn: () => { concludeCalls += 1 } }
  const proposal = await byName('git_propose').execute({ intent: '查看状态', command: 'git status', explanation: '只读' }, execA)
  assert.strictEqual(proposal.ok, true)
  assert.strictEqual(proposal.risk, 'safe')
  assert.strictEqual(concludeCalls, 1)
  assert.strictEqual(byName('git_execute'), undefined)
})

test('git_propose 只登记职责明确的现代分支与文件命令', async () => {
  const registered = []
  const tools = { register: (definition) => registered.push(definition) }
  const shell = {
    resolve: (request) => ({ ...request, workdir: request.workdir || '/tmp/repo' }),
    run: async () => ({ exitCode: 0, signal: null, timedOut: false, stdout: { text: '/tmp/repo\n' }, stderr: { text: '' } }),
  }
  plugin.apply({ get: (key) => key === 'tools' ? tools : key === 'shell' ? shell : null })
  const propose = registered.find((definition) => definition.name === 'git_propose')
  const exec = { agent: { id: 'modern-command-session' }, signal: new AbortController().signal }
  const branch = await propose.execute({ intent: '创建开发分支', command: 'git checkout -b dev', explanation: '创建并切换分支' }, exec)
  assert.strictEqual(branch.ok, true)
  assert.strictEqual(branch.command, 'git switch -c dev')
  assert.strictEqual(branch.risk, 'normal')

  const ambiguous = await propose.execute({ intent: '切换或还原', command: 'git checkout main', explanation: '语义不明确' }, exec)
  assert.strictEqual(ambiguous.ok, false)
  assert.match(ambiguous.error, /git switch.*git restore/)
})

test('HTTP 路由严格按 sessionId 隔离提议', async () => {
  const registered = []
  let route = null
  const tools = { register: (definition) => registered.push(definition) }
  const webServer = { register: (definition) => { route = definition } }
  const agents = { get: id => ['http-session-a', 'http-session-b', 'http-session-hard'].includes(id)
    ? { id, session: { cwd: '/tmp/repo' } } : undefined }
  const shell = {
    resolve: (request) => ({ ...request, workdir: request.workdir || '/tmp/repo' }),
    run: async (spec) => ({ exitCode: 0, signal: null, timedOut: false, stdout: { text: spec.command.includes('rev-parse') ? '/tmp/repo\n' : 'ok\n' }, stderr: { text: '' } }),
  }
  plugin.apply({
    get: (key) => key === 'tools' ? tools : key === 'shell' ? shell : key === 'webServer' ? webServer : key === 'agents' ? agents : null,
    inject: (deps, callback) => {
      assert.deepStrictEqual(deps, ['webServer', 'connection'])
      return callback({ get: (key) => key === 'webServer' ? webServer : key === 'connection' ? { requestRejection: () => undefined } : null })
    },
  })
  const propose = registered.find((definition) => definition.name === 'git_propose')
  const proposal = await propose.execute(
    { intent: '查看状态', command: 'git status', explanation: '只读' },
    { agent: agents.get('http-session-a'), signal: new AbortController().signal },
  )
  const own = await callHttp(route.handler, { action: 'state', sessionId: 'http-session-a' })
  const other = await callHttp(route.handler, { action: 'state', sessionId: 'http-session-b' })
  const crossExecute = await callHttp(route.handler, { action: 'execute', sessionId: 'http-session-b', proposalId: proposal.proposalId })
  assert.strictEqual(own.body.proposal.proposalId, proposal.proposalId)
  assert.strictEqual(other.body.proposal, null)
  assert.strictEqual(crossExecute.body.ok, false)
  assert.match(crossExecute.body.error, /找不到该提议/)

  const hard = await propose.execute(
    { intent: '清理文件', command: 'git clean -fd', explanation: '删除未跟踪文件' },
    { agent: agents.get('http-session-hard'), signal: new AbortController().signal },
  )
  const copyWithoutConfirm = await callHttp(route.handler, { action: 'mark-copied', sessionId: 'http-session-hard', proposalId: hard.proposalId })
  const copyWithConfirm = await callHttp(route.handler, { action: 'mark-copied', sessionId: 'http-session-hard', proposalId: hard.proposalId, confirm: true })
  assert.strictEqual(copyWithoutConfirm.body.ok, false)
  assert.strictEqual(copyWithConfirm.body.ok, true)
  const invalidType = await callHttp(route.handler, { action: 'state', sessionId: 'http-session-a' }, { 'content-type': 'application/json-patch+json' })
  const crossSite = await callHttp(route.handler, { action: 'state', sessionId: 'http-session-a' }, { 'sec-fetch-site': 'cross-site' })
  assert.strictEqual(invalidType.status, 415)
  assert.strictEqual(crossSite.status, 403)
})

test('同一会话存在执行中提议时不能创建覆盖它的新提议', async () => {
  const registered = []
  const shell = {
    resolve: (request) => ({ ...request, workdir: request.workdir || '/tmp/repo' }),
    run: async (spec) => ({ exitCode: 0, signal: null, timedOut: false, stdout: { text: spec.command.includes('rev-parse') ? '/tmp/repo\n' : 'ok\n' }, stderr: { text: '' } }),
  }
  plugin.apply({ get: (key) => key === 'tools' ? { register: (definition) => registered.push(definition) } : key === 'shell' ? shell : null })
  const propose = registered.find((definition) => definition.name === 'git_propose')
  const exec = { agent: { id: 'running-session' }, signal: new AbortController().signal }
  helpers.storeProposal('running-session', {
    proposalId: 'running-proposal', sessionId: 'running-session', intent: '状态', command: 'git status',
    steps: [{ command: 'git status', result: null }], explanation: '读取状态', risk: 'safe', reasons: [],
    confirmed: false, workdir: '/tmp/repo', createdAt: Date.now(), result: null, closed: false,
    copied: false, fingerprint: null, verified: false, status: 'running',
  })
  const replacement = await propose.execute({ intent: '日志', command: 'git log -1', explanation: '读取日志' }, exec)
  assert.strictEqual(replacement.ok, false)
  assert.match(replacement.error, /正在执行/)
})

test('buildRecovery：.gitignore 忽略 → add 加 -f', () => {
  const failedStep = { command: 'git add docs/api.md', result: { stderr: '下列路径根据您的一个 .gitignore 文件而被忽略：docs\n提示：请使用 -f', stdout: '' } }
  const recovery = helpers.buildRecovery({}, failedStep, '')
  assert.ok(recovery)
  assert.strictEqual(recovery.command, 'git add -f docs/api.md')
  assert.match(recovery.suggestion, /\.gitignore/)
})

test('buildRecovery：分支已存在 → switch -c 改为 switch', () => {
  const failedStep = { command: 'git switch -c feature/x', result: { stderr: 'fatal: a branch named "feature/x" already exists', stdout: '' } }
  const recovery = helpers.buildRecovery({}, failedStep, '')
  assert.ok(recovery)
  assert.strictEqual(recovery.command, "git switch 'feature/x'")
})

test('buildRecoveryForCommand：按钮建分支失败时移除基础分支参数', () => {
  const recovery = helpers.buildRecoveryForCommand("git switch -c 'feature/x' 'main'", 'fatal: a branch named feature/x already exists')
  assert.ok(recovery)
  assert.strictEqual(recovery.command, "git switch 'feature/x'")
  assert.doesNotMatch(recovery.command, /main/)
})

test('buildRecoveryForCommand：匹配中文 Git 的“分支已经存在”错误', () => {
  const recovery = helpers.buildRecoveryForCommand(
    "git switch -c 'test' 'dev'",
    "创建分支失败\n致命错误：一个名为 'test' 的分支已经存在",
  )
  assert.ok(recovery)
  assert.strictEqual(recovery.command, "git switch 'test'")
  assert.match(recovery.suggestion, /test.*已存在/)
})

test('buildRecoveryForCommand：稳定错误码不依赖 Git 输出语言', () => {
  const recovery = helpers.buildRecoveryForCommand("git switch -c 'test' 'dev'", '', 'BRANCH_EXISTS')
  assert.ok(recovery)
  assert.strictEqual(recovery.command, "git switch 'test'")
})

test('buildRecovery：只读文件系统 → 给出环境建议、无自动改写命令', () => {
  const failedStep = { command: 'git reset --soft HEAD~1', result: { stderr: "cannot lock ref 'HEAD': 无法创建 '.git/HEAD.lock'：只读文件系统", stdout: '' } }
  const recovery = helpers.buildRecovery({}, failedStep, '')
  assert.ok(recovery)
  assert.strictEqual(recovery.command, null)
  assert.match(recovery.suggestion, /只读/)
})

test('buildRecovery：未知失败 → null（不瞎猜）', () => {
  const failedStep = { command: 'git log', result: { stderr: 'some unknown weird error', stdout: '' } }
  assert.strictEqual(helpers.buildRecovery({}, failedStep, ''), null)
})

test('registerRecoveryProposal：自动登记为新的 pending 提议（recovery 标记）', () => {
  const failedProposal = { sessionId: 'recovery-session', workdir: '/tmp/repo' }
  const recovery = { suggestion: '目标文件被 .gitignore 忽略，改用 -f。', command: 'git add -f a.txt' }
  const created = helpers.registerRecoveryProposal(failedProposal, recovery)
  assert.ok(created)
  assert.strictEqual(created.status, 'pending')
  assert.strictEqual(created.recovery, true)
  assert.strictEqual(created.command, 'git add -f a.txt')
  assert.strictEqual(helpers.latestPending('recovery-session').proposalId, created.proposalId)
})

function memoryProposalUnit(records = {}) {
  const tables = { proposals: records }
  return {
    tables,
    async loadAll() { return structuredClone({ tables, global: null }) },
    async putRecord(table, key, value) { tables[table][key] = structuredClone(value) },
    async deleteRecord(table, key) { delete tables[table][key] },
    async close() {},
  }
}

function storedProposal(overrides = {}) {
  return {
    proposalId: 'g-12345678-1234-4234-8234-123456789abc',
    sessionId: 'persisted-session',
    intent: '查看状态',
    command: 'git status',
    steps: [{ command: 'git status', result: null }],
    explanation: '读取仓库状态',
    risk: 'safe',
    reasons: [],
    confirmed: false,
    workdir: '/tmp/repo',
    createdAt: Date.now(),
    result: null,
    closed: false,
    copied: false,
    fingerprint: null,
    verified: false,
    status: 'pending',
    ...overrides,
  }
}

test('提议持久化：Host 重启后恢复同一会话的待处理提议', async () => {
  const unit = memoryProposalUnit()
  const first = new helpers.ProposalService()
  await first.attachStorage(unit)
  first.store('persisted-session', storedProposal())
  await first.flush('persisted-session')

  const restarted = new helpers.ProposalService()
  await restarted.attachStorage(unit)
  assert.strictEqual(restarted.latestPending('persisted-session').command, 'git status')
  assert.strictEqual(restarted.latestPending('other-session'), null)
})

test('提议持久化：完整失败上下文在 Host 重启后保留', async () => {
  const unit = memoryProposalUnit()
  const first = new helpers.ProposalService()
  await first.attachStorage(unit)
  const failure = {
    source: 'workbench',
    code: 'GIT_FAILED',
    action: 'unstage-all',
    command: 'git reset HEAD -- :/',
    message: '取消全部暂存失败',
    stdout: '',
    stderr: 'fatal: simulated failure',
    diagnostics: '--STATUS--\nUU conflict.txt\n--REMOTE--\norigin',
    exitCode: 128,
    timedOut: false,
    mayHavePartialChanges: true,
    occurredAt: Date.now(),
  }
  first.store('persisted-session', storedProposal({ status: 'failed', failure }))
  await first.flush('persisted-session')

  const restarted = new helpers.ProposalService()
  await restarted.attachStorage(unit)
  const restored = restarted.find('persisted-session', 'g-12345678-1234-4234-8234-123456789abc')
  assert.deepStrictEqual(restarted.view(restored).failure, failure)
})

test('提议持久化：已放弃提议不会在 Host 重启后恢复为待处理', async () => {
  const unit = memoryProposalUnit()
  const first = new helpers.ProposalService()
  await first.attachStorage(unit)
  const proposal = first.store('persisted-session', storedProposal({ status: 'dismissed', closed: true }))
  assert.strictEqual(proposal.status, 'dismissed')
  await first.flush('persisted-session')

  const restarted = new helpers.ProposalService()
  await restarted.attachStorage(unit)
  assert.strictEqual(restarted.latestPending('persisted-session'), null)
})

test('提议持久化：执行中重启按失败关闭，防止不确定命令被重放', async () => {
  const unit = memoryProposalUnit({
    'persisted-session': { entries: [storedProposal({ status: 'running' })] },
  })
  const restarted = new helpers.ProposalService()
  await restarted.attachStorage(unit)
  const proposal = restarted.find('persisted-session', 'g-12345678-1234-4234-8234-123456789abc')
  assert.strictEqual(proposal.status, 'failed')
  assert.strictEqual(proposal.closed, true)
  assert.match(proposal.result.error, /无法确认/)
  assert.strictEqual(restarted.latestPending('persisted-session'), null)
})

test('Web 操作复用 DSH Connection 认证，拒绝未登录与不可信来源', async () => {
  for (const rejection of [401, 403]) {
    let route
    let checked = 0
    const connection = { requestRejection(req) { checked += 1; assert.strictEqual(req.method, 'POST'); return rejection } }
    const services = {
      shell: { resolve() { throw new Error('不能执行 Git') } },
      tools: { register() {} },
      webServer: { register(definition) { route = definition } },
      connection,
    }
    plugin.apply({ get: (key) => services[key], inject: (_deps, callback) => callback({ get: (key) => services[key] }) })
    const response = await callHttp(route.handler, { action: 'stage-all', sessionId: 'untrusted', operationId: 'denied' })
    assert.strictEqual(response.status, rejection)
    assert.strictEqual(response.body.ok, false)
    assert.strictEqual(checked, 1)
  }
})

for (const query of ['', '?v=0.868']) test(`字体只从固定路径提供，保留 DSH 认证和跨站检查，不进入 Git 操作（${query || '无参数'}）`, async () => {
  let route
  const services = {
    webServer: { register(definition) { route = definition } },
    connection: { requestRejection: req => req.headers.cookie ? undefined : 401 },
    tools: { register() {} },
  }
  plugin.apply({ get: key => services[key] })
  const { url, asset } = workbenchFont()
  const path = '/' + url + query
  async function request(url, method = 'GET', headers = {}) {
    const chunks = []
    const response = new Writable({ write(chunk, _, done) { chunks.push(chunk); done() } })
    response.writeHead = (status, fields) => { response.status = status; response.headers = fields }
    await route.handler({ method, url, headers: { cookie: 'session', ...headers } }, response)
    return { status: response.status, headers: response.headers, body: Buffer.concat(chunks) }
  }
  assert.strictEqual((await request(path, 'GET', { cookie: '' })).status, 401)
  assert.strictEqual((await request(path, 'GET', { 'sec-fetch-site': 'cross-site' })).status, 403)
  const post = await callHttp(route.handler, { action: 'state', sessionId: 'test' }, { cookie: 'session' }, { url: path })
  assert.strictEqual(post.status, 405)
  assert.strictEqual((await request('/lazygit')).status, 405)
  assert.strictEqual((await request('/lazygit/fonts/OFL.txt')).status, 405)
  const head = await request(path, 'HEAD')
  assert.strictEqual(head.status, 200)
  assert.strictEqual(head.body.length, 0)
  const font = await request(path)
  assert.strictEqual(font.status, 200)
  assert.deepStrictEqual(font.headers, head.headers)
  assert.strictEqual(font.headers['Content-Type'], 'font/ttf')
  assert.strictEqual(font.headers['Content-Length'], font.body.length)
  assert.match(font.headers['Cache-Control'], /private, max-age=\d+/)
  assert.ok(font.body.equals(readFileSync(join(__dirname, '..', asset))))
})

function webRoute(connection, extra = {}) {
  let route
  const services = { ...extra, webServer: { register(definition) { route = definition } }, connection }
  plugin.apply({ get: key => services[key] })
  return route
}

const signalPipe = "C:\\Program Files\\Git\\usr\\bin\\sh.exe: *** fatal error - couldn't create signal pipe, Win32 error 5"
const msysInit = 'sh.exe: *** fatal error - NtCreateDirectoryObject(\\BaseNamedObjects\\msys-2.0S5-168a4e9336f4fb90): 0xC0000022'
const workspace = { mode: 'workspace-write' }

function mockWindows(t) {
  const runtime = { ...process, platform: 'win32' }
  t.mock.getter(globalThis, 'process', () => runtime)
  return runtime
}

test('Windows 仅在 Git 尚未连接时尝试一次本地传输，保留原权限和真实失败结果', async t => {
  const runtime = mockWindows(t)
  const fatal = '\nfatal: Could not read from remote repository.'
  const calls = []
  let original, reply
  const shell = {
    program: { dialect: 'pwsh' }, resolve: spec => spec,
    run: async spec => { calls.push(spec); return spec.stdin ? reply : original },
  }
  const repo = new helpers.GitRepositoryService(shell)
  const run = (command, mode = workspace) => {
    calls.length = 0
    return repo.run('repo', command, 10000, 100000, undefined, mode)
  }
  for (const [command, error, remote] of [
    ["git fetch 'zeta/team'", msysInit, 'zeta/team'], ['git pull --ff-only', signalPipe, ''],
    ["git 'push' '-u' 'origin' 'main'", signalPipe, 'origin'], ['git push', msysInit, ''],
  ]) {
    original = { exitCode: 1, stderr: { text: error + fatal } }
    const outcome = { exitCode: 1, stderr: { text: 'non-fast-forward' } }
    reply = { exitCode: 0, stdout: { text: JSON.stringify(outcome) } }
    assert.deepStrictEqual(await run(command), outcome)
    assert.strictEqual(calls.length, 2)
    assert.strictEqual(calls[1].sandboxPolicy, workspace)
    const input = JSON.parse(Buffer.from(calls[1].stdin.match(/Buffer.from\('([^']+)'/)[1], 'base64'))
    assert.deepStrictEqual(input, { args: parseCommand(command).args.slice(1), remote })
  }
  reply = { exitCode: 0, stdout: { text: '' } }
  assert.strictEqual(await run('git push'), original)
  assert.strictEqual(calls.length, 2)
  for (const [command, overrides = {}, mode] of [
    ['git push', { timedOut: true }], ['git push', { aborted: true }],
    ['git push', { stdout: { text: 'already pushed' } }],
    ['git push', { stderr: { text: 'remote: ' + signalPipe + fatal } }],
    ['git push', { stderr: { text: signalPipe + fatal + '\nTo second-remote' } }],
    ['git push', { stderr: { text: signalPipe + '\nerror: failed to push some refs' } }],
    ['git push --force origin main'], ['git fetch --all'], ['git stash push'],
    ['git push', {}, { mode: 'read-only' }], ['git push', {}, { mode: 'danger-full-access' }],
  ]) {
    original = { exitCode: 128, stderr: { text: signalPipe + fatal }, ...overrides }
    assert.strictEqual(await run(command, mode), original)
    assert.strictEqual(calls.length, 1, command)
  }
  runtime.platform = 'linux'
  assert.strictEqual(await run('git push'), original)
  assert.strictEqual(calls.length, 1)
})

test('工作台 fetch 遇到 Windows 信号管道故障时保留原错误和手动分析记录', async t => {
  mockWindows(t)
  const sessionId = 'signal-pipe-fetch'
  t.mock.method(helpers.GitRepositoryService.prototype, 'fetchRemote', async () => ({
    ok: false, code: 'GIT_FAILED', message: '获取远程更新失败', diagnostics: signalPipe,
  }))
  const route = webRoute({ requestRejection: () => undefined }, {
    sessions: { get: () => ({ header: { cwd: '/tmp/repo' } }) },
    sandboxPolicy: { resolve: () => workspace },
    shell: { program: { dialect: 'pwsh' }, resolve: spec => spec, run: async () => ({ stdout: { text: '## main' } }) },
  })
  const { body } = await callHttp(route.handler, { action: 'fetch', sessionId, operationId: 'fetch-1', remote: 'origin' })
  assert.strictEqual(body.ok, false)
  assert.strictEqual(body.code, 'GIT_FAILED')
  assert.strictEqual(body.failure.code, 'WINDOWS_SIGNAL_PIPE')
  assert.strictEqual(body.failure.source, 'workbench')
  assert.strictEqual(body.failure.stderr, signalPipe)
  assert.strictEqual(body.failure.diagnostics, '## main')
  assert.ok(!body.recovery)
  const record = helpers.findProposal(sessionId, body.analysis.proposalId)
  assert.strictEqual(record.needsAgentAnalysis, true)
  assert.deepStrictEqual(record.failure, body.failure)
})

test('提议只根据失败步骤识别 Git 同步时的 sh.exe 故障，保留已执行步骤', async t => {
  mockWindows(t)
  const shell = {
    program: { dialect: 'pwsh' }, resolve: spec => spec,
    run: async ({ command }) => command.includes('status')
      ? { exitCode: 0, stdout: { text: '## main' } }
      : { exitCode: 128, stderr: { text: command.includes('fetch') ? msysInit : signalPipe + '\nerror: failed to push some refs' } },
  }
  for (const [failed, code] of [
    ['git pull --ff-only', 'WINDOWS_SIGNAL_PIPE'], ['git push -u origin main', 'WINDOWS_SIGNAL_PIPE'],
    ['git fetch origin', 'WINDOWS_MSYS_INIT'], ['git stash push', 'GIT_FAILED'],
  ]) {
    const steps = ['git status', failed].map(command => ({ command, result: null }))
    const proposal = storedProposal({ command: 'git status && ' + failed, steps })
    const result = await helpers.executeRegisteredProposal(shell, proposal, undefined, workspace)
    assert.strictEqual(result.ok, false)
    assert.strictEqual(result.failure.code, code)
    assert.strictEqual(result.failure.command, failed)
    assert.strictEqual(result.failure.stderr, steps[1].result.stderr)
    assert.strictEqual(result.failure.mayHavePartialChanges, true)
    assert.strictEqual(result.recovery, null)
    assert.strictEqual(result.analysis.proposalId, proposal.proposalId)
  }
})

test('普通同步错误、仅诊断出现的信号管道信息和其他环境不改变错误码', async t => {
  const runtime = mockWindows(t)
  const cases = [
    { error: 'Permission denied (publickey).' },
    { error: '! [rejected] main -> main (non-fast-forward)' },
    { error: signalPipe.replace('sh.exe', 'bash.exe') },
    { error: signalPipe + '0' },
    { error: msysInit.replace('msys-', 'other-') },
    { error: msysInit.replace('0xC0000022', '0xC0000034') },
    { error: msysInit, mode: 'danger-full-access' },
    { error: 'fatal: failed to push', diagnostics: signalPipe },
    { code: 'TIMEOUT' }, { code: 'STATE_CONFLICT' },
    { mode: 'read-only' }, { mode: 'danger-full-access' }, { platform: 'linux' },
  ]
  for (const [index, entry] of cases.entries()) {
    const { error = signalPipe, diagnostics = '', code = 'GIT_FAILED', mode = 'workspace-write' } = entry
    runtime.platform = entry.platform ?? 'win32'
    const shell = { program: { dialect: 'pwsh' }, resolve: spec => spec, run: async () => ({ stdout: { text: diagnostics } }) }
    const result = await helpers.recoverFailedCommand(shell, 'pipe-negative', '/tmp/repo', String(index),
      'push', 'git push', '推送失败', error, code, '', { mode })
    assert.strictEqual(result.failure.code, code, JSON.stringify(entry))
  }
})

test('新版 WebServer 只信任宿主传入的 owner 身份，保留请求限制', async () => {
  const route = webRoute({ admit() { assert.fail('WebServer 已完成认证') } })
  assert.strictEqual(route.auth, 'required')
  const peer = { principal: { kind: 'owner' } }
  const body = { action: 'state', sessionId: 'web-owner' }
  const response = await callHttp(route.handler, body, {}, { peer })
  assert.strictEqual(response.status, 200)
  assert.strictEqual(response.body.ok, true)
  assert.strictEqual((await callHttp(route.handler, body, {}, { peer, method: 'GET' })).status, 405)
  assert.strictEqual((await callHttp(route.handler, body, { 'sec-fetch-site': 'cross-site' }, { peer })).status, 403)
  assert.strictEqual((await callHttp(route.handler, body, { 'content-type': 'text/plain' }, { peer })).status, 415)
})

test('无身份、身份不完整和非 owner 请求不能通过正文声明授权', async () => {
  const route = webRoute({})
  const body = { action: 'stage-all', sessionId: 'untrusted', operationId: 'denied', peer: { principal: { kind: 'owner' } } }
  for (const [peer, expected] of [[undefined, 401], [{}, 403], [{ principal: { kind: 'guest' } }, 403]]) {
    const response = await callHttp(route.handler, body, {}, { peer })
    assert.strictEqual(response.status, expected)
    assert.strictEqual(response.body.ok, false)
  }
})

test('认证服务缺失或校验抛错时拒绝请求，不泄露认证错误详情', async () => {
  for (const connection of [null, { requestRejection() { throw new Error('private failure') } }]) {
    const route = webRoute(connection)
    const response = await callHttp(route.handler, { action: 'state', sessionId: 'test' })
    assert.strictEqual(response.status, 503)
    assert.strictEqual(response.body.ok, false)
    assert.doesNotMatch(response.body.error, /private failure/)
  }
})

for (const current of [undefined, '/tmp/current-worktree']) test(`已加载会话使用${current ? '新版当前目录' : '旧版创建目录'}并保留沙箱边界`, async () => {
  let route
  let resolvedSession
  let capturedSpec
  const session = { header: { cwd: '/tmp/session-repo' } }
  const services = {
    tools: { register() {} },
    shell: { resolve: (spec) => { capturedSpec = spec; return spec }, run: async () => ({ exitCode: 1, stdout: { text: '' }, stderr: { text: '' } }) },
    agents: { get: () => undefined },
    sessions: { get: () => session },
    workingDirectory: current ? { get: value => { assert.strictEqual(value, session); return current } } : undefined,
    sandboxPolicy: { resolve({ session }) { resolvedSession = session; return { mode: 'read-only', workspaceRoot: session.header.cwd } } },
    connection: { requestRejection: () => undefined },
    webServer: { register(definition) { route = definition } },
  }
  plugin.apply({ get: (key) => services[key], inject: (_deps, callback) => callback({ get: (key) => services[key] }) })
  const result = await callHttp(route.handler, { action: 'get-summary', sessionId: 'idle-session' })
  assert.notStrictEqual(result.body.code, 'SESSION_NOT_FOUND')
  assert.strictEqual(resolvedSession, session)
  assert.strictEqual(capturedSpec.workdir, current ?? '/tmp/session-repo')
  assert.strictEqual(capturedSpec.sandboxPolicy.mode, 'read-only')
  assert.strictEqual(capturedSpec.sandboxPolicy.workspaceRoot, '/tmp/session-repo')
})

for (const current of [undefined, null, '/tmp/current-worktree']) test(`冷会话读取目录投影 ${current} 并保留原始沙箱边界`, async () => {
  let route
  let released = 0
  let capturedSpec
  let mode
  const services = {
    tools: { register() {} },
    shell: { resolve: (spec) => { capturedSpec = spec; return spec }, run: async () => ({ exitCode: 1, stdout: { text: '' }, stderr: { text: '' } }) },
    agents: { get: () => undefined },
    sessions: { get: () => undefined },
    sessionQuery: { observeSession: async (id) => {
      if (id === 'missing') throw new Error('session not found')
      return { header: { cwd: '/tmp/cold-repo' }, projections: { values: { sandboxMode: 'read-only', workingDirectory: current } }, [Symbol.dispose]() { released += 1 } }
    } },
    sandboxPolicy: { resolve(request) { mode = request.mode; return { mode: request.mode, workspaceRoot: '/wrong-default' } } },
    connection: { requestRejection: () => undefined },
    webServer: { register(definition) { route = definition } },
  }
  plugin.apply({ get: (key) => services[key], inject: (_deps, callback) => callback({ get: (key) => services[key] }) })
  const result = await callHttp(route.handler, { action: 'get-summary', sessionId: 'cold-session' })
  assert.notStrictEqual(result.body.code, 'SESSION_NOT_FOUND')
  assert.strictEqual(mode, 'read-only')
  assert.strictEqual(capturedSpec.workdir, current ?? '/tmp/cold-repo')
  assert.deepStrictEqual(capturedSpec.sandboxPolicy, { mode: 'read-only', workspaceRoot: '/tmp/cold-repo', sessionId: 'cold-session' })
  assert.strictEqual(released, 1)
  const missing = await callHttp(route.handler, { action: 'get-summary', sessionId: 'missing' })
  assert.strictEqual(missing.body.code, 'SESSION_NOT_FOUND')
})
