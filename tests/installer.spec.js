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
/** The pids of node processes whose command line names [folder]: the worker and the web run by full path. */
const nodesIn = (folder) => run('powershell.exe', ['-NoProfile', '-Command',
  "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | ForEach-Object { \"$($_.ProcessId) $($_.CommandLine)\" }"],
{ encoding: 'utf8', windowsHide: true, timeout: 30000 })
  .then(({ stdout }) => stdout.split(/\r?\n/).filter((l) => l.toLowerCase().includes(folder.toLowerCase())).map((l) => Number(l.split(' ')[0])));
const admin = () => { try { execFileSync('net', ['session'], { stdio: 'ignore', windowsHide: true }); return true; } catch { return false; } };

test.skip(process.platform !== 'win32', 'a Windows installer');

let dir;
/** Pids this test started, stopped with their children after it. */
let stop = [];
test.beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-install-')); });
// Windows lets go of a killed process's folder a moment after the process is gone, and rmSync's own retries do not
// cover the EPERM that gives. A folder that stays held still fails here.
test.afterEach(async () => {
  for (const pid of stop) try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch { /* gone */ }
  stop = [];
  await expect.poll(() => { try { fs.rmSync(dir, { recursive: true, force: true }); return 'removed'; } catch (e) { return e.code; } },
    { timeout: 15000 }).toBe('removed');
});

/** Install the files into [target] and start them as start-server.vbs does: `node monitor.js` in the folder. Its own
 *  pipe, and this checkout's node_modules, so it neither meets another server on this machine nor runs npm; its own
 *  home, so a server that is not under WT_TEST never touches the real ~/.claude. */
async function installAndStart(target) {
  await ps(['-FilesOnly', '-InstallDir', target, '-Port', String(PORT), '-Password', 'first-pass', '-DefaultCwd', dir]);
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(WT_|CLAUDE)/.test(k)));
  const monitor = spawn(process.execPath, ['monitor.js'], { cwd: target, windowsHide: true, stdio: 'ignore',
    env: { ...env, USERPROFILE: home, HOME: home, NODE_PATH: path.join(REPO, 'node_modules'), WT_WORKER_PIPE: `\\\\.\\pipe\\wt-install-${process.pid}` } });
  stop.push(monitor.pid);
  await expect.poll(() => fetch(`http://127.0.0.1:${PORT}/login`).then((r) => r.status, () => 0), { timeout: 60000 }).toBe(200);
  return monitor.pid;
}

test('a fresh install has what the server needs, and it starts', async () => {
  test.setTimeout(180000);
  const target = path.join(dir, 'web terminal'); // a space, as in "C:\Program Files"
  await installAndStart(target);
  for (const f of ['server.js', 'monitor.js', 'pty-worker.js', 'start-server.vbs', 'register-task.ps1', 'lib/ipc.js', 'app.html']) {
    expect(fs.existsSync(path.join(target, f)), f).toBe(true);
  }
  // The server hashes the password on its first start, so only that it is set is asked here.
  const config = JSON.parse(fs.readFileSync(path.join(target, 'config.json'), 'utf8'));
  expect(config).toMatchObject({ port: PORT, defaultCwd: dir, scanFolders: [dir] });
  expect(config.password).toBeTruthy();
});

test('-Uninstall stops the monitor and both its children', async () => {
  test.skip(!admin(), 'needs an administrator, like the install');
  test.setTimeout(180000);
  const target = path.join(dir, 'web terminal');
  const monitor = await installAndStart(target);
  const children = await nodesIn(target);
  expect(children.length).toBe(2); // the worker and the web
  // A trailing backslash and forward slashes name the same folder.
  await ps(['-Uninstall', '-SkipTailscale', '-InstallDir', `${target.replace(/\\/g, '/')}/`, '-Port', String(PORT)]);
  await expect.poll(() => [monitor, ...children].filter(alive), { timeout: 10000 }).toEqual([]);
  expect(await nodesIn(target)).toEqual([]);
});

test('-Uninstall leaves another program on the port alone, and an install refuses to go over it', async () => {
  test.skip(!admin(), 'needs an administrator, like the install');
  const other = spawn(process.execPath, ['-e', `require('http').createServer((q, r) => r.end('other')).listen(${PORT}, '127.0.0.1')`, 'monitor.js'],
    { windowsHide: true, stdio: 'ignore' });
  stop.push(other.pid);
  const answer = () => fetch(`http://127.0.0.1:${PORT}/`).then((r) => r.text(), () => '');
  await expect.poll(answer, { timeout: 15000 }).toBe('other');
  const { stdout } = await ps(['-Uninstall', '-SkipTailscale', '-InstallDir', path.join(dir, 'wt'), '-Port', String(PORT)]);
  expect(stdout).toContain('No running server of this install was found');
  const e = await ps(['-InstallDir', path.join(dir, 'wt'), '-Port', String(PORT), '-Shell', process.execPath, '-SkipTailscale']).then(() => null, (x) => x);
  expect(e && e.code).toBe(1);
  expect(String(e.stdout)).toContain(`something already answers on port ${PORT}`);
  expect(fs.existsSync(path.join(dir, 'wt'))).toBe(false);
  expect(await answer()).toBe('other');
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
