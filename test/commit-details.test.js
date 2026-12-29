'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { helpers } = require('../lib')
const { createRepo, cleanup, makeShell } = require('./helpers')

test('提交详情保留特殊文件名，并正确对应重命名和二进制统计', async () => {
  const dir = createRepo()
  const git = (args, input) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', input }).trim()
  // Build real Git trees without checking out paths Windows cannot represent.
  function commit(files, parent) {
    const entries = Object.entries(files).map(([name, content]) => {
      const blob = git(['hash-object', '-w', '--stdin'], content)
      return '100644 blob ' + blob + '\t' + name + '\0'
    })
    const tree = git(['mktree', '-z'], entries.join(''))
    return git(['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', 'special paths'])
  }
  const repository = new helpers.GitRepositoryService(makeShell(dir))
  const oldName = '中文 "引号"\t旧文件.txt'
  const newName = '新文件\n带换行.txt'
  try {
    const content = 'one\ntwo\nthree\n'
    const first = commit({ [oldName]: content, 'a.txt': 'hello\n' })
    const root = await repository.getCommitDetail(dir, first)
    assert.equal(root.ok, true)
    assert.deepEqual(root.data.files.find(file => file.path === oldName), {
      status: 'A', path: oldName, additions: 3, deletions: 0,
    })
    const second = commit({ [newName]: content, 'a.txt': 'hello\nextra\n', '二进制.dat': Buffer.from([0, 1, 2]) }, first)
    const result = await repository.getCommitDetail(dir, second)
    assert.equal(result.ok, true)
    assert.deepEqual(result.data.files.find(file => file.path === newName), {
      status: 'R100', path: newName, previousPath: oldName, additions: 0, deletions: 0,
    })
    assert.deepEqual(result.data.files.find(file => file.path === 'a.txt'), {
      status: 'M', path: 'a.txt', additions: 1, deletions: 0,
    })
    assert.deepEqual(result.data.files.find(file => file.path === '二进制.dat'), {
      status: 'A', path: '二进制.dat', additions: null, deletions: null,
    })
    assert.deepEqual(result.data.totals, { files: 3, additions: 1, deletions: 0, binary: 1 })
  } finally { cleanup(dir) }
})
