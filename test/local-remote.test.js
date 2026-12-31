'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { helpers } = require('../lib')
const { createRepo, cleanup } = require('./helpers')

test('Windows 本地 Fetch、快进 Pull 和 Push 各连接一次，保留传输结果并清理助手', {
  skip: process.platform !== 'win32',
}, async t => {
  const cwd = createRepo()
  t.after(() => cleanup(cwd))
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  const remote = '.git/remote space.git'
  git('init', '--bare', '-q', remote)
  git('remote', 'add', 'zeta/team', remote)
  const temp = path.join(cwd, '.git', 't')
  fs.mkdirSync(temp)
  const trace = cwd + '/.git/trace'
  const env = { ...process.env, TMP: temp, TEMP: temp, TMPDIR: temp, GIT_TRACE2_EVENT: trace }
  delete env.GIT_EXEC_PATH
  const blocked = { exitCode: 128, stderr: { text: "sh.exe: *** fatal error - couldn't create signal pipe, Win32 error 5\nfatal: Could not read from remote repository." } }
  let setup = ''
  const service = new helpers.GitRepositoryService({
    program: { dialect: 'pwsh' }, resolve: spec => spec,
    run: async ({ stdin }) => {
      if (!stdin) return blocked
      const text = execFileSync(process.execPath, ['-'], { cwd, env, input: setup + stdin, encoding: 'utf8' })
      return { exitCode: 0, stdout: { text } }
    },
  })
  const sync = async (command, receive, upload = 0) => {
    fs.writeFileSync(trace, '')
    const result = await service.run(cwd, command, 30000, 100000, undefined, { mode: 'workspace-write' })
    const events = fs.readFileSync(trace, 'utf8').split('\n').filter(Boolean).map(JSON.parse)
    assert.equal(events.filter(e => e.event === 'cmd_name' && e.name === 'receive-pack').length, receive)
    assert.equal(events.filter(e => e.event === 'cmd_name' && e.name === 'upload-pack').length, upload)
    assert.deepEqual(fs.readdirSync(temp), [])
    return result
  }
  assert.equal((await sync('git push -u zeta/team main', 1)).exitCode, 0)
  const head = () => git('-C', remote, 'rev-parse', 'refs/heads/main')
  const advance = () => {
    const tip = git('-C', remote, '-c', 'user.name=test', '-c', 'user.email=test@example.com',
      'commit-tree', 'main^{tree}', '-p', 'main', '-m', 'advance')
    git('-C', remote, 'update-ref', 'refs/heads/main', tip)
    return tip
  }
  const initial = head(), fetched = advance()
  assert.equal((await sync('git fetch zeta/team', 0, 1)).exitCode, 0)
  assert.equal(git('rev-parse', '@{upstream}'), fetched)
  assert.equal(git('rev-parse', 'HEAD'), initial)
  const pulled = advance()
  assert.equal((await sync('git pull --ff-only', 0, 1)).exitCode, 0)
  assert.equal(git('rev-parse', 'HEAD'), pulled)

  git('commit', '--allow-empty', '-qm', 'cleanup')
  setup = `{
    const fs = require('node:fs'), remove = fs.rmdirSync
    fs.rmdirSync = () => { fs.rmdirSync = remove; throw Object.assign(Error('busy'), { code: 'EBUSY' }) }
  }\n`
  assert.equal((await sync('git push', 1)).exitCode, 0)
  assert.equal(head(), git('rev-parse', 'HEAD'))
  setup = ''
  fs.writeFileSync(path.join(cwd, '.git/hooks/pre-push'), "#!/usr/bin/node\nrequire('node:fs').writeSync(2, Buffer.alloc(1100000, 65))\n", { mode: 0o755 })
  git('commit', '--allow-empty', '-qm', 'verbose')
  assert.equal((await sync('git push', 1)).exitCode, 0)

  // Fail only the stdout read after the real push. Stderr must remain available.
  setup = `{
    const cp = require('node:child_process'), spawn = cp.spawnSync
    const fs = require('node:fs'), stat = fs.fstatSync
    cp.spawnSync = (cmd, args, options) => {
      const result = spawn(cmd, args, options)
      if (args.includes('push')) fs.fstatSync = fd => {
        if (fd === options.stdio[1]) throw Error('EIO')
        return stat(fd)
      }
      return result
    }
  }\n`
  git('commit', '--allow-empty', '-qm', 'unreadable stdout')
  assert.equal((await sync('git push', 1)).exitCode, 0)
  const accepted = head()
  assert.equal(accepted, git('rev-parse', 'HEAD'))
  git('commit', '--allow-empty', '-qm', 'new')
  git('-C', remote, 'config', 'receive.hideRefs', 'refs/heads/main')
  const denied = await sync('git push', 1)
  assert.equal(denied.exitCode, 1)
  assert.ok(denied.stderr.text)
  setup = ''
  git('remote', 'set-url', '--add', '--push', 'zeta/team', remote)
  git('remote', 'set-url', '--add', '--push', 'zeta/team', remote)
  assert.equal(await sync('git push', 0), blocked)
  assert.equal(head(), accepted)
  git('config', 'remote.team.lock.url', remote)
  git('config', 'remote.team.lock.fetch', '+refs/heads/main:refs/remotes/demo/main')
  git('config', 'branch.main.remote', 'team.lock')
  assert.equal(await sync('git pull --ff-only', 0), blocked)
})
