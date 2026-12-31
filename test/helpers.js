'use strict'
/**
 * Test helpers for packaged assets, the Harness shell and temporary repositories.
 */
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

// Windows' bash.exe may launch WSL with a different filesystem. Use the POSIX
// shell shipped with the same Git for Windows that created the test repository.
const gitShell = process.platform === 'win32'
  ? path.resolve(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), '../../../usr/bin/sh.exe')
  : undefined
const shellPath = gitShell && fs.existsSync(gitShell) ? gitShell : 'bash'

// Use the published file list as an independent check on the client and host.
function workbenchFont() {
  const fonts = require('../package.json').files.filter(file => /^assets\/fonts\/[^/]+\.ttf$/.test(file))
  assert.equal(fonts.length, 1, 'package.json 应声明一个工作台 TTF 字体文件')
  return { asset: fonts[0], url: 'lazygit/fonts/' + path.basename(fonts[0]) }
}

/**
 * Minimal shell adapter with the Harness resolve-to-run shape.
 * @param {string} cwd Default working directory.
 */
function makeShell(cwd) {
  return {
    resolve: (req) => ({
      ...req,
      workdir: req.workdir || cwd,
      timeoutMs: req.timeoutMs || 30000,
      stdoutMaxBytes: req.stdoutMaxBytes || 2 * 1024 * 1024,
      sandboxPolicy: undefined,
    }),
    run: async (spec) => {
      try {
        const stdout = execFileSync(shellPath, ['-c', spec.command], {
          cwd: spec.workdir || cwd,
          encoding: 'utf8',
          maxBuffer: 4 * 1024 * 1024,
          input: spec.stdin,
          stdio: [spec.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        })
        return { exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: spec.timeoutMs, stdout: { text: stdout }, stderr: { text: '' } }
      } catch (err) {
        return {
          exitCode: err.status == null ? -1 : err.status,
          signal: err.signal || null,
          timedOut: false,
          aborted: false,
          timeoutMs: spec.timeoutMs,
          stdout: { text: String(err.stdout || '') },
          stderr: { text: String(err.stderr || '') },
        }
      }
    },
  }
}

/** Create a temporary Git repository with one initial commit and return its path. */
function createRepo() {
  // Match git rev-parse --show-toplevel on both Windows and POSIX.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-test-')).replaceAll(path.sep, '/')
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'test'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir })
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: dir })
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n')
  execFileSync('git', ['add', 'a.txt'], { cwd: dir })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir })
  return dir
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true })
}

module.exports = { makeShell, createRepo, cleanup, workbenchFont }
