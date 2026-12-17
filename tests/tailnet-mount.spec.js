// @ts-check
// scripts/tailnet-mount.ps1 (#686) - the one place that publishes web-terminal on the tailnet.
// What must hold once a public connector owns a port: web-terminal is never put on a port
// Funnel opens, a port holding something else is never taken, and no other script mounts.
// tailscale is a stub that records what it was asked to do.
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'tailnet-mount.ps1');
const WEB = { Handlers: { '/': { Proxy: 'http://127.0.0.1:7681' } } };
const GATEWAY = { Handlers: { '/wt/mcp': { Proxy: 'http://127.0.0.1:7690/wt/mcp' } } };
const serveOf = (sites, funnel = []) => ({
  TCP: Object.fromEntries(Object.keys(sites).map((p) => [p, { HTTPS: true }])),
  Web: Object.fromEntries(Object.entries(sites).map(([p, v]) => [`box.example:${p}`, v])),
  AllowFunnel: Object.fromEntries(funnel.map((p) => [`box.example:${p}`, true])),
});

test.describe('#686 scripts/tailnet-mount.ps1', () => {
  test.skip(process.platform !== 'win32', 'PowerShell');
  let dir;
  test.beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-mount-')); });
  test.afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  /** Run the script against a stub tailscale. -> { code, out, changed: serve commands that change something } */
  function run({ serve = {}, config, configText, args = [], state = 'Running', failChange = false }) {
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ state, serve, failChange }));
    fs.writeFileSync(path.join(dir, 'stub.js'), [
      "const fs = require('fs'); const path = require('path');",
      "const s = JSON.parse(fs.readFileSync(path.join(__dirname, 'state.json'), 'utf8'));",
      "const a = process.argv.slice(2).join(' ');",
      "fs.appendFileSync(path.join(__dirname, 'calls.log'), a + '\\n');",
      "if (a === 'status --json') console.log(JSON.stringify({ BackendState: s.state }));",
      "else if (a === 'serve status --json') console.log(JSON.stringify(s.serve));",
      "else if (s.failChange) { console.log('listener already exists'); process.exit(1); }",
      "else console.log('ok');",
    ].join('\n'));
    const stub = path.join(dir, 'tailscale.cmd');
    fs.writeFileSync(stub, `@"${process.execPath}" "%~dp0stub.js" %*\r\n`);
    const cfg = path.join(dir, 'config.json');
    fs.rmSync(cfg, { force: true });
    if (config) fs.writeFileSync(cfg, JSON.stringify(config));
    if (configText !== undefined) fs.writeFileSync(cfg, configText);
    const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT,
      '-ConfigFile', cfg, '-Tailscale', stub, '-WaitSec', '0', ...args], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
    const log = path.join(dir, 'calls.log');
    const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split(/\r?\n/) : [];
    fs.rmSync(log, { force: true });
    return { code: r.status, out: `${r.stdout}${r.stderr}`, changed: calls.filter((c) => c.startsWith('serve ') && c !== 'serve status --json') };
  }

  test('a missing mount is added on publicUrl\'s port, always with --https', () => {
    for (const [config, want] of [
      [{ publicUrl: 'https://box.example:8443' }, 'serve --bg --https=8443 7681'],
      [{ publicUrl: 'https://box.example' }, 'serve --bg --https=443 7681'],
      [{ port: 7700 }, 'serve --bg --https=443 7700'],
      [undefined, 'serve --bg --https=443 7681'],
    ]) {
      const r = run({ config });
      expect(r.changed, JSON.stringify(config)).toEqual([want]);
      expect(r.code).toBe(0);
    }
  });

  test('a right mount is left as it is; a port holding something else is never taken', () => {
    const ok = run({ config: { publicUrl: 'https://box.example:8443' }, serve: serveOf({ 8443: WEB, 443: GATEWAY }, [443]) });
    expect([ok.code, ok.changed]).toEqual([0, []]);
    expect(ok.out).not.toContain('DANGER');
    const other = run({ config: {}, serve: serveOf({ 443: GATEWAY }) });
    expect([other.code, other.changed]).toEqual([1, []]);
    expect(other.out).toContain('never evict');
    const tcp = run({ config: {}, serve: { TCP: { 443: { TCPForward: '127.0.0.1:22' } } } });
    expect([tcp.code, tcp.changed]).toEqual([1, []]);
  });

  test('never on a Funnel port, even when that port is free; an exposure is said loudly', () => {
    const free = run({ config: {}, serve: serveOf({}, [443]) });
    expect([free.code, free.changed]).toEqual([1, []]);
    expect(free.out).toContain('REFUSING');
    // publicUrl moved to 8443: web-terminal left on the open 443 is reported, and 8443 still mounted
    const open = run({ config: { publicUrl: 'https://box.example:8443' }, serve: serveOf({ 443: WEB }, [443]) });
    expect(open.out).toContain('DANGER');
    expect(open.changed).toEqual(['serve --bg --https=8443 7681']);
  });

  test('what it cannot read, it does not guess', () => {
    for (const input of [
      { configText: '{broken' },
      { config: { publicUrl: 'http://box.example:7681' } },
      { config: { publicUrl: 'not a url' } },
      { config: {}, state: 'NeedsLogin' },
    ]) {
      const r = run(input);
      expect(r.changed, JSON.stringify(input)).toEqual([]);
      expect(r.code).toBe(1);
    }
  });

  test('-Off removes only mounts that point at web-terminal', () => {
    const r = run({ config: {}, args: ['-Off'], serve: serveOf({ 443: GATEWAY, 8443: WEB }, [443]) });
    expect(r.changed).toEqual(['serve --https=8443 off']);
  });

  test('a change tailscale refuses is exit 1, mounting or removing', () => {
    const add = run({ config: {}, failChange: true });
    expect([add.code, add.changed]).toEqual([1, ['serve --bg --https=443 7681']]);
    expect(add.out).toContain('listener already exists');
    const off = run({ config: {}, args: ['-Off'], failChange: true, serve: serveOf({ 8443: WEB }) });
    expect(off.code).toBe(1);
    expect(off.out).not.toContain('removed');
  });

  test('an exposure through a TCP forward or a [::1] proxy is said too', () => {
    const tcp = run({ config: { publicUrl: 'https://box.example:8443' }, serve: {
      TCP: { 10000: { TCPForward: '127.0.0.1:7681' }, 8443: { HTTPS: true } },
      Web: { 'box.example:8443': WEB }, AllowFunnel: { 'box.example:10000': true } } });
    expect(tcp.out).toMatch(/DANGER.*--tcp=10000 off/);
    const v6 = run({ config: { publicUrl: 'https://box.example:8443' }, serve: serveOf({ 443: { Handlers: { '/': { Proxy: 'http://[::1]:7681' } } } }, [443]) });
    expect(v6.out).toContain('DANGER');
    // a forward Funnel does not open, or one to another port, is not an exposure
    const quiet = run({ config: { publicUrl: 'https://box.example:8443' }, serve: {
      TCP: { 10000: { TCPForward: '127.0.0.1:7681' }, 443: { TCPForward: '127.0.0.1:22' }, 8443: { HTTPS: true } },
      Web: { 'box.example:8443': WEB }, AllowFunnel: { 'box.example:443': true } } });
    expect(quiet.out).not.toContain('DANGER');
  });

  test('no other script mounts or unmounts on the tailnet', () => {
    const files = execFileSync('git', ['ls-files', '-z', '*.ps1', '*.vbs', '*.cmd', '*.bat', '*.sh'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean);
    expect(files).toContain('install.ps1');
    const offenders = files.filter((f) => f !== 'scripts/tailnet-mount.ps1')
      .filter((f) => /\bserve\s+(--bg|--https|--http|--tcp|reset)\b/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')));
    expect(offenders).toEqual([]);
  });
});
