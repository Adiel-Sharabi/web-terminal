// scripts/claude-account.js — switch this machine's Claude login between saved accounts (#389).
//
// The script's whole job is a filesystem effect on two files that also hold things it
// must never touch (mcpOAuth beside the login; ~100 other keys beside oauthAccount), so
// it is driven as a real child process against an isolated HOME and the files are
// compared byte for byte.
const { test, expect, request: pwRequest } = require('@playwright/test');
const { BASE, authCtx } = require('./test-helpers');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SCRIPT = path.resolve(__dirname, '..', 'scripts', 'claude-account.js');

const ACCOUNT_A = {
  oauth: { accessToken: 'access-A-secret', refreshToken: 'refresh-A-secret', expiresAt: Date.now() + 3600e3, refreshTokenExpiresAt: Date.now() + 20 * 864e5, subscriptionType: 'max' },
  account: { accountUuid: 'uuid-a', emailAddress: 'a@example.com', organizationUuid: 'org-a', organizationName: 'A org' },
};
const ACCOUNT_B = {
  oauth: { accessToken: 'access-B-secret', refreshToken: 'refresh-B-secret', expiresAt: Date.now() + 3600e3, refreshTokenExpiresAt: Date.now() + 3 * 864e5, subscriptionType: 'pro' },
  account: { accountUuid: 'uuid-b', emailAddress: 'b@example.com', organizationUuid: 'org-b', organizationName: 'B org' },
};
const MCP = { 'plugin:x|1': { accessToken: 'mcp-secret', expiresAt: 1 } };

function makeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-claude-account-'));
  fs.mkdirSync(path.join(home, '.claude'));
  return home;
}
const credFile = (home) => path.join(home, '.claude', '.credentials.json');
const configFile = (home) => path.join(home, '.claude.json');

// Written the way Claude Code writes them: credentials compact, .claude.json indented.
function login(home, who) {
  fs.writeFileSync(credFile(home), JSON.stringify({ mcpOAuth: MCP, claudeAiOauth: who.oauth }));
  const config = fs.existsSync(configFile(home)) ? JSON.parse(fs.readFileSync(configFile(home), 'utf8')) : { numStartups: 3, projects: { 'C:/x': { a: 1 } } };
  fs.writeFileSync(configFile(home), JSON.stringify({ ...config, oauthAccount: who.account }, null, 2) + '\n');
}

// The approvals for every ordered pair of distinct logins, ids written `account:org`.
function allMoves(ids) {
  const moves = {};
  for (const a of ids) for (const b of ids) if (a !== b) moves[`login:${a}>login:${b}`] = true;
  return moves;
}

function run(home, ...args) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    env: { ...process.env, HOME: home, USERPROFILE: home },
    encoding: 'utf8',
    windowsHide: true,
  });
  return { code: r.status, out: r.stdout + r.stderr };
}

test.describe('claude-account', () => {
  test('switch writes the saved login and leaves everything else in both files as it was', () => {
    const home = makeHome();
    login(home, ACCOUNT_A);
    expect(run(home, 'save').code).toBe(0);
    login(home, ACCOUNT_B); // what a manual /login to B leaves behind
    const credBefore = JSON.parse(fs.readFileSync(credFile(home), 'utf8'));
    const configBefore = JSON.parse(fs.readFileSync(configFile(home), 'utf8'));

    const r = run(home, 'switch', 'a@example.com');
    expect(r.code, r.out).toBe(0);

    const cred = JSON.parse(fs.readFileSync(credFile(home), 'utf8'));
    const config = JSON.parse(fs.readFileSync(configFile(home), 'utf8'));
    expect(cred).toEqual({ ...credBefore, claudeAiOauth: ACCOUNT_A.oauth });
    // The login, plus Claude Code's approval of the move (#657), both ways (#741) - nothing else.
    expect(config).toEqual({ ...configBefore, oauthAccount: ACCOUNT_A.account,
      approvedAccountMoves: allMoves(['uuid-a:org-a', 'uuid-b:org-b']) });
    expect(JSON.stringify(cred.mcpOAuth)).toBe(JSON.stringify(MCP));
    // The files keep their own layout.
    expect(fs.readFileSync(credFile(home), 'utf8')).not.toContain('\n');
    expect(fs.readFileSync(configFile(home), 'utf8')).toMatch(/^\{\n {2}"numStartups"/);
  });

  test('switch saves the current login first, so switching back restores it', () => {
    const home = makeHome();
    login(home, ACCOUNT_A);
    run(home, 'save');
    login(home, ACCOUNT_B); // B was never saved by hand
    expect(run(home, 'switch', 'a@example.com').code).toBe(0);
    const r = run(home, 'switch', 'b@example.com');
    expect(r.code, r.out).toBe(0);
    expect(JSON.parse(fs.readFileSync(credFile(home), 'utf8')).claudeAiOauth).toEqual(ACCOUNT_B.oauth);
    expect(JSON.parse(fs.readFileSync(configFile(home), 'utf8')).oauthAccount).toEqual(ACCOUNT_B.account);
  });

  // #657 - Claude Code 2.1.341 stops a session whose login changed since it began, unless
  // ~/.claude.json approves that move; the key shape was measured against the real CLI.
  test('a switch approves the move from every saved account and keeps approvals already there', () => {
    const home = makeHome();
    const C = { oauth: { ...ACCOUNT_A.oauth, refreshToken: 'refresh-C-secret' },
      account: { accountUuid: 'uuid-c', emailAddress: 'c@example.com', organizationUuid: 'org-c', organizationName: 'C org' } };
    login(home, C); run(home, 'save');
    login(home, ACCOUNT_A); run(home, 'save');
    login(home, ACCOUNT_B);
    const config0 = JSON.parse(fs.readFileSync(configFile(home), 'utf8'));
    fs.writeFileSync(configFile(home), JSON.stringify({ ...config0, approvedAccountMoves: { 'login:x:y>login:z:w': true } }, null, 2) + '\n');

    const r = run(home, 'switch', 'a@example.com');
    expect(r.code, r.out).toBe(0);
    expect(r.out).not.toContain('WARNING');
    // #741: every move between every two known logins, both ways - the saved ones, the one
    // being left, and the ones named in approvals already there (x:y, z:w).
    expect(JSON.parse(fs.readFileSync(configFile(home), 'utf8')).approvedAccountMoves)
      .toEqual(allMoves(['uuid-a:org-a', 'uuid-b:org-b', 'uuid-c:org-c', 'x:y', 'z:w']));
    // and back: B is saved now, so the move from A and from C to B is approved too
    expect(run(home, 'switch', 'b@example.com').code).toBe(0);
    const moves = JSON.parse(fs.readFileSync(configFile(home), 'utf8')).approvedAccountMoves;
    expect(moves['login:uuid-a:org-a>login:uuid-b:org-b']).toBe(true);
    expect(moves['login:uuid-c:org-c>login:uuid-b:org-b']).toBe(true);
    expect(Object.keys(moves).some((k) => k.endsWith('>login:uuid-b:org-b') && k.startsWith('login:uuid-b'))).toBe(false);
  });

  test('a login without an organization id gets no approval key, and the switch says sessions will ask', () => {
    const home = makeHome();
    const noOrg = { oauth: ACCOUNT_B.oauth, account: { accountUuid: 'uuid-n', emailAddress: 'n@example.com', organizationName: 'N org' } };
    login(home, ACCOUNT_A); run(home, 'save');
    login(home, noOrg);
    const r = run(home, 'switch', 'a@example.com');
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('running sessions will stop and ask');
    // nothing to approve and no key before: none is added
    expect('approvedAccountMoves' in JSON.parse(fs.readFileSync(configFile(home), 'utf8'))).toBe(false);
  });

  test('an approvedAccountMoves that is not an object is left alone, and the switch says sessions will ask', () => {
    const home = makeHome();
    login(home, ACCOUNT_A); run(home, 'save');
    login(home, ACCOUNT_B);
    const config0 = JSON.parse(fs.readFileSync(configFile(home), 'utf8'));
    fs.writeFileSync(configFile(home), JSON.stringify({ ...config0, approvedAccountMoves: ['odd'] }, null, 2) + '\n');
    const r = run(home, 'switch', 'a@example.com');
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('running sessions will stop and ask');
    const config = JSON.parse(fs.readFileSync(configFile(home), 'utf8'));
    expect(config.approvedAccountMoves).toEqual(['odd']);
    expect(config.oauthAccount).toEqual(ACCOUNT_A.account);
  });

  test('refuses, changing nothing, when a login file is empty, not JSON, or missing', () => {
    for (const bad of ['{}', '{"oauthAccount":', null]) {
      const home = makeHome();
      login(home, ACCOUNT_A);
      run(home, 'save');
      login(home, ACCOUNT_B);
      if (bad === null) fs.unlinkSync(configFile(home)); else fs.writeFileSync(configFile(home), bad);
      const credText = fs.readFileSync(credFile(home), 'utf8');

      const r = run(home, 'switch', 'a@example.com');
      expect(r.code, r.out).toBe(2);
      expect(r.out).toContain('nothing was changed');
      expect(fs.readFileSync(credFile(home), 'utf8')).toBe(credText);
      if (bad === null) expect(fs.existsSync(configFile(home))).toBe(false);
      else expect(fs.readFileSync(configFile(home), 'utf8')).toBe(bad);
    }
  });

  test('a label cannot name a file outside the account store, or a device', () => {
    const home = makeHome();
    login(home, ACCOUNT_A);
    for (const label of ['../evil', 'a/b', 'a\\b', '..', 'NUL', 'con.backup', 'COM1']) {
      const r = run(home, 'save', label);
      expect(r.code, label).toBe(2);
      expect(r.out).toContain('not a usable label');
    }
    expect(fs.existsSync(path.join(home, '.config', 'web-terminal', 'evil.json'))).toBe(false);
  });

  test('never prints a token, and warns when a saved refresh token is about to expire', () => {
    const home = makeHome();
    login(home, ACCOUNT_B);
    run(home, 'save');
    login(home, ACCOUNT_A);
    const outputs = [run(home, 'save'), run(home, 'status'), run(home, 'switch', 'b@example.com'), run(home, 'status')]
      .map((r) => r.out).join('\n');
    expect(outputs).not.toMatch(/secret/);
    expect(run(home, 'status').out).toContain('WARNING: refresh token expires within 7 days');
  });

  test('a switch to an unknown account changes nothing', () => {
    const home = makeHome();
    login(home, ACCOUNT_A);
    const credText = fs.readFileSync(credFile(home), 'utf8');
    const r = run(home, 'switch', 'nobody@example.com');
    expect(r.code).toBe(2);
    expect(r.out).toContain('no saved account');
    expect(fs.readFileSync(credFile(home), 'utf8')).toBe(credText);
  });

  // The two files must never name different accounts: the next save would file B's
  // tokens under A. A read-only .claude.json makes the SECOND write fail for real.
  test('when .claude.json cannot be written, the login is put back and the saved copies stay right', () => {
    // Read-only only stops a rename on Windows (the attribute); POSIX rename ignores the mode.
    test.skip(process.platform !== 'win32', 'the fault is injected through the Windows read-only attribute');
    const home = makeHome();
    login(home, ACCOUNT_A);
    run(home, 'save');
    login(home, ACCOUNT_B);
    run(home, 'save');
    const credText = fs.readFileSync(credFile(home), 'utf8');
    fs.chmodSync(configFile(home), 0o444);
    try {
      const r = run(home, 'switch', 'a@example.com');
      expect(r.code, r.out).toBe(2);
      expect(r.out).toContain('the login was put back');
    } finally {
      fs.chmodSync(configFile(home), 0o644);
    }
    expect(JSON.parse(fs.readFileSync(credFile(home), 'utf8'))).toEqual(JSON.parse(credText));
    expect(JSON.parse(fs.readFileSync(configFile(home), 'utf8')).oauthAccount).toEqual(ACCOUNT_B.account);
    // A later switch still finds A's own tokens under A.
    expect(run(home, 'switch', 'a@example.com').code).toBe(0);
    expect(JSON.parse(fs.readFileSync(credFile(home), 'utf8')).claudeAiOauth).toEqual(ACCOUNT_A.oauth);
  });

  test('one user in two organizations is two accounts', () => {
    const home = makeHome();
    const personal = { oauth: ACCOUNT_A.oauth, account: { ...ACCOUNT_A.account, organizationUuid: 'org-personal' } };
    const team = {
      oauth: { ...ACCOUNT_B.oauth, refreshTokenExpiresAt: Date.now() + 20 * 864e5 },
      account: { ...ACCOUNT_A.account, organizationUuid: 'org-team' },
    };
    login(home, personal);
    run(home, 'save', 'personal');
    login(home, team);
    run(home, 'save', 'team');
    const r = run(home, 'switch', 'personal');
    expect(r.code, r.out).toBe(0);
    expect(r.out).not.toContain('already on');
    expect(JSON.parse(fs.readFileSync(credFile(home), 'utf8')).claudeAiOauth).toEqual(personal.oauth);
    expect(run(home, 'switch', 'team').code).toBe(0);
    expect(JSON.parse(fs.readFileSync(credFile(home), 'utf8')).claudeAiOauth).toEqual(team.oauth);
  });

  test('one email in two organizations, saved without labels, gets two entries', () => {
    const home = makeHome();
    const personal = { oauth: ACCOUNT_A.oauth, account: { ...ACCOUNT_A.account, organizationUuid: 'org-personal' } };
    const team = { oauth: ACCOUNT_B.oauth, account: { ...ACCOUNT_A.account, organizationUuid: 'org-team' } };
    login(home, personal);
    expect(run(home, 'save').out).toContain('"a@example.com"');
    login(home, team);
    const r = run(home, 'save');
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('"a@example.com-org-team"');
    // The email is also the first entry's LABEL, and a label match wins.
    expect(run(home, 'switch', 'a@example.com').code).toBe(0);
    expect(JSON.parse(fs.readFileSync(credFile(home), 'utf8')).claudeAiOauth).toEqual(personal.oauth);
  });

  test('an email saved in two organizations under other labels is refused as ambiguous', () => {
    const home = makeHome();
    login(home, { oauth: ACCOUNT_A.oauth, account: { ...ACCOUNT_A.account, organizationUuid: 'org-personal' } });
    run(home, 'save', 'personal');
    login(home, { oauth: ACCOUNT_B.oauth, account: { ...ACCOUNT_A.account, organizationUuid: 'org-team' } });
    run(home, 'save', 'team');
    const credText = fs.readFileSync(credFile(home), 'utf8');
    const r = run(home, 'switch', 'a@example.com');
    expect(r.code, r.out).toBe(2);
    expect(r.out).toContain('name one by its label');
    expect(fs.readFileSync(credFile(home), 'utf8')).toBe(credText);
  });

  test('save refuses a label that holds another account, in any letter case', () => {
    const home = makeHome();
    login(home, ACCOUNT_A);
    expect(run(home, 'save', 'work').code).toBe(0);
    const store = path.join(home, '.config', 'web-terminal', 'claude-accounts');
    const savedA = fs.readFileSync(path.join(store, 'work.json'), 'utf8');
    login(home, ACCOUNT_B);
    for (const label of ['work', 'WORK']) {
      const r = run(home, 'save', label);
      expect(r.code, label).toBe(2);
      expect(r.out).toContain('already holds another saved login');
    }
    expect(fs.readFileSync(path.join(store, 'work.json'), 'utf8')).toBe(savedA);
  });

  test('an email outside the label alphabet still gets a default label', () => {
    const home = makeHome();
    login(home, { oauth: ACCOUNT_A.oauth, account: { ...ACCOUNT_A.account, emailAddress: "o'brien@example.com" } });
    const r = run(home, 'save');
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('"o_brien@example.com"');
  });
});

// #741 - a login changed by hand (Claude Code's /login) writes no approval, so the server
// approves every move between known logins ahead of any switch.
test.describe('approveKnownMoves (#741)', () => {
  const lib = require('../lib/claude-account');
  const moves = (home) => JSON.parse(fs.readFileSync(configFile(home), 'utf8')).approvedAccountMoves;

  test('approves both ways between the saved logins and the active one, and keeps what was there', () => {
    const home = makeHome();
    login(home, ACCOUNT_A); lib.save(null, home);
    // the active login was never saved: a /login to a new account
    login(home, ACCOUNT_B);
    const config0 = JSON.parse(fs.readFileSync(configFile(home), 'utf8'));
    fs.writeFileSync(configFile(home), JSON.stringify({ ...config0, approvedAccountMoves: { 'login:uuid-a:org-a>login:uuid-b:org-b': true, other: 'kept' } }, null, 2) + '\n');
    expect(lib.approveKnownMoves(home)).toEqual({ added: 1, problem: null });
    expect(moves(home)).toEqual({ ...allMoves(['uuid-a:org-a', 'uuid-b:org-b']), other: 'kept' });
    // the rest of the file is as it was, and so are the credentials
    const config = JSON.parse(fs.readFileSync(configFile(home), 'utf8'));
    expect(config.oauthAccount).toEqual(ACCOUNT_B.account);
    expect(config.projects).toEqual({ 'C:/x': { a: 1 } });
    expect(JSON.parse(fs.readFileSync(credFile(home), 'utf8')).claudeAiOauth).toEqual(ACCOUNT_B.oauth);
  });

  test('remembers a login only named in an approval, with no saved copy, after a /login to a third account', () => {
    const home = makeHome();
    login(home, ACCOUNT_A);
    lib.approveKnownMoves(home); // nothing saved, one login: nothing to approve
    expect(moves(home)).toBeUndefined();
    login(home, ACCOUNT_B); // /login to B: A is not saved anywhere
    const config0 = JSON.parse(fs.readFileSync(configFile(home), 'utf8'));
    // Claude Code's own "don't ask again" choice from A to B
    fs.writeFileSync(configFile(home), JSON.stringify({ ...config0, approvedAccountMoves: { 'login:uuid-a:org-a>login:uuid-b:org-b': true } }, null, 2) + '\n');
    login(home, { oauth: ACCOUNT_A.oauth, account: { accountUuid: 'uuid-c', emailAddress: 'c@example.com', organizationUuid: 'org-c' } });
    expect(lib.approveKnownMoves(home).added).toBe(5);
    expect(moves(home)).toEqual(allMoves(['uuid-a:org-a', 'uuid-b:org-b', 'uuid-c:org-c']));
  });

  test('writes nothing when every approval is there', () => {
    const home = makeHome();
    login(home, ACCOUNT_A); lib.save(null, home);
    login(home, ACCOUNT_B);
    expect(lib.approveKnownMoves(home).added).toBe(2);
    const text = fs.readFileSync(configFile(home), 'utf8');
    const mtime = fs.statSync(configFile(home)).mtimeMs;
    expect(lib.approveKnownMoves(home)).toEqual({ added: 0, problem: null });
    expect(fs.readFileSync(configFile(home), 'utf8')).toBe(text);
    expect(fs.statSync(configFile(home)).mtimeMs).toBe(mtime);
  });

  test('a move held as anything but true is never turned into an approval, and names no known login', () => {
    const home = makeHome();
    login(home, ACCOUNT_A); lib.save(null, home);
    login(home, ACCOUNT_B);
    const config0 = JSON.parse(fs.readFileSync(configFile(home), 'utf8'));
    fs.writeFileSync(configFile(home), JSON.stringify({ ...config0, approvedAccountMoves: {
      'login:uuid-b:org-b>login:uuid-a:org-a': false, // a refusal
      'login:uuid-x:org-x>login:uuid-y:org-y': false, // logins known only from a refusal
    } }, null, 2) + '\n');
    expect(lib.approveKnownMoves(home).added).toBe(1);
    expect(moves(home)).toEqual({
      'login:uuid-b:org-b>login:uuid-a:org-a': false,
      'login:uuid-x:org-x>login:uuid-y:org-y': false,
      'login:uuid-a:org-a>login:uuid-b:org-b': true,
    });
  });

  test('an approvedAccountMoves that is not an object is left alone, and says so', () => {
    const home = makeHome();
    login(home, ACCOUNT_A); lib.save(null, home);
    login(home, ACCOUNT_B);
    const config0 = JSON.parse(fs.readFileSync(configFile(home), 'utf8'));
    fs.writeFileSync(configFile(home), JSON.stringify({ ...config0, approvedAccountMoves: ['odd'] }, null, 2) + '\n');
    const text = fs.readFileSync(configFile(home), 'utf8');
    expect(lib.approveKnownMoves(home)).toEqual({ added: 0, problem: expect.stringContaining('not an object') });
    expect(fs.readFileSync(configFile(home), 'utf8')).toBe(text);
  });

  test('an active login without an organization id gets no key, and says so', () => {
    const home = makeHome();
    login(home, ACCOUNT_A); lib.save(null, home);
    login(home, { oauth: ACCOUNT_B.oauth, account: { accountUuid: 'uuid-n', emailAddress: 'n@example.com' } });
    expect(lib.approveKnownMoves(home)).toEqual({ added: 0, problem: expect.stringContaining('no account or organization id') });
    expect(moves(home)).toBeUndefined();
  });

  test('refuses, changing nothing, when ~/.claude.json is not JSON', () => {
    const home = makeHome();
    fs.writeFileSync(configFile(home), '{ not json');
    expect(() => lib.approveKnownMoves(home)).toThrow(lib.Refusal);
    expect(fs.readFileSync(configFile(home), 'utf8')).toBe('{ not json');
  });
});

// The routes behind the companion's per-machine "Switch account". The test server reads
// the home playwright.config.js puts in WT_CLAUDE_ACCOUNT_HOME, never the real one.
test.describe('/api/claude-account', () => {
  const home = process.env.WT_CLAUDE_ACCOUNT_HOME;
  let ctx;
  test.beforeAll(async () => { ctx = await authCtx(); });
  test.afterAll(async () => { await ctx.dispose(); });
  test.beforeEach(() => {
    expect(home, 'playwright.config.js sets WT_CLAUDE_ACCOUNT_HOME').toBeTruthy();
    fs.rmSync(home, { recursive: true, force: true });
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  });

  test('is advertised, reads the login, switches it, and never sends a token', async () => {
    const version = await (await ctx.get('/api/version')).json();
    expect(version.capabilities).toContain('claude-account');

    login(home, ACCOUNT_A);
    expect(run(home, 'save').code).toBe(0);
    login(home, ACCOUNT_B);

    const st = await ctx.get('/api/claude-account');
    expect(st.status()).toBe(200);
    const status = await st.json();
    expect(status.active).toMatchObject({ email: 'b@example.com', label: null });
    expect(status.saved.map((s) => s.email)).toEqual(['a@example.com']);

    const sw = await ctx.post('/api/claude-account/switch', { data: { account: 'a@example.com' } });
    expect(sw.status()).toBe(200);
    const body = await sw.text();
    expect(body).not.toMatch(/secret/);
    expect(JSON.parse(body)).toMatchObject({ from: 'b@example.com', to: 'a@example.com', alreadyActive: false });
    expect(JSON.parse(fs.readFileSync(credFile(home), 'utf8')).claudeAiOauth).toEqual(ACCOUNT_A.oauth);
    // B was saved before the switch, so the companion can switch straight back.
    expect(JSON.parse(body).status.saved.map((s) => s.email).sort()).toEqual(['a@example.com', 'b@example.com']);
  });

  test('a refusal is a 409 with the reason, and the files are untouched', async () => {
    login(home, ACCOUNT_A);
    run(home, 'save');
    login(home, ACCOUNT_B);
    fs.writeFileSync(configFile(home), '{}');
    const credText = fs.readFileSync(credFile(home), 'utf8');
    const r = await ctx.post('/api/claude-account/switch', { data: { account: 'a@example.com' } });
    expect(r.status()).toBe(409);
    expect((await r.json()).error).toContain('nothing was changed');
    expect(fs.readFileSync(credFile(home), 'utf8')).toBe(credText);
    expect(fs.readFileSync(configFile(home), 'utf8')).toBe('{}');
  });

  test('a switch without an account is a 400', async () => {
    const r = await ctx.post('/api/claude-account/switch', { data: {} });
    expect(r.status()).toBe(400);
  });

  test('save keeps the current login', async () => {
    login(home, ACCOUNT_A);
    const r = await ctx.post('/api/claude-account/save', { data: {} });
    expect(r.status()).toBe(200);
    expect((await r.json()).status.active.label).toBe('a@example.com');
  });

  test('every route needs auth', async () => {
    const anon = await pwRequest.newContext({ baseURL: BASE });
    for (const [method, url] of [['get', '/api/claude-account'], ['post', '/api/claude-account/switch'], ['post', '/api/claude-account/save']]) {
      const r = await anon[method](url, { data: method === 'post' ? { account: 'a@example.com' } : undefined, maxRedirects: 0 });
      expect([401, 302], `${method} ${url}`).toContain(r.status());
    }
    await anon.dispose();
  });
});

// #399 - the races an unattended switch (#483) makes likely. Driven in-process so a
// refresh can be landed at an exact point inside switchTo: before the N-th read of the
// credentials file returns, `onRead(N)` may rewrite it, the way a running session would.
test.describe('switchTo and a token refreshed meanwhile (#399)', () => {
  const lib = require('../lib/claude-account');
  const savedFile = (home, label) => path.join(home, '.config', 'web-terminal', 'claude-accounts', `${label}.json`);
  function withCredReads(home, onRead, fn) {
    const real = fs.readFileSync;
    let n = 0;
    fs.readFileSync = function (file, ...rest) {
      if (path.resolve(String(file)) === path.resolve(credFile(home))) { n += 1; onRead(n); }
      return real.call(this, file, ...rest);
    };
    try { return fn(); } finally { fs.readFileSync = real; }
  }
  const rotated = (who, tag) => ({ ...who, oauth: { ...who.oauth, accessToken: `access-${tag}`, refreshToken: `refresh-${tag}` } });
  const setup = () => {
    const home = makeHome();
    login(home, ACCOUNT_B); lib.save(null, home);
    login(home, ACCOUNT_A); lib.save(null, home);
    return home;
  };

  test('item 1: a refresh of the current account between the first read and the write is saved', () => {
    const home = setup();
    // Read 1 is switchTo's first read; read 2 its re-read just before the write.
    withCredReads(home, (n) => { if (n === 2) login(home, rotated(ACCOUNT_A, 'A-rotated')); }, () => lib.switchTo('b@example.com', home));
    const savedA = JSON.parse(fs.readFileSync(savedFile(home, 'a@example.com'), 'utf8'));
    expect(savedA.claudeAiOauth.refreshToken).toBe('refresh-A-rotated');
    expect(JSON.parse(fs.readFileSync(credFile(home), 'utf8')).claudeAiOauth).toEqual(ACCOUNT_B.oauth);
  });

  test('item 2: the new account refreshing at once is a switch that worked', () => {
    const home = setup();
    // Read 3 is the post-write check.
    const r = withCredReads(home, (n) => { if (n === 3) login(home, rotated(ACCOUNT_B, 'B-rotated')); }, () => lib.switchTo('b@example.com', home));
    expect(r).toMatchObject({ to: 'b@example.com', fromLabel: 'a@example.com', alreadyActive: false });
    // Not silent: a token that is not the one written could also be a late write by the old account.
    expect(r.warning).toMatch(/refreshed right after the switch/);
  });

  test('item 2: the OLD account written back over the switch is still a failure', () => {
    const home = setup();
    expect(() => withCredReads(home, (n) => {
      if (n === 3) fs.writeFileSync(credFile(home), JSON.stringify({ mcpOAuth: MCP, claudeAiOauth: ACCOUNT_A.oauth }));
    }, () => lib.switchTo('b@example.com', home))).toThrow(/do not name b@example.com/);
  });

  test('item 3: two logins without an account id are two accounts', () => {
    const home = makeHome();
    const noId = (who) => ({ oauth: who.oauth, account: { emailAddress: who.account.emailAddress } });
    login(home, noId(ACCOUNT_A)); lib.save(null, home);
    login(home, noId(ACCOUNT_B)); lib.save(null, home);
    expect(fs.existsSync(savedFile(home, 'a@example.com'))).toBe(true);
    expect(JSON.parse(fs.readFileSync(savedFile(home, 'a@example.com'), 'utf8')).claudeAiOauth).toEqual(ACCOUNT_A.oauth);
  });
});
