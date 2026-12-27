'use strict';
// #975 - the clean clones a cloud session is started and read from: one per repo, all under ONE root
// this module owns. `claude --teleport` checks out a branch the CLOUD wrote into them, so:
//  - before every start the clone is put back on origin/<default branch>, so a cloud branch's
//    `.claude/settings.json` is never in place when a local CLI reads project settings;
//  - `reset --hard` and `clean` run only in a plain folder strictly inside the root, carrying our
//    marker, whose origin is the configured repo. Anything else is refused and left alone;
//  - no git hook runs: hooksPath is an empty folder, for our git and for the CLI's.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile: nodeExecFile } = require('child_process');
const { gitSafeEnv, killTree } = require('./git-safe');
const { scrubEnv } = require('./model-cli');

const MARKER_KEY = 'wt.cloudclone';
const HOOKS_DIR = '.no-hooks';
const CLONE_MS = 5 * 60 * 1000;
const GIT_MS = 2 * 60 * 1000;

class CloneRefusal extends Error {}

const githubUrl = (repo) => `https://github.com/${repo}.git`;
const dirName = (repo) => repo.replace('/', '__');
const hooksDirOf = (root) => path.join(root, HOOKS_DIR);

/** The environment of every child that works in a clone: scrubbed, never prompting, no hooks. */
function childEnv(base, root) {
  const env = gitSafeEnv(scrubEnv(base));
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  const n = parseInt(env.GIT_CONFIG_COUNT, 10) || 0;
  env[`GIT_CONFIG_KEY_${n}`] = 'core.hooksPath';
  env[`GIT_CONFIG_VALUE_${n}`] = hooksDirOf(root);
  env.GIT_CONFIG_COUNT = String(n + 1);
  return env;
}

const fold = (s) => (process.platform === 'win32' ? s.toLowerCase() : s);
const sameUrl = (a, b) => {
  const n = (s) => String(s).trim().replace(/\\/g, '/').replace(/\/+$/, '').replace(/\.git$/i, '').toLowerCase();
  return n(a) === n(b);
};
const lstatOrNull = (p) => {
  try { return fs.lstatSync(p); } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw e;
  }
};

/** A killed git leaves its `*.lock` files and every later start fails on them. Only regular files inside the
 *  clone's own `.git` (check() proved it a real folder), never through a link. One job per clone runs at a
 *  time, so none of them is in use. */
function removeLocks(dir) {
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    const st = lstatOrNull(file);
    if (!st) continue;
    if (st.isDirectory()) removeLocks(file);
    else if (st.isFile() && name.endsWith('.lock')) fs.unlinkSync(file);
  }
}

/**
 * @param {object} [deps] execFile, env, remoteUrl(repo) - the last two are for tests.
 */
function createCloneManager(deps = {}) {
  const execFile = deps.execFile || nodeExecFile;
  const remoteUrl = deps.remoteUrl || githubUrl;
  const envSrc = deps.env || process.env;

  /** One git command; resolves its stdout, rejects with what git said. Never a shell. */
  function git(root, args, { cwd, timeoutMs = GIT_MS } = {}) {
    const argv = ['-c', `core.hooksPath=${hooksDirOf(root)}`, '-c', 'credential.interactive=false',
      '-c', 'core.symlinks=false', '-c', 'core.fsmonitor=false', '-c', 'submodule.recurse=false', ...args];
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer;
      const done = (err, out) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err); else resolve(out);
      };
      const child = execFile('git', argv, { cwd: cwd || root, env: childEnv(envSrc, root), windowsHide: true, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 },
        (err, stdout, stderr) => done(err ? new Error(String(stderr || err.message).trim()) : null, String(stdout || '')));
      timer = setTimeout(() => { killTree(child && child.pid); done(new Error('git did not finish in time')); }, timeoutMs);
    });
  }

  const inClone = (dir) => [`--git-dir=${path.join(dir, '.git')}`, `--work-tree=${dir}`];

  /** Is the folder for [repo] a clone of ours? Throws a CloneRefusal that says why not. */
  async function check(root, repo) {
    const dir = path.join(root, dirName(repo));
    const refuse = (why) => { throw new CloneRefusal(`the local clone of ${repo} ${why}; nothing in it was touched`); };
    const st = lstatOrNull(dir);
    if (!st) refuse('is missing');
    if (st.isSymbolicLink() || !st.isDirectory()) refuse('is a link or a file, not a plain folder');
    const rel = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(dir));
    if (fold(rel) !== fold(dirName(repo))) refuse('does not resolve to a folder inside the clone root');
    const dot = lstatOrNull(path.join(dir, '.git'));
    if (!dot || dot.isSymbolicLink() || !dot.isDirectory()) refuse('is not a git clone');
    const get = (key) => git(root, [...inClone(dir), 'config', '--local', '--get', key], { cwd: dir }).then((v) => v.trim(), () => '');
    if (await get(MARKER_KEY) !== 'true') refuse('does not carry our marker');
    if (!sameUrl(await get('remote.origin.url'), remoteUrl(repo))) refuse('has another origin than the configured repo');
    return dir;
  }

  /** The clone of [repo], made if absent: cloned to a temporary name, then renamed, so a cut clone is never used. */
  async function ensure(root, repo) {
    fs.mkdirSync(hooksDirOf(root), { recursive: true });
    const dir = path.join(root, dirName(repo));
    if (!lstatOrNull(dir)) {
      const tmp = `${dir}.tmp-${crypto.randomBytes(4).toString('hex')}`;
      try {
        await git(root, ['clone', '--depth', '1', '--no-tags', '--', remoteUrl(repo), tmp], { timeoutMs: CLONE_MS });
        await git(root, [...inClone(tmp), 'config', '--local', MARKER_KEY, 'true'], { cwd: tmp });
        await git(root, [...inClone(tmp), 'config', '--local', 'core.hooksPath', hooksDirOf(root)], { cwd: tmp });
        fs.renameSync(tmp, dir);
      } catch (e) {
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* left for a person: it is never used */ }
        throw e;
      }
    }
    return check(root, repo);
  }

  /** [ensure], then exactly origin/<default branch>: what every start runs from. */
  async function restore(root, repo) {
    const dir = await ensure(root, repo);
    removeLocks(path.join(dir, '.git'));
    const run = (...args) => git(root, [...inClone(dir), ...args], { cwd: dir });
    const head = /^ref:\s+refs\/heads\/(\S+)\s+HEAD/m.exec(await run('ls-remote', '--symref', 'origin', 'HEAD'));
    if (!head) throw new CloneRefusal(`${repo} names no default branch; no session was started`);
    const branch = head[1];
    const ref = `refs/remotes/origin/${branch}`;
    await run('fetch', '--depth', '1', '--no-tags', 'origin', `+refs/heads/${branch}:${ref}`);
    await run('checkout', '-f', '-B', branch, ref);
    await run('reset', '--hard', ref);
    await run('clean', '-ffdx');
    return dir;
  }

  return { ensure, restore, check };
}

module.exports = { createCloneManager, CloneRefusal, childEnv, githubUrl, dirName, hooksDirOf };
