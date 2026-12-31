'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { helpers } = require('../lib')
const { createRepo, cleanup, makeShell } = require('./helpers')

function fixture(saved = {}, legacySaved = {}) {
  const listeners = {}, agents = new Map(), modelChanges = [], guards = []
  const stores = { lazygit_chats: { links: saved }, easygit_chats: { links: legacySaved } }
  let counter = 0
  const tools = { schemas: scope => { assert.equal(typeof scope, 'object'); return ['read', 'shell', 'write', 'git_propose', 'git_repo_state', 'git_diff'].map(name => ({ name })) }, restrict: () => {}, guard: fn => guards.push(fn) }
  function agent(id, events = []) {
    const value = {
      id, ctx: { get: key => ({ tools, systemPrompt: { context: () => {} } })[key] },
      session: { header: { id, cwd: '/tmp/project' }, snapshotEvents: () => events },
      inbox: { nextStep: [], nextTurn: [] },
      inject(message) { this.inbox.nextStep.push(message) },
      status: 'idle',
      followup(message) { this.inbox.nextTurn.push(message) },
      cancel() { this.inbox.nextTurn = []; this.status = 'idle' },
      async whenIdle() {},
    }
    agents.set(id, value)
    return value
  }
  const parent = agent('main', [{ seq: 0, type: 'user/message', data: { content: [{ type: 'text', text: '原始目标' }] } }])
  const model = { provider: 'provider', model: 'model-a', reasoningEffort: 'high' }
  const controller = {
    async fork({ sessionId, atSeq }) { const id = 'child-' + ++counter; agent(id, structuredClone(agents.get(sessionId).session.snapshotEvents().filter(e => e.seq <= atSeq))); return { sessionId: id } },
    async create() { const id = 'child-' + ++counter; agent(id); return { sessionId: id } },
    async resolveAgent(id) { return { agent: agents.get(id) } },
    async selectModel(selection) { modelChanges.push(structuredClone(selection)) },
    async rename() {},
  }
  const services = {
    tools, agents: { get: id => agents.get(id) }, sessionController: controller,
    sessionQuery: { observeSession: async id => {
      const a = agents.get(id)
      if (!a) throw new Error('missing')
      return { header: a.session.header, events: structuredClone(a.session.snapshotEvents()),
        projections: { values: { modelSelection: { next: structuredClone(model) } } }, [Symbol.dispose]() {} }
    } },
    storage: { backend: { get: () => ({ kv: { open: async ({ name, tables }) => {
      const records = stores[name] ??= {}
      for (const table of tables) records[table] ??= {}
      return {
        loadAll: async () => ({ tables: structuredClone(records), global: null }),
        putRecord: async (table, id, value) => { records[table][id] = structuredClone(value) },
        deleteRecord: async (table, id) => { delete records[table][id] }, close: async () => {},
      }
    } } }) } },
  }
  const ctx = { get: key => services[key], on: (name, fn) => { listeners[name] = fn }, effect: () => {} }
  const service = new helpers.SideChatService(ctx)
  return { service, ctx, parent, agent, agents, model, modelChanges, controller, guards, saved, listeners }
}

test('并发打开幂等；同目录不同主会话隔离；仅初始化模型；恢复关联', async () => {
  const f = fixture()
  const [first, again] = await Promise.all([f.service.open('main'), f.service.open('main')])
  assert.equal(first.sessionId, again.sessionId)
  assert.deepEqual(f.modelChanges, [{ sessionId: first.sessionId, provider: 'provider', model: 'model-a', reasoningEffort: 'high' }])
  f.model.model = 'model-b'
  await f.service.open('main')
  assert.equal(f.modelChanges.length, 1)
  f.agent('another-main')
  const second = await f.service.open('another-main')
  assert.notEqual(second.sessionId, first.sessionId)
  const restored = new helpers.SideChatService(f.ctx)
  assert.equal((await restored.open('main')).sessionId, first.sessionId)
  assert.equal(f.modelChanges.length, 2)
  await assert.rejects(f.service.open(first.sessionId), /嵌套/)
})

for (const api of ['schemas', 'getAll']) test(`冷恢复时通过 ${api} 在首步前限制助手工具，主会话不受影响`, async () => {
  const f = fixture({ main: { sessionId: 'restored', baseline: 0 } })
  const child = f.agent('restored'), tools = f.ctx.get('tools'), restrictions = []
  tools[api] = scope => {
    assert.equal(scope, child)
    return ['bash', 'git_propose', 'git_repo_state', 'write', 'git_diff', 'read_image', 'subagent'].map(name => ({ name }))
  }
  if (api === 'getAll') delete tools.schemas
  tools.restrict = filter => restrictions.push(filter)
  await f.listeners['agent/created']({ agent: f.parent })
  assert.deepEqual(restrictions, [])
  await f.listeners['agent/created']({ agent: child })
  assert.deepEqual(restrictions, [{ allow: ['git_propose', 'git_repo_state', 'git_diff', 'read_image'] }])
  await f.service.open('main')
  assert.equal(restrictions.length, 1)
})

test('PTC 只公开 run_code 时不放开执行入口或隐藏的工具', async () => {
  const f = fixture(), tools = f.ctx.get('tools')
  tools.getAll = () => [{ name: 'run_code' }]
  tools.getRegistration = () => assert.fail('不应绕过根注册表查询隐藏工具')
  tools.schemas = () => assert.fail('不应回退到未过滤的旧列表')
  let restriction
  tools.restrict = filter => { restriction = filter }
  const { sessionId } = await f.service.open('main')
  assert.deepEqual(restriction, { allow: [] })
  assert.match(f.guards[0]({ agent: f.agents.get(sessionId), name: 'run_code' }), /点击执行/)
  assert.equal(f.guards[0]({ agent: f.parent, name: 'run_code' }), undefined)
})

test('PTC 侧聊只为本会话公开仍可见的白名单工具，重复打开不重复安装', async () => {
  const f = fixture({ main: { sessionId: 'restored', baseline: 0 } })
  const child = f.agent('restored'), tools = f.ctx.get('tools')
  const visible = ['run_code', 'write', 'git_repo_state', 'git_diff', 'git_propose', 'read'].map(name => ({ name }))
  const allowed = visible.slice(2)
  let root, restriction
  const get = child.ctx.get
  child.ctx.get = key => key === 'agentPresets' ? { composedPreset: () => 'ptc' } : get(key)
  tools.getAll = scope => root && scope === child ? root.getAll(scope) : [{ name: 'run_code' }]
  tools.getRegistration = () => assert.fail('仅可使用宿主提供的可见工具')
  tools.restrict = filter => { restriction = filter }
  tools.setRoot = registry => {
    assert.equal(root, undefined)
    root = registry
    root.include({
      getAll(scope) { assert.equal(scope, child); return visible },
      get(name, scope) { return this.getAll(scope).find(tool => tool.name === name) },
    })
  }
  await f.listeners['agent/created']({ agent: child })
  await f.service.open('main')
  assert.deepEqual(tools.getAll(child), allowed)
  assert.deepEqual(restriction.allow, allowed.map(tool => tool.name))
  assert.deepEqual(tools.getAll(f.parent), [{ name: 'run_code' }])
  for (const tool of allowed) assert.equal(root.get(tool.name, child), tool)
  for (const name of ['run_code', 'write', 'read_image']) assert.equal(root.get(name, child), undefined)
  visible.pop()
  assert.equal(root.get('read', child), undefined)
  assert.deepEqual(tools.getAll(child), allowed.slice(0, -1))
  assert.match(f.guards[0]({ agent: child, name: 'run_code' }), /点击执行/)
})

test('缺少工具执行保护时拒绝创建助手会话', async () => {
  const f = fixture()
  delete f.ctx.get('tools').guard
  const unsupported = new helpers.SideChatService(f.ctx)
  await assert.rejects(unsupported.open('main'), /缺少工具执行保护/)
  assert.deepEqual([...f.agents.keys()], ['main'])
  assert.deepEqual(f.saved, {})
})

test('冷会话仅从已持久化的事件分叉，忽略临时补齐的结束事件', async () => {
  const f = fixture(), query = f.ctx.get('sessionQuery'), observe = query.observeSession
  f.parent.session.snapshotEvents().push({ seq: 1, type: 'turn/end', data: { reason: { kind: 'cancelled' } } })
  query.observeSession = async id => ({ ...await observe(id), persistedEventCount: 1 })
  const { sessionId } = await f.service.open('main')
  assert.equal(f.saved.main.baseline, 0)
  assert.deepEqual(f.agents.get(sessionId).session.snapshotEvents(), f.parent.session.snapshotEvents().slice(0, 1))
})

test('无 inspect 接口时，冷侧会话仍能读取回复并释放观察句柄', async () => {
  const f = fixture(), opened = await f.service.open('main')
  f.agents.get(opened.sessionId).session.snapshotEvents().push({
    seq: 1, time: 1000, type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '已读取仓库状态' }] } },
  })
  f.ctx.get('agents').get = () => undefined
  const query = f.ctx.get('sessionQuery'), observe = query.observeSession
  let released = 0
  query.observeSession = async id => ({ ...await observe(id), [Symbol.dispose]() { released++ } })
  assert.deepEqual(await f.service.status('main'), { running: false, reply: '已读取仓库状态', error: '' })
  assert.equal(released, 1)
})

test('改名后沿用旧侧会话及已同步位置，新背景使用新标识', async () => {
  const legacy = { main: { sessionId: 'existing-child', baseline: 0 } }
  const f = fixture({}, legacy)
  const child = f.agent('existing-child', [{ seq: 1, type: 'user/message', data: {
    source: { kind: 'easygit-main-context', parent: 'main', through: 1 },
    content: [{ type: 'text', text: '已同步背景' }],
  } }])
  f.parent.session.snapshotEvents().push({ seq: 1, type: 'user/message', data: { content: [{ type: 'text', text: '已同步背景' }] } })
  assert.equal((await f.service.open('main')).sessionId, child.id)
  assert.equal(child.inbox.nextStep.length, 0)
  assert.deepEqual(f.saved, legacy)
  assert.equal(f.guards[0]({ agent: child, name: 'read' }), undefined)
  assert.match(f.guards[0]({ agent: child, name: 'shell' }), /点击执行/)
  f.parent.session.snapshotEvents().push({ seq: 2, type: 'user/message', data: { content: [{ type: 'text', text: '新背景' }] } })
  await f.service.open('main')
  assert.equal(child.inbox.nextStep.length, 1)
  assert.equal(child.inbox.nextStep[0].source.kind, 'lazygit-main-context')
  assert.equal(child.inbox.nextStep[0].source.through, 2)
})

test('增量上下文不唤醒；不重复同步；取消后补齐；不复制模型设置或执行主会话命令', async () => {
  const f = fixture(), opened = await f.service.open('main'), child = f.agents.get(opened.sessionId)
  f.parent.session.snapshotEvents().push(
    { seq: 1, type: 'model/selection', data: { model: 'changed' } },
    { seq: 2, type: 'tool/call', data: { name: 'shell', arguments: 'git reset --hard' } },
    { seq: 3, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '最新上下文' }] } } },
  )
  await f.service.open('main')
  assert.equal(child.inbox.nextStep.length, 1)
  assert.equal(child.inbox.nextTurn.length, 0)
  assert.match(child.inbox.nextStep[0].content[0].text, /最新上下文/)
  assert.doesNotMatch(child.inbox.nextStep[0].content[0].text, /model\/selection/)
  await f.service.open('main')
  assert.equal(child.inbox.nextStep.length, 1)
  child.inbox.nextStep = [] // native cancel may discard pending context
  const decision = await f.listeners['agent/pre-step']({ agent: child, signal: new AbortController().signal }, async () => ({ kind: 'accept', messages: [] }))
  assert.equal(decision.messages.length, 1)
  child.session.snapshotEvents().push({ seq: 4, type: 'user/message', data: decision.messages[0] })
  await f.service.open('main')
  assert.equal(child.inbox.nextStep.length, 0)
  assert.equal(f.parent.session.snapshotEvents().length, 4)
})

test('侧边会话写工具被拦截，主会话不受影响；执行反馈只发往当前目录的侧边会话', async t => {
  const f = fixture(), opened = await f.service.open('main'), child = f.agents.get(opened.sessionId)
  for (const name of ['shell', 'write', 'subagent', 'run_code', 'cua_run_code', 'unknown']) assert.match(f.guards[0]({ agent: child, name }), /点击执行/)
  for (const name of ['read', 'git_propose', 'git_repo_state']) assert.equal(f.guards[0]({ agent: child, name }), undefined)
  assert.equal(f.guards[0]({ agent: f.parent, name: 'shell' }), undefined)
  await f.service.feedback('main', 'proposal-1', { ok: true, command: 'git status' })
  assert.equal(child.inbox.nextTurn.length, 1)
  let current = true
  t.mock.method(f.controller, 'resolveAgent', async () => { current = false; return { agent: child } })
  await f.service.feedback('main', 'proposal-2', { ok: false }, async () => current)
  assert.equal(child.inbox.nextTurn.length, 1, '恢复助手期间切换目录后不能发送旧的执行结果')
  assert.equal(f.parent.inbox.nextTurn.length, 0)
})

test('Windows 信号管道故障只注入反馈，手动分析才唤醒助手且不要求登记修复命令', async () => {
  const f = fixture()
  const failure = { code: 'WINDOWS_SIGNAL_PIPE', command: 'git push', message: '推送失败' }
  const proposal = { sessionId: 'main', proposalId: 'pipe', failure }
  const persist = async () => {}
  await f.service.requestAnalysis(proposal, persist)
  assert.deepEqual(f.saved, {}, '自动分析不应创建侧聊')
  assert.equal(proposal.analysisRequestedAt, undefined)

  const { sessionId } = await f.service.open('main')
  const child = f.agents.get(sessionId)
  await f.service.feedback('main', proposal.proposalId, { ok: false, failure })
  assert.equal(child.inbox.nextStep.length, 1)
  assert.equal(child.inbox.nextStep[0].source.proposalId, proposal.proposalId)
  assert.match(child.inbox.nextStep[0].content[0].text, /WINDOWS_SIGNAL_PIPE/)
  assert.equal(child.inbox.nextTurn.length, 0)

  proposal.analysisCancelledAt = 123
  child.status = 'running'
  assert.equal(await f.service.requestAnalysis(proposal, persist, true), false)
  child.status = 'idle'
  child.inbox.nextTurn.push({ role: 'user' })
  assert.equal(await f.service.requestAnalysis(proposal, persist, true), false)
  assert.equal(proposal.analysisCancelledAt, 123)
  assert.equal(proposal.analysisRequestedAt, undefined)
  assert.deepEqual(child.inbox.nextTurn, [{ role: 'user' }])
  delete child.inbox.nextTurn
  assert.equal((await f.service.status('main')).running, false)
  child.followup = message => { (child.inbox.nextTurn ??= []).push(message) }
  await f.service.requestAnalysis(proposal, persist, true)
  assert.equal(proposal.analysisCancelledAt, undefined)
  assert.ok(proposal.analysisRequestedAt)
  assert.equal(child.inbox.nextTurn.length, 1)
  const prompt = child.inbox.nextTurn[0].content[0].text
  assert.match(prompt, /不要建议切换分支、重试同步/)
  assert.doesNotMatch(prompt, /调用 git_propose/)
  await f.service.feedback('main', 'other', { ok: false, failure: { code: 'GIT_FAILED' } })
  assert.equal(child.inbox.nextTurn[1].source.proposalId, 'other')
})

test('真实仓库快照识别同状态内容变化、未跟踪文件变化及分支变化', async () => {
  const dir = createRepo()
  try {
    const repository = new helpers.GitRepositoryService(makeShell(dir))
    fs.writeFileSync(dir + '/a.txt', 'first\n')
    const first = await repository.proposalSnapshot(dir)
    fs.writeFileSync(dir + '/a.txt', 'other\n')
    const other = await repository.proposalSnapshot(dir)
    assert.notEqual(first, other)
    fs.writeFileSync(dir + '/new.txt', 'aaa')
    const untracked = await repository.proposalSnapshot(dir)
    fs.writeFileSync(dir + '/new.txt', 'bbb')
    assert.notEqual(untracked, await repository.proposalSnapshot(dir))
    const before = await repository.proposalSnapshot(dir)
    await repository.run(dir, 'git branch extra')
    assert.notEqual(before, await repository.proposalSnapshot(dir))
  } finally { cleanup(dir) }
})

test('建议与工作台共享仓库锁，不同实例对同仓库写入串行', async () => {
  const dir = createRepo()
  try {
    const first = new helpers.GitRepositoryService(makeShell(dir)), second = new helpers.GitRepositoryService(makeShell(dir))
    let release, entered
    const started = new Promise(resolve => { entered = resolve })
    const pending = new Promise(resolve => { release = resolve })
    const held = first.serializeProposal(dir, async () => { entered(); await pending })
    await started
    let finished = false
    const mutation = second.stageAll({ sessionId: 's', workdir: dir, operationId: 'stage' }).then(result => { finished = true; assert.equal(result.ok, true) })
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(finished, false)
    release()
    await Promise.all([held, mutation])
  } finally { cleanup(dir) }
})

test('侧边提议归属主会话；过期拒绝、成功与重复执行反馈隔离', async () => {
  const dir = createRepo(), f = fixture(), registered = new Map()
  try {
    for (const a of f.agents.values()) a.session.header.cwd = dir
    const baseGet = f.ctx.get
    const realShell = makeShell(dir)
    const policy = { mode: 'workspace-write', workspaceRoot: dir, sessionId: 'main' }
    const requests = []
    const services = {
      shell: { ...realShell, resolve(request) {
        requests.push(request)
        assert.deepEqual(request.sandboxPolicy, policy, '每次 Git 读取和写入均应继承主会话策略')
        return { ...realShell.resolve(request), sandboxPolicy: request.sandboxPolicy }
      } },
      sandboxPolicy: { resolve: ({ session }) => ({ ...policy, sessionId: session.header.id }) },
      tools: { ...baseGet('tools'), register: tool => registered.set(tool.name, tool) },
      connection: { requestRejection: () => undefined },
      webServer: { register: route => { services.route = route } },
    }
    f.ctx.get = key => services[key] ?? baseGet(key)
    require('../lib').apply(f.ctx)
    const { EventEmitter } = require('node:events')
    const http = body => new Promise(resolve => {
      const req = new EventEmitter(); req.method = 'POST'; req.headers = { 'content-type': 'application/json' }
      services.route.handler(req, { writeHead() {}, end: text => resolve(JSON.parse(text)) })
      queueMicrotask(() => { req.emit('data', Buffer.from(JSON.stringify({ sessionId: 'main', ...body }))); req.emit('end') })
    })
    const opened = await http({ action: 'side-chat' }); assert.equal(opened.ok, true)
    const child = f.agents.get(opened.sessionId); child.session.header.cwd = dir
    const state = await registered.get('git_repo_state').execute({}, { agent: child })
    assert.equal(state.isRepo, true)
    assert.equal(state.topLevel, dir)
    fs.writeFileSync(dir + '/a.txt', 'read-only diff\n')
    const diffTool = registered.get('git_diff')
    assert.equal(f.guards.at(-1)({ name: 'git_diff', agent: child }), undefined)
    assert.match((await diffTool.execute({}, { agent: child })).diff, /\+read-only diff/)
    assert.equal((await diffTool.execute({}, { agent: { id: 'missing' } })).ok, false)
    assert.ok(requests.filter(request => request.command.includes('diff')).every(request => request.workdir === dir))
    const propose = command => registered.get('git_propose').execute({ command, intent: 'test' }, { agent: child })
    const old = await propose('git branch stale'); assert.equal(old.ok, true)
    assert.equal(helpers.findProposal('main', old.proposalId).chatSessionId, child.id)
    assert.equal(helpers.findProposal(child.id, old.proposalId), undefined)
    fs.writeFileSync(dir + '/a.txt', 'external change\n')
    assert.match((await http({ action: 'execute', proposalId: old.proposalId })).error, /仓库已变化/)
    assert.equal(child.inbox.nextTurn.length, 1)
    await http({ action: 'execute', proposalId: old.proposalId })
    assert.equal(child.inbox.nextTurn.length, 1, '重复请求不应再次唤醒模型')
    const fresh = await propose('git branch fresh'); assert.equal(fresh.ok, true)
    assert.equal((await http({ action: 'execute', proposalId: fresh.proposalId })).ok, true)
    assert.equal(child.inbox.nextTurn.length, 2)
    const failed = await propose('git switch -c main')
    const failure = await http({ action: 'execute', proposalId: failed.proposalId })
    assert.equal(failure.ok, false)
    const recovery = helpers.findProposal('main', failure.recovery.proposalId)
    assert.equal(recovery.chatSessionId, child.id)
    assert.match(recovery.repositorySnapshot, /^[a-f0-9]{64}$/)
    assert.equal(f.parent.inbox.nextTurn.length, 0)
    const manual = await propose('git switch -c manual-policy')
    assert.equal((await http({ action: 'mark-copied', proposalId: manual.proposalId })).ok, true)
    assert.equal((await http({ action: 'verify', proposalId: manual.proposalId })).verified, false)
    await realShell.run(realShell.resolve({ command: 'git switch -c manual-policy', workdir: dir }))
    assert.equal((await http({ action: 'verify', proposalId: manual.proposalId })).verified, true)
    assert.ok(requests.length > 10)
    const { execFileSync } = require('node:child_process')
    const branches = execFileSync('git', ['branch', '--list'], { cwd: dir, encoding: 'utf8' })
    assert.match(branches, /fresh/); assert.doesNotMatch(branches, /stale/)
    const requestCount = requests.length
    f.agents.delete('main')
    const stateWithoutParent = await registered.get('git_repo_state').execute({ workdir: dir }, { agent: child })
    const proposalWithoutParent = await propose('git branch orphan')
    for (const result of [stateWithoutParent, proposalWithoutParent]) {
      assert.equal(result.ok, false)
      assert.match(result.error, /主会话的仓库不可用/)
    }
    assert.equal(requests.length, requestCount, '主会话不可用时不能在助手目录或显式传入的目录执行命令')
  } finally { cleanup(dir) }
})

test('切换目录后不显示、发送或继承旧失败，切回后可重试，显式命令目录仍有效', async t => {
  const original = createRepo(), other = createRepo(), f = fixture()
  t.after(() => { cleanup(original); cleanup(other) })
  let directory = original, handler, propose
  f.parent.session.header.cwd = original
  const services = {
    shell: makeShell(original), workingDirectory: { get: () => directory },
    tools: { ...f.ctx.get('tools'), register(tool) { if (tool.name === 'git_propose') propose = tool.execute } },
    connection: { requestRejection: () => undefined }, webServer: { register(route) { handler = route.handler } },
  }
  require('../lib').apply({ ...f.ctx, get: key => services[key] ?? f.ctx.get(key) })
  const post = async (action, args) => {
    const req = require('node:stream').Readable.from([JSON.stringify({ sessionId: 'main', action, ...args })])
    let result
    await handler(Object.assign(req, { method: 'POST', headers: { 'content-type': 'application/json' } }),
      { writeHead(status) { assert.equal(status, 200) }, end(text) { result = JSON.parse(text) } })
    return result
  }
  const { analysis } = await post('switch-branch', { name: 'missing', operationId: 'missing-branch' })
  const proposal = helpers.findProposal('main', analysis.proposalId)
  assert.equal(proposal.sessionWorkdir, undefined)
  directory = other
  assert.equal((await post('state')).proposal, null)
  const analyze = retry => post('request-analysis', { ...analysis, retry })
  for (const retry of [false, true]) assert.match((await analyze(retry)).error, /工作目录已变化/)
  assert.equal(f.saved.main, undefined)

  directory = original
  await post('cancel-analysis', analysis)
  const cancelled = proposal.analysisCancelledAt
  assert.ok(cancelled)
  const flush = helpers.ProposalService.prototype.flush
  t.mock.method(helpers.ProposalService.prototype, 'flush', async function (id) {
    await flush.call(this, id)
    directory = other
  }, { times: 1 })
  assert.match((await analyze(true)).error, /工作目录已变化/)
  const child = f.agents.get(f.saved.main.sessionId)
  assert.equal(child.inbox.nextTurn.length, 0)
  assert.equal(proposal.analysisRequestedAt, undefined)
  assert.equal(proposal.analysisCancelledAt, cancelled)
  directory = original
  assert.equal((await analyze(true)).ok, true)
  assert.equal(child.inbox.nextTurn.length, 1)

  directory = other
  const next = await propose({ command: 'git switch missing', workdir: original }, { agent: f.parent })
  assert.equal(helpers.findProposal('main', next.proposalId).failure, undefined)
  const failed = await post('execute', { proposalId: next.proposalId })
  assert.equal((await post('state')).proposal.proposalId, next.proposalId)
  assert.equal((await post('request-analysis', failed.analysis)).ok, true)
  assert.equal(child.inbox.nextTurn.length, 2)
})

test('自动分析并发去重、明确追问、取消启动竞态及失败重试', async () => {
  const f = fixture(), proposal = { sessionId: 'main', proposalId: 'failure', failure: { command: 'git switch missing', message: 'invalid reference' } }
  let saved = 0
  const persist = async () => { saved++ }
  await Promise.all([f.service.requestAnalysis(proposal, persist), f.service.requestAnalysis(proposal, persist)])
  const child = f.agents.get(f.saved.main.sessionId)
  assert.equal(child.inbox.nextTurn.length, 1)
  assert.ok(proposal.analysisRequestedAt)
  assert.match(child.inbox.nextTurn[0].content[0].text, /不要猜测/)
  assert.doesNotMatch(child.inbox.nextTurn[0].content[0].text, /用户已.*确认/)
  assert.equal((await f.service.status('main')).running, true)
  await f.service.cancel('main')
  assert.equal(child.inbox.nextTurn.length, 0)
  assert.equal((await f.service.status('main')).running, false)
  child.session.snapshotEvents().push({ seq: 10, time: Date.now(), type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '想新建分支，还是切换远程分支？' }] } } })
  assert.match((await f.service.status('main', proposal.analysisRequestedAt)).reply, /想新建/)
  assert.equal((await f.service.status('another-main')).reply, '')
  child.session.snapshotEvents().push({ seq: 11, time: Date.now(), type: 'turn/end', data: { reason: { kind: 'error', error: { message: 'provider unavailable' } } } })
  assert.equal((await f.service.status('main')).error, 'provider unavailable')
  const cancelled = { ...proposal, proposalId: 'cancelled', analysisRequestedAt: undefined }
  const starting = f.service.requestAnalysis(cancelled, persist)
  cancelled.analysisCancelledAt = Date.now()
  await starting
  assert.equal(child.inbox.nextTurn.length, 0)
  const retry = { ...proposal, analysisRequestedAt: 123, analysisCancelledAt: 1 }
  let writes = 0
  await f.service.requestAnalysis(retry, async () => { if (++writes === 1) retry.analysisCancelledAt = 2 }, true)
  assert.equal(retry.analysisCancelledAt, 2)
  assert.equal(retry.analysisRequestedAt, 123)
  assert.equal(child.inbox.nextTurn.length, 0)
  const next = { ...proposal, analysisRequestedAt: undefined }
  const followup = child.followup
  child.followup = () => { throw new Error('admission failed') }
  await assert.rejects(f.service.requestAnalysis(next, persist), /admission failed/)
  assert.equal(next.analysisRequestedAt, undefined)
  child.followup = followup
  await f.service.requestAnalysis(next, persist, true)
  assert.equal(child.inbox.nextTurn.length, 1)
  assert.equal(f.parent.inbox.nextTurn.length, 0)
})
