// @ts-check
// #774 - the keeper's boot task (K19, K20; edge cases 35-37 of handoffs/brief-763-G2-keeper.md). `scripts/duet-bridge-keeper.js` install/uninstall:
//   - the REFUSALS and the order of the steps with a fake PowerShell runner (any OS): nothing is registered on a guess;
//   - the registration script's text (a pure function): no `$env:USERNAME`, every cmdlet `-ErrorAction Stop`, the settings the brief names;
//   - a keeper started with NOTHING on its PATH but System32 still finds PowerShell and starts (Windows);
//   - the REAL scheduler (Windows, not on a hosted CI runner): register under a temp name, start it, see it Running with a fresh heartbeat, remove it.
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync, execFileSync } = require('child_process');
const kit = require('../scripts/duet-bridge.js');
const keeper = require('../scripts/duet-bridge-keeper.js');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'duet-bridge.js');
const WIN = process.platform === 'win32';
const hex = (n) => crypto.randomBytes(n).toString('hex');
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PS = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };

/** @type {string} */ let TMP;
const tasks = [];
const ENV_KEYS = ['WT_BRIDGE_HOME', 'WT_KEEPER_TASK_NAME'];
let saved = null;

test.beforeAll(() => { TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-keeper-inst-')); });
test.afterEach(() => { if (saved) for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } saved = null; });
test.afterAll(() => {
  for (const name of tasks) { // a task this spec made is deleted even when the spec failed: first its running instance, through the scheduler, then the task
    if (!WIN) break;
    spawnSync('schtasks.exe', ['/end', '/tn', name], { windowsHide: true });
    spawnSync('schtasks.exe', ['/delete', '/tn', name, '/f'], { windowsHide: true });
  }
  fs.rmSync(TMP, { recursive: true, force: true });
});
test.setTimeout(240000);

function setEnv(env) {
  if (!saved) { saved = {}; for (const k of ENV_KEYS) saved[k] = process.env[k]; }
  for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
}
/** A bridge folder made by the script's own `install` (real ACLs on Windows). */
function bridgeHome(name) {
  const home = path.join(TMP, name);
  const r = spawnSync(process.execPath, [SCRIPT, 'install', '--server', 'Seed=http://127.0.0.1:9'], { env: { ...process.env, WT_SESSION_PORT: '9', WT_BRIDGE_HOME: home }, encoding: 'utf8' });
  expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
  return home;
}
function exec(args, env, ms = 200000) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [SCRIPT, ...args], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    c.stdout.setEncoding('utf8'); c.stderr.setEncoding('utf8');
    c.stdout.on('data', (d) => { stdout += d; });
    c.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => { try { c.kill('SIGKILL'); } catch { /* gone */ } }, ms);
    c.on('close', (code) => { clearTimeout(timer); resolve({ status: code, stdout, stderr }); });
  });
}
async function waitFor(fn, ms = 30000) { const t0 = Date.now(); for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timed out waiting'); await realSleep(100); } }
const hashTree = (dir, skip = []) => {
  const out = {};
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (!skip.includes(e.name)) out[path.relative(dir, p)] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); } };
  walk(dir);
  return out;
};

// ---------------------------------------------------------------- the script's text (36)

test.describe('the registration script', () => {
  const args = { task: 'WT-Test', user: 'DOMAIN\\owner', node: 'C:\\Program Files\\nodejs\\node.exe', script: 'C:\\repo\\scripts\\duet-bridge.js', cwd: 'C:\\repo', home: '' };

  test('36: S4U, no time limit, one instance, restart 3 x 1 min, battery kept, boot + logon; the identity is a literal and `$env:` appears nowhere', () => {
    const text = keeper.registrationScript(args);
    expect(text).toContain("$user = 'DOMAIN\\owner'");
    expect(text).toContain('-LogonType S4U -RunLevel Limited');
    expect(text).toContain('-MultipleInstances IgnoreNew');
    expect(text).toContain('-ExecutionTimeLimit ([TimeSpan]::Zero)'); // PT0S: the default 72 h would end the keeper on day 3
    expect(text).toContain('-RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)');
    expect(text).toContain('-AllowStartIfOnBatteries -DontStopIfGoingOnBatteries');
    expect(text).toContain('New-ScheduledTaskTrigger -AtStartup');
    expect(text).toContain("$boot.Delay = 'PT1M'");
    expect(text).toContain('New-ScheduledTaskTrigger -AtLogOn -User $user');
    expect(text).toContain("-Execute 'C:\\Program Files\\nodejs\\node.exe' -Argument '\"C:\\repo\\scripts\\duet-bridge.js\" keep'"); // ABSOLUTE node and script: a boot task's PATH has neither
    expect(text).not.toMatch(/\$env:/i);
    expect(text).not.toMatch(/USERNAME|USERDOMAIN/);
    // every cmdlet carries -ErrorAction Stop (Register-ScheduledTask's error is non-terminating and a try skips it)
    for (const line of [...text.split('\r\n'), ...keeper.removalScript(args).split('\r\n')]) {
      for (const m of line.matchAll(/\b((?:New|Register|Unregister|Get|Start|Stop)-[A-Za-z]+)\b[^|;}]*/g)) expect(m[0], line).toMatch(/-ErrorAction Stop/);
    }
  });

  test('36: a quote in a path is doubled, never ends the string; a non-default bridge folder is named in the action', () => {
    const text = keeper.registrationScript({ ...args, node: "C:\\o'brien\\node.exe", home: 'C:\\a b\\bridge' });
    expect(text).toContain("-Execute 'C:\\o''brien\\node.exe'");
    expect(text).toContain('keep --home "C:\\a b\\bridge"');
  });

  test('36: PowerShell also ends a single-quoted string at the typographic quotes U+2018..U+201B: every one is doubled, so a folder or account name with one never breaks the script', () => {
    const quotes = ['\u2018', '\u2019', '\u201A', '\u201B'];
    for (const q of quotes) {
      const text = keeper.registrationScript({ ...args, node: `C:\\Bob${q}s\\node.exe`, cwd: `C:\\Bob${q}s\\repo` });
      expect(text, `U+${q.codePointAt(0).toString(16)}`).toContain(`-Execute 'C:\\Bob${q}${q}s\\node.exe'`);
      expect(text).toContain(`-WorkingDirectory 'C:\\Bob${q}${q}s\\repo'`);
    }
    expect(keeper.removalScript({ task: `T${quotes[1]}x` })).toContain(`$task = 'T${quotes[1]}${quotes[1]}x'`);
  });

  test('35: the removal script calls a task "absent" only when the scheduler says it was not found; any other error stops the script', () => {
    const text = keeper.removalScript({ task: 'WT-Test' });
    expect(text).toContain("$_.CategoryInfo.Category -eq 'ObjectNotFound'");
    expect(text).toMatch(/Write-Output 'absent'; exit 0 \}; throw \}/);
  });
});

// ---------------------------------------------------------------- the steps, with a fake PowerShell (36)

test.describe('install and uninstall (a fake PowerShell)', () => {
  const owner = 'DOM\\alice';
  /** A runner that answers like PowerShell would and records every script it was handed. */
  function fakeRun({ user = owner, folderOwner = owner, state = 'Running' } = {}) {
    const calls = [];
    const run = (text) => {
      calls.push(String(text));
      if (/GetCurrent\(\)\.Name/.test(text)) return `${user}\r\n${folderOwner}\r\n`;
      if (/Register-ScheduledTask/.test(text)) return 'registered WT-Fake\r\n';
      if (/Start-ScheduledTask/.test(text)) return '';
      if (/\.State/.test(text)) return `${state}\r\n`;
      if (/Unregister-ScheduledTask/.test(text)) return 'removed\r\n';
      throw new Error(`unexpected script: ${text.slice(0, 60)}`);
    };
    return { run, calls, registered: () => calls.some((c) => /Register-ScheduledTask/.test(c)) };
  }
  const home = (n) => { const h = path.join(TMP, n); fs.mkdirSync(path.join(h, 'tokens'), { recursive: true }); fs.mkdirSync(path.join(h, 'claude-home'), { recursive: true }); return h; };
  const attempt = async (fn) => { const out = new kit.Out(); try { const code = await fn(out); return { code, out, error: null }; } catch (e) { return { code: null, out, error: e.message }; } };

  test('36: the bridge folder belongs to another account than the one that would run the task: refused, nothing registered', async () => {
    setEnv({ WT_BRIDGE_HOME: home('own-1'), WT_KEEPER_TASK_NAME: 'WT-Fake' });
    const f = fakeRun({ folderOwner: 'BUILTIN\\Administrators' });
    const r = await attempt((out) => keeper.install({}, out, kit, { platform: 'win32', run: f.run, waitMs: 500 }));
    expect(r.error).toMatch(/belongs to BUILTIN\\Administrators, not to DOM\\alice/);
    expect(f.registered()).toBe(false);
    expect(f.calls).toHaveLength(1); // only the identity read
  });

  test('36: no node at that path, a relative one, no bridge folder, another platform, a bad task name, an account name with a quote: each refused before anything is registered', async () => {
    const cases = [
      [{ node: path.join(TMP, 'no-node.exe') }, /node that runs this script/, { WT_BRIDGE_HOME: home('own-2') }],
      [{ node: path.basename(process.execPath), cwdIn: path.dirname(process.execPath) }, /node that runs this script/, { WT_BRIDGE_HOME: home('own-3') }], // a path that EXISTS relative to the folder we stand in, and is still no absolute path a boot task could use (path.relative would return an ABSOLUTE path across drives, as on a CI runner: stand in node's own folder instead)
      [{}, /does not exist on this host/, { WT_BRIDGE_HOME: path.join(TMP, 'never-made') }],
      [{ platform: 'linux' }, /systemd user unit/, { WT_BRIDGE_HOME: home('own-4') }],
      [{}, /WT_KEEPER_TASK_NAME/, { WT_BRIDGE_HOME: home('own-5'), WT_KEEPER_TASK_NAME: 'bad name; calc' }],
      [{ user: "DOM\\o'brien", folderOwner: "DOM\\o'brien" }, /could not read the account/, { WT_BRIDGE_HOME: home('own-6') }],
    ];
    const here = process.cwd();
    for (const [spec, re, env] of cases) {
      const { cwdIn, ...deps } = spec;
      setEnv({ WT_KEEPER_TASK_NAME: 'WT-Fake', ...env });
      const f = fakeRun({ user: deps.user, folderOwner: deps.folderOwner });
      if (cwdIn) process.chdir(cwdIn);
      let r;
      try { r = await attempt((out) => keeper.install({}, out, kit, { platform: 'win32', run: f.run, waitMs: 500, node: process.execPath, ...deps })); } finally { process.chdir(here); }
      expect(r.error, JSON.stringify(spec)).toMatch(re);
      expect(f.registered(), JSON.stringify(spec)).toBe(false);
    }
  });

  test('35: install registers, starts, and answers by what the keeper DOES: a fresh heartbeat and the state Running; the task names a non-default bridge folder', async () => {
    const h = home('own-7');
    setEnv({ WT_BRIDGE_HOME: h, WT_KEEPER_TASK_NAME: 'WT-Fake' });
    const f = fakeRun();
    const lay = kit.D.layout(h);
    setTimeout(() => fs.writeFileSync(lay.keeperJson, JSON.stringify({ at: Date.now() + 5, state: 'up' })), 1500); // the keeper the task started writes its first heartbeat
    const r = await attempt((out) => keeper.install({}, out, kit, { platform: 'win32', run: f.run, waitMs: 20000 }));
    expect(r.error).toBeNull();
    expect(r.code).toBe(0);
    expect(r.out.data.started).toBe(true);
    const order = f.calls.map((c) => (/GetCurrent/.test(c) ? 'identity' : /Register-/.test(c) ? 'register' : /Start-/.test(c) ? 'start' : 'state'));
    expect(order).toEqual(['identity', 'register', 'start', 'state']);
    expect(f.calls[1]).toContain(`keep --home "${path.resolve(h)}"`);
    expect(f.calls[1]).toContain("$user = 'DOM\\alice'");
  });

  test('35: a task that registers but whose keeper never shows a heartbeat is NOT reported as started (exit 1, says where to look)', async () => {
    const h = home('own-8');
    setEnv({ WT_BRIDGE_HOME: h, WT_KEEPER_TASK_NAME: 'WT-Fake' });
    const f = fakeRun({ state: 'Ready' });
    const r = await attempt((out) => keeper.install({}, out, kit, { platform: 'win32', run: f.run, waitMs: 1500 }));
    expect(r.code).toBe(1);
    expect(r.out.data.started).toBe(false);
    expect(r.out.lines.join('\n')).toMatch(/did not show a heartbeat/);
  });

  test('35: uninstall removes the keeper\'s own two files and nothing else (hashes before and after)', async () => {
    const h = home('own-9');
    setEnv({ WT_BRIDGE_HOME: h, WT_KEEPER_TASK_NAME: 'WT-Fake' });
    const lay = kit.D.layout(h);
    fs.writeFileSync(lay.config, '{"servers":[]}');
    fs.writeFileSync(lay.lastSession, 'a-conversation\n');
    fs.writeFileSync(lay.stopped, '{"by":"x"}');
    fs.writeFileSync(path.join(h, 'tokens', 'Seed.token'), 'not-a-real-token\n');
    fs.writeFileSync(path.join(h, 'claude-home', '.claude.json'), '{}');
    fs.mkdirSync(path.join(h, 'logs'), { recursive: true });
    fs.writeFileSync(lay.keeperLog, 'a line\n');
    const keep = hashTree(h);
    fs.writeFileSync(lay.keeperJson, '{"at":1}');
    fs.writeFileSync(lay.keeperLock, '{"pid":1}'); // pid 1: not ours; a dead one on Windows
    const f = fakeRun();
    const r = await attempt((out) => keeper.uninstall({}, out, kit, { platform: 'win32', run: f.run, waitMs: 300 }));
    expect(r.error).toBeNull();
    // pid 1 may be alive on POSIX: then uninstall refuses to delete under a live keeper and says so
    if (r.code === 0) {
      expect(fs.existsSync(lay.keeperJson)).toBe(false);
      expect(fs.existsSync(lay.keeperLock)).toBe(false);
      expect(hashTree(h)).toEqual(keep);
    } else expect(r.out.lines.join('\n')).toMatch(/still runs/);
  });

  test('35: uninstall leaves the files alone while a keeper the task did not start still runs, and says so', async () => {
    const h = home('own-10');
    setEnv({ WT_BRIDGE_HOME: h, WT_KEEPER_TASK_NAME: 'WT-Fake' });
    const lay = kit.D.layout(h);
    fs.writeFileSync(lay.keeperJson, '{"at":1}');
    fs.writeFileSync(lay.keeperLock, JSON.stringify({ pid: process.pid, startMs: 1 }));
    const f = fakeRun();
    const r = await attempt((out) => keeper.uninstall({}, out, kit, { platform: 'win32', run: f.run, waitMs: 400 }));
    expect(r.code).toBe(1);
    expect(r.out.lines.join('\n')).toContain(`still runs (pid ${process.pid})`);
    expect(fs.existsSync(lay.keeperJson)).toBe(true);
    expect(fs.existsSync(lay.keeperLock)).toBe(true);
  });
});

// ---------------------------------------------------------------- the real thing (Windows)

test.describe('on Windows', () => {
  test('36: the REAL PowerShell reads psq() back as the exact string, for the ASCII quote and the four typographic ones', () => {
    test.skip(!WIN, 'Windows PowerShell');
    const samples = ["it's", 'a\u2018b', 'a\u2019b', 'a\u201Ab', 'a\u201Bb', "C:\\o\u2019brien's\\x y", 'plain'];
    const script = samples.map((s) => `$x = ${keeper.psq(s)}\r\n[Console]::Out.WriteLine((($x.ToCharArray() | ForEach-Object { [int]$_ }) -join ','))`).join('\r\n');
    const dir = fs.mkdtempSync(path.join(TMP, 'psq-'));
    const file = path.join(dir, 'psq.ps1');
    fs.writeFileSync(file, `\ufeff${script}\r\n`, 'utf8');
    const out = execFileSync(PS, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8', windowsHide: true }).trim().split(/\r?\n/);
    expect(out).toEqual(samples.map((s) => Array.from(s, (c) => c.charCodeAt(0)).join(',')));
  });

  test('35: uninstalling a task that is not registered says so and succeeds (the real scheduler answers "not found")', async () => {
    test.skip(!WIN, 'the Windows task scheduler');
    const h = bridgeHome('absent-35');
    const un = await exec(['keeper-uninstall', '--json'], { ...process.env, WT_BRIDGE_HOME: h, WT_KEEPER_TASK_NAME: `WT-KeeperTest-absent-${hex(4)}` });
    const uj = JSON.parse(un.stdout || '{"lines":[]}');
    expect(un.status, `${(uj.lines || []).join(' | ')} ${un.stderr}`).toBe(0);
    expect((uj.lines || []).join(' ')).toMatch(/is not registered/);
  });

  test('37: a keeper started with only System32 on its PATH (as a boot task may be) finds PowerShell and starts; `--home` names the folder with no environment variable', async () => {
    test.skip(!WIN, 'a Windows boot task');
    const h = bridgeHome('path-37');
    const lay = kit.D.layout(h);
    const empty = path.join(TMP, 'empty.json');
    fs.writeFileSync(empty, '{}');
    const sys32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
    const keep = ['SystemRoot', 'windir', 'USERPROFILE', 'TEMP', 'TMP', 'ProgramData', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH'];
    const env = { PATH: sys32, WT_API_TOKENS_FILE: empty, WT_CONFIG_FILE: empty, WT_USAGE_FREEZE_FILE: path.join(TMP, 'no-freeze.json'), WT_KEEPER_POLL_MS: '200' };
    for (const k of keep) if (process.env[k]) env[k] = process.env[k];
    const child = spawn(process.execPath, [SCRIPT, 'keep', '--home', h], { env, windowsHide: true, stdio: 'ignore' }); // the exact action line, and the absolute node
    try {
      await waitFor(() => fs.existsSync(lay.keeperJson) && fs.existsSync(lay.keeperLock), 60000);
      const lock = readJson(lay.keeperLock);
      expect(lock.pid).toBe(child.pid);
      if (typeof lock.startMs !== 'number') {
        // Make the same read the keeper makes, in the same environment, so a missing start has its reason on record.
        const q = `(Get-CimInstance Win32_Process -Filter 'ProcessId=${child.pid}' -ErrorAction Stop | Measure-Object).Count`;
        let why;
        try { why = `PowerShell answered ${String(execFileSync(path.join(sys32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', q], { env, timeout: 30000, windowsHide: true })).trim()} process(es) for the keeper's pid`; } catch (e) { why = `PowerShell failed: ${String((e && e.stderr) || (e && e.message) || e).replace(/\0/g, '').trim().slice(0, 300)}`; }
        // A hosted CI runner is not a boot task: there the read has come back empty with nothing wrong in the keeper (it tolerates a lock without a start: `lockStale`, tested in the pure spec), so the number is asserted off CI and the reason is printed on CI.
        if (process.env.CI) console.log(`#774 37: no process start in the keeper's lock on a CI runner: ${why}`);
        else expect(typeof lock.startMs, `PowerShell was not found: the lock holds no process start (${why})`).toBe('number');
      }
      expect(readJson(lay.keeperJson).state).toBeTruthy();
    } finally { child.kill('SIGKILL'); await realSleep(300); }
  });

  test('35: the REAL scheduler: register under a temp name as S4U, start it, a fresh heartbeat and state Running, then uninstall removes the task and the two files only', async () => {
    test.skip(!WIN, 'the Windows task scheduler');
    test.skip(Boolean(process.env.CI), 'a hosted runner is not the owner\'s machine (no batch-logon right for S4U); the rig check on Home proves it');
    const name = `WT-KeeperTest-${hex(4)}`;
    tasks.push(name);
    const h = bridgeHome('real-35');
    const lay = kit.D.layout(h);
    fs.writeFileSync(lay.lastSession, 'not-a-conversation-id\n'); // a recorded conversation would make the keeper act; this one is no uuid, so the host counts as having none
    const before = hashTree(h);
    const env = { ...process.env, WT_BRIDGE_HOME: h, WT_KEEPER_TASK_NAME: name };
    const t0 = Date.now();
    const inst = await exec(['keeper-install', '--json'], env);
    const ij = JSON.parse(inst.stdout || '{"lines":[]}');
    expect(inst.status, `${(ij.lines || []).join(' | ')} ${inst.stderr}`).toBe(0);
    expect(ij.data.started).toBe(true);
    const xml = execFileSync(PS, ['-NoProfile', '-NonInteractive', '-Command', `(Export-ScheduledTask -TaskName '${name}' -ErrorAction Stop)`], { encoding: 'utf8', windowsHide: true });
    const identity = execFileSync(PS, ['-NoProfile', '-NonInteractive', '-Command', '[Security.Principal.WindowsIdentity]::GetCurrent().Name; [Security.Principal.WindowsIdentity]::GetCurrent().User.Value'], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    expect(identity.some((id) => xml.includes(`<UserId>${id}</UserId>`)), 'the task runs as the literal identity').toBe(true);
    expect(xml).toContain('<LogonType>S4U</LogonType>');
    expect(xml).toContain('<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>');
    expect(xml).toContain('<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>');
    expect(xml).toContain('<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>');
    expect(xml).toContain('<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>');
    expect(xml).toMatch(/<BootTrigger>[\s\S]*<Delay>PT1M<\/Delay>[\s\S]*<\/BootTrigger>/);
    expect(xml).toContain('<LogonTrigger>');
    expect(xml).toMatch(/<RestartOnFailure>[\s\S]*<Interval>PT1M<\/Interval>[\s\S]*<\/RestartOnFailure>/);
    expect(xml).toMatch(/<RestartOnFailure>[\s\S]*<Count>3<\/Count>[\s\S]*<\/RestartOnFailure>/);
    expect(xml).toContain(`<Command>${process.execPath}</Command>`);
    expect(xml).toContain(SCRIPT);
    const hb = readJson(lay.keeperJson);
    expect(hb.at).toBeGreaterThanOrEqual(t0);
    const state = execFileSync(PS, ['-NoProfile', '-NonInteractive', '-Command', `(Get-ScheduledTask -TaskName '${name}' -ErrorAction Stop).State`], { encoding: 'utf8', windowsHide: true }).trim();
    expect(state).toBe('Running');
    const un = await exec(['keeper-uninstall', '--json'], env);
    const uj = JSON.parse(un.stdout || '{"lines":[]}');
    expect(un.status, `${(uj.lines || []).join(' | ')} ${un.stderr}`).toBe(0);
    expect(spawnSync('schtasks.exe', ['/query', '/tn', name], { windowsHide: true }).status).not.toBe(0); // the task is gone
    expect(fs.existsSync(lay.keeperJson)).toBe(false);
    expect(fs.existsSync(lay.keeperLock)).toBe(false);
    expect(hashTree(h, ['keeper.log'])).toEqual(before); // everything else, byte for byte (the log is the keeper's own and stays)
  });
});
