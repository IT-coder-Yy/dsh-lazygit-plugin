export function validRemoteName(name: unknown): name is string {
  return typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/.test(name)
    && !name.includes('..') && !name.endsWith('.lock')
}

// Runs with gitWorkerPrelude inside the same Windows workspace-write sandbox.
export const localRemoteScript = String.raw`
const validRemoteName = ${validRemoteName.toString()};
// Git for Windows starts MSYS sh even for a local file transport. A connect
// helper hands the same pipes to native Git, still inside DSH's sandbox.
function connect() {
  const fs = require('node:fs');
  const byte = Buffer.alloc(1);
  function line() {
    let s = '';
    while (s.length < 40 && fs.readSync(0, byte, 0, 1, null)) {
      if (byte[0] === 10) return s;
      s += byte.toString();
    }
    process.exit(1);
  }
  const env = process.env;
  if (process.argv[3] !== env.DSH_LOCAL_URL || line() !== 'capabilities') process.exit(1);
  fs.writeSync(1, 'connect\n\n');
  const request = line();
  if (request !== 'connect git-' + env.DSH_LOCAL_SERVICE) process.exit(1);
  // As in git_connect(), do not pass the caller's GIT_DIR etc. to the peer.
  for (const key of env.DSH_LOCAL_VARS.split('\n')) delete env[key];
  fs.writeSync(1, '\n');
  const result = require('node:child_process').spawnSync(env.DSH_LOCAL_GIT,
    [env.DSH_LOCAL_SERVICE, env.DSH_LOCAL_PATH], { stdio: 'inherit', windowsHide: true });
  process.exit(result.status ?? 1);
}

function retryLocal({ args, remote }) {
  const fs = require('node:fs'), path = require('node:path');
  if (process.env.GIT_EXEC_PATH !== undefined || fs.existsSync('git.exe') || fs.existsSync('git.com')) return;
  if (process.env.GIT_ALLOW_PROTOCOL !== undefined || process.env.GIT_PROTOCOL_FROM_USER === '0') return;
  const options = { encoding: 'utf8', maxBuffer: 1024 * 1024 };
  const git = (...args) => execGit(args, options).replace(/\r?\n$/, '');
  function config(key) {
    try { return git('config', '--get', key); }
    catch (e) { if (e.status !== 1) throw e; }
  }
  const push = args[0] === 'push';
  if (!remote) remote = git('branch', '--list', '--format=%(' + (push ? 'push' : 'upstream') + ':remotename)', '--', git('branch', '--show-current'));
  if (!validRemoteName(remote)) return;
  if (!['user', 'always'].includes(config('protocol.file.allow') ?? config('protocol.allow') ?? 'user')) return;
  if (['vcs', 'uploadpack', 'receivepack'].some(k => config('remote.' + remote + '.' + k) !== undefined)) return;
  const fetchURL = git('remote', 'get-url', '--all', '--', remote);
  const pushURL = git('remote', 'get-url', '--all', '--push', '--', remote);
  if (/[\r\n]/.test(fetchURL + pushURL)) return;
  const url = push ? pushURL : fetchURL;
  const local = /^file:\/\/\/[a-z]:\/[^?#]*$/i.test(url) ? require('node:url').fileURLToPath(url) : url;
  if (!local || /^[-~]|^[\\/]/.test(local) || local.replace(/^[a-z]:[\\/]/i, '').includes(':')) return;
  const target = path.resolve(git('rev-parse', '--show-toplevel'), local);
  if (!/^[a-z]:\\/i.test(target) || !fs.statSync(target).isDirectory()) return;

  // Git's Windows shebang parser looks up node.exe by basename. Put the
  // bundled runtime before PATH, including on Desktop where the host is Electron.
  const nodeDir = process.versions.electron
    ? path.join(path.dirname(process.execPath), 'resources/runtime/primary-runtime/dependencies/node/bin')
    : path.dirname(process.execPath);
  const gitExe = path.resolve(git('--exec-path'), '../../bin/git.exe');
  if (!fs.existsSync(path.join(nodeDir, 'node.exe')) || !fs.existsSync(gitExe)) return;
  const name = 'dshlocal' + require('node:crypto').randomUUID();
  const folder = path.join(require('node:os').tmpdir(), name);
  if (nodeDir.includes(';') || folder.includes(';')) return;
  const file = path.join(folder, 'git-remote-' + name);
  const env = { ...process.env,
    DSH_LOCAL_GIT: gitExe, DSH_LOCAL_URL: url, DSH_LOCAL_PATH: target,
    DSH_LOCAL_SERVICE: push ? 'receive-pack' : 'upload-pack',
    DSH_LOCAL_VARS: git('rev-parse', '--local-env-vars').replace(/\r/g, '') };
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH');
  if (!pathKey) return;
  env[pathKey] = nodeDir + ';' + folder + ';' + env[pathKey];
  fs.mkdirSync(folder);
  try {
    fs.writeFileSync(file, '#!/usr/bin/node\n(' + connect.toString() + ')()\n', { flag: 'wx', mode: 0o600 });
    // Only the final transport may truncate diagnostics. Keep the Git exit code.
    const output = execGit(['-c', 'remote.' + remote + '.vcs=' + name, ...args],
      { env, encoding: 'utf8', maxBuffer: 16 * 1024, keepStatus: true });
    return { exitCode: 0, stdout: { text: output }, stderr: { text: '' } };
  } catch (e) {
    if (e.status !== undefined) return { exitCode: e.status ?? -1, stdout: { text: e.stdout }, stderr: { text: e.stderr } };
    throw e;
  } finally {
    // Retry cleanup only. A cleanup error must never replace the transport result.
    const cleanup = () => {
      if (fs.existsSync(file)) fs.unlinkSync(file);
      fs.rmdirSync(folder);
    };
    try { cleanup(); } catch {
      try { cleanup(); } catch { console.warn('Git 临时助手清理失败'); }
    }
  }
}
try {
  const result = retryLocal(input);
  if (result) console.log(JSON.stringify(result));
} catch { /* Unsupported setup. Keep the original sandbox diagnostic. */ }
`
