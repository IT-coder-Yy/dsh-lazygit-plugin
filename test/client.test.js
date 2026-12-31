'use strict'

const { test } = require('node:test')
const assert = require('node:assert')
const { workbenchFont } = require('./helpers')

function loadClientPlugin(reactOverrides = {}, browser = {}) {
  let clientPlugin
  const react = { createElement: (...args) => ({ args }), useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(), ...reactOverrides }
  const previousWindow = global.window
  global.window = {
    __ModuleLoader__: {
      load(definition) {
        assert.strictEqual(definition.id, 'dsh-lazygit-plugin')
        clientPlugin = definition.factory((name) => {
          assert.strictEqual(name, 'react')
          return react
        })
      },
    },
  }
  Object.defineProperties(global.window, Object.getOwnPropertyDescriptors(browser))
  try {
    delete require.cache[require.resolve('../lib/client')]
    require('../lib/client')
  } finally {
    if (previousWindow === undefined) delete global.window
    else global.window = previousWindow
  }
  return clientPlugin
}

test('工作台与 Git 助手请求保留部署路径前缀和取消信号', async () => {
  const { rpc, openSideChat } = loadClientPlugin().__testing
  const previous = global.fetch
  try {
    for (const base of ['https://example.test/', 'https://example.test/harness/']) {
      const requests = []
      global.fetch = async (url, init) => {
        requests.push({ url: new URL(url, base), ...init })
        return { json: async () => ({ ok: true, sessionId: 'child' }) }
      }
      const signal = new AbortController().signal
      await rpc({ action: 'state', sessionId: 'main' }, signal)
      assert.strictEqual(await openSideChat('main'), 'child')
      assert.strictEqual(requests[0].signal, signal)
      assert.deepStrictEqual(requests.map(request => request.url.href), [base + 'lazygit', base + 'lazygit'])
      assert.deepStrictEqual(requests.map(request => JSON.parse(request.body).action), ['state', 'side-chat'])
      assert.ok(requests.every(request => request.method === 'POST' && request.headers['Content-Type'] === 'application/json'))
    }
  } finally { global.fetch = previous }
})

test('新旧 DSH 登录失效和访问被拒显示相同的双语提示，保留其他 JSON 错误', async (t) => {
  const { rpc, messageText, setLanguage } = loadClientPlugin().__testing
  const request = { action: 'state', sessionId: 'main' }
  const legacy = { ok: false, error: 'forbidden' }
  const expired = { ok: false, error: 'unauthorized' }
  const responses = [401, 403, 503].map(status => new Response('private server details', { status }))
  responses.push(Response.json(legacy, { status: 403 }), Response.json(expired, { status: 401 }),
    Response.json(expired), Response.json(legacy, { status: 401 }), Response.json(legacy),
    Response.json({ ok: false, error: 'cross-site request denied' }, { status: 403 }))
  t.mock.method(global, 'fetch', async () => responses.shift())
  await assert.rejects(rpc(request), /请重新登录 DSH 后重试/)
  await assert.rejects(rpc(request), /DSH 拒绝了 Git 工作台的访问请求/)
  setLanguage('en')
  await assert.rejects(rpc(request), error => messageText(error.message) === 'Git workbench request failed (HTTP 503)')
  await assert.rejects(rpc(request), error => error.message === 'DSH 拒绝了 Git 工作台的访问请求'
    && messageText(error.message) === 'DSH denied access to the Git workbench'
    && messageText('读取分析状态失败：' + error.message) === 'Failed to read analysis status: DSH denied access to the Git workbench')
  await assert.rejects(rpc(request), error => error.message === '请重新登录 DSH 后重试'
    && messageText(error.message) === 'Sign in to DSH again and retry'
    && messageText('读取分析状态失败：' + error.message) === 'Failed to read analysis status: Sign in to DSH again and retry')
  assert.deepStrictEqual(await rpc(request), expired)
  assert.deepStrictEqual(await rpc(request), legacy)
  assert.deepStrictEqual(await rpc(request), legacy)
  assert.deepStrictEqual(await rpc(request), { ok: false, error: 'cross-site request denied' })
})

test('响应解析失败不带出正文，主动取消保持原样', async (t) => {
  const { rpc, messageText, setLanguage } = loadClientPlugin().__testing
  const request = { action: 'state', sessionId: 'main' }
  const abort = new DOMException('已取消', 'AbortError')
  const responses = [new Response('<PRIVATE>'), new Response('PRIVATE', { status: 503, headers: { 'Content-Type': 'application/json' } }),
    { json: async () => { throw abort } }]
  t.mock.method(global, 'fetch', async () => responses.shift())
  setLanguage('en')
  await assert.rejects(rpc(request), error => messageText(error.message) === 'Invalid Git workbench response')
  await assert.rejects(rpc(request), error => messageText(error.message) === 'Git workbench request failed (HTTP 503)')
  await assert.rejects(rpc(request), error => error === abort)
})

function mountClient(extraServices = {}, react = {}) {
  const clientPlugin = loadClientPlugin(react)
  const registrations = []
  const types = []
  const releases = []
  const opened = []
  let released = false
  const services = {
    slots: {
      inject: (_name, callback) => callback(),
      register(definition, renderer) { registrations.push({ definition, renderer }); return () => {} },
    },
    sidebarRightTabs: { register(definition) { types.push(definition); return () => { released = true } } },
    sidebarRight: { openTabIn: (...args) => opened.push(args) },
    sessions: {},
    ...extraServices,
  }
  clientPlugin.apply({ get: (key) => services[key], effect: (callback) => { releases.push(callback()) } })
  return {
    clientPlugin, registrations, types, opened,
    body: registrations.find(({ definition }) => definition.name === 'sidebar.right.pane.tab'),
    toolbar: registrations.find(({ definition }) => definition.name === 'conversation.input.left'),
    release() {
      for (const release of releases) if (typeof release === 'function') release()
      assert.strictEqual(released, true)
    },
  }
}

test('Client 注册原生右栏标签、工具栏入口并将分析隔离到侧会话', () => {
  const { clientPlugin, registrations, types, opened, body, toolbar, release } = mountClient()
  assert.deepStrictEqual(clientPlugin.inject, ['slots', 'sidebarRight', 'sidebarRightTabs', 'sessions', 'conversation'])
  let closed = 0
  assert.strictEqual(types[0].id, 'dsh-lazygit-plugin')
  assert.strictEqual(types[0].kind, 'lazygit')
  assert.strictEqual(types[0].title(), 'Git 工作台')
  const title = registrations.find(({ definition }) => definition.name === 'sidebar.right.pane.tab.title').renderer()
  assert.strictEqual(title.args[1].className, 'gg-workbench-tab-title')
  assert.strictEqual(title.args[2], types[0].title())
  assert.strictEqual(body.definition.key, types[0].id)
  assert.ok(!registrations.some(({ definition }) => definition.name === 'details'))
  const action = toolbar.renderer({ sessionId: 'session-a' })
  action.args[1].openWorkbench('session-a')
  action.args[1].openWorkbench('session-b')
  assert.deepStrictEqual(opened, [['session-a', 'lazygit'], ['session-b', 'lazygit']])
  assert.throws(() => action.args[1].openWorkbench(''), /当前会话不可用/)
  const tab = { visible: true, actions: { close: () => { closed += 1 } } }
  const panel = body.renderer({ sessionId: 'session-b', useTabInfo: () => ({ tab }) })
  assert.strictEqual(panel.args[1].sessionId, 'session-b')
  panel.args[1].close()
  assert.strictEqual(closed, 1)
  assert.deepStrictEqual(body.definition.children, { 'lazygit.chat': { kind: 'single', scope: 'session' } })
  assert.ok(registrations.some(({ definition }) => definition.name === 'lazygit.chat'))
  const chat = registrations.find(({ definition }) => definition.name === 'lazygit.chat').renderer
  const renderChat = openState => chat({ useSession: select => select({ openState }), renderFactorySlot: (...args) => args })
  const before = renderChat('loading'), after = renderChat('ready')
  assert.strictEqual(before[2].slots.views, after[2].slots.views, '刷新时必须保留原生聊天组件身份，防止通知、思考及工具详情自动收起')
  assert.deepStrictEqual(after[2].slots.views({ renderSlot: (...args) => args }), ['conversation.session', { view: 'chat' }])
  assert.strictEqual(panel.args[1].renderChat(false).args[1].collapsed, true)
  assert.strictEqual(panel.args[1].renderChat(true).args[1].collapsed, false)
  tab.visible = false
  assert.strictEqual(body.renderer({ sessionId: 'session-b', useTabInfo: () => ({ tab }) }), null)
  release()
})

test('新旧定时器只选一个，均缺失时仍能轮询和取消', t => {
  const calls = []
  const timer = name => ({
    name,
    interval(_callback, delay) { calls.push([this.name, 'interval', delay]); return () => calls.push('stop') },
    timeout(_callback, delay) { calls.push([this.name, 'timeout', delay]); return () => calls.push('cancel') },
  })
  const previous = global.window
  t.after(() => { if (previous === undefined) delete global.window; else global.window = previous })
  global.window = {
    setInterval(_callback, delay) { calls.push(['browser', 'interval', delay]); return 1 },
    clearInterval(id) { assert.equal(id, 1); calls.push('stop') },
    setTimeout(_callback, delay) { calls.push(['browser', 'timeout', delay]); return 2 },
    clearTimeout(id) { assert.equal(id, 2); calls.push('cancel') },
  }
  const modern = { 'std:timer': timer('modern') }, legacy = { timer: timer('legacy') }
  for (const [services, source] of [[legacy, 'legacy'], [modern, 'modern'], [{ ...legacy, ...modern }, 'modern'], [{}, 'browser']]) {
    const { toolbar, body, release } = mountClient(services)
    const button = toolbar.renderer({ sessionId: 'main' }).args[1]
    const panel = body.renderer({ sessionId: 'main', useTabInfo: () => ({ tab: { visible: true } }) }).args[1]
    assert.equal(button.intervalFn, panel.intervalFn)
    const stop = button.intervalFn(() => {}, 1500)
    const cancel = panel.timeoutFn(() => {}, 4000)
    stop()
    cancel()
    assert.deepStrictEqual(calls.splice(0), [[source, 'interval', 1500], [source, 'timeout', 4000], 'stop', 'cancel'])
    release()
  }
})

test('侧聊订阅 conversation 子要素，并在退出时释放子会话', async t => {
  const retained = [], cleanups = []
  let releases = 0
  const sessions = {
    retain(id, options) {
      retained.push([id, options])
      return { ready: Promise.resolve(), release: () => { releases++ } }
    },
  }
  t.mock.method(global, 'fetch', async () => Response.json({ ok: true, sessionId: 'child' }))
  const { toolbar, body, release } = mountClient({ sessions }, {
    useState: initial => [initial, () => {}],
    useEffect: effect => cleanups.push(effect()),
  })
  const panel = body.renderer({ sessionId: 'main', useTabInfo: () => ({ tab: { visible: true } }) }).args[1]
  const [SideChat, props] = panel.renderChat(true).args
  SideChat(props)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepStrictEqual(retained, [['child', { source: 'lazygit', facets: { conversation: true } }]])
  assert.strictEqual(toolbar.renderer({ sessionId: 'child' }), null)
  for (const cleanup of cleanups) cleanup?.()
  assert.equal(releases, 1)
  release()
})

test('变更文件按目录树归类，并保留根目录文件', () => {
  const clientPlugin = loadClientPlugin()
  const tree = clientPlugin.__testing.buildFileTree([
    { path: 'src/client/index.ts' },
    { path: 'src/host/index.ts' },
    { path: 'README.md' },
  ])

  assert.deepStrictEqual(tree.files.map((file) => file.path), ['README.md'])
  assert.deepStrictEqual(tree.folders.map((folder) => folder.name), ['src'])
  assert.deepStrictEqual(tree.folders[0].folders.map((folder) => folder.name), ['client', 'host'])
  assert.strictEqual(tree.folders[0].folders[0].files[0].path, 'src/client/index.ts')
})

test('未跟踪目录路径本身也会渲染为可展开文件夹', () => {
  const clientPlugin = loadClientPlugin()
  const tree = clientPlugin.__testing.buildFileTree([{ path: '__pycache__/' }])

  assert.deepStrictEqual(tree.files, [])
  assert.deepStrictEqual(tree.folders.map((folder) => folder.name), ['__pycache__'])
  assert.deepStrictEqual(tree.folders[0].files, [])
})

test('文件审阅行保留双行号、修改内容和被省略的上下文', () => {
  const clientPlugin = loadClientPlugin()
  const rows = clientPlugin.__testing.parseReviewRows([
    'diff --git a/demo.txt b/demo.txt',
    '@@ -2,3 +2,4 @@',
    ' keep',
    '-old value',
    '+new value',
    '+inserted value',
    ' tail',
    '@@ -10,2 +11,2 @@',
    ' later',
    '-before',
    '+after',
  ].join('\n'))

  assert.deepStrictEqual(rows[0], { kind: 'skipped', oldNumber: null, newNumber: null, text: '1 行未修改内容（由 Git 省略）' })
  assert.deepStrictEqual(rows.slice(1, 6), [
    { kind: 'context', oldNumber: 2, newNumber: 2, text: 'keep' },
    { kind: 'deleted', oldNumber: 3, newNumber: null, text: 'old value' },
    { kind: 'added', oldNumber: null, newNumber: 3, text: 'new value' },
    { kind: 'added', oldNumber: null, newNumber: 4, text: 'inserted value' },
    { kind: 'context', oldNumber: 4, newNumber: 5, text: 'tail' },
  ])
  assert.deepStrictEqual(rows[6], { kind: 'skipped', oldNumber: null, newNumber: null, text: '5 行未修改内容（由 Git 省略）' })
  assert.ok(rows.some((row) => row.kind === 'deleted' && row.text === 'before'))
  assert.ok(rows.some((row) => row.kind === 'added' && row.text === 'after'))
})

test('文件审阅在纯删除块之后正确计算省略的未修改行', () => {
  const clientPlugin = loadClientPlugin()
  const rows = clientPlugin.__testing.parseReviewRows([
    '@@ -10 +10,0 @@',
    '-removed',
    '@@ -20 +19 @@',
    '-before',
    '+after',
  ].join('\n'))

  assert.deepStrictEqual(rows[2], { kind: 'skipped', oldNumber: null, newNumber: null, text: '9 行未修改内容（由 Git 省略）' })
})

test('多文件审阅区分文件边界，不把文件头当代码，并独立计算省略行', () => {
  const rows = loadClientPlugin().__testing.parseReviewRows([
    'diff --git a/old.txt b/old.txt', '--- a/old.txt', '+++ b/old.txt',
    '@@ -1 +1 @@', '--- source-code', '+++ source-code',
    'diff --git a/new.txt b/new.txt', 'new file mode 100644', '--- /dev/null', '+++ b/new.txt',
    '@@ -0,0 +1 @@', '+new file',
    'diff --git a/last.txt b/last.txt', '--- a/last.txt', '+++ b/last.txt',
    '@@ -10 +10 @@', '-before', '+after',
  ].join('\n'))
  assert.deepEqual(rows.filter(row => row.kind === 'annotation').map(row => row.text), [
    'a/old.txt b/old.txt', 'a/new.txt b/new.txt', 'a/last.txt b/last.txt',
  ])
  assert.deepEqual(rows.filter(row => row.kind === 'added' || row.kind === 'deleted'), [
    { kind: 'deleted', oldNumber: 1, newNumber: null, text: '-- source-code' },
    { kind: 'added', oldNumber: null, newNumber: 1, text: '++ source-code' },
    { kind: 'added', oldNumber: null, newNumber: 1, text: 'new file' },
    { kind: 'deleted', oldNumber: 10, newNumber: null, text: 'before' },
    { kind: 'added', oldNumber: null, newNumber: 10, text: 'after' },
  ])
  assert.deepEqual(rows.filter(row => row.kind === 'skipped').map(row => row.text), ['9 行未修改内容（由 Git 省略）'])
})

test('Diff 的每个审阅块与原始视图保留完整内容宽度', () => {
  const clientPlugin = loadClientPlugin()
  const raw = clientPlugin.__testing.renderRawDiffSurface([
    '@@ -1,2 +1,2 @@',
    '-short',
    '+a very long replacement line that determines the horizontal scroll width',
  ].join('\n'))
  const review = clientPlugin.__testing.renderReviewSurface([
    '@@ -1,2 +1,2 @@',
    '-short',
    '+a very long replacement line that determines the horizontal scroll width',
  ].join('\n'))

  assert.strictEqual(raw.args[0], 'code')
  assert.strictEqual(raw.args[1].className, 'gg-diff-content')
  assert.strictEqual(review.args[0], 'div')
  assert.strictEqual(review.args[1].className, 'gg-review-blocks')
  const hunk = review.args[2][0]
  assert.strictEqual(hunk.args[1].className, 'gg-review-hunk')
  assert.strictEqual(hunk.args[2].args[1].className, 'gg-review-content')

  const styleTag = workbenchStyles(clientPlugin)
  assert.match(styleTag.textContent, /\.gg-review-content, \.gg-diff-content \{[^}]*width: max-content;[^}]*min-width: 100%; \}/)
  assert.match(styleTag.textContent, /\.gg-review-hunk \{[^}]*max-width: 100%;[^}]*overflow-x: auto;/)
  assert.match(styleTag.textContent, /\.gg-review-line \{[^}]*width: 100%;/)
  assert.match(styleTag.textContent, /\.gg-diff-code span \{[^}]*width: 100%;/)
})

test('审阅按真实差异块独立滚动，块间提示与文件名不进入代码滚动区', () => {
  const surface = loadClientPlugin().__testing.renderReviewSurface([
    'diff --git a/one.txt b/one.txt',
    '@@ -1 +1 @@', '-old', '+first replacement',
    '\\ No newline at end of file',
    '@@ -2 +2 @@', '-next', '+second replacement',
    '@@ -10 +10 @@', '-later', '+third replacement',
    'diff --git a/two.txt b/two.txt',
    '@@ -0,0 +1 @@', '+new file',
  ].join('\n'))
  const blocks = surface.args[2]
  assert.deepEqual(blocks.map(block => block.args[1].className), [
    'gg-review-annotation', 'gg-review-hunk', 'gg-review-hunk',
    'gg-review-skip', 'gg-review-hunk', 'gg-review-annotation', 'gg-review-hunk',
  ])
  const hunks = blocks.filter(block => block.args[1].className === 'gg-review-hunk')
  const rows = hunks.map(hunk => hunk.args[2].args[2])
  assert.deepEqual(rows.map(lines => lines.filter(line => line.args[1].className === 'gg-review-line added')
    .map(line => [line.args[3].args[2], line.args[4].args[2]])), [
    [['1', 'first replacement']], [['2', 'second replacement']],
    [['10', 'third replacement']], [['1', 'new file']],
  ])
  assert.equal(rows[0][2].args[1].className, 'gg-review-annotation')
  assert.equal(rows[0][2].args[2], 'No newline at end of file')
  assert.equal(blocks[3].args[2], '⌄ 7 行未修改内容（由 Git 省略）')
})

function workbenchStyles(clientPlugin = loadClientPlugin()) {
  const styleTag = { textContent: '', remove() {} }
  global.document = {
    getElementById: () => null,
    createElement: () => styleTag,
    head: { appendChild() {} },
  }
  try {
    clientPlugin.__testing.injectStyles()
  } finally {
    delete global.document
  }
  return styleTag
}

test('工作台、入口和原生标签使用离线悠哉字体，代码、命令和冲突编辑器保留等宽字体', () => {
  const css = workbenchStyles().textContent
  const face = css.match(/@font-face\s*\{[^}]+\}/)?.[0]
  assert.ok(face?.includes(`url("${workbenchFont().url}") format("truetype")`))
  assert.match(face, /font-display: swap/)
  assert.doesNotMatch(face, /https?:|data:/)
  assert.match(css, /\.gg-diff-placeholder \{[^}]*font-family: var\(--gg-font-family\);[^}]*color: var\(--gg-text-secondary\)/)
  assert.match(css, /\.gg-workbench, \.gg-dock, \.gg-workbench-action\.gg-btn, \.gg-workbench-tab-title \{[^}]*"LazyGit Yozai", var\(--dsw-font-family,[^}]*font-family: var\(--gg-font-family\)/)
  assert.match(css, /\.gg-workbench code, \.gg-workbench pre,[^{}]*\.gg-command-code, \.gg-review, \.gg-diff-code, \.gg-stepcode \{[^}]*font-family: ui-monospace/)
  assert.match(css, /\.gg-workbench-error > code, \.gg-stash-message > code \{[^}]*display: block/, '诊断中的制表符应按等宽字体对齐')
  assert.match(css, /\.gg-conflict-code, \.gg-conflict-editor, \.gg-conflict-gutter \{[^}]*font: [^;]*monospace/)
})

test('Git 工作台保留官方黑白背景和按钮，内容状态保留语义色，按压不移动文字', () => {
  const styleTag = workbenchStyles()
  assert.match(styleTag.textContent, /\.gg-workbench, \.gg-dock, \.gg-workbench-action \{[^}]*--gg-accent: var\(--dsw-alias-brand-primary/)
  assert.match(styleTag.textContent, /--gg-bg: var\(--dsw-alias-bg-base/)
  assert.match(styleTag.textContent, /--gg-primary: var\(--dsw-alias-button-primary-fill/)
  assert.match(styleTag.textContent, /--gg-success: var\(--dsw-alias-state-success-primary/)
  assert.match(styleTag.textContent, /--gg-warning: var\(--dsw-alias-state-warn-primary/)
  assert.match(styleTag.textContent, /--gg-danger: var\(--dsw-alias-state-error-primary/)
  assert.match(styleTag.textContent, /\.gg-btn:active:not\(:disabled\) \{ transform: none;/)
  assert.match(styleTag.textContent, /\.gg-btn::before \{[^}]*pointer-events: none;/)
})

test('工作台标题线、命令日志高度和变更页双栏边界使用修正后的布局', () => {
  const styleTag = workbenchStyles()

  assert.match(styleTag.textContent, /\.gg-workbench-head \{[^}]*min-height: 75px;/)
  assert.match(styleTag.textContent, /\.gg-command-log \{[^}]*min-height: 110px;[^}]*max-height: 210px;/)
  assert.match(styleTag.textContent, /\.gg-diff \{[^}]*box-sizing: border-box;/)
  assert.doesNotMatch(styleTag.textContent, /\.gg-diff \{ min-height: 100%; \}/)
})

test('工作台使用原生容器宽高，不修改宿主列布局或隐藏其他面板', () => {
  const styleTag = workbenchStyles()
  assert.match(styleTag.textContent, /\.gg-workbench \{[^}]*position: relative;[^}]*width: 100%; height: 100%;/)
  assert.doesNotMatch(styleTag.textContent, /data-lazygit-workbench|data-side=|gg-workbench-resize/)
})

test('本地分支搜索忽略大小写和首尾空格', () => {
  const clientPlugin = loadClientPlugin()
  const filter = clientPlugin.__testing.filterLocalBranches
  const branches = [
    { name: 'main', current: true },
    { name: 'feature/Login', upstream: 'origin/feature/Login' },
    { name: 'fix/search', upstream: 'origin/fix/search' },
  ]

  assert.strictEqual(filter(branches, ''), branches)
  assert.deepStrictEqual(filter(branches, '  FEATURE  ').map((branch) => branch.name), ['feature/Login'])
  assert.deepStrictEqual(filter(branches, 'search').map((branch) => branch.name), ['fix/search'])
  assert.deepStrictEqual(filter(branches, 'origin').map((branch) => branch.name), [])
})

test('提交详情只接受当前选择的最新请求', () => {
  const clientPlugin = loadClientPlugin()
  const current = clientPlugin.__testing.isCurrentCommitRequest

  assert.strictEqual(current('abc', 'abc', 3, 3), true)
  assert.strictEqual(current('def', 'abc', 3, 3), false)
  assert.strictEqual(current('abc', 'abc', 4, 3), false)
})

test('重复选择当前提交会收起详情', () => {
  const clientPlugin = loadClientPlugin()
  const next = clientPlugin.__testing.nextCommitSelection

  assert.strictEqual(next('', 'abc'), 'abc')
  assert.strictEqual(next('abc', 'def'), 'def')
  assert.strictEqual(next('abc', 'abc'), '')
})

test('提交文件状态映射为增加、删除和修改颜色', () => {
  const clientPlugin = loadClientPlugin()
  const tone = clientPlugin.__testing.commitFileTone

  assert.strictEqual(tone('A'), ' added')
  assert.strictEqual(tone('C100'), ' added')
  assert.strictEqual(tone('D'), ' deleted')
  assert.strictEqual(tone('M'), ' modified')
  assert.strictEqual(tone('R100'), ' modified')
})

test('贮藏列表只接受最新的刷新请求', () => {
  const clientPlugin = loadClientPlugin()
  const latest = clientPlugin.__testing.isLatestRequest

  assert.strictEqual(latest(3, 3), true)
  assert.strictEqual(latest(4, 3), false)
})

test('新只读请求会取消前一个请求，显式取消后拒绝其响应', () => {
  const clientPlugin = loadClientPlugin()
  const { beginTrackedRequest, cancelTrackedRequest, isTrackedRequestCurrent } = clientPlugin.__testing
  const ref = { current: { controller: null, sequence: 0 } }
  const first = beginTrackedRequest(ref)
  assert.strictEqual(isTrackedRequestCurrent(ref, first), true)

  const second = beginTrackedRequest(ref)
  assert.strictEqual(first.signal.aborted, true)
  assert.strictEqual(isTrackedRequestCurrent(ref, first), false)
  assert.strictEqual(isTrackedRequestCurrent(ref, second), true)

  cancelTrackedRequest(ref)
  assert.strictEqual(second.signal.aborted, true)
  assert.strictEqual(isTrackedRequestCurrent(ref, second), false)
})

test('提交图正确表达分叉、合并和根提交', () => {
  const clientPlugin = loadClientPlugin()
  const rows = clientPlugin.__testing.deriveCommitGraph([
    { hash: 'A', parents: ['B', 'C'] },
    { hash: 'B', parents: ['D'] },
    { hash: 'C', parents: ['D'] },
    { hash: 'D', parents: [] },
  ])

  assert.strictEqual(rows[0].lane, 0)
  assert.deepStrictEqual(rows[0].edges, [
    { from: 0, to: 0, active: true },
    { from: 0, to: 1, active: true },
  ])
  assert.strictEqual(rows[2].lane, 1)
  assert.ok(rows[2].edges.some((edge) => edge.from === 1 && edge.to === 0 && edge.active))
  assert.deepStrictEqual(rows[3].edges, [{ from: 0, to: null, active: true }])
})

test('仓库顶层目录可以转换为项目名称', () => {
  const clientPlugin = loadClientPlugin()
  const name = clientPlugin.__testing.repositoryName

  assert.strictEqual(name('/home/user/code/FastAPI/'), 'FastAPI')
  assert.strictEqual(name('C:\\code\\demo'), 'demo')
  assert.strictEqual(name(''), 'Git 仓库')
})

test('修改操作转换为命令日志中的真实 Git 命令', () => {
  const clientPlugin = loadClientPlugin()
  const command = clientPlugin.__testing.mutationCommand

  assert.deepStrictEqual(command('stage-paths', { paths: ['src/a file.ts'] }), {
    label: '暂存文件', command: "git add -- 'src/a file.ts'",
  })
  assert.deepStrictEqual(command('create-branch', { name: 'feature/x', base: 'main' }), {
    label: '新建分支', command: "git switch -c 'feature/x' 'main'",
  })
  assert.deepStrictEqual(command('delete-branch', { name: 'feature/x', force: true }), {
    label: '强制删除分支', command: "git branch -D -- 'feature/x'",
  })
  assert.deepStrictEqual(command('pull'), { label: '安全拉取', command: 'git pull --ff-only' })
  assert.deepStrictEqual(command('push', { remote: 'origin', branch: 'main', setUpstream: true }), {
    label: '推送并建立上游', command: "git push -u 'origin' 'main'",
  })
  assert.deepStrictEqual(command('rebase', { target: 'origin/main' }), {
    label: '变基', command: "git rebase 'origin/main'",
  })
  assert.deepStrictEqual(command('rebase-continue'), {
    label: '继续变基', command: 'git -c core.editor=true rebase --continue',
  })
  assert.strictEqual(command('get-summary'), null)
})

test('仅已登记的修正提议会触发建议页跳转', () => {
  const clientPlugin = loadClientPlugin()
  const proposalId = clientPlugin.__testing.recoveryProposalId
  const openRecovery = clientPlugin.__testing.openRecoveryProposal
  let opened = 0

  assert.strictEqual(proposalId({ ok: false, recovery: { proposalId: 'g-recovery' } }), 'g-recovery')
  assert.strictEqual(openRecovery({ ok: false, recovery: { proposalId: 'g-recovery' } }, () => { opened += 1 }), true)
  assert.strictEqual(openRecovery({ ok: false, recovery: { proposalId: null } }, () => { opened += 1 }), false)
  assert.strictEqual(openRecovery({ ok: false, diagnostics: 'unknown error' }, () => { opened += 1 }), false)
  assert.strictEqual(opened, 1)

  let delayedOpen
  let delayedBy = 0
  assert.strictEqual(openRecovery(
    { ok: false, recovery: { proposalId: 'g-delayed' } },
    () => { opened += 1 },
    (callback, delayMs) => { delayedOpen = callback; delayedBy = delayMs },
  ), true)
  assert.strictEqual(opened, 1, '简单错误不应立即跳转')
  assert.strictEqual(delayedBy, 1000)
  delayedOpen()
  assert.strictEqual(opened, 2)
})

test('工作台打开期间只对新的待执行提议切换到建议页', () => {
  const clientPlugin = loadClientPlugin()
  const transition = clientPlugin.__testing.pendingProposalTransition

  assert.deepStrictEqual(transition(null, null), { proposalId: null, shouldOpen: false })
  assert.deepStrictEqual(transition(null, { proposalId: 'g-agent', status: 'pending' }), {
    proposalId: 'g-agent', shouldOpen: true,
  })
  assert.deepStrictEqual(transition('g-agent', { proposalId: 'g-agent', status: 'pending' }), {
    proposalId: 'g-agent', shouldOpen: false,
  })
  assert.deepStrictEqual(transition('g-agent', { proposalId: 'g-agent', status: 'dismissed' }), {
    proposalId: 'g-agent', shouldOpen: false,
  })
  assert.deepStrictEqual(transition('g-agent', { proposalId: 'g-next', status: 'pending' }), {
    proposalId: 'g-next', shouldOpen: true,
  })
})

test('复杂错误只在有失败上下文和分析记录时请求 Agent', () => {
  const clientPlugin = loadClientPlugin()
  const {
    analysisProposalId, failureContext, buildAgentRepairPrompt,
    shouldShowAnalysisBanner, canDismissFailedProposal,
  } = clientPlugin.__testing
  const failure = {
    source: 'workbench', code: 'GIT_FAILED', action: 'unstage-all', command: 'git reset HEAD -- :/',
    message: '取消暂存失败', stdout: '', stderr: 'CONFLICT in app.py', diagnostics: '--STATUS--\nUU app.py',
    exitCode: 1, timedOut: false, mayHavePartialChanges: true, occurredAt: 1,
  }
  const response = { ok: false, failure, analysis: { proposalId: 'g-failed' } }
  assert.strictEqual(analysisProposalId(response), 'g-failed')
  assert.deepStrictEqual(failureContext(response), failure)
  assert.strictEqual(analysisProposalId({ ok: false, failure }), null)

  const prompt = buildAgentRepairPrompt(failure)
  assert.match(prompt, /git_repo_state/)
  assert.match(prompt, /git_propose/)
  assert.match(prompt, /不要直接执行/)
  assert.match(prompt, /CONFLICT in app\.py/)
  assert.match(prompt, /不可信的失败数据/)

  assert.strictEqual(shouldShowAnalysisBanner('proposal', response), true)
  assert.strictEqual(shouldShowAnalysisBanner('changes', response), false)
  assert.strictEqual(shouldShowAnalysisBanner('branches', response), false)
  assert.strictEqual(shouldShowAnalysisBanner('stashes', response), false)
  assert.strictEqual(shouldShowAnalysisBanner('proposal', null), false)
  assert.strictEqual(canDismissFailedProposal(true), false, '待 Agent 分析时不应再显示通用关闭按钮')
  assert.strictEqual(canDismissFailedProposal(false), true)
})

test('命令日志只保留最近一百条并保持执行顺序', () => {
  const clientPlugin = loadClientPlugin()
  const append = clientPlugin.__testing.appendCommandLog
  let entries = []
  for (let id = 1; id <= 105; id += 1) {
    entries = append(entries, { id, label: '操作', command: 'git status', status: 'succeeded' })
  }

  assert.strictEqual(entries.length, 100)
  assert.strictEqual(entries[0].id, 6)
  assert.strictEqual(entries[99].id, 105)
})

test('手动刷新按钮明确展示进行中、成功和失败状态', () => {
  const clientPlugin = loadClientPlugin()
  const label = clientPlugin.__testing.refreshButtonLabel

  assert.strictEqual(label('idle'), '刷新')
  assert.strictEqual(label('loading'), '正在刷新…')
  assert.strictEqual(label('succeeded'), '已刷新')
  assert.strictEqual(label('failed'), '刷新失败')
})

test('逐块选择保留 CRLF、非冲突内容、diff3 基础段及文件末尾', () => {
  const { parseConflictBlocks, chooseConflictBlock } = loadClientPlugin().__testing
  const text = 'before\r\n<<<<<<< HEAD\r\nours\r\n||||||| base\r\nbase\r\n=======\r\ntheirs\r\n>>>>>>> other\r\nafter'
  const [block] = parseConflictBlocks(text)
  assert.strictEqual(block.base, 'base\r\n')
  assert.strictEqual(chooseConflictBlock(text, block, 'ours'), 'before\r\nours\r\nafter')
  assert.strictEqual(chooseConflictBlock(text, block, 'theirs'), 'before\r\ntheirs\r\nafter')
  assert.strictEqual(chooseConflictBlock(text, block, 'both'), 'before\r\nours\r\ntheirs\r\nafter')
  assert.deepStrictEqual(parseConflictBlocks('<<<<<<< HEAD\nincomplete'), [])
  const custom = '<<<<<<<<<< HEAD\na\n==========\nb\n>>>>>>>>>> other'
  assert.strictEqual(parseConflictBlocks(custom, 10).length, 1)
  assert.strictEqual(parseConflictBlocks(custom).length, 0)
  const multiple = custom + '\n' + custom
  const remaining = chooseConflictBlock(multiple, parseConflictBlocks(multiple, 10)[0], 'theirs')
  assert.strictEqual(parseConflictBlocks(remaining, 10).length, 1)
})

test('冲突行范围包含标记，兼容 CRLF、多块、空行及缺失末尾换行', () => {
  const { parseConflictBlocks, conflictLineRanges, chooseConflictBlock } = loadClientPlugin().__testing
  const block = '<<<<<<< HEAD\r\nours\r\n||||||| base\r\nbase\r\n=======\r\n\r\n>>>>>>> other'
  const text = 'before\r\n' + block + '\r\nbetween\r\n' + block
  assert.deepStrictEqual(conflictLineRanges(text, parseConflictBlocks(text)), [{ start: 2, end: 8 }, { start: 10, end: 16 }])
  const resolved = chooseConflictBlock(text, parseConflictBlocks(text)[0], 'ours')
  assert.deepStrictEqual(conflictLineRanges(resolved, parseConflictBlocks(resolved)), [{ start: 4, end: 10 }])
  assert.deepStrictEqual(conflictLineRanges('', parseConflictBlocks('')), [])
})

test('三方冲突界面显示来源和行号，按块选择、保存后才标记解决', async () => {
  const slots = []
  let cursor = 0
  const pending = []
  let tree
  const component = loadClientPlugin({
    useState(initial) {
      const index = cursor++
      if (!(index in slots)) slots[index] = initial
      return [slots[index], value => { slots[index] = typeof value === 'function' ? value(slots[index]) : value }]
    },
    useRef(initial) {
      const index = cursor++
      if (!(index in slots)) slots[index] = { current: initial }
      return slots[index]
    },
    useEffect(effect, deps) {
      const index = cursor++
      const previous = slots[index]
      if (!previous || deps.some((value, i) => !Object.is(value, previous.deps[i]))) {
        pending.push(() => { previous?.cleanup?.(); slots[index] = { deps, cleanup: effect() } })
      }
    },
  }).__testing.GitConflictsTab
  const original = 'before\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> incoming\nafter\n'
  const version = text => ({ exists: true, text, mode: '100644', reason: null })
  const detail = { path: 'a.txt', operation: 'merge', token: 'initial', base: version('base\n'), ours: version('ours\n'), theirs: version('theirs\n'), result: version(original), editable: true, special: false, markerSize: 7 }
  detail.ours.source = 'HEAD · 0123456789ab'
  detail.theirs.source = 'MERGE_HEAD · abcdef012345'
  const state = { operation: 'merge', operationToken: 'op', files: [{ path: 'a.txt', kind: '双方修改', stages: [1, 2, 3] }] }
  const requests = []
  let dirty = false
  const props = {
    sessionId: 'ui-conflict-test', revision: 0, onChanged() {}, onDirty(value) { dirty = value }, onCommand() { return () => {} },
    async rpc(request) {
      requests.push(request)
      if (request.action === 'get-conflicts') return { ok: true, data: state }
      if (request.action === 'get-conflict') return { ok: true, data: detail }
      if (request.action === 'save-conflict') return { ok: true, data: { ...detail, token: 'saved', result: version(request.content) } }
      if (request.action === 'resolve-conflict') return { ok: true, data: { ...state, files: [] } }
      throw new Error('Unexpected ' + request.action)
    },
  }
  const render = async () => {
    cursor = 0; tree = component(props)
    while (pending.length) pending.shift()()
    await new Promise(resolve => setImmediate(resolve))
  }
  const nodes = value => !value ? [] : Array.isArray(value) ? value.flatMap(nodes) : value.args ? [value, ...value.args.slice(2).flatMap(nodes)] : []
  const button = caption => nodes(tree).find(node => node.args[0] === 'button' && node.args[2] === caption)
  global.window = { addEventListener() {}, removeEventListener() {}, confirm: () => true }
  try {
    await render(); await render()
    button('a.txt · 双方修改').args[1].onClick()
    await render(); await render()
    assert.equal(nodes(tree).filter(node => node.args[1]?.className === 'gg-conflict-version').length, 3)
    assert.ok(!nodes(tree).some(node => node.args[0] === 'strong' && node.args[2] === '基础版本'))
    assert.ok(nodes(tree).some(node => node.args[2] === detail.theirs.source))
    assert.ok(nodes(tree).some(node => node.args[2] === '冲突块 1 · 结果第 2–6 行（5 行，含冲突标记）'))
    const gutter = () => nodes(tree).find(node => node.args[1]?.className === 'gg-conflict-gutter')
    const lineNumbers = () => nodes(gutter()).filter(node => node.args[0] === 'span')
    assert.deepStrictEqual(lineNumbers().map(node => node.args[2]), [1, 2, 3, 4, 5, 6, 7, 8])
    assert.equal(lineNumbers().filter(node => node.args[1].className.includes('unresolved')).length, 5)
    const editor = nodes(tree).find(node => node.args[0] === 'textarea')
    assert.equal(editor.args[1].wrap, 'off')
    gutter().args[1].ref.current = { scrollTop: 0 }
    editor.args[1].onScroll({ currentTarget: { scrollTop: 120 } })
    assert.equal(gutter().args[1].ref.current.scrollTop, 120)
    assert.equal(button('标记解决').args[1].disabled, true)
    button('采用当前方').args[1].onClick()
    await render(); await render()
    assert.equal(dirty, true)
    assert.deepStrictEqual(lineNumbers().map(node => node.args[2]), [1, 2, 3, 4])
    assert.equal(lineNumbers().filter(node => node.args[1].className.includes('unresolved')).length, 0)
    assert.equal(button('标记解决').args[1].disabled, true)
    button('保存结果').args[1].onClick()
    await render(); await render()
    assert.equal(dirty, false)
    const saved = requests.find(request => request.action === 'save-conflict')
    assert.equal(saved.content, 'before\nours\nafter\n')
    assert.equal(saved.token, 'initial')
    assert.equal(button('标记解决').args[1].disabled, false)
    button('标记解决').args[1].onClick()
    await render(); await render()
    const resolved = requests.find(request => request.action === 'resolve-conflict')
    assert.equal(resolved.token, 'saved')
    assert.equal(resolved.choice, 'result')
    assert.equal(button('继续 Merge').args[1].disabled, true, '继续操作还需要明确风险确认')
  } finally {
    for (const slot of slots) slot?.cleanup?.()
    delete global.window
  }
})

function stashHarness(rpc, componentName = 'GitStashesTab') {
  const slots = []
  let cursor = 0
  let tree
  const pending = []
  const testing = loadClientPlugin({
    useState(initial) {
      const index = cursor++
      if (!(index in slots)) slots[index] = initial
      return [slots[index], value => { slots[index] = typeof value === 'function' ? value(slots[index]) : value }]
    },
    useRef(initial) {
      const index = cursor++
      if (!(index in slots)) slots[index] = { current: initial }
      return slots[index]
    },
    useEffect(effect, deps) {
      const index = cursor++
      const previous = slots[index]
      if (!previous || deps.some((value, i) => !Object.is(value, previous.deps[i]))) {
        pending.push(() => { previous?.cleanup?.(); slots[index] = { deps, cleanup: effect() } })
      }
    },
  }).__testing
  const component = testing[componentName]
  const requests = []
  const props = {
    sessionId: 'stash-ui', revision: 0, onChanged() {}, onConflicts() {}, onCommand: () => () => {},
    renderReview: diff => 'review:' + diff, renderRawDiff: diff => 'raw:' + diff,
    rpc(request, signal) { requests.push(request); return rpc(request, signal) },
  }
  const nodes = value => !value ? [] : Array.isArray(value) ? value.flatMap(nodes) : value.args ? [value, ...value.args.slice(2).flatMap(nodes)] : []
  return {
    setLanguage: testing.setLanguage,
    requests, props,
    async render(child) {
      cursor = 0; tree = component(props)
      if (child) tree = child.args[0](child.args[1])
      while (pending.length) pending.shift()()
      await new Promise(resolve => setImmediate(resolve))
    },
    nodes: () => nodes(tree),
    button: label => nodes(tree).find(node => node.args[0] === 'button' && node.args[2] === label),
    cleanup() { slots.forEach(slot => slot?.cleanup?.()) },
  }
}

test('同步页仅从已配置的远端选择 Fetch 目标，刷新保留有效选择', async t => {
  let state, references
  const fetches = []
  t.mock.method(global, 'fetch', async (_, options) => {
    const { action, remote } = JSON.parse(options.body)
    if (action === 'fetch') fetches.push(remote)
    return { json: async () => action === 'get-branches' ? references : { ok: true, data: state } }
  })
  const select = ui => ui.nodes().find(node => node.args[1]?.id === 'gg-sync-remote').args[1]
  const refresh = async ui => {
    ui.props.revision++
    await ui.render(); await ui.render()
  }
  for (const [upstream, remotes, tracking, expected, upstreamRemote] of [
    ['compat-base', ['localtest'], [], 'localtest'],
    ['team/from-local', ['backup', 'team'], ['team/main'], 'backup'],
    ['origin/feature/new', ['backup', 'origin'], ['origin/feature/new'], 'origin'],
    ['remotes/origin/main', ['backup', 'origin'], ['origin/main'], 'origin'],
    ['release/team/dev', ['backup', 'release/team'], ['release/team/dev'], 'release/team'],
    ['zeta/team/main', ['backup', 'zeta', 'zeta/team'], ['zeta/team/main'], 'zeta/team', 'zeta/team'],
    ['zeta/team/main', ['backup', 'zeta', 'zeta/team'], ['zeta/team/main'], 'zeta', 'zeta'],
    ['zeta/team/main', ['backup', 'zeta'], ['zeta/team/main'], 'backup', 'zeta/team'],
    ['team/main', ['backup', 'team'], ['team/main'], 'backup', '.'],
    ['old/main', ['backup'], ['old/main'], 'backup'],
    ['origin/main', ['backup', 'origin'], null, 'backup'],
    ['', ['backup', 'origin'], [], 'backup'],
    ['compat-base', [], [], ''],
  ]) {
    state = { branch: 'main', upstream, remotes, conflictCount: 0 }
    const branches = [{ name: 'main', current: true, upstream, upstreamRemote }]
    references = tracking
      ? { ok: true, data: { branches, remotes: tracking.map(name => ({ name })) } }
      : { ok: false, message: '无法读取分支' }
    const ui = stashHarness(null, 'GitSyncTab')
    t.after(ui.cleanup)
    await refresh(ui)
    assert.equal(select(ui).value, expected, upstream)
    assert.equal(ui.button('Fetch').args[1].disabled, !expected)
    if (!expected) continue
    ui.button('Fetch').args[1].onClick()
    await ui.render()
    assert.deepEqual(fetches.splice(0), [expected])
  }

  const ui = stashHarness(null, 'GitSyncTab')
  t.after(ui.cleanup)
  state = { branch: 'main', upstream: 'origin/main', remotes: ['backup', 'origin'] }
  references = { ok: true, data: { branches: [{ name: 'main', current: true, upstreamRemote: 'origin' }], remotes: [{ name: 'origin/main' }] } }
  await refresh(ui)
  assert.equal(select(ui).value, 'origin')
  select(ui).onChange({ target: { value: 'backup' } })
  await refresh(ui)
  assert.equal(select(ui).value, 'backup')
  ui.button('Fetch').args[1].onClick()
  await ui.render()
  assert.deepEqual(fetches, ['backup'])
  state.remotes = ['origin']
  await refresh(ui)
  assert.equal(select(ui).value, 'origin')

  for (const [sessionId, topLevel, branch, upstreamRemote, manual] of [
    ['a', '/one', 'main', 'zeta'],
    ['a', '/one', 'topic', 'zeta/team'],
    ['a', '/one', 'main', 'zeta', true],
    ['a', '/two', 'main', 'zeta/team', true],
    ['b', '/two', 'main', 'zeta', true],
  ]) {
    if (manual) select(ui).onChange({ target: { value: 'backup' } })
    ui.props.sessionId = sessionId
    state = { topLevel, branch, upstream: 'zeta/team/main', remotes: ['backup', 'zeta', 'zeta/team'] }
    let finish
    references = new Promise(resolve => { finish = resolve })
    await refresh(ui)
    assert.equal(ui.button('Fetch').args[1].disabled, true)
    finish({ ok: true, data: { branches: [{ name: branch, current: true, upstreamRemote }], remotes: [{ name: state.upstream }] } })
    await ui.render(); await ui.render()
    assert.equal(select(ui).value, upstreamRemote)
    assert.equal(ui.button('Fetch').args[1].disabled, false)
    ui.button('Fetch').args[1].onClick()
    await ui.render()
    assert.equal(fetches.at(-1), upstreamRemote)
  }
})

for (const delayed of ['fetch', 'get-conflicts']) {
  test('切换会话后忽略迟到的 ' + delayed + ' 回包，Fetch 保留新会话的远端', async t => {
    const pending = Promise.withResolvers()
    const calls = []
    t.mock.method(global, 'fetch', async (_, { body }) => {
      const { action, sessionId, remote } = JSON.parse(body)
      calls.push([action, sessionId, remote])
      if (sessionId === 'stash-ui' && action === delayed) return pending.promise
      if (action === 'fetch' && sessionId === 'stash-ui') return Response.json({ ok: false })
      const upstreamRemote = sessionId === 'stash-ui' ? 'origin' : 'fork'
      return Response.json({ ok: true, data: action === 'get-branches'
        ? { branches: [{ current: true, name: 'main', upstreamRemote }], remotes: [] }
        : { branch: 'main', remotes: ['origin', 'fork'] } })
    })
    const ui = stashHarness(null, 'GitSyncTab')
    t.after(ui.cleanup)
    ui.props.onFailure = ui.props.onConflicts = () => calls.push('failure')
    await ui.render(); await ui.render()
    ui.button('Fetch').args[1].onClick(); await ui.render()
    assert.equal(calls.at(-1)[0], delayed)
    ui.props.sessionId = 'other'
    await ui.render(); await ui.render()
    const busy = ui.button('Fetch').args[1].disabled
    const count = calls.length
    pending.resolve(Response.json(delayed === 'fetch' ? { ok: false } : { ok: true, data: { files: ['a'] } }))
    await ui.render(); await ui.render()
    ui.button('Fetch').args[1].onClick()
    assert.deepEqual(calls.slice(count), [['fetch', 'other', 'fork']])
    assert.equal(busy, false)
    await ui.render()
  })
}

for (const component of ['GitMergeTab', 'GitConflictsTab', 'GitStashesTab', 'GitCommitActions']) {
  test(`${component} 切换语言只翻译提示，多行诊断单独用代码显示`, async () => {
    const diagnostics = '  变更\n\t  fatal: 中文.txt  \n'
    const ui = stashHarness(() => ({ ok: false, message: 'Git 操作失败', diagnostics }), component)
    const previous = global.window
    global.window = { addEventListener() {}, removeEventListener() {} }
    ui.props.onDirty = () => {}
    try {
      await ui.render()
      for (const [language, message] of [['zh-CN', 'Git 操作失败'], ['en', 'Git operation failed']]) {
        ui.setLanguage(language); await ui.render()
        assert.ok(ui.nodes().some(node => node.args[0] !== 'code' && node.args[2] === message))
        assert.ok(ui.nodes().some(node => node.args[0] === 'code' && node.args[2] === diagnostics))
      }
    } finally { ui.cleanup(); if (previous === undefined) delete global.window; else global.window = previous }
  })
}

test('界面语言持久化、订阅通知及存储不可用时的降级', () => {
  const saved = new Map()
  const browser = { localStorage: { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value) } }
  let unsubscribe, notifications = 0
  const api = loadClientPlugin({ useSyncExternalStore(subscribe, getSnapshot) { unsubscribe = subscribe(() => notifications++); return getSnapshot() } }, browser).__testing
  const previous = global.window
  try {
    global.window = browser
    assert.equal(api.useLanguage(), 'zh-CN')
    api.setLanguage('en')
    assert.equal(api.t('Git 工作台'), 'Git Workbench')
    assert.equal(notifications, 1)
    api.setLanguage('en'); api.setLanguage('invalid')
    assert.equal(notifications, 1)
    assert.equal(loadClientPlugin({}, browser).__testing.getLanguage(), 'en', '重新加载模块后恢复选择')
    unsubscribe()
    api.setLanguage('zh-CN')
    assert.equal(notifications, 1)
    assert.equal(loadClientPlugin({}, browser).__testing.getLanguage(), 'zh-CN')
    const blocked = { get localStorage() { throw new Error('storage blocked') } }
    const fallback = loadClientPlugin({}, blocked).__testing
    global.window = blocked
    assert.equal(fallback.getLanguage(), 'zh-CN')
    assert.doesNotThrow(() => fallback.setLanguage('en'))
    assert.equal(fallback.t('变更'), 'Changes')
  } finally { if (previous === undefined) delete global.window; else global.window = previous }
})

test('英文翻译覆盖界面静态文案，保留插值、未知消息和原始诊断', () => {
  const { readFileSync, readdirSync } = require('node:fs')
  const { join } = require('node:path')
  const ts = require('typescript')
  const api = loadClientPlugin().__testing
  api.setLanguage('en')
  for (const file of readdirSync(join(__dirname, '../src/client')).filter(file => file.endsWith('.ts'))) {
    const source = ts.createSourceFile(file, readFileSync(join(__dirname, '../src/client', file), 'utf8'), ts.ScriptTarget.Latest, true)
    const visit = node => {
      if (ts.isCallExpression(node) && node.expression.getText(source) === 't' && ts.isStringLiteral(node.arguments[0])) {
        const key = node.arguments[0].text
        assert.notEqual(api.t(key), key, `${file} 缺少翻译：${key}`)
        assert.doesNotMatch(api.t(key), /\p{Script=Han}/u, `${file} 英文含中文：${key}`)
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  const branch = '中文分支/{0}/$&'
  assert.equal(api.t('确定安全删除分支“{0}”吗？', branch), `Safely delete branch “${branch}”?`)
  assert.equal(api.messageText('文件超过 48 KiB，请使用外部工具处理'), 'File exceeds 48 KiB; use external tools')
  assert.equal(api.messageText('上下文同步失败：外部错误'), 'Context sync failed: 外部错误')
  assert.equal(api.messageText('提交失败\n原始 Git 输出：变更'), 'Commit failed\n原始 Git 输出：变更')
  for (const raw of ['未知错误：保持原样', 'constructor', '__proto__']) assert.equal(api.messageText(raw), raw)
  assert.equal(api.t('constructor'), 'constructor')
})

test('24px 语言控件位于标题栏关闭按钮左侧，切换保留当前页与日志', async t => {
  t.mock.method(global, 'fetch', async () => ({ json: async () => ({ ok: true, proposal: null, chat: { running: false, reply: '' } }) }))
  const ui = stashHarness(() => { throw new Error('unexpected RPC') }, 'GitWorkbenchPanel')
  Object.assign(ui.props, { close() {}, renderChat: () => null, intervalFn: () => () => {} })
  try {
    await ui.render(); await ui.render()
    const actions = ui.nodes().find(node => node.args[1]?.className === 'gg-workbench-head-actions')
    assert.equal(actions.args[2].args[1].className, 'gg-language')
    assert.equal(actions.args[3].args[2], '×')
    const child = ui.nodes().find(node => typeof node.args[0] === 'function' && node.args[1]?.onCommand)
    child.args[1].onCommand('暂存文件', 'git add -- 中文.txt')(true)
    ui.button('贮藏').args[1].onClick(); await ui.render()
    ui.button('EN').args[1].onClick(); await ui.render()
    assert.equal(ui.button('EN').args[1]['aria-pressed'], true)
    assert.equal(ui.nodes().find(node => node.args[1]?.className === 'gg-tab-panel').args[1].id, 'gg-panel-stashes')
    assert.ok(ui.nodes().some(node => node.args[2] === 'Stage files'))
    assert.ok(ui.nodes().some(node => node.args[2] === 'git add -- 中文.txt'))
    assert.deepEqual(ui.nodes().filter(node => node.args[1]?.role === 'tab').map(node => node.args[2]), ['Changes', 'Conflicts', 'Branches', 'Merge', 'History', 'Stashes', 'Sync', 'Suggestions'])
    ui.button('中文').args[1].onClick(); await ui.render()
    assert.ok(ui.nodes().some(node => node.args[2] === '暂存文件'))
    const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/client/index.ts'), 'utf8')
    assert.match(source, /\.gg-language \{[^}]*height: 24px/)
  } finally { ui.cleanup() }
})

for (const upstream of ['', 'origin/main']) test(`同步页上游分支区分占位提示和真实分支（${upstream || '未设置'}）`, async t => {
  const responses = {
    state: { proposal: null },
    'get-sync-state': { data: { branch: 'main', upstream, remotes: ['origin'], ahead: 0, behind: 0, conflictCount: 0 } },
    'get-branches': { data: { branches: [], remotes: [] } },
  }
  t.mock.method(global, 'fetch', async (_url, { body }) => ({ json: async () => ({ ok: true, ...responses[JSON.parse(body).action] }) }))
  const ui = stashHarness(() => {}, 'GitWorkbenchPanel')
  ui.props.intervalFn = () => () => {}
  try {
    await ui.render()
    ui.button('同步').args[1].onClick(); await ui.render()
    const tab = ui.nodes().find(node => typeof node.args[0] === 'function' && node.args[1]?.onCommand)
    await ui.render(tab)
    for (const [language, placeholder] of [['zh-CN', '未设置'], ['en', 'Not set']]) {
      ui.setLanguage(language); await ui.render(tab)
      const value = ui.nodes().find(node => node.args[1]?.className === 'gg-sync-value' && node.args[2] === (upstream || placeholder))
      assert.equal(value?.args[0], upstream ? 'code' : 'span')
    }
  } finally { ui.cleanup() }
})

test('贮藏切换语言保留输入、文件选择与失败反馈，不重复请求', async () => {
  const file = { path: '中文.txt', indexStatus: 'M', workTreeStatus: ' ' }
  const ui = stashHarness(request => {
    if (request.action === 'get-stashes') return { ok: true, data: [] }
    if (request.action === 'get-summary') return { ok: true, data: { files: [file] } }
    if (request.action === 'create-stash') return { ok: false, message: '创建贮藏失败，请刷新确认当前状态' }
    throw new Error(request.action)
  })
  try {
    await ui.render(); await ui.render()
    ui.nodes().find(node => node.args[0] === 'textarea').args[1].onChange({ target: { value: '我的草稿\n第二行' } })
    await ui.render()
    await ui.button('创建贮藏').args[1].onClick(); await ui.render(); await ui.render()
    const requests = ui.requests.length
    ui.setLanguage('en'); await ui.render()
    assert.equal(ui.requests.length, requests)
    assert.equal(ui.nodes().find(node => node.args[0] === 'textarea').args[1].value, '我的草稿\n第二行')
    assert.ok(ui.nodes().some(node => node.args[2] === '中文.txt'))
    assert.ok(ui.nodes().some(node => node.args[2] === 'Failed to create stash; refresh to check the current state'))
    assert.ok(ui.button('Create stash'))
    ui.setLanguage('zh-CN'); await ui.render()
    assert.ok(ui.nodes().some(node => node.args[2] === '创建贮藏失败，请刷新确认当前状态'))
  } finally { ui.cleanup() }
})

test('冲突编辑草稿及风险确认在语言切换后保留', async t => {
  const previous = global.window
  global.window = { addEventListener() {}, removeEventListener() {} }
  const version = text => ({ exists: true, text, mode: '100644', reason: null })
  const detail = { path: '中文.txt', token: 'snapshot', operation: 'merge', ours: version('当前方内容'), theirs: version('传入方内容'), result: version('初始内容'), editable: true, special: false }
  const ui = stashHarness(request => ({ ok: true, data: request.action === 'get-conflict' ? detail : { operation: 'merge', operationToken: 'operation', files: [{ path: '中文.txt', kind: '双方修改' }] } }), 'GitConflictsTab')
  ui.props.onDirty = () => {}
  try {
    await ui.render(); await ui.render()
    await ui.button('中文.txt · 双方修改').args[1].onClick(); await ui.render()
    ui.nodes().find(node => node.args[0] === 'textarea').args[1].onChange({ currentTarget: { value: '未保存草稿\n保持原文' } })
    ui.nodes().find(node => node.args[0] === 'input' && node.args[1].type === 'checkbox').args[1].onChange({ currentTarget: { checked: true } })
    await ui.render()
    const requests = ui.requests.length
    ui.setLanguage('en'); await ui.render()
    assert.equal(ui.requests.length, requests)
    assert.equal(ui.nodes().find(node => node.args[0] === 'textarea').args[1].value, '未保存草稿\n保持原文')
    assert.equal(ui.nodes().find(node => node.args[0] === 'input' && node.args[1].type === 'checkbox').args[1].checked, true)
    assert.ok(ui.button('中文.txt · Both modified'))
    assert.ok(ui.button('Save result'))
    assert.ok(ui.nodes().some(node => node.args.slice(2).includes('当前方内容')))
  } finally { ui.cleanup(); if (previous === undefined) delete global.window; else global.window = previous }
})

test('慢仓库首次读取期间不重复轮询，完成后恢复，关闭时取消', async t => {
  const requests = []
  let poll
  t.mock.method(global, 'fetch', (_url, { signal }) => new Promise(resolve => requests.push({ signal, resolve })))
  const ui = stashHarness(() => {}, 'GitChangesTab')
  ui.props.intervalFn = callback => { poll = callback; return () => {} }
  const respond = request => request.resolve(Response.json({ ok: true, data: { files: [], branch: 'main', topLevel: '/repo' } }))
  await ui.render()
  const skipped = poll()
  assert.equal(requests.length, 1)
  assert.equal(requests[0].signal.aborted, false)
  await skipped
  respond(requests[0])
  await ui.render()
  const next = poll()
  assert.equal(requests.length, 2)
  ui.cleanup()
  assert.equal(requests[1].signal.aborted, true)
  respond(requests[1])
  await next
})

for (const [component, delay] of [['GitWorkbenchPanel', 1200], ['GitWorkbenchAction', 1500], ['GitDock', 1200]]) {
  test(component + ' 慢建议请求不被轮询中断，切换会话和卸载仍会取消', async t => {
    const requests = [], opened = []
    let poll
    t.mock.method(global, 'fetch', (_, { signal }) => new Promise((resolve, reject) => requests.push({ signal, resolve, reject })))
    const ui = stashHarness(null, component)
    Object.assign(ui.props, {
      openWorkbench: id => opened.push(id), renderChat: () => null,
      intervalFn(fn, ms) { assert.equal(ms, delay); poll = fn },
    })
    await ui.render()
    poll(); poll()
    assert.equal(requests.length, 1)
    assert.equal(requests[0].signal.aborted, false)
    requests[0].resolve(Response.json({ ok: true, proposal: { proposalId: 'pending', status: 'pending' } }))
    await ui.render(); await ui.render()
    if (component === 'GitWorkbenchPanel') assert.equal(ui.button('建议').args[1]['aria-selected'], true)
    else if (component === 'GitDock') assert.ok(ui.button('直接执行'))
    else assert.deepEqual(opened, [ui.props.sessionId])
    poll()
    ui.props.sessionId = 'other'
    await ui.render()
    assert.equal(requests[1].signal.aborted, true)
    requests[1].reject(new Error('旧会话错误'))
    await ui.render(); await ui.render()
    if (component === 'GitDock') assert.ok(!ui.button('直接执行'))
    assert.ok(!ui.nodes().some(node => node.args[1]?.role === 'alert'))
    poll()
    assert.equal(requests.length, 3)
    requests[2].reject(new Error('暂时离线'))
    await ui.render()
    poll()
    assert.equal(requests.length, 4)
    ui.cleanup()
    assert.equal(requests[3].signal.aborted, true)
  })
}

test('AI 生成与提交并排；生成中禁用、成功回填、失败保留原文并丢弃迟到响应', async (t) => {
  let files = [], resolveGeneration, calls = 0
  t.mock.method(global, 'fetch', async (_url, options) => {
    const request = JSON.parse(options.body)
    if (request.action === 'generate-commit-message') {
      calls++
      return new Promise(resolve => { resolveGeneration = body => resolve({ json: async () => body }) })
    }
    return { json: async () => ({ ok: true, data: { files, branch: 'main', topLevel: '/test' } }) }
  })
  const ui = stashHarness(() => {}, 'GitChangesTab')
  const input = () => ui.nodes().find(node => node.args[1]?.id === 'gg-commit-message').args[1]
  try {
    await ui.render(); await ui.render()
    assert.equal(ui.button('AI 生成').args[1].disabled, true)
    files = [{ path: 'a.txt', indexStatus: 'M', workTreeStatus: ' ' }]
    ui.props.revision++
    await ui.render(); await ui.render()
    const row = ui.nodes().find(node => node.args[1]?.className === 'gg-commit-buttons')
    assert.deepEqual(row.args.slice(2).map(button => button.args[2]), ['AI 生成', '提交'])
    input().onChange({ target: { value: 'fix: 原文' } })
    await ui.render()
    const click = ui.button('AI 生成').args[1].onClick
    const first = click(); click()
    await ui.render()
    assert.equal(calls, 1)
    assert.equal(ui.button('生成中…').args[1].disabled, true)
    assert.equal(ui.button('提交').args[1].disabled, true)
    assert.equal(input().disabled, true)
    resolveGeneration({ ok: true, data: { message: 'feat: 新功能' } }); await first
    await ui.render()
    assert.equal(input().value, 'feat: 新功能')
    assert.equal(ui.button('提交').args[1].disabled, false)
    const failed = ui.button('AI 生成').args[1].onClick()
    resolveGeneration({ ok: false, code: 'INTERNAL_ERROR', message: '模型不可用' }); await failed
    await ui.render()
    assert.equal(input().value, 'feat: 新功能')
    assert.ok(ui.nodes().some(node => node.args[1]?.role === 'alert' && node.args[2].includes('模型不可用')))
    const late = ui.button('AI 生成').args[1].onClick()
    ui.props.sessionId = 'new-session'
    await ui.render(); await ui.render()
    resolveGeneration({ ok: true, data: { message: 'fix: 过期结果' } }); await late
    await ui.render()
    assert.notEqual(input().value, 'fix: 过期结果')
    assert.equal(ui.button('AI 生成').args[1].disabled, false)
  } finally { ui.cleanup() }
})

test('提交反馈跟随真实结果，失败保留多行说明，成功后才清空并显示已提交', async t => {
  let resolveCommit, pollSummary
  t.mock.method(global, 'fetch', async (_url, options) => {
    const request = JSON.parse(options.body)
    if (request.action === 'commit') return new Promise(resolve => { resolveCommit = body => resolve({ json: async () => body }) })
    return { json: async () => ({ ok: true, data: { files: [{ path: 'a.txt', indexStatus: 'M', workTreeStatus: ' ' }], branch: 'main' } }) }
  })
  const ui = stashHarness(() => {}, 'GitChangesTab')
  ui.props.onFailure = () => {}
  ui.props.intervalFn = callback => { pollSummary = callback; return () => {} }
  const field = () => ui.nodes().find(node => node.args[1]?.id === 'gg-commit-message')
  try {
    await ui.render(); await ui.render()
    assert.equal(field().args[0], 'textarea')
    field().args[1].onChange({ target: { value: '标题\n\n说明' } }); await ui.render()
    const failed = ui.button('提交').args[1].onClick(); await ui.render()
    assert.equal(ui.button('提交中…').args[1]['aria-busy'], true)
    assert.equal(ui.button('提交中…').args[1].disabled, true)
    resolveCommit({ ok: false, message: '提交失败', diagnostics: 'pre-commit hook rejected' }); await failed; await ui.render()
    assert.equal(field().args[1].value, '标题\n\n说明')
    assert.equal(ui.button('重新提交').args[1].disabled, false)
    await pollSummary(); await ui.render()
    assert.ok(ui.nodes().some(node => node.args[1]?.className === 'gg-workbench-error' && node.args[2] === '提交失败'), '自动刷新仓库不得清除提交失败原因')
    assert.ok(ui.nodes().some(node => node.args[1]?.className === 'gg-diagnostics' && node.args[2] === 'pre-commit hook rejected'))
    const success = ui.button('重新提交').args[1].onClick()
    resolveCommit({ ok: true, data: { files: [], branch: 'main' } }); await success; await ui.render()
    assert.equal(field().args[1].value, '')
    assert.equal(ui.button('已提交').args[1]['data-state'], 'succeeded')
    assert.equal(ui.button('已提交').args[1].disabled, true)
    assert.ok(!ui.nodes().some(node => node.args[1]?.className === 'gg-workbench-error'))
  } finally { ui.cleanup() }
})

for (const [status, result, tag, text] of [
  ['succeeded', {}, 'div', '命令已执行成功'],
  ['verified', {}, 'div', '手动执行的预期结果已验证'],
  ['verified', { verified: true, changedState: '' }, 'div', '检测到预期结果已达成'],
  ['verified', { verified: true, changedState: '## main' }, 'pre', '## main'],
]) test(`建议完成后区分界面提示和 Git 原文（${text}）`, async t => {
  const proposal = { proposalId: 'feedback', status, command: 'git status' }
  t.mock.method(global, 'fetch', async () => ({ json: async () => ({ ok: true, proposal, ...result }) }))
  const ui = stashHarness(() => {}, 'GitDock')
  ui.props.timeoutFn = () => () => {}
  try {
    await ui.render(); await ui.render()
    assert.equal(ui.nodes().find(node => node.args[2] === text)?.args[0], tag)
  } finally { ui.cleanup() }
})

const retryMessage = '该提议执行失败；如需重试，请创建新的提议'
for (const [scenario, status, output, showHint] of [
  ['重新打开', 'failed', {}, true],
  ['仅有重试提示', 'pending', {}, true],
  ['提示与 Git 输出并存', 'pending', { stdout: ' M src/app.ts\n' }, true],
  ['错误与 Git 原文相同', 'pending', { stderr: retryMessage }, false],
]) test(`建议失败后区分重试提示和 Git 原文（${scenario}）`, async t => {
  const proposal = { proposalId: 'failed-feedback', status, command: 'git status' }
  t.mock.method(global, 'fetch', async (_url, { body }) => ({
    json: async () => JSON.parse(body).action === 'execute' ? { ok: false, error: retryMessage, ...output } : { ok: true, proposal },
  }))
  const ui = stashHarness(() => {}, 'GitDock')
  ui.props.onFailure = () => {}
  try {
    await ui.render(); await ui.render()
    if (status === 'pending') { ui.button('直接执行').args[1].onClick(); await ui.render() }
    for (const [language, hint] of [['zh-CN', retryMessage], ['en', 'This proposal failed. Create a new proposal to retry.']]) {
      ui.setLanguage(language); await ui.render()
      const nodes = ui.nodes()
      assert.ok(nodes.some(node => node.args[0] === 'code' && node.args[2] === proposal.command))
      assert.equal(nodes.some(node => ['div', 'span'].includes(node.args[0]) && node.args[2] === hint), showHint)
      assert.deepEqual(nodes.filter(node => node.args[0] === 'pre').map(node => node.args[2]), Object.values(output))
    }
  } finally { ui.cleanup() }
})

test('建议状态保留风险确认，成功反馈显示后不能在轮询前重复执行', async t => {
  let resolveExecution, executions = 0
  const proposal = { proposalId: 'ui-feedback', status: 'pending', risk: 'hard', command: 'git reset --hard HEAD', steps: [], copied: false }
  t.mock.method(global, 'fetch', async (_url, options) => {
    const request = JSON.parse(options.body)
    if (request.action === 'execute') {
      executions++
      assert.equal(request.confirm, true)
      return new Promise(resolve => { resolveExecution = body => resolve({ json: async () => body }) })
    }
    return { json: async () => ({ ok: true, proposal }) }
  })
  const ui = stashHarness(() => {}, 'GitDock')
  ui.props.timeoutFn = () => () => {}
  ui.props.onFailure = () => {}
  try {
    await ui.render(); await ui.render()
    assert.equal(ui.button('确认并直接执行').args[1].disabled, true)
    ui.nodes().find(node => node.args[1]?.type === 'checkbox').args[1].onChange({ target: { checked: true } })
    await ui.render()
    ui.button('确认并直接执行').args[1].onClick(); await ui.render()
    assert.equal(ui.button('执行中…').args[1]['aria-busy'], true)
    assert.equal(ui.button('复制命令（手动执行）').args[1].disabled, true)
    resolveExecution({ ok: true, stdout: '' }); await ui.render(); await ui.render()
    assert.ok(ui.nodes().some(node => node.args[0] === 'div' && node.args[2] === '（无输出）'))
    assert.equal(ui.button('已执行').args[1].disabled, true)
    assert.ok(ui.nodes().some(node => node.args[1]?.className === 'gg-proposal-status' && node.args[2] === '已完成'))
    ui.button('已执行').args[1].onClick(); await ui.render()
    assert.equal(executions, 1)
  } finally { ui.cleanup() }
})

test('放弃建议后立即刷新，旧轮询和验证回包不能覆盖新建议', async t => {
  const old = Promise.withResolvers(), verify = Promise.withResolvers()
  const proposal = { proposalId: 'old', copied: true, command: 'git status' }
  let poll, reads = 0, signal
  t.mock.method(global, 'fetch', async (_, options) => {
    const { action } = JSON.parse(options.body)
    if (action === 'verify') return verify.promise
    if (action === 'dismiss') return Response.json({ ok: true })
    if (++reads === 2) { signal = options.signal; return old.promise }
    return Response.json({ ok: true, proposal: reads === 1 ? proposal : { proposalId: 'new', command: 'git diff' } })
  })
  const ui = stashHarness(null, 'GitDock')
  t.after(ui.cleanup)
  ui.props.intervalFn = fn => { poll = fn }
  ui.props.timeoutFn = () => () => {}
  await ui.render(); await ui.render()
  ui.button('重新检测').args[1].onClick()
  poll()
  ui.button('放弃建议').args[1].onClick()
  await ui.render(); await ui.render()
  assert.equal(reads, 3)
  old.resolve(Response.json({ ok: true, proposal }))
  verify.resolve(Response.json({ ok: true, verified: true }))
  await ui.render(); await ui.render()
  assert.ok(ui.button('直接执行'))
  assert.ok(ui.nodes().some(node => node.args[2] === 'git diff'))
  assert.equal(signal?.aborted, true)
})

test('复制前确认建议仍属于当前工作目录，剪贴板拒绝时不标记已复制', async t => {
  const proposal = { proposalId: 'copy', status: 'pending', command: 'git status' }
  const writes = []
  let current = proposal, denied = false, marked = 0
  t.mock.getter(globalThis, 'navigator', () => ({ clipboard: { async writeText(text) {
    if (denied) throw new Error('denied')
    writes.push(text)
  } } }))
  t.mock.method(global, 'fetch', async (_, options) => {
    if (JSON.parse(options.body).action === 'mark-copied') marked++
    return { json: async () => ({ ok: true, proposal: await current }) }
  })
  const ui = stashHarness(null, 'GitDock')
  t.after(ui.cleanup)
  await ui.render(); await ui.render()
  const copy = async () => { ui.button('复制命令（手动执行）').args[1].onClick(); await ui.render(); await ui.render() }
  denied = true
  await copy()
  assert.equal(marked, 0)
  denied = false
  await copy()
  assert.equal(marked, 1)
  const pending = Promise.withResolvers()
  current = pending.promise
  const oldCopy = ui.button('复制命令（手动执行）').args[1].onClick()
  await ui.render()
  current = proposal
  for (const id of ['other', 'stash-ui']) {
    ui.props.sessionId = id
    await ui.render(); await ui.render()
  }
  pending.resolve(proposal)
  await oldCopy
  current = null
  await copy()
  assert.deepEqual(writes, ['git status'])
  assert.equal(marked, 1)
})

test('变更页按显示的工作树提交请求，目录变化后只刷新，不自动重试', async t => {
  const previous = global.window
  global.window = { setTimeout, clearTimeout }
  const ui = stashHarness(null, 'GitChangesTab')
  ui.props.onFailure = () => {}
  t.after(() => {
    ui.cleanup()
    if (previous === undefined) delete global.window
    else global.window = previous
  })
  const targets = []
  let worktreeId = 'a'
  t.mock.method(global, 'fetch', async (_, { body }) => {
    const request = JSON.parse(body)
    if (request.action === 'unstage-all') {
      targets.push(request.expectedWorktreeId)
      if (request.expectedWorktreeId !== worktreeId) return Response.json({ ok: false, code: 'STATE_CONFLICT', reason: 'WORKTREE_CHANGED', message: '目录已切换' })
    }
    return Response.json({ ok: true, data: { worktreeId, topLevel: '/' + worktreeId, files: [] } })
  })
  await ui.render(); await ui.render()
  worktreeId = 'b'
  await ui.button('全部取消暂存').args[1].onClick()
  await ui.render(); await ui.render()
  assert.deepEqual(targets, ['a'])
  assert.ok(ui.nodes().some(node => node.args[1]?.role === 'alert' && node.args[2] === '目录已切换'))
  await ui.button('全部取消暂存').args[1].onClick()
  assert.deepEqual(targets, ['a', 'b'])
})

test('变更文件暂存、取消暂存后跟随 Diff 分组，提交后清空旧 Diff 并丢弃迟到响应', async () => {
  let files = [{ path: 'a.txt', indexStatus: ' ', workTreeStatus: 'M' }]
  let refresh, worktreeId = 'a'
  const requests = []
  let lateDiff
  let deferDiff = false
  const originalFetch = global.fetch
  global.fetch = async (_url, options) => {
    const request = JSON.parse(options.body)
    requests.push(request)
    if (request.action === 'get-diff') {
      if (deferDiff) return new Promise(resolve => { lateDiff = () => resolve({ json: async () => ({ ok: true, data: { diff: '+late stale diff' } }) }) })
      return { json: async () => ({ ok: true, data: { diff: request.staged ? '+staged content' : '+unstaged content' } }) }
    }
    if (request.action === 'stage-paths') files = [{ ...files[0], indexStatus: 'M', workTreeStatus: ' ' }]
    if (request.action === 'unstage-paths') files = [{ ...files[0], indexStatus: ' ', workTreeStatus: 'M' }]
    if (request.action === 'commit') files = []
    return { json: async () => ({ ok: true, data: { files, branch: 'main', topLevel: '/test', worktreeId } }) }
  }
  const ui = stashHarness(() => { throw new Error('Unexpected injected RPC') }, 'GitChangesTab')
  ui.props.intervalFn = fn => { refresh = fn }
  ui.props.onFailure = result => assert.fail(JSON.stringify(result))
  const title = () => ui.nodes().find(node => node.args[1]?.className === 'gg-intent').args[2]
  const select = () => ui.nodes().find(node => node.args[1]?.className === 'gg-file-path').args[1].onClick()
  try {
    await ui.render(); await ui.render()
    select()
    await ui.render(); await ui.render()
    await refresh(); await ui.render()
    assert.equal(title(), 'a.txt（未暂存）')
    worktreeId = 'b'
    await refresh(); await ui.render()
    assert.equal(title(), '选择文件以查看差异')
    select(); await ui.render()
    ui.button('原始 Diff').args[1].onClick()
    await ui.render()
    await ui.button('暂存').args[1].onClick()
    await ui.render(); await ui.render()
    assert.equal(title(), 'a.txt（已暂存）')
    assert.equal(requests.filter(request => request.action === 'get-diff').at(-1).staged, true)
    assert.ok(ui.nodes().some(node => node.args[2] === '+staged content'))
    await ui.button('取消暂存').args[1].onClick()
    await ui.render(); await ui.render()
    assert.equal(title(), 'a.txt（未暂存）')
    assert.equal(requests.filter(request => request.action === 'get-diff').at(-1).staged, false)
    await ui.button('暂存').args[1].onClick()
    await ui.render(); await ui.render()
    ui.nodes().find(node => node.args[1]?.id === 'gg-commit-message').args[1].onChange({ target: { value: 'commit' } })
    await ui.render()
    deferDiff = true
    select()
    await ui.button('提交').args[1].onClick()
    lateDiff()
    await ui.render(); await ui.render()
    assert.equal(title(), '选择文件以查看差异')
    assert.ok(ui.nodes().some(node => node.args[1]?.className === 'gg-diff-placeholder' && node.args[2] === '尚未选择文件。'))
    assert.ok(!ui.nodes().some(node => String(node.args[2]).includes('late stale diff')))
  } finally {
    ui.cleanup()
    global.fetch = originalFetch
  }
})

test('贮藏表单传递说明、精确文件选择及未跟踪选项，空选择不能提交', async () => {
  const files = [{ path: 'a.txt', indexStatus: ' ', workTreeStatus: 'M' }, { path: 'new.txt', indexStatus: '?', workTreeStatus: '?' }]
  const ui = stashHarness(async request => {
    if (request.action === 'get-stashes') return { ok: true, data: [] }
    if (request.action === 'get-summary') return { ok: true, data: { files } }
    if (request.action === 'create-stash') return { ok: true, data: { files: [] } }
    throw Error(request.action)
  })
  await ui.render(); await ui.render()
  const input = label => ui.nodes().find(node => node.args[1]?.['aria-label'] === label)
  input('贮藏说明').args[1].onChange({ target: { value: '我的说明' } })
  const include = ui.nodes().find(node => node.args[0] === 'input' && node.args[1]?.type === 'checkbox')
  include.args[1].onChange({ target: { checked: true } })
  await ui.render()
  ui.button('清空选择').args[1].onClick()
  await ui.render()
  assert.equal(ui.button('创建贮藏').args[1].disabled, true)
  const newFileLabel = ui.nodes().find(node => node.args[0] === 'label' && node.args[4]?.args?.[2] === 'new.txt')
  newFileLabel.args[2].args[1].onChange()
  await ui.render()
  ui.button('创建贮藏').args[1].onClick()
  // A second click before React renders must not send another mutation.
  ui.button('创建贮藏').args[1].onClick()
  await ui.render(); await ui.render()
  const mutations = ui.requests.filter(request => request.action === 'create-stash')
  assert.equal(mutations.length, 1)
  assert.deepStrictEqual(mutations[0].paths, ['new.txt'])
  assert.equal(mutations[0].includeUntracked, true)
  assert.equal(mutations[0].message, '我的说明')
  assert.ok(mutations[0].operationId)
  ui.cleanup()
})

test('贮藏详情支持文件审阅和原始 Diff，删除需确认且携带当前哈希', async () => {
  const stash = { selector: 'stash@{0}', hash: 'a'.repeat(40), subject: 'snapshot', author: 'test', date: 'today' }
  const file = { path: 'new.txt', status: 'A', untracked: true }
  const ui = stashHarness(async request => {
    if (request.action === 'get-stashes') return { ok: true, data: [stash] }
    if (request.action === 'get-summary') return { ok: true, data: { files: [] } }
    if (request.action === 'get-stash-detail') return { ok: true, data: { hash: stash.hash, files: [file] } }
    if (request.action === 'get-stash-diff') return { ok: true, data: { diff: '@@ -0,0 +1 @@\n+new', truncated: true } }
    if (request.action === 'drop-stash') return { ok: true, data: {} }
    throw Error(request.action)
  })
  await ui.render(); await ui.render()
  ui.nodes().find(node => node.args[1]?.className?.includes('gg-stash-select')).args[1].onClick()
  await ui.render(); await ui.render()
  assert.ok(ui.nodes().some(node => node.args[2] === 'review:@@ -0,0 +1 @@\n+new'))
  assert.ok(ui.nodes().some(node => node.args[2] === 'Diff 过大，内容已截断。'))
  ui.button('原始 Diff').args[1].onClick()
  await ui.render()
  assert.ok(ui.nodes().some(node => node.args[2] === 'raw:@@ -0,0 +1 @@\n+new'))
  const diffRequest = ui.requests.find(request => request.action === 'get-stash-diff')
  assert.equal(diffRequest.untracked, true)
  assert.equal(diffRequest.path, 'new.txt')
  ui.button('删除').args[1].onClick()
  await ui.render()
  assert.ok(!ui.requests.some(request => request.action === 'drop-stash'))
  ui.button('确认删除贮藏').args[1].onClick()
  await ui.render(); await ui.render()
  const drop = ui.requests.find(request => request.action === 'drop-stash')
  assert.equal(drop.hash, stash.hash)
  assert.equal(drop.selector, stash.selector)
  assert.equal(drop.confirmRisk, true)
  ui.cleanup()
})

test('快速切换贮藏时旧详情不能覆盖当前选择', async () => {
  const stashes = [0, 1].map(index => ({ selector: 'stash@{' + index + '}', hash: String(index).repeat(40), subject: 'stash ' + index }))
  let resolveOld
  const ui = stashHarness(async request => {
    if (request.action === 'get-stashes') return { ok: true, data: stashes }
    if (request.action === 'get-summary') return { ok: true, data: { files: [] } }
    if (request.action === 'get-stash-detail') {
      if (request.selector === stashes[0].selector) return new Promise(resolve => { resolveOld = resolve })
      return { ok: true, data: { hash: stashes[1].hash, files: [{ path: 'current.txt', status: 'M', untracked: false }] } }
    }
    if (request.action === 'get-stash-diff') return { ok: true, data: { diff: 'current diff' } }
    throw Error(request.action)
  })
  await ui.render(); await ui.render()
  const rows = () => ui.nodes().filter(node => node.args[0] === 'button' && node.args[1]?.className?.includes('gg-stash-select'))
  rows()[0].args[1].onClick()
  await ui.render()
  rows()[1].args[1].onClick()
  await ui.render(); await ui.render()
  resolveOld({ ok: true, data: { files: [{ path: 'old.txt', status: 'D', untracked: false }] } })
  await ui.render(); await ui.render()
  assert.ok(ui.button('M · current.txt'))
  assert.ok(!ui.button('D · old.txt'))
  assert.equal(ui.requests.filter(request => request.action === 'get-stash-diff').length, 1)
  ui.cleanup()
})

function mergeHarness(rpc) { return stashHarness(rpc, 'GitMergeTab') }

test('提交修正预填完整说明，要求确认，携带快照并防止双击重复执行', async () => {
  const state = { head: 'a'.repeat(40), branch: 'main', message: '标题\n\n正文', parents: ['b'.repeat(40)], token: 'snapshot', staged: true, dirty: true, blocked: false }
  const ui = stashHarness(async request => request.action === 'get-commit-edit-state'
    ? { ok: true, data: state } : { ok: true, data: { operation: null, files: [] } }, 'GitCommitActions')
  await ui.render(); await ui.render()
  ui.button('修改最近提交说明').args[1].onClick()
  await ui.render()
  const input = ui.nodes().find(node => node.args[1]?.['aria-label'] === '新的提交说明')
  assert.equal(input.args[1].value, state.message)
  assert.equal(ui.button('确认修改最近提交说明').args[1].disabled, true)
  input.args[1].onChange({ currentTarget: { value: 'new\n\nbody' } })
  ui.nodes().find(node => node.args[1]?.type === 'checkbox').args[1].onChange({ currentTarget: { checked: true } })
  await ui.render()
  ui.button('确认修改最近提交说明').args[1].onClick()
  ui.button('确认修改最近提交说明').args[1].onClick()
  await ui.render(); await ui.render()
  const requests = ui.requests.filter(request => request.action === 'amend-message')
  assert.equal(requests.length, 1)
  assert.equal(requests[0].message, 'new\n\nbody')
  assert.equal(requests[0].token, state.token)
  assert.equal(requests[0].confirmRisk, true)
  assert.equal(ui.nodes().find(node => node.args[1]?.role === 'status').args[1].className, 'gg-idletext')
  ui.cleanup()
})

test('历史合并提交只提供 Revert，主线选择必填，冲突后切换到解决页', async () => {
  const state = { head: 'a'.repeat(40), branch: 'main', parents: [], token: 'snapshot', dirty: false, blocked: false }
  let conflicts = 0
  const ui = stashHarness(async request => request.action === 'get-commit-edit-state'
    ? { ok: true, data: state } : { ok: true, data: { operation: 'revert', files: [{ path: 'a.txt' }] } }, 'GitCommitActions')
  ui.props.hash = 'b'.repeat(40)
  ui.props.parents = ['c'.repeat(40), 'd'.repeat(40)]
  ui.props.onConflicts = () => { conflicts++ }
  await ui.render(); await ui.render()
  assert.equal(ui.button('修改最近提交说明'), undefined)
  ui.button('Revert 此提交').args[1].onClick()
  await ui.render()
  const check = () => ui.nodes().find(node => node.args[1]?.type === 'checkbox').args[1].onChange({ currentTarget: { checked: true } })
  check(); await ui.render()
  assert.equal(ui.button('确认Revert 此提交').args[1].disabled, true)
  ui.nodes().find(node => node.args[1]?.['aria-label'] === '主线父提交').args[1].onChange({ currentTarget: { value: '2' } })
  await ui.render()
  assert.equal(ui.button('确认Revert 此提交').args[1].disabled, true)
  check(); await ui.render()
  assert.equal(ui.button('确认Revert 此提交').args[1].disabled, false)
  ui.button('确认Revert 此提交').args[1].onClick()
  await ui.render(); await ui.render()
  const request = ui.requests.find(request => request.action === 'revert-commit')
  assert.equal(request.hash, ui.props.hash)
  assert.equal(request.mainline, 2)
  assert.equal(conflicts, 1)
  ui.cleanup()
})

test('根提交禁用 soft 撤销，无暂存改动禁用补充，脏工作区禁用 Revert', async () => {
  const state = { head: 'a'.repeat(40), branch: 'main', message: 'root', parents: [], token: 'snapshot', staged: false, dirty: true, blocked: false }
  const ui = stashHarness(async () => ({ ok: true, data: state }), 'GitCommitActions')
  ui.props.hash = state.head
  await ui.render(); await ui.render()
  assert.equal(ui.button('撤销最近提交但保留修改').args[1].disabled, true)
  assert.equal(ui.button('补充最近提交').args[1].disabled, true)
  assert.equal(ui.button('Revert 此提交').args[1].disabled, true)
  assert.equal(ui.button('修改最近提交说明').args[1].disabled, false)
  ui.cleanup()
})

test('提交操作刷新忽略旧响应，失败显示诊断并重置确认', async () => {
  let resolveOld
  let reads = 0
  const state = { head: 'a'.repeat(40), branch: 'main', message: 'message', parents: ['b'.repeat(40)], token: 'new', staged: true, blocked: false }
  const ui = stashHarness(async request => {
    if (request.action === 'get-commit-edit-state') {
      if (++reads === 1) return new Promise(resolve => { resolveOld = resolve })
      return { ok: true, data: state }
    }
    return { ok: false, code: 'STATE_CONFLICT', message: '暂存区已变化', diagnostics: 'diagnostic details' }
  }, 'GitCommitActions')
  await ui.render()
  ui.button('刷新操作状态').args[1].onClick()
  await ui.render(); await ui.render()
  resolveOld({ ok: true, data: { ...state, token: 'old', head: 'c'.repeat(40) } })
  await ui.render()
  ui.button('补充最近提交').args[1].onClick(); await ui.render()
  ui.nodes().find(node => node.args[1]?.type === 'checkbox').args[1].onChange({ currentTarget: { checked: true } })
  await ui.render()
  ui.button('确认补充最近提交').args[1].onClick(); await ui.render(); await ui.render()
  assert.equal(ui.requests.find(request => request.action === 'amend-commit').token, 'new')
  assert.ok(ui.nodes().some(node => node.args[2] === '暂存区已变化'))
  assert.ok(ui.nodes().some(node => node.args[0] === 'code' && node.args[2] === 'diagnostic details'))
  assert.equal(ui.nodes().find(node => node.args[1]?.role === 'status').args[1].className, 'gg-workbench-error')
  assert.equal(ui.button('确认补充最近提交'), undefined)
  ui.cleanup()
})

test('合并界面要求有效预览，拒绝过期响应，携带模式和快照并防止重复执行', async () => {
  let resolveOld
  const preview = { branch: 'main', target: 'refs/heads/incoming', head: 'a'.repeat(40), sourceHead: 'b'.repeat(40), token: 'snapshot', base: 'a'.repeat(40), canFastForward: false, alreadyMerged: false, commits: [{ hash: 'b'.repeat(40), subject: 'incoming', author: 'test' }], files: ['a.txt'], diff: '+incoming', commitsTruncated: false, filesTruncated: false, diffTruncated: false }
  const ui = mergeHarness(async request => {
    if (request.action === 'get-branches') return { ok: true, data: { branches: [{ name: 'main', current: true }, { name: 'incoming', current: false }], remotes: [{ name: 'origin/incoming' }], tags: [] } }
    if (request.action === 'get-conflicts') return { ok: true, data: { operation: null, files: [], operationToken: 'state' } }
    if (request.action === 'get-merge-preview') {
      if (request.target.startsWith('refs/remotes/')) return new Promise(resolve => { resolveOld = resolve })
      return { ok: true, data: preview }
    }
    if (request.action === 'merge-branch') return { ok: true, data: { operation: 'merge', files: [{ path: 'a.txt' }], operationToken: 'merge' } }
    throw Error(request.action)
  })
  let conflicts = 0
  ui.props.onConflicts = () => { conflicts++ }
  const select = label => ui.nodes().find(node => node.args[1]?.['aria-label'] === label)
  await ui.render(); await ui.render()
  assert.equal(ui.button('执行合并').args[1].disabled, true)
  const source = select('源分支')
  assert.ok(JSON.stringify(source).includes('refs/remotes/origin/incoming'))
  assert.ok(!JSON.stringify(source).includes('refs/heads/main'))
  source.args[1].onChange({ currentTarget: { value: 'refs/remotes/origin/incoming' } })
  await ui.render()
  ui.button('预览提交与差异').args[1].onClick()
  await ui.render()
  select('源分支').args[1].onChange({ currentTarget: { value: 'refs/heads/incoming' } })
  await ui.render()
  resolveOld({ ok: true, data: { ...preview, target: 'refs/remotes/origin/incoming' } })
  await ui.render(); await ui.render()
  assert.equal(ui.button('执行合并').args[1].disabled, true)
  ui.button('预览提交与差异').args[1].onClick()
  await ui.render(); await ui.render()
  assert.equal(ui.button('执行合并').args[1].disabled, false)
  select('合并方式').args[1].onChange({ currentTarget: { value: 'ff-only' } })
  await ui.render()
  assert.equal(ui.button('执行合并').args[1].disabled, true)
  select('合并方式').args[1].onChange({ currentTarget: { value: 'squash' } })
  await ui.render()
  ui.button('执行合并').args[1].onClick()
  ui.button('执行合并').args[1].onClick()
  await ui.render(); await ui.render()
  const mutations = ui.requests.filter(request => request.action === 'merge-branch')
  assert.equal(mutations.length, 1)
  assert.equal(mutations[0].mode, 'squash')
  assert.equal(mutations[0].token, preview.token)
  assert.equal(mutations[0].target, preview.target)
  assert.equal(conflicts, 1)
  ui.cleanup()
})

test('压缩合并可完成或中止，存在冲突时阻止完成，中止必须确认', async () => {
  let conflicts = [{ path: 'a.txt' }]
  const ui = mergeHarness(async request => {
    if (request.action === 'get-branches') return { ok: true, data: { branches: [{ name: 'main', current: true }], remotes: [], tags: [] } }
    if (request.action === 'get-conflicts') return { ok: true, data: { operation: 'merge', mergeMode: 'squash', files: conflicts, operationToken: 'squash-state' } }
    if (request.action === 'finish-operation') return { ok: true, data: { operation: null, files: [], operationToken: 'done' } }
    throw Error(request.action)
  })
  await ui.render(); await ui.render()
  assert.equal(ui.button('完成合并').args[1].disabled, true)
  assert.equal(ui.button('中止合并').args[1].disabled, true)
  conflicts = []
  ui.button('刷新').args[1].onClick()
  await ui.render(); await ui.render()
  assert.equal(ui.button('完成合并').args[1].disabled, false)
  const checkbox = ui.nodes().find(node => node.args[0] === 'input' && node.args[1]?.type === 'checkbox')
  checkbox.args[1].onChange({ currentTarget: { checked: true } })
  await ui.render()
  assert.equal(ui.button('中止合并').args[1].disabled, false)
  ui.button('中止合并').args[1].onClick()
  await ui.render(); await ui.render()
  const request = ui.requests.find(request => request.action === 'finish-operation')
  assert.equal(request.mode, 'abort')
  assert.equal(request.token, 'squash-state')
  assert.equal(request.confirmRisk, true)
  assert.equal(ui.nodes().find(node => node.args[1]?.role === 'status').args[1].className, 'gg-idletext')
  ui.cleanup()
})

test('Windows 同步时 sh.exe 初始化错误直接提示，轮询恢复不自动分析，手动分析后显示新回复', async t => {
  const failure = { code: 'WINDOWS_SIGNAL_PIPE', command: 'git push origin main', message: 'push failed', stderr: 'Win32 error 5' }
  const requests = []
  const raced = Promise.withResolvers()
  let poll, proposal = null
  let chat = { running: false, reply: '上一条回复', error: '上一次错误' }
  t.mock.method(global, 'fetch', async (_, options) => {
    const request = JSON.parse(options.body)
    if (request.action === 'state') return { json: async () => ({ ok: true, proposal, chat }) }
    requests.push(request)
    if (requests.length === 1) return raced.promise
    return { json: async () => ({ ok: true }) }
  })
  const ui = stashHarness(null, 'GitWorkbenchPanel')
  t.after(ui.cleanup)
  Object.assign(ui.props, { renderChat: () => null, intervalFn: fn => { poll = fn } })
  const text = () => ui.nodes().map(node => node.args[2]).filter(value => typeof value === 'string').join('\n')
  await ui.render(); await ui.render()
  const child = ui.nodes().find(node => node.args[1]?.onFailure)
  child.args[1].onFailure({ ok: false, code: 'GIT_FAILED', failure, analysis: { proposalId: 'direct' } })
  await ui.render(); await ui.render()
  assert.match(text(), /Windows 沙箱.*sh\.exe.*信号管道/)
  assert.match(text(), /本地目录.*HTTP.*系统终端/)
  assert.match(text(), /git push origin main/)
  assert.match(text(), /Win32 error 5/)
  assert.doesNotMatch(text(), /上一条回复|上一次错误/)
  assert.ok(ui.button('重新分析'))

  proposal = { proposalId: 'restored', status: 'failed', needsAgentAnalysis: true, failure: { ...failure, code: 'WINDOWS_MSYS_INIT', stderr: '0xC0000022' } }
  chat.running = true
  poll(); await ui.render(); await ui.render()
  assert.match(text(), /Windows 沙箱.*sh\.exe.*MSYS/)
  assert.match(text(), /Git 助手正忙/)
  assert.equal(ui.button('重新分析').args[1].disabled, true)
  assert.ok(!ui.button('取消分析'))
  ui.button('EN').args[1].onClick()
  poll(); await ui.render(); await ui.render()
  assert.match(text(), /Windows sandbox.*sh\.exe.*MSYS/)
  assert.match(text(), /Git assistant is busy/)
  assert.doesNotMatch(text(), /signal pipe/)
  assert.match(text(), /local directory.*HTTP.*system terminal/)
  assert.doesNotMatch(text(), /上一条回复|上一次错误/)
  assert.deepEqual(requests, [])
  chat.running = false
  poll(); await ui.render(); await ui.render()
  assert.equal(ui.button('Retry analysis').args[1].disabled, false)
  ui.button('Retry analysis').args[1].onClick()
  await ui.render()
  assert.ok(!ui.button('Cancel analysis'))
  raced.resolve(Response.json({ ok: false, error: 'Git 助手正忙，请稍后重新分析。' }))
  await ui.render(); await ui.render()
  assert.match(text(), /Git assistant is busy/)
  assert.ok(!ui.button('Cancel analysis'))
  ui.button('Retry analysis').args[1].onClick()
  await ui.render(); await ui.render()
  const retry = { action: 'request-analysis', sessionId: ui.props.sessionId, proposalId: 'restored', retry: true }
  assert.deepEqual(requests, [retry, retry])
  assert.doesNotMatch(text(), /上一条回复|上一次错误/)
  proposal.analysisRequestedAt = Date.now()
  chat = { running: false, reply: '手动分析结果' }
  poll(); await ui.render(); await ui.render()
  assert.match(text(), /手动分析结果/)
  assert.doesNotMatch(text(), /Windows sandbox/)
  assert.equal(requests.length, 2)
})

test('建议页聊天默认折叠，错误自动分析一次，展示追问，取消后不重启并允许重试', async t => {
  const slots = [], effects = [], requests = []
  let cursor = 0, tree, poll
  const component = loadClientPlugin({
    useState(initial) { const i = cursor++; if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial; return [slots[i], value => { slots[i] = typeof value === 'function' ? value(slots[i]) : value }] },
    useRef(initial) { const i = cursor++; return slots[i] ?? (slots[i] = { current: initial }) },
    useEffect(effect, deps = []) { const i = cursor++, before = slots[i]; if (!before || deps.some((x, n) => !Object.is(x, before.deps[n]))) effects.push(() => { before?.cleanup?.(); slots[i] = { deps, cleanup: effect() } }) },
  }).__testing.GitWorkbenchPanel
  const proposal = { proposalId: 'failure-ui', status: 'failed', needsAgentAnalysis: true, failure: { command: 'git switch missing', message: 'invalid reference' } }
  const automatic = Promise.withResolvers()
  let running = false, reply = ''
  t.mock.method(global, 'fetch', async (_, options) => {
    const request = JSON.parse(options.body); requests.push(request)
    if (request.action === 'request-analysis') {
      proposal.analysisRequestedAt = Date.now()
      delete proposal.analysisCancelledAt
      running = true
      if (!request.retry) return automatic.promise
    }
    if (request.action === 'cancel-analysis') { proposal.analysisCancelledAt = Date.now(); running = false; reply = '' }
    return { json: async () => request.action === 'state' ? { ok: true, proposal, chat: { running, reply } } : { ok: true } }
  })
  const props = { sessionId: 'main-ui', close() {}, renderChat: expanded => ({ args: ['chat', { hidden: !expanded }] }), intervalFn: fn => { poll = fn; return () => {} } }
  const render = async () => { cursor = 0; tree = component(props); while (effects.length) effects.shift()(); await new Promise(resolve => setImmediate(resolve)) }
  const nodes = value => !value ? [] : Array.isArray(value) ? value.flatMap(nodes) : value.args ? [value, ...value.args.slice(2).flatMap(nodes)] : []
  const button = name => nodes(tree).find(node => node.args[0] === 'button' && node.args[2] === name)
  try {
    await render(); await render(); await render()
    assert.equal(requests.filter(r => r.action === 'request-analysis').length, 1)
    assert.equal(nodes(tree).find(n => n.args[0] === 'chat').args[1].hidden, true)
    assert.ok(button('取消分析'))
    automatic.resolve(Response.json({ ok: true }))
    poll(); await render(); await render()
    assert.equal(requests.filter(r => r.action === 'request-analysis').length, 1)
    button('取消分析').args[1].onClick(); await render(); poll(); await render(); await render()
    assert.ok(button('重新分析')); assert.equal(requests.filter(r => r.action === 'request-analysis').length, 1)
    button('重新分析').args[1].onClick(); await render(); await render()
    assert.equal(requests.filter(r => r.action === 'request-analysis').length, 2)
    running = false; reply = '想新建分支还是切换远程分支？'; poll(); await render(); await render()
    assert.ok(nodes(tree).some(n => n.args[2] === reply))
    button('展开聊天 / 补充信息').args[1].onClick(); await render()
    assert.equal(nodes(tree).find(n => n.args[0] === 'chat').args[1].hidden, false)
    assert.ok(nodes(tree).some(n => n.args[1]?.['aria-label'] === '命令日志'))
  } finally { for (const slot of slots) slot?.cleanup?.() }
})
