'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { helpers } = require('../lib')
const { createRepo, cleanup } = require('./helpers')

test('Windows 真实本地传输只连接一次，拒绝推送和多地址时不重放，临时助手用完即删', {
  skip: process.platform !== 'win32',
}, async t => {
  const cwd = createRepo()
  t.after(() => cleanup(cwd))
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  const remote = '.git/remote space.git'
  git('init', '--bare', '-q', remote)
  git('remote', 'add', 'zeta/team', remote)
  const temp = fs.mkdtempSync(path.join(cwd, '.git', 'temp-'))
  const trace = cwd + '/.git/trace'
  const env = { ...process.env, TMP: temp, TEMP: temp, TMPDIR: temp, GIT_TRACE2_EVENT: trace }
  delete env.GIT_EXEC_PATH
  const blocked = { exitCode: 128, stderr: { text: "sh.exe: *** fatal error - couldn't create signal pipe, Win32 error 5\nfatal: Could not read from remote repository." } }
  const service = new helpers.GitRepositoryService({
    program: { dialect: 'pwsh' }, resolve: spec => spec,
    run: async ({ stdin }) => {
      if (!stdin) return blocked
      const text = execFileSync(process.execPath, ['-'], { cwd, env, input: stdin, encoding: 'utf8' })
      return { exitCode: 0, stdout: { text } }
    },
  })
  const push = async (command, expected) => {
    fs.writeFileSync(trace, '')
    const result = await service.run(cwd, command, 30000, 100000, undefined, { mode: 'workspace-write' })
    const events = fs.readFileSync(trace, 'utf8').split('\n').filter(Boolean).map(JSON.parse)
    assert.equal(events.filter(e => e.event === 'cmd_name' && e.name === 'receive-pack').length, expected)
    assert.deepEqual(fs.readdirSync(temp), [])
    return result
  }
  assert.equal((await push('git push -u zeta/team main', 1)).exitCode, 0)
  const initial = git('rev-parse', 'HEAD')
  git('commit', '--allow-empty', '-qm', 'new')
  git('-C', remote, 'config', 'receive.hideRefs', 'refs/heads/main')
  assert.notEqual((await push('git push', 1)).exitCode, 0)
  git('remote', 'set-url', '--add', '--push', 'zeta/team', remote)
  git('remote', 'set-url', '--add', '--push', 'zeta/team', remote)
  assert.equal(await push('git push', 0), blocked)
  assert.equal(git('-C', remote, 'rev-parse', 'refs/heads/main'), initial)
})
