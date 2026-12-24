// @ts-check
// #933 - install.ps1 installed a server that could not start: it copied four files (no lib/, monitor.js or
// pty-worker.js), its task ran `node server.js` (no session worker), and Windows PowerShell wrote config.json
// with a byte-order mark the server's JSON.parse refuses.
//
// The real script runs with -FilesOnly (files and config: no npm, no task, nothing started), then what it
// installed is started and must answer; the real -Uninstall must then stop all three processes.
const { test, expect } = require('@playwright/test');
const { spawn, execFile, execFileSync } = require('child_process');
const { promisify } = require('util');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO = path.resolve(__dirname, '..');
const PORT = 17691;
const run = promisify(execFile);
const ps = (args) => run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(REPO, 'install.ps1'), ...args],
  { encoding: 'utf8', windowsHide: true, timeout: 90000 });
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const admin = () => { try { execFileSync('net', ['session'], { stdio: 'ignore', windowsHide: true }); return true; } catch { return false; } };

test.skip(process.platform !== 'win32', 'a Windows installer');

let dir;
test.beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-install-')); });
test.afterEach(() => { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); });

test('a fresh install has what the server needs, starts, and uninstall stops it', async () => {
  test.setTimeout(180000);
  const target = path.join(dir, 'web terminal'); // a space, as in "C:\Program Files"
  await ps(['-FilesOnly', '-InstallDir', target, '-Port', String(PORT), '-Password', 'first-pass', '-DefaultCwd', dir]);

  for (const f of ['server.js', 'monitor.js', 'pty-worker.js', 'start-server.vbs', 'register-task.ps1', 'lib/ipc.js', 'app.html']) {
    expect(fs.existsSync(path.join(target, f)), f).toBe(true);
  }
  const config = JSON.parse(fs.readFileSync(path.join(target, 'config.json'), 'utf8'));
  expect(config).toMatchObject({ port: PORT, password: 'first-pass', defaultCwd: dir, scanFolders: [dir] });

  // Started as start-server.vbs starts it: `node monitor.js` in the folder. Its own pipe, and this checkout's
  // node_modules, so the test neither meets another server on this machine nor runs npm.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^WT_/.test(k)));
  const monitor = spawn(process.execPath, ['monitor.js'], { cwd: target, windowsHide: true, stdio: 'ignore',
    env: { ...env, NODE_PATH: path.join(REPO, 'node_modules'), WT_WORKER_PIPE: `\\\\.\\pipe\\wt-install-${process.pid}` } });
  try {
    await expect.poll(() => fetch(`http://127.0.0.1:${PORT}/login`).then((r) => r.status, () => 0), { timeout: 60000 }).toBe(200);
    if (!admin()) return; // -Uninstall needs an administrator, like the install itself
    await ps(['-Uninstall', '-SkipTailscale', '-InstallDir', target, '-Port', String(PORT)]);
    await expect.poll(() => alive(monitor.pid), { timeout: 10000 }).toBe(false);
    // The monitor's own children went too: nothing answers, and nothing brings it back.
    await expect.poll(() => fetch(`http://127.0.0.1:${PORT}/login`).then(() => 'answers', () => 'down'), { timeout: 10000 }).toBe('down');
  } finally {
    try { execFileSync('taskkill', ['/PID', String(monitor.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch { /* gone */ }
  }
});

test('a folder that holds something else is refused and left as it is', async () => {
  fs.writeFileSync(path.join(dir, 'package.json'), '{}');
  const e = await ps(['-FilesOnly', '-InstallDir', dir, '-Port', String(PORT)]).then(() => null, (x) => x);
  expect(e && e.code).toBe(1);
  expect(String(e.stdout)).toContain('not a web-terminal checkout');
  expect(fs.readdirSync(dir)).toEqual(['package.json']);
});

test('the installer starts the server through the launcher register-task.ps1 owns', () => {
  const src = fs.readFileSync(path.join(REPO, 'install.ps1'), 'utf8');
  expect(src).not.toMatch(/New-ScheduledTaskAction|Register-ScheduledTask\b/); // one owner of the task
  expect(src).toMatch(/register-task\.ps1" -Port \$Port/);
  const task = fs.readFileSync(path.join(REPO, 'register-task.ps1'), 'utf8');
  expect(task).toMatch(/start-server\.vbs/);
  expect(task).toMatch(/-TaskName "WebTerminal-\$Port"/);
});
