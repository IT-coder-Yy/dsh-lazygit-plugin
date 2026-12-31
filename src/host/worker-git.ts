// This code runs inside the same sandbox as the worker, never in the host.
export function gitWorkerPrelude(windowsWorkspace: boolean): string {
  if (!windowsWorkspace) {
    return "const execGit = require('node:child_process').execFileSync.bind(null, 'git');\n"
  }

  // DSH's Windows sandbox blocks libuv named pipes. Use the session's private
  // temp directory and unlink each file before putting any Git data in it.
  return String.raw`
function execGit(args, { env, input, encoding, maxBuffer, keepStatus }) {
  const fs = require('node:fs');
  const fds = [];
  const open = () => {
    const file = require('node:path').join(require('node:os').tmpdir(), 'dsh-lazygit-' + require('node:crypto').randomUUID());
    const fd = fs.openSync(file, 'wx+', 0o600);
    fds.push(fd);
    fs.unlinkSync(file);
    return fd;
  };
  let overflow = false;
  const read = fd => {
    const size = fs.fstatSync(fd).size;
    if (size > maxBuffer) overflow = true;
    const data = Buffer.alloc(Math.min(size, maxBuffer));
    if (fs.readSync(fd, data, 0, data.length, 0) !== data.length) throw new Error('Git 输出不完整');
    return encoding ? data.toString(encoding) : data;
  };
  try {
    const stdin = input === undefined ? 'ignore' : open();
    if (input !== undefined && fs.writeSync(stdin, input, 0) !== Buffer.byteLength(input)) throw new Error('Git 输入不完整');
    const out = open(), err = open();
    // Git handles ':' internally. MSYS true.exe needs a pipe the sandbox denies.
    const result = require('node:child_process').spawnSync('git', args, {
      env: { ...(env ?? process.env), GIT_EDITOR: ':', GIT_SEQUENCE_EDITOR: ':' },
      stdio: [stdin, out, err], windowsHide: true,
    });
    if (result.error) throw result.error;
    // Keep the final Git status if either diagnostic stream cannot be read.
    const output = fd => {
      try { return read(fd); } catch (error) {
        if (!keepStatus || result.status == null) throw error;
        return '';
      }
    };
    const stdout = output(out), stderr = output(err);
    if (overflow && !keepStatus) throw Object.assign(new Error('Git 输出超出限制'), { code: 'ENOBUFS', stdout, stderr });
    if (result.status !== 0) throw Object.assign(new Error('Git 执行失败'), { status: result.status, signal: result.signal, stdout, stderr });
    return stdout;
  } finally {
    for (const fd of fds) {
      try { fs.closeSync(fd); } catch (error) {
        if (!keepStatus) throw error;
        console.warn('Git 临时文件关闭失败');
      }
    }
  }
}
`
}
