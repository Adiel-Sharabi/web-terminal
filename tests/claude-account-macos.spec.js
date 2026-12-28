// #885 - on macOS the Claude login is in the login keychain (lib/claude-cred-store.js). The
// runner of `security` is faked here, with what was measured on macOS 27.2: `security -i` cuts
// a line at 4096 bytes and STORES the cut value, `-w` prints non-ASCII values as hex, and a
// missing item is exit 44. No test here, and nothing under WT_TEST, reaches a real keychain.
const { test, expect } = require('@playwright/test');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const lib = require('../lib/claude-account');
const store = require('../lib/claude-cred-store');

const oauth = (tag, extra) => ({ accessToken: `access-${tag}-secret`, refreshToken: `refresh-${tag}-secret`, refreshTokenExpiresAt: Date.now() + 20 * 864e5, subscriptionType: 'max', ...extra });
const who = (tag) => ({
  oauth: oauth(tag),
  account: { accountUuid: `uuid-${tag}`, emailAddress: `${tag}@example.com`, organizationUuid: `org-${tag}`, organizationName: `${tag} org` },
});
const A = who('a');
const B = who('b');
const MCP = { 'plugin:x|1': { accessToken: 'mcp-secret', discoveryState: { n: 1 } } };
const itemText = (w, more = {}) => JSON.stringify({ claudeAiOauth: w.oauth, mcpOAuth: MCP, ...more });
const hexOf = (s) => Buffer.from(s, 'utf8').toString('hex');

function fakeKeychain(text) {
  const kc = { text, calls: [], finds: 0, writes: 0, onFind: null, damage: null };
  kc.run = (args, input) => {
    kc.calls.push({ args, input });
    if (args[0] === 'find-generic-password') {
      kc.finds += 1;
      const forced = kc.onFind && kc.onFind(kc.finds);
      if (forced) return forced;
      if (kc.text === null) return { status: 44, stdout: '', error: null };
      return { status: 0, stdout: `${/[^\x20-\x7e]/.test(kc.text) ? hexOf(kc.text) : kc.text}\n`, error: null };
    }
    if (args[0] === 'add-generic-password') { // #960: an argument is stored whole
      kc.writes += 1;
      const whole = Buffer.from(args[args.indexOf('-X') + 1], 'hex').toString('utf8');
      kc.text = kc.damage ? kc.damage(whole, kc.writes) : whole;
      return { status: 0, stdout: '', error: null };
    }
    const line = Buffer.from(input).subarray(0, 4095).toString();
    const m = /-X "([0-9a-f]*)/.exec(line);
    const value = Buffer.from(m[1].slice(0, m[1].length - (m[1].length % 2)), 'hex').toString('utf8');
    kc.writes += 1;
    kc.text = kc.damage ? kc.damage(value, kc.writes) : value;
    return { status: line.length < input.length ? 1 : 0, stdout: '', error: null };
  };
  kc.added = () => kc.calls.filter((c) => c.args[0] !== 'find-generic-password');
  return kc;
}

// A home with A saved and B logged in, on a "Mac" whose keychain holds B.
function mac({ item = itemText(B), saved = [A], active = B, commandLine } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-claude-mac-'));
  const config = path.join(home, '.claude.json');
  const file = path.join(home, '.claude', '.credentials.json');
  fs.mkdirSync(path.join(home, '.claude'));
  const storeDir = path.join(home, '.config', 'web-terminal', 'claude-accounts');
  fs.mkdirSync(path.join(storeDir, 'backups'), { recursive: true });
  for (const w of saved) fs.writeFileSync(path.join(storeDir, `${w.account.emailAddress}.json`), JSON.stringify({ claudeAiOauth: w.oauth, oauthAccount: w.account }));
  fs.writeFileSync(config, JSON.stringify({ numStartups: 3, oauthAccount: active.account }, null, 2));
  const kc = fakeKeychain(item);
  const env = { platform: 'darwin', userHome: home, run: kc.run, ...(commandLine && { commandLine }) };
  return {
    home, kc, env, config, file, storeDir,
    switchToA: () => lib.switchTo('a@example.com', home, env),
    status: () => lib.status(home, env),
    savedToken: (w) => JSON.parse(fs.readFileSync(path.join(storeDir, `${w.account.emailAddress}.json`), 'utf8')).claudeAiOauth.refreshToken,
    account: () => JSON.parse(fs.readFileSync(config, 'utf8')).oauthAccount,
  };
}

const thrown = (fn) => { try { fn(); } catch (e) { return e; } throw new Error('expected a refusal'); };
const noSecret = (s) => { expect(s).not.toContain('secret'); expect(s).not.toContain(hexOf('secret')); };

test.describe('claude-account on macOS (#885)', () => {
  test('reads and switches the keychain item: same service and account, stdin only, no file', () => {
    const m = mac();
    expect(m.status().active).toMatchObject({ email: 'b@example.com' });
    expect(m.switchToA()).toMatchObject({ from: 'b@example.com', to: 'a@example.com', alreadyActive: false });
    expect(JSON.parse(m.kc.text)).toEqual({ claudeAiOauth: A.oauth, mcpOAuth: MCP });
    expect(m.account()).toEqual(A.account);
    expect(fs.existsSync(m.file)).toBe(false);
    const writes = m.kc.added();
    expect(writes).toHaveLength(1);
    expect(writes[0].args).toEqual(['-i']); // the secret is on stdin, never an argument `ps` shows
    expect(writes[0].input).toContain(`add-generic-password -U -a "${os.userInfo().username}" -s "Claude Code-credentials" -X "`);
    for (const c of m.kc.calls) noSecret(c.args.join(' '));
  });

  test('the account name comes from the password database, not $USER', () => {
    const was = process.env.USER;
    process.env.USER = 'somebody-else';
    try {
      const m = mac();
      m.status();
      expect(m.kc.calls[0].args).toEqual(['find-generic-password', '-a', os.userInfo().username, '-s', 'Claude Code-credentials', '-w']);
    } finally { if (was === undefined) delete process.env.USER; else process.env.USER = was; }
  });

  test('a login too large for one stdin line is shown and saved, and never written', () => {
    const big = { ...MCP, more: { blob: 'x'.repeat(2500) } };
    const m = mac({ item: JSON.stringify({ claudeAiOauth: B.oauth, mcpOAuth: big }) });
    expect(m.status().active.email).toBe('b@example.com');
    const before = m.kc.text;
    const e = thrown(m.switchToA);
    expect(e).toBeInstanceOf(lib.Refusal);
    expect(e.message).toContain('too large');
    expect(m.kc.added()).toHaveLength(0);
    expect(m.kc.text).toBe(before);
    expect(m.account()).toEqual(B.account);
    expect(m.savedToken(B)).toBe(B.oauth.refreshToken); // saved first, as on every machine
    expect(fs.readdirSync(path.join(m.storeDir, 'backups'))).toEqual([]);
  });

  test('a new login that fits over an old one that does not is refused: it could not be undone', () => {
    const long = who('b');
    long.oauth = oauth('b', { pad: 'p'.repeat(2000) });
    const m = mac({ item: itemText(long), active: long });
    expect(thrown(m.switchToA).message).toContain('too large');
    expect(m.kc.added()).toHaveLength(0);
  });

  // #960 - the owner may allow a too large login on a command line, per machine.
  const BIG_MCP = { ...MCP, more: { blob: 'x'.repeat(5000) } };
  const bigItem = () => JSON.stringify({ claudeAiOauth: B.oauth, mcpOAuth: BIG_MCP });
  const allowed = { commandLine: () => true };

  test('where the command line is allowed, a too large login is switched, and its MCP logins stay (#960)', () => {
    const m = mac({ item: bigItem(), ...allowed });
    expect(m.switchToA()).toMatchObject({ to: 'a@example.com', alreadyActive: false });
    expect(JSON.parse(m.kc.text)).toEqual({ claudeAiOauth: A.oauth, mcpOAuth: BIG_MCP });
    expect(m.account()).toEqual(A.account);
    const writes = m.kc.added();
    expect(writes).toHaveLength(1);
    expect(writes[0].args.slice(0, -1)).toEqual(['add-generic-password', '-U', '-a', os.userInfo().username, '-s', 'Claude Code-credentials', '-X']);
    expect(writes[0].input).toBeUndefined();
  });

  test('a login that fits goes through stdin, also where the command line is allowed (#960)', () => {
    const m = mac(allowed);
    m.switchToA();
    expect(m.kc.added().map((c) => c.args)).toEqual([['-i']]);
    for (const c of m.kc.calls) noSecret(c.args.join(' '));
  });

  test('the setting turned off during a switch does not refuse the put-back (#960)', () => {
    let asked = 0;
    const m = mac({ item: bigItem(), commandLine: () => { asked += 1; return asked === 1; } });
    const before = JSON.parse(m.kc.text);
    const real = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (path.resolve(to) === path.resolve(m.config)) throw Object.assign(new Error('nope'), { code: 'EROFS' });
      return real(from, to);
    };
    let e;
    try { e = thrown(m.switchToA); } finally { fs.renameSync = real; }
    expect(e).toBeInstanceOf(lib.Refusal);
    expect(e.message).toContain('the login was put back');
    expect(JSON.parse(m.kc.text)).toEqual(before);
    expect(m.account()).toEqual(B.account);
    // The next switch asks again.
    expect(thrown(m.switchToA).message).toContain('too large');
  });

  test('a damaged command-line write is found, the old login is put back, no token in the words (#960)', () => {
    const m = mac({ item: bigItem(), ...allowed });
    const before = m.kc.text;
    m.kc.damage = (value, n) => (n === 1 ? value.slice(0, value.length - 9) : value);
    const e = thrown(m.switchToA);
    expect(e).toBeInstanceOf(lib.Refusal);
    expect(e.message).toContain('put back');
    noSecret(e.message);
    expect(m.kc.text).toBe(before);
    expect(m.kc.added()).toHaveLength(2);
    expect(m.account()).toEqual(B.account);
  });

  test('a command-line write that cannot be read back is not undone blindly (#960)', () => {
    const m = mac({ item: bigItem(), ...allowed });
    m.kc.onFind = (n) => (n < 3 ? null : { status: null, stdout: '', error: 'ETIMEDOUT' });
    const e = thrown(m.switchToA);
    expect(e.message).toContain('cannot be read');
    noSecret(e.message);
    expect(m.kc.added()).toHaveLength(1);
  });

  test('only a readable config.json that says exactly true allows it (#960)', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-claude-mac-')), 'config.json');
    const was = process.env.WT_CONFIG_FILE;
    process.env.WT_CONFIG_FILE = file;
    try {
      expect(store.commandLineAllowed()).toBe(false); // no file
      for (const [text, want] of [['{}', false], ['{"claudeLoginOnCommandLine":"true"}', false], ['{"claudeLoginOnCommandLine":1}', false],
        ['{"claudeLoginOnCommandLine":true', false], ['[true]', false], ['{"claudeLoginOnCommandLine":false}', false], ['{"claudeLoginOnCommandLine":true}', true]]) {
        fs.writeFileSync(file, text);
        expect(store.commandLineAllowed(), text).toBe(want);
      }
      // The switch itself asks this file, each time.
      const m = mac({ item: bigItem() });
      fs.writeFileSync(file, '{}');
      expect(thrown(m.switchToA).message).toContain('too large');
      fs.writeFileSync(file, '{"claudeLoginOnCommandLine":true}');
      expect(m.switchToA().to).toBe('a@example.com');
    } finally { if (was === undefined) delete process.env.WT_CONFIG_FILE; else process.env.WT_CONFIG_FILE = was; }
  });

  test('a cut write is found by reading back, and the old login is put back', () => {
    const m = mac();
    const before = m.kc.text;
    m.kc.damage = (value, n) => (n === 1 ? value.slice(0, value.length - 9) : value);
    const e = thrown(m.switchToA);
    expect(e).toBeInstanceOf(lib.Refusal);
    expect(e.message).toContain('put back');
    expect(m.kc.text).toBe(before);
    expect(m.account()).toEqual(B.account);
    noSecret(e.message);
  });

  test('a cut write that cannot be put back says so, without a token', () => {
    const m = mac();
    m.kc.damage = (value) => value.slice(0, 40);
    const e = thrown(m.switchToA);
    expect(e).not.toBeInstanceOf(lib.Refusal);
    expect(e.message).toContain('/login');
    noSecret(e.message);
    expect(m.account()).toEqual(B.account);
  });

  test('a write the keychain ignores changes nothing', () => {
    const m = mac();
    const before = m.kc.text;
    m.kc.damage = () => before;
    expect(thrown(m.switchToA).message).toContain('did not take');
    expect(m.kc.added()).toHaveLength(1);
    expect(m.account()).toEqual(B.account);
  });

  test('a read-back that fails once is asked again', () => {
    const m = mac();
    // finds 1 and 2 are switchTo's reads; 3 is the check after the write.
    m.kc.onFind = (n) => (n === 3 ? { status: null, stdout: '', error: 'ETIMEDOUT' } : null);
    expect(m.switchToA().to).toBe('a@example.com');
    expect(m.kc.added()).toHaveLength(1);
  });

  test('a write that cannot be read back is not "undone" blindly', () => {
    const m = mac();
    // A running session stored a fresh token meanwhile: writing the old one over it would lose the login.
    const theirs = itemText({ oauth: { ...B.oauth, refreshToken: 'refresh-b9-secret' } });
    m.kc.onFind = (n) => {
      if (n < 3) return null;
      m.kc.text = theirs;
      return { status: null, stdout: '', error: 'ETIMEDOUT' };
    };
    const e = thrown(m.switchToA);
    expect(e).not.toBeInstanceOf(lib.Refusal);
    expect(e.message).toContain('cannot be read');
    expect(e.message).toContain('/login');
    noSecret(e.message);
    expect(m.kc.text).toBe(theirs);
    expect(m.kc.added()).toHaveLength(1);
    expect(m.account()).toEqual(B.account);
  });

  test('an item removed during the write is not created again', () => {
    const m = mac();
    m.kc.onFind = (n) => { if (n === 3) m.kc.text = null; return null; };
    expect(thrown(m.switchToA).message).toContain('removed from the keychain');
    expect(m.kc.added()).toHaveLength(1);
    expect(m.kc.text).toBeNull();
    expect(m.account()).toEqual(B.account);
  });

  test("one account's token is never saved under another's name", () => {
    // What an unchecked write can leave: the keychain holds A, .claude.json names B.
    const m = mac({ item: itemText(A), saved: [A, B], active: B });
    for (const fn of [() => lib.save(null, m.home, m.env), () => lib.switchTo('a@example.com', m.home, m.env)]) {
      const e = thrown(fn);
      expect(e).toBeInstanceOf(lib.Refusal);
      expect(e.message).toContain('/login');
      noSecret(e.message);
    }
    expect(m.savedToken(B)).toBe(B.oauth.refreshToken);
    expect(m.kc.added()).toHaveLength(0);
  });

  test('a session refreshing the new login right after the write is not rolled back', () => {
    const m = mac();
    const rotated = itemText({ oauth: { ...A.oauth, refreshToken: 'refresh-a2-secret' } });
    m.kc.damage = () => rotated;
    expect(m.switchToA().warning).toMatch(/refreshed right after/);
    expect(m.kc.text).toBe(rotated);
    expect(m.kc.added()).toHaveLength(1);
  });

  for (const [what, answer] of [
    ['a prompt nobody answers', { status: null, stdout: '', error: 'ETIMEDOUT' }],
    ['a locked keychain', { status: 36, stdout: '', error: null }],
  ]) {
    test(`${what} is a refusal that changes nothing, not "logged out"`, () => {
      const m = mac();
      m.kc.onFind = () => answer;
      for (const fn of [m.status, m.switchToA, () => lib.save(null, m.home, m.env)]) {
        const e = thrown(fn);
        expect(e).toBeInstanceOf(lib.Refusal);
        expect(e.message).toContain('could not read');
      }
      expect(m.kc.added()).toHaveLength(0);
      expect(m.account()).toEqual(B.account);
    });
  }

  test('a failed read is not repeated by the polled status for a minute; an action asks again', () => {
    const m = mac();
    let now = 1000;
    m.env.now = () => now;
    m.kc.onFind = () => ({ status: null, stdout: '', error: 'ETIMEDOUT' });
    thrown(m.status);
    thrown(m.status);
    expect(m.kc.finds).toBe(1);
    thrown(m.switchToA);
    expect(m.kc.finds).toBe(2);
    now += 61 * 1000;
    thrown(m.status);
    expect(m.kc.finds).toBe(3);
    m.kc.onFind = null;
    expect(m.switchToA().to).toBe('a@example.com');
    expect(m.status().active.email).toBe('a@example.com'); // a good read ends the remembered failure
  });

  test('an unanswered prompt is asked less and less often by the polled status', () => {
    const m = mac();
    let now = 0;
    m.env.now = () => now;
    m.kc.onFind = () => ({ status: null, stdout: '', error: 'ETIMEDOUT' });
    const askedAfter = (minutes) => { now += minutes * 60 * 1000; const was = m.kc.finds; thrown(m.status); return m.kc.finds > was; };
    expect(askedAfter(0)).toBe(true);
    expect(askedAfter(1)).toBe(true); // then 5 minutes
    expect(askedAfter(4)).toBe(false);
    expect(askedAfter(1)).toBe(true); // then 25
    expect(askedAfter(24)).toBe(false);
    expect(askedAfter(1)).toBe(true); // then 30, the most
    expect(askedAfter(29)).toBe(false);
    expect(askedAfter(1)).toBe(true);
    // a keychain that says no at once costs nothing to ask again
    m.kc.onFind = () => ({ status: 36, stdout: '', error: null });
    expect(askedAfter(30)).toBe(true);
    expect(askedAfter(1)).toBe(true);
  });

  test('only "not found" reads as logged out, and a switch then creates no item', () => {
    const m = mac({ item: null });
    expect(m.status()).toMatchObject({ active: null, saved: [{ email: 'a@example.com' }] });
    expect(thrown(m.switchToA).message).toContain('not logged in');
    expect(m.kc.added()).toHaveLength(0);
  });

  test('with no item, the credentials file Claude Code falls back to is read and written', () => {
    const m = mac({ item: null });
    fs.writeFileSync(m.file, itemText(B));
    expect(m.status().active.email).toBe('b@example.com');
    m.switchToA();
    expect(JSON.parse(fs.readFileSync(m.file, 'utf8')).claudeAiOauth).toEqual(A.oauth);
    expect(m.kc.added()).toHaveLength(0);
    expect(m.kc.text).toBeNull();
  });

  test('two different logins, in the keychain and in the file, are refused and explained', () => {
    const m = mac();
    fs.writeFileSync(m.file, itemText(A));
    expect(thrown(m.status).message).toContain('two different Claude logins');
    expect(thrown(m.switchToA).message).toContain('two different Claude logins');
    expect(m.kc.added()).toHaveLength(0);
    expect(fs.readFileSync(m.file, 'utf8')).toBe(itemText(A));
  });

  test('the same login in both is shown, and a switch leaves both alone', () => {
    const m = mac();
    fs.writeFileSync(m.file, itemText(B));
    expect(m.status().active.email).toBe('b@example.com');
    expect(thrown(m.switchToA).message).toContain('delete ~/.claude/.credentials.json');
    expect(m.kc.added()).toHaveLength(0);
    expect(fs.readFileSync(m.file, 'utf8')).toBe(itemText(B));
    // a file that holds no login is no obstacle
    fs.writeFileSync(m.file, JSON.stringify({ mcpOAuth: MCP }));
    expect(m.switchToA().to).toBe('a@example.com');
    expect(fs.readFileSync(m.file, 'utf8')).toBe(JSON.stringify({ mcpOAuth: MCP }));
  });

  test('a value printed as hex is decoded, and non-ASCII and unknown keys survive the switch', () => {
    const extra = { somethingNew: { name: 'é שלום', n: [1, null, false] } };
    const m = mac({ item: itemText(B, extra) });
    expect(m.status().active.email).toBe('b@example.com');
    m.switchToA();
    expect(JSON.parse(m.kc.text)).toEqual({ claudeAiOauth: A.oauth, mcpOAuth: MCP, ...extra });
  });

  test('a refresh between the first read and the write is saved (#399, through the keychain)', () => {
    const m = mac();
    // find 1 is switchTo's first read; find 2 its re-read before the write.
    m.kc.onFind = (n) => { if (n === 2) m.kc.text = itemText({ oauth: { ...B.oauth, refreshToken: 'refresh-b2-secret' } }); return null; };
    m.switchToA();
    expect(m.savedToken(B)).toBe('refresh-b2-secret');
  });

  test('when .claude.json cannot be written, the keychain gets the old login back', () => {
    const m = mac();
    const before = JSON.parse(m.kc.text);
    const real = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (path.resolve(to) === path.resolve(m.config)) throw Object.assign(new Error('nope'), { code: 'EROFS' });
      return real(from, to);
    };
    let e;
    try { e = thrown(m.switchToA); } finally { fs.renameSync = real; }
    expect(e).toBeInstanceOf(lib.Refusal);
    expect(e.message).toContain('the login was put back');
    expect(JSON.parse(m.kc.text)).toEqual(before);
    expect(m.account()).toEqual(B.account);
    expect(m.kc.added()).toHaveLength(2);
  });

  test('a config directory never touches the keychain, and is "not supported" on macOS', () => {
    const m = mac();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-claude-home-'));
    const files = lib.configDirFiles(dir);
    fs.writeFileSync(files.cred, itemText(A));
    fs.writeFileSync(files.config, JSON.stringify({ oauthAccount: A.account }));
    expect(lib.readLogin(files).login.claudeAiOauth).toEqual(A.oauth);
    expect(lib.readConfigDirLogin(dir, { platform: 'win32' })).toMatchObject({ email: 'a@example.com' });
    expect(lib.readConfigDirLogin(dir, { platform: 'darwin' })).toBeNull();
    expect(() => lib.installBridgeRenewed({ claudeAiOauth: A.oauth, oauthAccount: A.account }, { wanted: { email: 'a@example.com' }, dir, platform: 'darwin' }))
      .toThrow(/not supported on macOS/);
    expect(fs.readFileSync(files.cred, 'utf8')).toBe(itemText(A));
    expect(m.kc.calls).toHaveLength(0);
  });

  // The real runner is reached only with the account's own home and no WT_TEST, so these stub
  // child_process before asking for it: nothing is ever started.
  function withRealRunner(answer, fn) {
    const spawn = cp.spawnSync;
    const was = process.env.WT_TEST;
    const calls = [];
    cp.spawnSync = (file, args, opts) => { calls.push({ file, args, opts }); return answer; };
    delete process.env.WT_TEST;
    try { return fn(calls); } finally {
      cp.spawnSync = spawn;
      if (was !== undefined) process.env.WT_TEST = was;
    }
  }

  test('a redirected home, and WT_TEST, never run `security`', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-claude-mac-'));
    const file = path.join(home, '.claude', '.credentials.json');
    const absent = { status: 44, stdout: '', error: undefined };
    withRealRunner(absent, (calls) => {
      // redirected: not the home the password database names
      expect(() => store.credentialsStore(home, file, { platform: 'darwin' }).read()).toThrow(/no Claude login file/);
      process.env.WT_TEST = '1';
      expect(() => store.credentialsStore(home, file, { platform: 'darwin', userHome: home }).read()).toThrow(/no Claude login file/);
      expect(calls).toHaveLength(0);
      delete process.env.WT_TEST;
      expect(store.credentialsStore(home, file, { platform: 'darwin', userHome: home }).read()).toBeNull();
      expect(calls).toHaveLength(1);
    });
  });

  test('`security` runs with a hard time limit, and what it prints on stderr is dropped', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-claude-mac-'));
    const file = path.join(home, '.claude', '.credentials.json');
    withRealRunner({ status: 1, stdout: '', stderr: 'unknown command "secret"', error: undefined }, (calls) => {
      const e = thrown(() => store.credentialsStore(home, file, { platform: 'darwin', userHome: home }).read());
      noSecret(e.message);
      expect(calls[0].file).toBe('/usr/bin/security');
      expect(calls[0].opts).toMatchObject({ timeout: 5000, killSignal: 'SIGKILL' });
    });
  });

  test('the store folder and its files are owner-only, also when they were already there', () => {
    const m = mac();
    const modes = new Map();
    const real = fs.chmodSync;
    fs.chmodSync = (p, mode) => { modes.set(path.resolve(p), mode); return real(p, mode); };
    try { lib.save(null, m.home, m.env); } finally { fs.chmodSync = real; }
    expect(modes.get(path.resolve(m.storeDir))).toBe(0o700);
    expect(modes.get(path.resolve(m.storeDir, 'backups'))).toBe(0o700);
    expect(modes.get(path.resolve(m.storeDir, 'a@example.com.json'))).toBe(0o600);
  });

  test('a refusal for a missing login reads as words, not as a system code', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-claude-mac-'));
    const e = thrown(() => lib.status(home, { platform: 'win32' }));
    expect(e.message).toMatch(/^this machine has no Claude login file: run \/login/);
    expect(e.message).not.toMatch(/ENOENT|credentials\.json/);
  });
});
