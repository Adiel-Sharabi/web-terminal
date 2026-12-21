// #764 - lib/claude-relogin.js (renew a machine's Claude login from one browser approval), and the
// two rules in lib/claude-account.js it installs through (decideRenewal, installRenewed).
//
// No server: pure rules, then the real factory driven by a FAKE `claude` (a node script written
// below) that listens on a loopback port, "opens" its authorize URL through the real Git bash
// (BROWSER + BASH_ENV, exactly as the lib arranges), and writes a login when the callback arrives.
const { test, expect } = require('@playwright/test');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const claudeAccount = require('../lib/claude-account');
const R = require('../lib/claude-relogin');

const { Refusal } = claudeAccount;
const WANT = 'a@example.com';

const ACCOUNT_A = {
  oauth: { accessToken: 'access-A-secret', refreshToken: 'refresh-A-secret', expiresAt: Date.now() + 3600e3, refreshTokenExpiresAt: Date.now() + 2 * 864e5, subscriptionType: 'max' },
  account: { accountUuid: 'uuid-a', emailAddress: WANT, organizationUuid: 'org-a', organizationName: 'A org' },
};
const ACCOUNT_B = {
  oauth: { accessToken: 'access-B-secret', refreshToken: 'refresh-B-secret', expiresAt: Date.now() + 3600e3, refreshTokenExpiresAt: Date.now() + 3 * 864e5, subscriptionType: 'pro' },
  account: { accountUuid: 'uuid-b', emailAddress: 'b@example.com', organizationUuid: 'org-b', organizationName: 'B org' },
};
const MCP = { 'plugin:x|1': { accessToken: 'mcp-secret', expiresAt: 1 } };
const NEW_REFRESH = 'refresh-NEW-secret';

const homes = [];   // killed from at the end of each test (the pids their states recorded)
const fsLeft = []; // removed after the file
function makeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-relogin-'));
  homes.push(home);
  fsLeft.push(home);
  fs.mkdirSync(path.join(home, '.claude'));
  return home;
}
const credFile = (home) => path.join(home, '.claude', '.credentials.json');
const configFile = (home) => path.join(home, '.claude.json');
function login(home, who, extra = {}) {
  fs.writeFileSync(credFile(home), JSON.stringify({ mcpOAuth: MCP, otherKey: { keep: 1 }, claudeAiOauth: who.oauth, ...extra }));
  const config = fs.existsSync(configFile(home)) ? JSON.parse(fs.readFileSync(configFile(home), 'utf8')) : { numStartups: 3, projects: { 'C:/x': { a: 1 } } };
  fs.writeFileSync(configFile(home), JSON.stringify({ ...config, oauthAccount: who.account }, null, 2) + '\n');
}
const bytes = (f) => fs.readFileSync(f);
const liveBytes = (home) => [bytes(credFile(home)), bytes(configFile(home))];
// After an install the move approvals may be added to .claude.json (edge 16): the login in it and the credentials stay.
const sameLogin = (home, before) => bytes(credFile(home)).equals(before[0])
  && JSON.stringify(JSON.parse(fs.readFileSync(configFile(home), 'utf8')).oauthAccount) === JSON.stringify(JSON.parse(before[1].toString('utf8')).oauthAccount);
const credJson = (home) => JSON.parse(fs.readFileSync(credFile(home), 'utf8'));
const storeOf = (home) => claudeAccount.paths(home).store;
const dirOf = (home, email) => path.join(storeOf(home), R.slugFor(email));
const stateOf = (home, email) => { try { return JSON.parse(fs.readFileSync(path.join(dirOf(home, email), 'state.json'), 'utf8')); } catch { return null; } };

const until = async (fn, what, ms = 40000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 150));
  }
};

test.afterEach(() => {
  // Only processes this spec spawned: the pid each state recorded at spawn.
  for (const home of homes.splice(0)) {
    try {
      const store = storeOf(home);
      for (const d of fs.readdirSync(store)) {
        try {
          const st = JSON.parse(fs.readFileSync(path.join(store, d, 'state.json'), 'utf8'));
          if (Number.isInteger(st.pid)) { try { process.kill(st.pid); } catch { /* gone */ } }
        } catch { /* not a login folder */ }
      }
    } catch { /* no store */ }
  }
});
test.afterAll(async () => {
  await new Promise((r) => setTimeout(r, 400));
  for (const h of fsLeft) { try { fs.rmSync(h, { recursive: true, force: true }); } catch { /* best effort */ } }
});
const track = (dir) => { if (!fsLeft.includes(dir)) fsLeft.push(dir); return dir; };

// ================================================================ A. pure rules

test.describe('claude-relogin - pure rules', () => {
  test('checkEmail accepts an address and refuses anything that could be shell text or a path', () => {
    expect(R.checkEmail(WANT)).toBe(WANT);
    expect(R.checkEmail('first.last+tag@sub.example.com')).toBe('first.last+tag@sub.example.com');
    for (const bad of ['', 'a', 'a@b', 'a b@example.com', 'a@example.com;calc', 'a@example.com"', '$(x)@example.com', 'a@exa`mple.com',
      '../a@example.com', 'a/b@example.com', 'a@example.com\n', `${'x'.repeat(70)}@example.com`, null, undefined, 5, {}]) {
      expect(() => R.checkEmail(bad), String(bad)).toThrow(R.BadInput);
    }
  });

  test('slugFor is stable, case-blind and tells two addresses with the same letters apart', () => {
    expect(R.slugFor(WANT)).toBe(R.slugFor(WANT));
    expect(R.slugFor(WANT)).toBe(R.slugFor('A@Example.com'));
    expect(R.slugFor('a.b@example.com')).not.toBe(R.slugFor('a_b@example.com'));
    expect(R.slugFor('a+b@example.com')).not.toBe(R.slugFor('a-b@example.com'));
    expect(R.slugFor(WANT)).toMatch(/^relogin-[a-z0-9_]+-[0-9a-f]{8}$/);
  });

  test('parseAuthorizeUrl takes the port from a localhost https redirect and refuses everything else', () => {
    const url = (redirect, host = 'https://claude.example/cai/oauth/authorize') => `${host}?code=true&client_id=x&state=s&redirect_uri=${encodeURIComponent(redirect)}`;
    expect(R.parseAuthorizeUrl(url('http://localhost:54321/callback'))).toEqual({ ok: true, port: 54321 });
    expect(R.parseAuthorizeUrl(url('http://localhost:1024/callback'))).toEqual({ ok: true, port: 1024 });
    expect(R.parseAuthorizeUrl(url('http://localhost:65535/callback'))).toEqual({ ok: true, port: 65535 });
    const refused = (u) => expect(R.parseAuthorizeUrl(u).ok, u).toBe(false);
    refused('https://claude.example/authorize?code=true');                                  // no redirect_uri
    refused(url('http://localhost:54321/callback', 'http://claude.example/authorize'));      // http, not https
    refused(url('http://evil.example:54321/callback'));                                      // another host
    refused(url('http://localhost:54321/other'));                                            // another path
    refused(url('https://localhost:54321/callback'));                                        // not http loopback
    refused(url('http://localhost:1023/callback'));                                          // below 1024
    refused(url('http://localhost:65536/callback'));                                         // above 65535
    refused(url('http://localhost:0/callback'));
    refused(url('http://localhost/callback'));                                               // no port
    refused(url('http://localhost:54321/callback', 'https://user:pw@claude.example/authorize')); // userinfo
    refused('not a url');
    refused(undefined);
  });

  test('validateCallback bounds both ends of code and state, and its charset', () => {
    const ok = { code: 'abcdefgh', state: '12345678' };
    expect(R.validateCallback(ok)).toEqual({ ok: true, ...ok });
    expect(R.validateCallback({ code: 'a'.repeat(512), state: 's'.repeat(256) }).ok).toBe(true);
    expect(R.validateCallback({ code: 'Aa0._~-x', state: 'Aa0._~-x' }).ok).toBe(true);
    for (const bad of [
      { code: 'abcdefg', state: '12345678' }, { code: 'abcdefgh', state: '1234567' },            // one short
      { code: 'a'.repeat(513), state: '12345678' }, { code: 'abcdefgh', state: 's'.repeat(257) }, // one long
      { code: 'abcdefg&', state: '12345678' }, { code: 'abcdefgh', state: '1234 5678' },
      { code: 'abcdefg/', state: '12345678' }, { code: 'abcdefgh', state: '1234567%' },
      { code: 'abcdefgh\n', state: '12345678' }, { code: 'abcdefgh', state: '1234567=' },
      { code: 12345678, state: '12345678' }, { code: 'abcdefgh', state: null }, { code: ['abcdefgh'], state: '12345678' }, {}, undefined,
    ]) expect(R.validateCallback(bad).ok, JSON.stringify(bad)).toBe(false);
  });

  test('callbackPath rebuilds the request from validated values and throws BadInput otherwise', () => {
    expect(R.callbackPath('abcdefgh', '12345678')).toBe('/callback?code=abcdefgh&state=12345678');
    expect(() => R.callbackPath('abc', '12345678')).toThrow(R.BadInput);
    expect(() => R.callbackPath('abcdefgh&port=1', '12345678')).toThrow(R.BadInput);
    expect(() => R.callbackPath('abcdefgh', '../../x1234')).toThrow(R.BadInput);
  });

  test('parseCallbackUrl accepts exactly /callback with one code and one state', () => {
    expect(R.parseCallbackUrl('/callback?code=abcdefgh&state=12345678')).toEqual({ ok: true, code: 'abcdefgh', state: '12345678' });
    expect(R.parseCallbackUrl('http://localhost:5000/callback?state=12345678&code=abcdefgh').ok).toBe(true);
    for (const bad of [
      '/other?code=abcdefgh&state=12345678',
      '/callback?code=abcdefgh&state=12345678&extra=1',
      '/callback?code=abcdefgh&code=zzzzzzzz&state=12345678',
      '/callback?code=abcdefgh',
      '/callback?state=12345678',
      '/callback',
      '/callback?code=abc&state=12345678',
      '/callback/x?code=abcdefgh&state=12345678',
    ]) expect(R.parseCallbackUrl(bad).ok, bad).toBe(false);
  });

  test('loginEnv scrubs the Claude and WT variables, keeps Git bash, sets the isolated config', () => {
    const base = {
      PATH: 'p', CLAUDECODE: '1', CLAUDE_CODE_OAUTH_TOKEN: 't', claude_config_dir: 'x', ANTHROPIC_API_KEY: 'k', WT_IPC_TOKEN: 'w',
      CLAUDE_CODE_GIT_BASH_PATH: 'C:/bash.exe', BROWSER: 'old', BASH_ENV: 'old', bash_env: 'old2', Home: 'h',
    };
    const out = R.loginEnv(base, { configDir: 'D' });
    expect(out).toEqual({ PATH: 'p', CLAUDE_CODE_GIT_BASH_PATH: 'C:/bash.exe', Home: 'h', CLAUDE_CONFIG_DIR: 'D' });
    expect(R.loginEnv(base, { configDir: 'D', browser: 'B', bashEnv: 'E' })).toMatchObject({ BROWSER: 'B', BASH_ENV: 'E', CLAUDE_CONFIG_DIR: 'D' });
    expect(R.loginEnv(null, { configDir: 'D' })).toEqual({ CLAUDE_CONFIG_DIR: 'D' });
  });

  test('classifyTest: pass, limited, retry, fail and frozen', () => {
    const j = (o) => JSON.stringify(o);
    const v = (r) => R.classifyTest(r).verdict;
    expect(v({ ok: true, text: j({ is_error: false, result: 'OK' }) })).toBe('pass');
    expect(v({ ok: true, text: 'OK' })).toBe('pass');
    expect(v({ ok: false, reason: 'usage-freeze' })).toBe('frozen');
    // limited: a 429, or a limit said in words - the login answered
    expect(v({ ok: false, reason: 'error', text: j({ is_error: true, api_error_status: 429, result: 'x' }) })).toBe('limited');
    expect(v({ ok: false, reason: 'error', text: j({ is_error: true, api_error_status: null, result: "You've hit your limit - resets 5pm" }) })).toBe('limited');
    expect(v({ ok: true, text: j({ is_error: true, result: 'Claude usage limit reached' }) })).toBe('limited');
    // retry: timeout, busy, 5xx, transient text
    expect(v({ ok: false, reason: 'timeout' })).toBe('retry');
    expect(v({ ok: false, reason: 'busy' })).toBe('retry');
    expect(v({ ok: false, reason: 'error', text: j({ is_error: true, api_error_status: 503, result: 'overloaded' }) })).toBe('retry');
    expect(v({ ok: false, reason: 'error', text: j({ is_error: true, api_error_status: 408, result: 'x' }) })).toBe('retry');
    expect(v({ ok: false, reason: 'error', text: j({ is_error: true, api_error_status: null, result: 'Connection lost mid-response' }) })).toBe('retry');
    // fail: a rejected login, anything unreadable
    expect(v({ ok: false, reason: 'error', text: j({ is_error: true, api_error: 'no_credential', api_error_status: null, result: 'Not logged in' }) })).toBe('fail');
    expect(v({ ok: false, reason: 'error', text: j({ is_error: true, api_error_status: 401, result: 'Invalid' }) })).toBe('fail');
    expect(v({ ok: false, reason: 'error', text: j({ is_error: true, api_error_status: 403, result: 'Forbidden' }) })).toBe('fail');
    expect(v({ ok: false, reason: 'error', text: j({ is_error: true, api_error_status: 400, result: 'bad request' }) })).toBe('fail');
    expect(v({ ok: true, text: 'something else' })).toBe('fail');
    expect(v({})).toBe('fail');
    expect(v({ ok: true, text: '' })).toBe('fail');
  });

  test('classifyTest: a rejection beats any wording, and only the API\'s own answer proves a limit (review S1)', () => {
    const j = (o) => JSON.stringify(o);
    const v = (r) => R.classifyTest(r).verdict;
    // a 401/403/no_credential is a rejected login whatever words the error carries: never installed
    expect(v({ ok: false, reason: 'error', text: j({ is_error: true, api_error_status: 403, result: 'Your usage limit was reached for this org' }) })).toBe('fail');
    expect(v({ ok: false, reason: 'error', text: j({ is_error: true, api_error_status: 401, result: 'Invalid token - the limit resets at 3pm' }) })).toBe('fail');
    expect(v({ ok: false, reason: 'error', text: j({ is_error: true, api_error: 'no_credential', api_error_status: null, result: 'You hit your limit' }) })).toBe('fail');
    // "reset" alone is no limit ("Connection reset by peer"); plain text is never the API's JSON answer
    expect(v({ ok: false, reason: 'error', text: 'API Error: Connection reset by peer' })).not.toBe('limited');
    expect(v({ ok: false, reason: 'error', text: j({ is_error: true, api_error_status: null, result: 'socket hang up, connection reset' }) })).not.toBe('limited');
    expect(v({ ok: false, reason: 'error', text: 'Claude usage limit reached' })).toBe('fail');
    // the phrases a limit notice does use still count
    expect(v({ ok: false, reason: 'error', text: j({ is_error: true, api_error_status: null, result: 'Limit resets at 5pm' }) })).toBe('limited');
    expect(v({ ok: false, reason: 'error', text: j({ is_error: true, api_error_status: null, result: 'too many requests' }) })).toBe('limited');
  });

  test('classifyTest: a run that printed nothing is tried again, never discarded (review S2)', () => {
    const v = (r) => R.classifyTest(r).verdict;
    expect(v({ ok: false, reason: 'error', text: '' })).toBe('retry');
    expect(v({ ok: false, reason: 'error' })).toBe('retry');
    expect(v({ ok: false, reason: 'error', text: '   ' })).toBe('retry');
    // ...but an answer that is not a pass and says nothing known stays a failure
    expect(v({ ok: false, reason: 'error', text: 'something unknown' })).toBe('fail');
  });

  test('classifyStatus passes only a logged-in status naming the wanted account', () => {
    const want = { email: WANT };
    expect(R.classifyStatus({ loggedIn: true, email: 'A@Example.com' }, want)).toMatchObject({ ok: true });
    expect(R.classifyStatus({ loggedIn: true, email: 'b@example.com' }, want).ok).toBe(false);
    expect(R.classifyStatus({ loggedIn: false, email: WANT }, want).ok).toBe(false);
    expect(R.classifyStatus(null, want).ok).toBe(false);
    expect(R.classifyStatus('x', want).ok).toBe(false);
    expect(R.classifyStatus({ loggedIn: true }, want).ok).toBe(false);
  });
});

// ================================================================ B. decideRenewal / installRenewed

const freshOf = (who, refresh = NEW_REFRESH) => ({ claudeAiOauth: { ...who.oauth, refreshToken: refresh }, oauthAccount: who.account });
const idOf = (a) => ({ email: a.emailAddress, accountUuid: a.accountUuid, organizationUuid: a.organizationUuid, organizationName: a.organizationName });

test.describe('claude-account - renewal decision and install', () => {
  const live = (who) => ({ claudeAiOauth: who.oauth, oauthAccount: who.account });

  test('decideRenewal: every branch', () => {
    const wanted = idOf(ACCOUNT_A.account);
    const d = (o) => claudeAccount.decideRenewal({ wanted, fresh: freshOf(ACCOUNT_A), live: null, saved: [], ...o });
    expect(d({ fresh: null })).toMatchObject({ action: 'refuse', code: 'no-login' });
    expect(d({ fresh: { claudeAiOauth: { refreshToken: 'x' }, oauthAccount: {} } })).toMatchObject({ action: 'refuse', code: 'no-login' });
    expect(d({ fresh: { claudeAiOauth: {}, oauthAccount: ACCOUNT_A.account } })).toMatchObject({ action: 'refuse', code: 'no-login' });
    expect(d({ fresh: freshOf(ACCOUNT_B) })).toMatchObject({ action: 'refuse', code: 'wrong-account', reason: 'approved as b@example.com, wanted a@example.com' });
    expect(d({ fresh: freshOf({ ...ACCOUNT_A, account: { ...ACCOUNT_A.account, organizationUuid: 'org-z', organizationName: 'Z org' } }) }))
      .toMatchObject({ action: 'refuse', code: 'wrong-org' });
    expect(d({ fresh: freshOf({ ...ACCOUNT_A, account: { ...ACCOUNT_A.account, accountUuid: 'uuid-z' } }) })).toMatchObject({ action: 'refuse', code: 'wrong-org' });
    expect(d({ live: live(ACCOUNT_A) })).toEqual({ action: 'install-live' });
    expect(d({ saved: [{ label: 'a', ...live(ACCOUNT_A) }] })).toEqual({ action: 'update-saved', label: 'a' });
    expect(d({})).toEqual({ action: 'save-new' });
    // a wanted with no ids (no earlier login here) accepts any org of that email
    expect(d({ wanted: { email: WANT }, fresh: freshOf({ ...ACCOUNT_A, account: { ...ACCOUNT_A.account, organizationUuid: 'org-z' } }) }).action).toBe('save-new');
    // live is another account: never install-live
    expect(d({ live: live(ACCOUNT_B) })).toEqual({ action: 'save-new' });
    expect(d({ live: live(ACCOUNT_B), saved: [{ label: 'a', ...live(ACCOUNT_A) }, { label: 'b', ...live(ACCOUNT_B) }] })).toEqual({ action: 'update-saved', label: 'a' });
    // same email, live is its OTHER organization: not the same account
    const other = { ...ACCOUNT_A, account: { ...ACCOUNT_A.account, organizationUuid: 'org-z' } };
    expect(d({ live: live(other) }).action).not.toBe('install-live');
    // a broken saved entry is never matched
    expect(d({ saved: [{ label: 'a', broken: true }] })).toEqual({ action: 'save-new' });
  });

  test('installRenewed on the live account replaces only claudeAiOauth, keeps every other key byte for byte, backs up', () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    const before = JSON.parse(fs.readFileSync(credFile(home), 'utf8'));
    const cfgBefore = bytes(configFile(home));
    const res = claudeAccount.installRenewed(freshOf(ACCOUNT_A), { wanted: idOf(ACCOUNT_A.account), home });
    expect(res).toMatchObject({ action: 'install-live', email: WANT });
    const after = JSON.parse(fs.readFileSync(credFile(home), 'utf8'));
    expect(after.claudeAiOauth.refreshToken).toBe(NEW_REFRESH);
    expect(JSON.stringify(after.mcpOAuth)).toBe(JSON.stringify(before.mcpOAuth));
    expect(JSON.stringify(after.otherKey)).toBe(JSON.stringify(before.otherKey));
    expect(Object.keys(after)).toEqual(Object.keys(before));
    expect(bytes(configFile(home)).equals(cfgBefore)).toBe(true); // .claude.json not rewritten
    const backups = fs.readdirSync(claudeAccount.paths(home).backups).filter((f) => f.endsWith('-credentials.json'));
    expect(backups).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(path.join(claudeAccount.paths(home).backups, backups[0]), 'utf8')).claudeAiOauth.refreshToken).toBe('refresh-A-secret');
    // and the account is saved too
    expect(claudeAccount.listSaved(claudeAccount.paths(home)).find((s) => s.oauthAccount.emailAddress === WANT).claudeAiOauth.refreshToken).toBe(NEW_REFRESH);
  });

  test('a refresh that landed between the read and the write is not lost: live credentials are re-read at install time', () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    const fresh = freshOf(ACCOUNT_A); // built from the live files as they were
    // a running session refreshes the access token and writes a new mcp entry AFTER fresh was built
    const mid = JSON.parse(fs.readFileSync(credFile(home), 'utf8'));
    mid.mcpOAuth = { 'plugin:y|2': { accessToken: 'mcp-newer' } };
    mid.otherKey = { keep: 2 };
    mid.claudeAiOauth = { ...mid.claudeAiOauth, accessToken: 'access-refreshed-meanwhile' };
    fs.writeFileSync(credFile(home), JSON.stringify(mid));
    claudeAccount.installRenewed(fresh, { wanted: idOf(ACCOUNT_A.account), home });
    const after = credJson(home);
    expect(after.mcpOAuth).toEqual({ 'plugin:y|2': { accessToken: 'mcp-newer' } });
    expect(after.otherKey).toEqual({ keep: 2 });
    expect(after.claudeAiOauth.refreshToken).toBe(NEW_REFRESH);
  });

  test('a wrong account throws Refusal and the live files are byte-identical', () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    const before = liveBytes(home);
    expect(() => claudeAccount.installRenewed(freshOf(ACCOUNT_B), { wanted: idOf(ACCOUNT_A.account), home })).toThrow(Refusal);
    const wrongOrg = freshOf({ ...ACCOUNT_A, account: { ...ACCOUNT_A.account, organizationUuid: 'org-z' } });
    expect(() => claudeAccount.installRenewed(wrongOrg, { wanted: idOf(ACCOUNT_A.account), home })).toThrow(Refusal);
    const after = liveBytes(home);
    expect(after[0].equals(before[0]) && after[1].equals(before[1])).toBe(true);
    expect(claudeAccount.listSaved(claudeAccount.paths(home))).toHaveLength(0);
  });

  test('a live account that differs leaves the live files untouched and updates or creates the saved copy', () => {
    const home = track(makeHome());
    login(home, ACCOUNT_B);
    const before = liveBytes(home);
    const p = claudeAccount.paths(home);
    // no saved copy of A: one appears
    const r1 = claudeAccount.installRenewed(freshOf(ACCOUNT_A), { wanted: idOf(ACCOUNT_A.account), home });
    expect(r1.action).toBe('save-new');
    const saved1 = claudeAccount.listSaved(p).find((s) => s.oauthAccount.emailAddress === WANT);
    expect(saved1.claudeAiOauth.refreshToken).toBe(NEW_REFRESH);
    // a saved copy of A exists: it is replaced (and its old file backed up)
    const r2 = claudeAccount.installRenewed(freshOf(ACCOUNT_A, 'refresh-NEWER'), { wanted: idOf(ACCOUNT_A.account), home });
    expect(r2).toMatchObject({ action: 'update-saved', label: saved1.label });
    expect(claudeAccount.listSaved(p).find((s) => s.label === saved1.label).claudeAiOauth.refreshToken).toBe('refresh-NEWER');
    expect(fs.readdirSync(p.backups).some((f) => f.endsWith('-saved.json'))).toBe(true);
    const after = liveBytes(home);
    expect(after[0].equals(before[0]) && after[1].equals(before[1])).toBe(true);
  });
});

// ================================================================ C. the factory with a fake claude

const BASH = ['C:/Program Files/Git/usr/bin/bash.exe', 'C:/Program Files/Git/bin/bash.exe', '/bin/bash', '/usr/bin/bash'].find((f) => fs.existsSync(f)) || null;

const FAKE_JS = `
'use strict';
const http = require('http'), fs = require('fs'), path = require('path'), { spawn } = require('child_process');
const args = process.argv.slice(2);
const E = process.env;
if (args[0] === 'auth' && args[1] === 'login') {
  const email = args[args.indexOf('--email') + 1];
  const dir = E.CLAUDE_CONFIG_DIR;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    if (u.pathname !== '/callback' || !u.searchParams.get('code') || !u.searchParams.get('state')) { res.statusCode = 404; res.end('no'); return; }
    if (E.FAKE_MODE === 'die-on-callback') { res.end('bye', () => process.exit(1)); return; }
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: {
      accessToken: 'access-' + E.FAKE_REFRESH, refreshToken: E.FAKE_REFRESH, expiresAt: Date.now() + 3600e3,
      refreshTokenExpiresAt: Date.now() + 30 * 864e5, subscriptionType: 'max' } }));
    fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ oauthAccount: {
      accountUuid: E.FAKE_ACCOUNT_UUID, emailAddress: E.FAKE_EMAIL || email, organizationUuid: E.FAKE_ORG_UUID, organizationName: E.FAKE_ORG_NAME } }, null, 2));
    res.end('ok', () => process.exit(0));
  });
  server.listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    if (E.FAKE_MODE === 'no-browser') return;
    let redirect = 'http://localhost:' + port + '/callback';
    if (E.FAKE_MODE === 'other-redirect') redirect = 'http://evil.example:' + port + '/callback';
    const q = [['code', 'true'], ['client_id', 'x'], ['response_type', 'code'], ['state', 'st' + Math.random().toString(36).slice(2, 12)], ['login_hint', email]];
    if (E.FAKE_MODE !== 'no-redirect') q.push(['redirect_uri', redirect]);
    const url = 'https://claude.example/cai/oauth/authorize?' + q.map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&');
    const browser = (a) => spawn(E.BROWSER, a, { stdio: 'ignore', windowsHide: true }).on('error', () => {});
    // a capture script that fails: what it wrote to its stderr file must reach the failed start
    if (E.FAKE_MODE === 'cap-broken') fs.writeFileSync(E.BASH_ENV, 'exec 2>>"' + path.join(path.dirname(E.BASH_ENV), 'cap.err').split('\\\\').join('/') + '"\\nno-such-command-xyz\\nexit 0\\n');
    // a bash error that names a file (a redirect into a folder that is not there)
    if (E.FAKE_MODE === 'cap-path') fs.writeFileSync(E.BASH_ENV, 'exec 2>>"' + path.join(path.dirname(E.BASH_ENV), 'cap.err').split('\\\\').join('/') + '"\\n: < "' + path.join(path.dirname(E.BASH_ENV), 'nodir', 'x').split('\\\\').join('/') + '"\\nexit 0\\n');
    // Git bash runs the capture script, but the call carries no login address
    const first = browser(E.FAKE_MODE === 'bash-no-url' ? ['-c', 'true'] : [url]);
    // Claude's own shell runs the inherited BASH_ENV too: a LATER bash call must not erase the address
    if (E.FAKE_MODE === 'second-bash') first.on('exit', () => browser(['-c', 'true']).on('exit', () => fs.writeFileSync(E.FAKE_MARK, 'done')));
  });
  setInterval(() => {}, 1 << 30);
} else if (args.includes('-p')) {
  // the test request (lib/claude-relogin.js defaultRunTest): record how it was run, answer by FAKE_TEST_MODE
  let stdin = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => { stdin += d; });
  process.stdin.on('end', () => {
    if (E.FAKE_RECORD) fs.writeFileSync(E.FAKE_RECORD, JSON.stringify({ args, stdin, config: E.CLAUDE_CONFIG_DIR, cwd: process.cwd(),
      claudeKeys: Object.keys(E).filter((k) => /^(CLAUDE|ANTHROPIC|WT_)/i.test(k)) }));
    if (E.FAKE_TEST_MODE === 'limit') { process.stdout.write('{"is_error":true,"api_error_status":429,"result":"You have hit your usage limit"}'); process.exit(1); }
    process.stdout.write('{"is_error":false,"result":"OK"}');
    process.exit(0);
  });
} else {
  process.exit(2);
}
`;
let fakeJs;
test.beforeAll(() => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-fake-claude-'));
  fsLeft.push(d);
  fakeJs = path.join(d, 'fake-claude.js');
  fs.writeFileSync(fakeJs, FAKE_JS);
});

const PASS = { ok: true, text: '{"is_error":false,"result":"OK"}' };
const NO_CRED = { ok: false, reason: 'error', text: '{"is_error":true,"api_error":"no_credential","api_error_status":null,"result":"Not logged in"}' };
const LIMIT = { ok: false, reason: 'error', text: '{"is_error":true,"api_error_status":429,"result":"You have hit your usage limit"}' };
const E503 = { ok: false, reason: 'error', text: '{"is_error":true,"api_error_status":503,"result":"overloaded"}' };

/** A relogin over a temp home with a fake claude. `over` replaces any dep. */
function make(over = {}) {
  const home = over.home || track(makeHome());
  const env = { ...process.env, FAKE_EMAIL: WANT, FAKE_ACCOUNT_UUID: 'uuid-a', FAKE_ORG_UUID: 'org-a', FAKE_ORG_NAME: 'A org', FAKE_REFRESH: NEW_REFRESH, ...(over.fakeEnv || {}) };
  const t = { home, env, logs: [], spawned: [], killed: [], tests: [], statuses: [], callbacks: [] };
  // Fast process facts (the real ones run PowerShell): alive = the pid answers a signal.
  t.startOf = () => 1;
  t.alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const deps = {
    home: () => home,
    claudeCommand: () => [process.execPath, fakeJs],
    gitBash: () => BASH,
    platform: 'win32',
    env,
    spawn: (...a) => { const c = cp.spawn(...a); t.spawned.push(c); return c; },
    processStart: async (pid) => ({ known: true, startMs: t.alive(pid) ? t.startOf(pid) : null }),
    inspect: async () => ({ commandLine: `claude.exe auth login --claudeai --email ${t.email || WANT}` }),
    killRecorded: async (item) => { t.killed.push(item); try { process.kill(item.pid); } catch { /* gone */ } return { result: 'killed' }; },
    runTest: async (a) => { t.tests.push(a); return t.testAnswer ? t.testAnswer(a) : PASS; },
    authStatus: async (a) => { t.statuses.push(a); return t.statusAnswer ? t.statusAnswer(a) : { loggedIn: true, email: WANT }; },
    retryGapMs: 0, credsGraceMs: 0, startWaitMs: 8000, cleanupDelayMs: 100,
    log: (m) => t.logs.push(m),
    ...over.deps,
  };
  if (over.deps && over.deps.callback === undefined) delete deps.callback;
  t.rl = R.createRelogin(deps);
  return t;
}
/** The PATH of a service session (the live server's): no directory that holds `tr`, which is where Git's usr/bin is. */
function servicePath() {
  const key = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
  const dirs = String(process.env[key] || '').split(path.delimiter).filter(Boolean)
    .filter((d) => !['tr', 'tr.exe'].some((n) => fs.existsSync(path.join(d, n))));
  return { [key]: dirs.join(path.delimiter) };
}
const needBash = () => test.skip(!BASH, 'Git bash was not found: the login capture (BROWSER + BASH_ENV) cannot be exercised here');

/** Poll advance until the phase is one of [phases]; a phase not in [phases] but terminal throws. */
async function reach(t, phases, email = WANT, ms) {
  const want = Array.isArray(phases) ? phases : [phases];
  return until(async () => {
    const s = await t.rl.advance(email);
    if (s && want.includes(s.phase)) return s;
    if (s && !R.ACTIVE.has(s.phase)) throw new Error(`ended ${s.phase}: ${s.error || ''} (wanted ${want})`);
    return null;
  }, `phase ${want}`, ms);
}
const approve = (s) => ({ code: 'code-1234567', state: new URL(s.url).searchParams.get('state') });
const pidOf = (t, email = WANT) => stateOf(t.home, email).pid;
const dead = async (pid) => until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, `pid ${pid} to end`, 15000);
const aliveNow = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test.describe('claude-relogin - the factory with a fake claude', () => {
  test.setTimeout(90000);
  test.beforeEach(needBash);

  test('end to end: start -> waiting -> deliver -> installed; the live refresh token is new and mcpOAuth is intact (guesses 1-3 on the real Git bash and process facts)', async () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    const mcpBefore = JSON.stringify(credJson(home).mcpOAuth);
    const cfgBefore = bytes(configFile(home));
    // real processStart / inspect / killRecorded here: the lib's own process facts
    const t = make({ home, deps: { processStart: undefined, inspect: undefined, killRecorded: undefined, credsGraceMs: 20000 } });
    const s0 = await t.rl.start(WANT);
    expect(s0.phase).toBe('starting');
    const waiting = await reach(t, 'waiting');
    expect(waiting.url).toMatch(/^https:\/\/claude\.example\/cai\/oauth\/authorize\?/);
    expect(Number.isInteger(waiting.port)).toBe(true);
    expect(new URL(waiting.url).searchParams.get('redirect_uri')).toBe(`http://localhost:${waiting.port}/callback`);
    expect(new URL(waiting.url).searchParams.get('login_hint')).toBe(WANT);
    // the real command line of the fake carries `auth login` and the address (guess 3)
    const pid = pidOf(t);
    expect(aliveNow(pid)).toBe(true); // guess 1: alive after the URL was captured
    const d = await t.rl.deliver(WANT, approve(waiting));
    expect(d.ok).toBe(true);
    const done = await reach(t, 'installed');
    expect(done.result).toMatchObject({ action: 'install-live' });
    const after = credJson(home);
    expect(after.claudeAiOauth.refreshToken).toBe(NEW_REFRESH);
    expect(JSON.stringify(after.mcpOAuth)).toBe(mcpBefore);
    expect(after.otherKey).toEqual({ keep: 1 });
    expect(bytes(configFile(home)).equals(cfgBefore)).toBe(true);
    expect(t.tests).toHaveLength(1);
    expect(t.tests[0].configDir).toBe(path.join(dirOf(home, WANT), '.claude'));
    // scrubbed: the isolated login and the capture files are gone, the state stays
    expect(fs.existsSync(path.join(dirOf(home, WANT), '.claude'))).toBe(false);
    expect(fs.existsSync(path.join(dirOf(home, WANT), 'cap.sh'))).toBe(false);
    expect(fs.existsSync(path.join(dirOf(home, WANT), 'state.json'))).toBe(true);
    // no secret anywhere it should not be (edge 12)
    const stateText = fs.readFileSync(path.join(dirOf(home, WANT), 'state.json'), 'utf8');
    expect(stateText).not.toContain(NEW_REFRESH);
    expect(stateText).not.toContain('access-');
    expect(t.logs.join('\n')).not.toContain(NEW_REFRESH);
    expect(JSON.stringify(done)).not.toContain(NEW_REFRESH);
  });

  test('the real process facts: the recorded process answers to `auth login` + the address and its creation time matches', async () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    const leaseCleanup = require('../lib/lease-cleanup');
    const t = make({ home, deps: { processStart: undefined, inspect: undefined, killRecorded: undefined } });
    await t.rl.start(WANT);
    await reach(t, 'waiting');
    const st = stateOf(home, WANT);
    const seen = await leaseCleanup.processStart(st.pid);
    expect(seen).toMatchObject({ known: true, startMs: st.startMs });
    // the lib's own default inspect, via a cancel: killed only if the command line matched
    const c = await t.rl.cancel(WANT);
    expect(c.phase).toBe('cancelled');
    await dead(st.pid);
  });

  test('edge 1: the browser approved another account -> wrong-account "approved as X, wanted Y", nothing installed, isolated login scrubbed', async () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    const before = liveBytes(home);
    const t = make({ home, fakeEnv: { FAKE_EMAIL: 'b@example.com', FAKE_ACCOUNT_UUID: 'uuid-b', FAKE_ORG_UUID: 'org-b' } });
    await t.rl.start(WANT);
    const w = await reach(t, 'waiting');
    await t.rl.deliver(WANT, approve(w));
    const s = await until(async () => { const x = await t.rl.advance(WANT); return x.phase === 'wrong-account' ? x : null; }, 'wrong-account');
    expect(s.error).toBe('approved as b@example.com, wanted a@example.com');
    expect(s.code).toBe('wrong-account');
    expect(t.tests).toHaveLength(0); // no model call for a login that will not be installed
    const after = liveBytes(home);
    expect(after[0].equals(before[0]) && after[1].equals(before[1])).toBe(true);
    expect(fs.existsSync(path.join(dirOf(home, WANT), '.claude'))).toBe(false);
    expect(claudeAccount.listSaved(claudeAccount.paths(home))).toHaveLength(0);
    // a restart is offered: a new login with attempt 2
    const again = await t.rl.start(WANT, { restart: true });
    expect(again.attempt).toBe(1); // the finished one is not counted: a fresh renewal
    await t.rl.cancel(WANT);
  });

  test('edge 2: the same email in another organization -> refused as wrong-org, nothing installed', async () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    const before = liveBytes(home);
    const t = make({ home, fakeEnv: { FAKE_ORG_UUID: 'org-z', FAKE_ORG_NAME: 'Z org' } });
    await t.rl.start(WANT);
    const w = await reach(t, 'waiting');
    await t.rl.deliver(WANT, approve(w));
    const s = await until(async () => { const x = await t.rl.advance(WANT); return x.phase === 'wrong-account' ? x : null; }, 'wrong-account');
    expect(s.code).toBe('wrong-org');
    expect(s.error).toContain('another organization');
    expect(t.tests).toHaveLength(0);
    const after = liveBytes(home);
    expect(after[0].equals(before[0]) && after[1].equals(before[1])).toBe(true);
  });

  test('review S2: a test run that printed nothing keeps the approved login and tries again; a later answer installs it', async () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    const t = make({ home });
    let n = 0;
    t.testAnswer = () => (++n === 1 ? { ok: false, reason: 'error' } : PASS);
    await t.rl.start(WANT);
    const w = await reach(t, 'waiting');
    await t.rl.deliver(WANT, approve(w));
    const done = await reach(t, 'installed');
    expect(t.tests.length).toBeGreaterThanOrEqual(2); // the empty run was retried, the approval was not thrown away
    expect(done.result).toMatchObject({ action: 'install-live' });
  });

  test('review S3: a login process whose start time cannot be read is stopped at once, never left running unstoppable', async () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    const before = liveBytes(home);
    const t = make({ home, deps: { processStart: async () => ({ known: false }) } });
    const s = await t.rl.start(WANT);
    expect(s.phase).toBe('failed');
    expect(s.error).toMatch(/could not identify the login process/);
    const pid = t.spawned[0].pid;
    await dead(pid); // killed through the handle we hold
    expect(fs.existsSync(path.join(dirOf(home, WANT), '.claude'))).toBe(false); // and scrubbed
    const after = liveBytes(home);
    expect(after[0].equals(before[0]) && after[1].equals(before[1])).toBe(true);
    // a start time that is unreadable once and then known is accepted (the read is tried again)
    let calls = 0;
    const t2 = make({ home, deps: { processStart: async (pid2) => (++calls === 1 ? { known: false } : { known: true, startMs: t.alive(pid2) ? 1 : null }) } });
    const s2 = await t2.rl.start(WANT);
    expect(s2.phase).toBe('starting');
    expect(stateOf(home, WANT).startMs).toBe(1);
    await t2.rl.cancel(WANT);
  });

  test('review S3: complete login files with a process that cannot be read are finished after the grace, not stranded', async () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    let blind = false; // flipped once the login is waiting: the dependency closes over it
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const t2 = make({ home, deps: { processStart: async (pid) => (blind ? { known: false } : { known: true, startMs: alive(pid) ? 1 : null }) } });
    await t2.rl.start(WANT);
    await reach(t2, 'waiting');
    // the login wrote its files while it is still running, and the process can no longer be read
    const cfg = path.join(dirOf(home, WANT), '.claude');
    fs.mkdirSync(cfg, { recursive: true });
    fs.writeFileSync(path.join(cfg, '.credentials.json'), JSON.stringify({ claudeAiOauth: {
      accessToken: 'access-' + NEW_REFRESH, refreshToken: NEW_REFRESH, expiresAt: Date.now() + 3600e3, refreshTokenExpiresAt: Date.now() + 30 * 864e5, subscriptionType: 'max' } }));
    fs.writeFileSync(path.join(cfg, '.claude.json'), JSON.stringify({ oauthAccount: ACCOUNT_A.account }, null, 2));
    blind = true;
    const done = await reach(t2, 'installed');
    expect(done.result).toMatchObject({ action: 'install-live' });
    expect(credJson(home).claudeAiOauth.refreshToken).toBe(NEW_REFRESH);
  });

  test('review S6: an approval whose state is not the one this login asked for is refused and never reaches claude', async () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    const seen = [];
    const t = make({ home, deps: { callback: async (port, pq) => { seen.push({ port, pq }); return { ok: true, status: 200 }; } } });
    await t.rl.start(WANT);
    const w = await reach(t, 'waiting');
    await expect(t.rl.deliver(WANT, { code: 'code-1234567', state: 'bogus-state-1234' })).rejects.toThrow(/does not belong/);
    expect(seen).toEqual([]);
    expect(stateOf(home, WANT).phase).toBe('waiting'); // the real approval can still come
    const ok = await t.rl.deliver(WANT, approve(w));
    expect(ok.ok).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0].pq).toContain('state=' + new URL(w.url).searchParams.get('state'));
    await t.rl.cancel(WANT);
  });

  test('edge 13: two starts for one email run ONE login; the second returns the existing state', async () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    const t = make({ home });
    const [a, b] = await Promise.all([t.rl.start(WANT), t.rl.start(WANT)]);
    expect(t.spawned).toHaveLength(1);
    expect(a.createdAt).toBe(b.createdAt);
    const c = await t.rl.start(WANT);
    expect(t.spawned).toHaveLength(1);
    expect(['starting', 'waiting']).toContain(c.phase);
    await reach(t, 'waiting');
    const d = await t.rl.start(WANT);
    expect(d.phase).toBe('waiting');
    expect(t.spawned).toHaveLength(1);
    // a case-different spelling of the same address is the same login
    const e = await t.rl.start('A@Example.com');
    expect(t.spawned).toHaveLength(1);
    expect(e.phase).toBe('waiting');
  });

  test('restart: a new process, attempt 2, the old one stopped (only the recorded pid)', async () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    const t = make({ home });
    await t.rl.start(WANT);
    await reach(t, 'waiting');
    const old = pidOf(t);
    const s = await t.rl.start(WANT, { restart: true });
    expect(s.attempt).toBe(2);
    expect(t.spawned).toHaveLength(2);
    expect(t.killed).toEqual([{ pid: old, startMs: 1 }]);
    await dead(old);
    expect(pidOf(t)).not.toBe(old);
    const w = await reach(t, 'waiting');
    expect(w.attempt).toBe(2);
  });

  test('a reload keeps a live login: a second instance over the same home resumes it as waiting and can stop it', async () => {
    const home = makeHome();
    login(home, ACCOUNT_A);
    const t = make({ home });
    await t.rl.start(WANT);
    const w = await reach(t, 'waiting');
    const t2 = make({ home });
    expect(await t2.rl.sweep()).toBe(1);
    expect(t2.rl.get(WANT)).toMatchObject({ phase: 'waiting', url: w.url, port: w.port });
    const pid = pidOf(t);
    expect(aliveNow(pid)).toBe(true);
    await t2.rl.cancel(WANT);
    expect(t2.killed).toEqual([{ pid, startMs: 1 }]);
    await dead(pid);
  });

  test('a recorded pid that died before the approval -> expired after advance (and after a sweep over a reload)', async () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    const t = make({ home });
    await t.rl.start(WANT);
    await reach(t, 'waiting');
    const pid = pidOf(t);
    process.kill(pid);
    await dead(pid);
    // a "reload": a second instance over the same home finds it
    const t2 = make({ home });
    expect(await t2.rl.sweep()).toBe(1);
    const s = t2.rl.get(WANT);
    expect(s.phase).toBe('expired');
    expect(s.error).toBe('the login process ended before it was approved');
    expect(fs.existsSync(path.join(dirOf(home, WANT), '.claude'))).toBe(false);
  });

  test('KNOWN SUSPECT: a login that ended after the approval was passed on without finishing is failed, not "expired before approved"', async () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    const before = liveBytes(home);
    const t = make({ home, fakeEnv: { FAKE_MODE: 'die-on-callback' } });
    await t.rl.start(WANT);
    const w = await reach(t, 'waiting');
    const d = await t.rl.deliver(WANT, approve(w));
    expect(d.ok).toBe(true);
    const s = await until(async () => { const x = await t.rl.advance(WANT); return R.ACTIVE.has(x.phase) ? null : x; }, 'an end');
    expect(s.phase).toBe('failed');
    expect(s.error).toMatch(/after the approval was passed on/);
    expect(s.error).not.toMatch(/before it was approved/);
    expect(t.tests).toHaveLength(0);
    const after = liveBytes(home);
    expect(after[0].equals(before[0]) && after[1].equals(before[1])).toBe(true);
  });

  test('edge 5: a live pid whose creation time differs from the recorded one is NOT killed', async () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    const t = make({ home });
    await t.rl.start(WANT);
    await reach(t, 'waiting');
    const pid = pidOf(t);
    t.startOf = () => 2; // the number now belongs to "another" process
    const c = await t.rl.cancel(WANT);
    expect(c.phase).toBe('cancelled');
    expect(t.killed).toEqual([]);
    expect(aliveNow(pid)).toBe(true);
  });

  test('edge 5: a process whose command line lacks `auth login` or the address is NOT killed', async () => {
    for (const line of ['node server.js --port 80', 'claude.exe auth status --email a@example.com', 'claude.exe auth login --claudeai --email other@example.com', '']) {
      const home = makeHome();
      login(home, ACCOUNT_A);
      const t = make({ home, deps: { inspect: async () => (line ? { commandLine: line } : null) } });
      await t.rl.start(WANT);
      await reach(t, 'waiting');
      const pid = pidOf(t);
      await t.rl.cancel(WANT);
      expect(t.killed, `line: ${line}`).toEqual([]);
      expect(aliveNow(pid), `line: ${line}`).toBe(true);
    }
  });

  test('edge 5: killRecorded gets exactly the recorded pid and creation time on a cancel', async () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    const t = make({ home });
    await t.rl.start(WANT);
    await reach(t, 'waiting');
    const st = stateOf(home, WANT);
    await t.rl.cancel(WANT);
    expect(t.killed).toEqual([{ pid: st.pid, startMs: st.startMs }]);
    expect(st.pid).toBe(t.spawned[0].pid);
    await dead(st.pid);
  });

  test('edge 6: past the ceiling a login not approved is killed (the recorded pid only) and ends expired', async () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    let clock = Date.now();
    const t = make({ home, deps: { ceilingMs: 5000, now: () => clock } });
    await t.rl.start(WANT);
    await reach(t, 'waiting');
    const st = stateOf(home, WANT);
    expect(st.ceilingAt).toBe(st.createdAt + 5000);
    clock += 6000;
    const s = await t.rl.advance(WANT);
    expect(s.phase).toBe('expired');
    expect(s.error).toMatch(/not approved within/);
    expect(t.killed).toEqual([{ pid: st.pid, startMs: st.startMs }]);
    await dead(st.pid);
    expect(fs.existsSync(path.join(dirOf(home, WANT), '.claude'))).toBe(false);
  });

  test('edge 6: the ceiling does not kill a process that is not the recorded one', async () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    let clock = Date.now();
    const t = make({ home, deps: { ceilingMs: 5000, now: () => clock, inspect: async () => ({ commandLine: 'something else' }) } });
    await t.rl.start(WANT);
    await reach(t, 'waiting');
    const pid = pidOf(t);
    clock += 6000;
    const s = await t.rl.advance(WANT);
    expect(s.phase).toBe('expired');
    expect(s.error).toMatch(/not the one recorded/);
    expect(t.killed).toEqual([]);
    expect(aliveNow(pid)).toBe(true);
  });

  test('claude that never shows a login page ends failed after the wait', async () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    const t = make({ home, fakeEnv: { FAKE_MODE: 'no-browser' }, deps: { startWaitMs: 400 } });
    await t.rl.start(WANT);
    await new Promise((r) => setTimeout(r, 600));
    const s = await t.rl.advance(WANT);
    expect(s.phase).toBe('failed');
    expect(s.error).toMatch(/did not open a login page in time \(Git bash never ran the capture script\)/);
    expect(t.killed).toHaveLength(1);
  });

  // The first live proof (2026-12-21): the server runs in a service session whose PATH has no Git
  // usr/bin, so the capture script's `tr` was "command not found" and auto.txt stayed empty. Every
  // other run inherited a PATH that held `tr`, so only a PATH without it can fail this.
  test('the login page is captured, and the login renewed, where `tr` is not on PATH (a service session, the live proof)', async () => {
    const env = { ...process.env, ...servicePath() };
    const premise = cp.spawnSync(BASH, ['-c', 'command -v tr'], { env, encoding: 'utf8' });
    // CI run 50853879575: the runner's Git 2.56.1 finds `tr` on a PATH that has no `tr` directory (Home's 2.34.1 does
    // not), so a PATH without `tr` is no service session there; the trace test below covers every PATH.
    test.skip(premise.status === 0, 'this Git bash finds `tr` even on a PATH that lacks it: it cannot stand in for the service session');
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    const t = make({ home, fakeEnv: servicePath() });
    await t.rl.start(WANT);
    const waiting = await reach(t, 'waiting');
    expect(waiting.url).toMatch(/^https:\/\/claude\.example\/cai\/oauth\/authorize\?/);
    expect((await t.rl.deliver(WANT, approve(waiting))).ok).toBe(true);
    expect((await reach(t, 'installed')).result).toMatchObject({ action: 'install-live' });
  });

  // The same fault, gated on any machine and any Git version: no PATH is needed when every command the script
  // runs is a builtin. Traces the script under `bash -x` and asks bash what each command word is.
  test('the capture script runs Git bash builtins only: no external command, so no PATH can break it', () => {
    needBash();
    const dir = track(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-cap-')));
    const sh = path.join(dir, 'cap.sh');
    fs.writeFileSync(sh, R.captureScript(path.join(dir, 'auto.txt'), path.join(dir, 'cap.err')));
    const env = { ...process.env };
    delete env.BASH_ENV;
    const ran = cp.spawnSync(BASH, ['-x', sh.replace(/\\/g, '/')], { env, encoding: 'utf8' });
    expect(ran.status).toBe(0);
    // xtrace writes to fd 2, which the script's first line redirects into cap.err: read both
    const trace = (ran.stderr || '') + fs.readFileSync(path.join(dir, 'cap.err'), 'utf8');
    const words = new Set();
    for (const line of trace.split(/\r?\n/).filter((l) => l.startsWith('+'))) {
      const word = line.replace(/^\++ /, '').split(/\s+/).find((tk) => tk && !/^\w+=/.test(tk));
      if (word) words.add(word.replace(/^'(.*)'$/, '$1'));
    }
    expect([...words], 'the trace must show the commands the script ran, or this test proves nothing').toEqual(expect.arrayContaining(['exec', 'read', 'printf', 'exit']));
    const kinds = cp.spawnSync(BASH, ['-c', 'for w; do printf "%s=%s\\n" "$w" "$(type -t "$w")"; done', 'kinds', ...words], { env, encoding: 'utf8' }).stdout;
    const notBuiltin = String(kinds).split(/\r?\n/).filter((l) => l && !/=builtin$/.test(l));
    expect(notBuiltin, 'every command word the capture script runs is a Git bash builtin').toEqual([]);
    expect(fs.readFileSync(path.join(dir, 'auto.txt'), 'utf8')).toContain('-x\n'); // and it did capture its own command line
  });

  test('a later bash call (Claude\'s own shell runs the inherited BASH_ENV too) does not erase the captured address', async () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    const mark = path.join(track(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-mark-'))), 'second-bash-done');
    const t = make({ home, fakeEnv: { FAKE_MODE: 'second-bash', FAKE_MARK: mark } });
    await t.rl.start(WANT);
    await until(() => fs.existsSync(mark), 'the second bash call to finish');
    expect(fs.readFileSync(path.join(dirOf(home, WANT), 'auto.txt'), 'utf8')).toMatch(/\n-c\ntrue\n/); // the second call did append
    const waiting = await reach(t, 'waiting');
    expect(waiting.url).toMatch(/^https:\/\/claude\.example\/cai\/oauth\/authorize\?/);
  });

  test('a capture that failed says why: the capture script\'s own error reaches the failed start, without a path, and the files are scrubbed', async () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    const t = make({ home, fakeEnv: { FAKE_MODE: 'cap-broken' }, deps: { startWaitMs: 1500 } });
    await t.rl.start(WANT);
    await new Promise((r) => setTimeout(r, 2000));
    const s = await t.rl.advance(WANT);
    expect(s.phase).toBe('failed');
    expect(s.error).toMatch(/did not open a login page in time \(Git bash said: line 2: no-such-command-xyz: command not found\)$/);
    expect(s.error).not.toContain(os.tmpdir());
    for (const f of ['cap.sh', 'cap.err', 'auto.txt']) expect(fs.existsSync(path.join(dirOf(home, WANT), f))).toBe(false);
  });

  test('a bash error that names a file does not put a path in the failed start', async () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    const t = make({ home, fakeEnv: { FAKE_MODE: 'cap-path' }, deps: { startWaitMs: 1500 } });
    await t.rl.start(WANT);
    await new Promise((r) => setTimeout(r, 2000));
    const s = await t.rl.advance(WANT);
    expect(s.phase).toBe('failed');
    expect(s.error).toMatch(/did not open a login page in time \(Git bash said: line 2: <path>: No such file or directory\)$/);
    expect(s.error).not.toContain(os.tmpdir());
    expect(s.error).not.toContain('nodir');
  });

  test('Git bash ran the capture script but the call carried no login address: the failed start says so', async () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    const t = make({ home, fakeEnv: { FAKE_MODE: 'bash-no-url' }, deps: { startWaitMs: 1500 } });
    await t.rl.start(WANT);
    await new Promise((r) => setTimeout(r, 2000));
    const s = await t.rl.advance(WANT);
    expect(s.phase).toBe('failed');
    expect(s.error).toMatch(/did not open a login page in time \(Git bash ran the capture script but it saw no login address\)$/);
  });

  test('claude that ends before it showed a login page says what the capture reported', async () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    const t = make({ home, fakeEnv: { FAKE_MODE: 'no-browser' } });
    await t.rl.start(WANT);
    const pid = pidOf(t);
    process.kill(pid);
    await dead(pid);
    const s = await t.rl.advance(WANT);
    expect(s.phase).toBe('failed');
    expect(s.error).toBe('claude ended before it showed a login page (Git bash never ran the capture script)');
  });

  test('edge 10: a rejected login fails, nothing is installed, the live files are unchanged', async () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    const before = liveBytes(home);
    const t = make({ home });
    t.testAnswer = () => NO_CRED;
    await t.rl.start(WANT);
    const w = await reach(t, 'waiting');
    await t.rl.deliver(WANT, approve(w));
    const s = await until(async () => { const x = await t.rl.advance(WANT); return R.ACTIVE.has(x.phase) ? null : x; }, 'an end');
    expect(s.phase).toBe('failed');
    expect(s.error).toBe('the new login was rejected');
    expect(s.retryable).toBeUndefined();
    const after = liveBytes(home);
    expect(after[0].equals(before[0]) && after[1].equals(before[1])).toBe(true);
    expect(claudeAccount.listSaved(claudeAccount.paths(home))).toHaveLength(0);
    expect(fs.existsSync(path.join(dirOf(home, WANT), '.claude'))).toBe(false);
  });

  test('edge 10: a usage limit still proves the login: installed, and the note says so', async () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    const t = make({ home });
    t.testAnswer = () => LIMIT;
    await t.rl.start(WANT);
    const w = await reach(t, 'waiting');
    await t.rl.deliver(WANT, approve(w));
    const s = await reach(t, 'installed');
    expect(s.note).toMatch(/usage limit/);
    expect(credJson(home).claudeAiOauth.refreshToken).toBe(NEW_REFRESH);
  });

  // The real test runner (lib/claude-relogin.js defaultRunTest, through lib/model-cli.js) - every other test here
  // fakes runTest, so these two are the only proof that the request is made under the NEW login.
  async function renewWithRealRunner(fakeEnv) {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    const rec = path.join(os.tmpdir(), `wt-fake-rec-${process.pid}-${Date.now()}.json`);
    fsLeft.push(rec);
    const t = make({ home, fakeEnv: { FAKE_RECORD: rec, ...fakeEnv }, deps: { runTest: undefined } });
    const was = process.env.WT_USAGE_FREEZE_FILE;
    process.env.WT_USAGE_FREEZE_FILE = path.join(os.tmpdir(), `wt-no-freeze-${process.pid}-${Date.now()}.json`); // never frozen here
    try {
      await t.rl.start(WANT);
      const w = await reach(t, 'waiting');
      await t.rl.deliver(WANT, approve(w));
      const s = await reach(t, 'installed');
      return { t, home, s, seen: JSON.parse(fs.readFileSync(rec, 'utf8')) };
    } finally {
      if (was === undefined) delete process.env.WT_USAGE_FREEZE_FILE; else process.env.WT_USAGE_FREEZE_FILE = was;
    }
  }

  test('the real test runner asks under the ISOLATED login: its config dir and folder, haiku with tools off, the prompt on stdin, no Claude/Anthropic/WT variable', async () => {
    const { t, home, s, seen } = await renewWithRealRunner({ ANTHROPIC_API_KEY: 'sk-ant-leak', CLAUDE_CODE_OAUTH_TOKEN: 'oauth-leak' });
    expect(t.tests).toHaveLength(0); // the fake runTest was never used
    expect(s.note).toBe('the test request was answered');
    expect(seen.args.slice(0, 5)).toEqual(['-p', '--model', 'haiku', '--output-format', 'json']);
    expect(seen.args).toContain('--no-session-persistence');
    expect(seen.args[seen.args.indexOf('--tools') + 1]).toBe('');
    expect(seen.stdin).toBe('Reply with the single word OK');
    const real = (p) => fs.realpathSync.native(p).toLowerCase();
    expect(seen.config.toLowerCase()).toBe(path.join(dirOf(home, WANT), '.claude').toLowerCase());
    expect(real(seen.cwd)).toBe(real(dirOf(home, WANT)));
    // only the isolated config dir (and where Claude finds Git bash) survives: a leaked token would override the login under test
    expect(seen.claudeKeys.filter((k) => k.toUpperCase() !== 'CLAUDE_CONFIG_DIR' && k.toUpperCase() !== 'CLAUDE_CODE_GIT_BASH_PATH')).toEqual([]);
  });

  test('the real test runner keeps what a failed run printed: a usage limit (exit 1, JSON on stdout) still proves the login', async () => {
    const { s, home } = await renewWithRealRunner({ FAKE_TEST_MODE: 'limit' });
    expect(s.note).toMatch(/usage limit/);
    expect(credJson(home).claudeAiOauth.refreshToken).toBe(NEW_REFRESH);
  });

  test('edge 10: a transient failure is retried 3 times, then failed (retryable, login kept); a later start re-runs only the test and installs', async () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    const before = liveBytes(home);
    const t = make({ home });
    t.testAnswer = () => E503;
    await t.rl.start(WANT);
    const w = await reach(t, 'waiting');
    await t.rl.deliver(WANT, approve(w));
    const s = await until(async () => { const x = await t.rl.advance(WANT); return R.ACTIVE.has(x.phase) ? null : x; }, 'an end');
    expect(s.phase).toBe('failed');
    expect(s.retryable).toBe(true);
    expect(t.tests).toHaveLength(4); // 1 + 3 retries
    expect(fs.existsSync(path.join(dirOf(home, WANT), '.claude', '.credentials.json'))).toBe(true); // the approved login is kept
    const mid = liveBytes(home);
    expect(mid[0].equals(before[0]) && mid[1].equals(before[1])).toBe(true);
    // a later start: no new login process, only the test, and the install
    t.testAnswer = () => PASS;
    const spawnedBefore = t.spawned.length;
    const again = await t.rl.start(WANT);
    expect(t.spawned).toHaveLength(spawnedBefore);
    expect(again.phase).toBe('installed');
    expect(t.tests).toHaveLength(5);
    expect(credJson(home).claudeAiOauth.refreshToken).toBe(NEW_REFRESH);
  });

  test('edge 10: while the usage freeze holds no model call is made: `claude auth status` is the check, and the note says so', async () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    const t = make({ home });
    t.testAnswer = () => ({ ok: false, reason: 'usage-freeze' });
    await t.rl.start(WANT);
    const w = await reach(t, 'waiting');
    await t.rl.deliver(WANT, approve(w));
    const s = await reach(t, 'installed');
    expect(s.note).toMatch(/status only/);
    expect(t.statuses).toHaveLength(1);
    expect(t.statuses[0].configDir).toBe(path.join(dirOf(home, WANT), '.claude'));
    // and a status that names another account is a failure
    const home2 = track(makeHome());
    login(home2, ACCOUNT_A);
    const t2 = make({ home: home2 });
    t2.testAnswer = () => ({ ok: false, reason: 'usage-freeze' });
    t2.statusAnswer = () => ({ loggedIn: true, email: 'b@example.com' });
    await t2.rl.start(WANT);
    await t2.rl.deliver(WANT, approve(await reach(t2, 'waiting')));
    const f = await until(async () => { const x = await t2.rl.advance(WANT); return R.ACTIVE.has(x.phase) ? null : x; }, 'an end');
    expect(f.phase).toBe('failed');
    expect(credJson(home2).claudeAiOauth.refreshToken).toBe('refresh-A-secret');
  });

  test('edges 8 and 15: the live account changed during the renewal -> only the saved copy changes, live files byte-identical', async () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    claudeAccount.save('a', home); // a saved copy of A (old refresh token)
    const t = make({ home });
    await t.rl.start(WANT); // wanted is read while A is live
    const w = await reach(t, 'waiting');
    login(home, ACCOUNT_B); // the Thursday rotation / a manual switch during the renewal
    const before = liveBytes(home);
    await t.rl.deliver(WANT, approve(w));
    const s = await reach(t, 'installed');
    expect(s.result.action).toBe('update-saved');
    expect(sameLogin(home, before)).toBe(true);
    const saved = claudeAccount.listSaved(claudeAccount.paths(home)).find((x) => x.oauthAccount.emailAddress === WANT);
    expect(saved.claudeAiOauth.refreshToken).toBe(NEW_REFRESH);
  });

  test('edge 9: a machine with no saved copy of the account gains one', async () => {
    const home = track(makeHome());
    login(home, ACCOUNT_B);
    const before = liveBytes(home);
    const t = make({ home });
    await t.rl.start(WANT);
    await t.rl.deliver(WANT, approve(await reach(t, 'waiting')));
    const s = await reach(t, 'installed');
    expect(s.result.action).toBe('save-new');
    const saved = claudeAccount.listSaved(claudeAccount.paths(home)).filter((x) => !x.broken);
    expect(saved.map((x) => x.oauthAccount.emailAddress)).toContain(WANT);
    expect(sameLogin(home, before)).toBe(true);
  });

  test('edge 16: the account-move approvals run after the install', async () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    // a saved login of B so two accounts are known on this machine
    claudeAccount.ensureStore(claudeAccount.paths(home));
    fs.writeFileSync(path.join(storeOf(home), 'b.json'), JSON.stringify({ savedAt: 'x', claudeAiOauth: ACCOUNT_B.oauth, oauthAccount: ACCOUNT_B.account }));
    expect(JSON.parse(fs.readFileSync(configFile(home), 'utf8')).approvedAccountMoves).toBeUndefined();
    const t = make({ home });
    await t.rl.start(WANT);
    await t.rl.deliver(WANT, approve(await reach(t, 'waiting')));
    await reach(t, 'installed');
    const moves = JSON.parse(fs.readFileSync(configFile(home), 'utf8')).approvedAccountMoves;
    expect(moves['login:uuid-a:org-a>login:uuid-b:org-b']).toBe(true);
    expect(moves['login:uuid-b:org-b>login:uuid-a:org-a']).toBe(true);
  });

  test('edge 17: a folder that stays busy is retried, then left and reported; nothing outside the store is removed', async () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    const sleeps = [];
    const t = make({ home, deps: { cleanupTries: 3, sleep: async (ms) => { sleeps.push(ms); } } });
    await t.rl.start(WANT);
    const w = await reach(t, 'waiting');
    await t.rl.deliver(WANT, approve(w));
    const realRm = fs.rmSync;
    const hits = [];
    fs.rmSync = (target, ...rest) => {
      if (String(target).endsWith(`${path.sep}.claude`)) { hits.push(target); const e = new Error('busy'); e.code = 'EBUSY'; throw e; }
      return realRm(target, ...rest);
    };
    let s;
    try { s = await reach(t, 'installed'); } finally { fs.rmSync = realRm; }
    expect(hits.length).toBe(3);
    expect(s.cleanupNote).toMatch(/\.claude: still in use \(EBUSY\)/);
    expect(s.cleanupNote).toMatch(/by hand/);
    expect(credJson(home).claudeAiOauth.refreshToken).toBe(NEW_REFRESH); // the install is not undone by a stuck folder
  });

  test('edge 17: a login folder that is a link out of the store is never followed or deleted', async () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    const outside = track(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-relogin-outside-')));
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'precious');
    fs.writeFileSync(path.join(outside, 'state.json'), JSON.stringify({ email: WANT, phase: 'cancelled' }));
    claudeAccount.ensureStore(claudeAccount.paths(home));
    fs.symlinkSync(outside, dirOf(home, WANT), 'junction');
    const t = make({ home });
    await expect(t.rl.start(WANT)).rejects.toThrow(Refusal);
    expect(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8')).toBe('precious');
    expect(t.spawned).toHaveLength(0);
    fs.unlinkSync(dirOf(home, WANT));
  });

  test('edge 18: support() refuses with a reason when claude, Git bash or Windows is missing, or the store path holds shell text', () => {
    const base = { home: () => makeHome(), claudeCommand: () => ['x'], gitBash: () => 'bash', platform: 'win32' };
    expect(R.createRelogin(base).support()).toEqual({ ok: true });
    expect(R.createRelogin({ ...base, claudeCommand: () => null }).support()).toMatchObject({ ok: false, reason: expect.stringMatching(/claude command/) });
    expect(R.createRelogin({ ...base, gitBash: () => null }).support()).toMatchObject({ ok: false, reason: expect.stringMatching(/Git bash/) });
    expect(R.createRelogin({ ...base, platform: 'linux' }).support()).toMatchObject({ ok: false, reason: expect.stringMatching(/Windows/) });
    for (const ch of ['$', '`', '%', '"']) {
      const r = R.createRelogin({ ...base, home: () => path.join(os.tmpdir(), `wt-x${ch}y`) }).support();
      expect(r.ok, ch).toBe(false);
      expect(r.reason).toMatch(/account folder name/);
    }
  });

  test('edge 18: start refuses an unsupported machine and spawns nothing', async () => {
    const home = track(makeHome());
    const t = make({ home, deps: { claudeCommand: () => null } });
    await expect(t.rl.start(WANT)).rejects.toThrow(Refusal);
    expect(t.spawned).toHaveLength(0);
    await expect(make({ home, deps: { gitBash: () => null } }).rl.start(WANT)).rejects.toThrow(/Git bash/);
    await expect(t.rl.start('not an address')).rejects.toThrow(R.BadInput);
  });

  test('edge 19: a captured URL with no localhost redirect ends refused (no-callback) and the login is stopped', async () => {
    for (const mode of ['no-redirect', 'other-redirect']) {
      const home = track(makeHome());
      login(home, ACCOUNT_A);
      const t = make({ home, fakeEnv: { FAKE_MODE: mode } });
      await t.rl.start(WANT);
      const s = await until(async () => { const x = await t.rl.advance(WANT); return R.ACTIVE.has(x.phase) ? null : x; }, 'an end');
      expect(s.phase, mode).toBe('refused');
      expect(s.code).toBe('no-callback');
      expect(s.url).toBeUndefined();
      expect(t.killed).toHaveLength(1);
      await dead(t.spawned[0].pid);
    }
  });

  test('edge 11: deliver takes the port from the STATE; a caller port/host never reaches callback; the path is rebuilt', async () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    const calls = [];
    const t = make({ home, deps: { callback: async (...a) => { calls.push(a); return { ok: true, status: 200 }; } } });
    await t.rl.start(WANT);
    const w = await reach(t, 'waiting');
    const body = { ...approve(w), port: 22, host: 'evil.example', url: 'http://evil.example/', path: '/x' };
    const r = await t.rl.deliver(WANT, body);
    expect(r.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveLength(2);
    expect(calls[0][0]).toBe(w.port);
    expect(calls[0][0]).toBe(stateOf(home, WANT).port);
    expect(calls[0][1]).toBe(`/callback?code=${body.code}&state=${body.state}`);
    // a repeat deliver is idempotent
    const r2 = await t.rl.deliver(WANT, approve(w));
    expect(r2).toMatchObject({ ok: true, already: true });
    expect(calls).toHaveLength(1);
  });

  test('edge 11: invalid code or state is BadInput and nothing is requested; a non-waiting state is a Refusal', async () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    const calls = [];
    const t = make({ home, deps: { callback: async (...a) => { calls.push(a); return { ok: true, status: 200 }; } } });
    // no login at all
    await expect(t.rl.deliver(WANT, { code: 'code-1234567', state: 'state-1234567' })).rejects.toThrow(Refusal);
    await t.rl.start(WANT);
    // starting (no URL yet) or waiting: a bad value is refused first
    const w = await reach(t, 'waiting');
    for (const bad of [{ code: 'x', state: w.url }, { code: 'code-1234567&port=1', state: 'state-1234567' }, { code: 'code-1234567', state: '../etc/passwd' }, { code: 1, state: 2 }, {}, null]) {
      await expect(t.rl.deliver(WANT, bad)).rejects.toThrow(R.BadInput);
    }
    await expect(t.rl.deliver('not an address', { code: 'code-1234567', state: 'state-1234567' })).rejects.toThrow(R.BadInput);
    expect(calls).toHaveLength(0);
    // a callback that fails or is refused leaves the state waiting
    const t2 = make({ home, deps: { callback: async () => ({ ok: false, error: 'ECONNREFUSED' }) } });
    await expect(t2.rl.deliver(WANT, approve(w))).rejects.toThrow(/did not answer/);
    expect(t2.rl.get(WANT).phase).toBe('waiting');
    const t3 = make({ home, deps: { callback: async () => ({ ok: true, status: 404 }) } });
    await expect(t3.rl.deliver(WANT, approve(w))).rejects.toThrow(/refused the approval/);
    // cancelled: nothing waits for an approval
    await t.rl.cancel(WANT);
    await expect(t.rl.deliver(WANT, { code: 'code-1234567', state: 'state-1234567' })).rejects.toThrow(/nothing waits/);
    expect(calls).toHaveLength(0);
  });

  test('edge 12: pub() leaks no pid, path or token, and the authorize url only while waiting', async () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    const t = make({ home, deps: { callback: async () => ({ ok: true, status: 200 }) } });
    const s0 = await t.rl.start(WANT);
    expect(s0.url).toBeUndefined();
    const w = await reach(t, 'waiting');
    expect(w.url).toBeTruthy();
    const st = stateOf(home, WANT);
    for (const shown of [JSON.stringify(s0), JSON.stringify(w), JSON.stringify(t.rl.list())]) {
      expect(shown).not.toContain(String(st.pid));
      expect(shown).not.toContain(home);
      expect(shown).not.toMatch(/"pid"|"startMs"|"wanted"/);
      expect(shown).not.toContain(NEW_REFRESH);
    }
    expect(Object.keys(w).sort()).toEqual(['attempt', 'ceilingAt', 'createdAt', 'deliveredAt', 'email', 'finishedAt', 'organization', 'phase', 'port', 'url', 'verify'].sort());
    await t.rl.deliver(WANT, approve(w));
    const after = t.rl.get(WANT);
    expect(after.phase).toBe('delivered');
    expect(after.url).toBeUndefined();
    expect(after.port).toBeUndefined();
    expect(t.rl.get('nobody@example.com')).toBeNull();
    await t.rl.cancel(WANT);
    expect(JSON.stringify(t.logs)).not.toContain(w.url);
  });

  test('sweep removes a finished state older than 7 days and keeps a newer one; an active one is resumed', async () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    const now = Date.now();
    const t = make({ home, deps: { now: () => now } });
    claudeAccount.ensureStore(claudeAccount.paths(home));
    const put = (email, st) => {
      const d = dirOf(home, email);
      fs.mkdirSync(path.join(d, '.claude'), { recursive: true });
      fs.writeFileSync(path.join(d, 'state.json'), JSON.stringify({ email, ...st }));
    };
    put('old@example.com', { phase: 'installed', finishedAt: now - 8 * R.DAY_MS });
    put('new@example.com', { phase: 'installed', finishedAt: now - 1 * R.DAY_MS });
    put('act@example.com', { phase: 'waiting', createdAt: now, ceilingAt: now + 1e6, pid: 99999999, startMs: 1, url: 'https://claude.example/x', port: 5000 });
    expect(await t.rl.sweep()).toBe(1);
    expect(fs.existsSync(dirOf(home, 'old@example.com'))).toBe(false);
    expect(fs.existsSync(dirOf(home, 'new@example.com'))).toBe(true);
    expect(t.rl.get('act@example.com').phase).toBe('expired'); // its pid is not running
  });
});

// #817 - the Duet bridge's own login (`claude-home`) is a SECOND target, keyed (machine, target, email):
// it usually holds the SAME email as the host, so every rule below runs with one email in both places.
const bridgeCred = (dir) => path.join(dir, '.credentials.json');
const bridgeCfg = (dir) => path.join(dir, '.claude.json');
function makeBridge(home, who) {
  const dir = path.join(home, 'wt-bridge', 'claude-home');
  fs.mkdirSync(dir, { recursive: true });
  if (who) {
    fs.writeFileSync(bridgeCred(dir), JSON.stringify({ claudeAiOauth: { ...who.oauth, refreshToken: 'refresh-BRIDGE-old' } }));
    fs.writeFileSync(bridgeCfg(dir), JSON.stringify({ oauthAccount: who.account, keep: 1 }, null, 2) + '\n');
  }
  return dir;
}
const bridgeBytes = (dir) => [bytes(bridgeCred(dir)), bytes(bridgeCfg(dir))];
const same = (a, b) => a[0].equals(b[0]) && a[1].equals(b[1]);
const bridgeRefresh = (dir) => JSON.parse(fs.readFileSync(bridgeCred(dir), 'utf8')).claudeAiOauth.refreshToken;

test.describe('claude-account - the bridge target', () => {
  const setup = () => {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    const dir = makeBridge(home, ACCOUNT_A);
    return { home, dir, hostBefore: liveBytes(home), bridgeBefore: bridgeBytes(dir) };
  };
  const install = (dir, who = ACCOUNT_A, wanted = idOf(ACCOUNT_A.account)) => claudeAccount.installBridgeRenewed(freshOf(who), { wanted, dir });

  test('installs into the bridge folder only: the host files and the account store are untouched', () => {
    const { home, dir, hostBefore, bridgeBefore } = setup();
    const res = install(dir);
    expect(res).toMatchObject({ action: 'install-bridge', email: WANT });
    expect(bridgeRefresh(dir)).toBe(NEW_REFRESH);
    expect(bytes(bridgeCfg(dir)).equals(bridgeBefore[1])).toBe(true);
    expect(same(liveBytes(home), hostBefore)).toBe(true);
    expect(fs.existsSync(storeOf(home))).toBe(false); // nothing saved for the host's account switch to list
    expect(fs.readdirSync(path.join(dir, 'wt-backups'))).toHaveLength(1);
    expect(JSON.stringify(res)).not.toContain(NEW_REFRESH);
  });

  for (const [what, who, say] of [
    ['another account', ACCOUNT_B, /approved as b@example.com/],
    ['another organization', { ...ACCOUNT_A, account: { ...ACCOUNT_A.account, organizationUuid: 'org-z', organizationName: 'Z org' } }, /another organization/],
  ]) {
    test(`a login of ${what} is refused and the bridge is untouched`, () => {
      const { dir, bridgeBefore } = setup();
      expect(() => install(dir, who)).toThrow(say);
      expect(same(bridgeBytes(dir), bridgeBefore)).toBe(true);
    });
  }

  test('the bridge signed in as someone else since the renewal began: refused, even with a matching new login', () => {
    const { home } = setup();
    const dir = makeBridge(home, ACCOUNT_B);
    const before = bridgeBytes(dir);
    expect(() => install(dir)).toThrow(/bridge is logged in as/);
    expect(same(bridgeBytes(dir), before)).toBe(true);
  });

  test('a bridge with no login is refused, never filled', () => {
    const home = track(makeHome());
    const dir = makeBridge(home, null);
    expect(() => install(dir)).toThrow(/holds no readable login/);
    expect(fs.existsSync(bridgeCred(dir))).toBe(false);
  });
});

test.describe('claude-relogin - the bridge target with a fake claude', () => {
  test.setTimeout(90000);
  test.beforeEach(needBash);
  const BRIDGE = { target: 'bridge' };
  function both(over = {}) {
    const home = track(makeHome());
    login(home, ACCOUNT_A);
    const dir = makeBridge(home, over.bridgeWho === undefined ? ACCOUNT_A : over.bridgeWho);
    const t = make({ home, ...over, deps: { bridgeHome: () => dir, ...(over.deps || {}) } });
    return { t, home, dir };
  }
  const reachBridge = (t, phase) => until(async () => {
    const s = await t.rl.advance(WANT, 'bridge');
    if (s && s.phase === phase) return s;
    if (s && !R.ACTIVE.has(s.phase)) throw new Error(`ended ${s.phase}: ${s.error || ''} (wanted ${phase})`);
    return null;
  }, `bridge phase ${phase}`);

  test('one email, two targets: two folders; the host slug is what it was', () => {
    expect(R.slugFor(WANT, 'bridge')).not.toBe(R.slugFor(WANT));
    expect(R.slugFor(WANT, 'host')).toBe(R.slugFor(WANT));
    expect(R.slugFor(WANT, 'bridge')).toMatch(/^relogin-bridge-/);
  });

  test('end to end: a bridge renewal changes the bridge and nothing of the host', async () => {
    const { t, home, dir } = both();
    login(home, ACCOUNT_B); // a second saved account: approveKnownMoves would now have a move to write
    claudeAccount.save('b', home);
    login(home, ACCOUNT_A);
    const hostBefore = liveBytes(home);
    await t.rl.start(WANT, BRIDGE);
    const w = await reachBridge(t, 'waiting');
    expect(w.target).toBe('bridge');
    await t.rl.deliver(WANT, { ...approve(w), ...BRIDGE });
    const done = await reachBridge(t, 'installed');
    expect(done.result).toMatchObject({ action: 'install-bridge' });
    expect(bridgeRefresh(dir)).toBe(NEW_REFRESH);
    expect(same(liveBytes(home), hostBefore)).toBe(true);
    expect(claudeAccount.listSaved(claudeAccount.paths(home)).map((s) => s.label)).toEqual(['b']);
    expect(t.rl.get(WANT)).toBeNull(); // the host has no renewal of its own
  });

  test('a host renewal leaves the bridge byte-identical', async () => {
    const { t, dir } = both();
    const before = bridgeBytes(dir);
    await t.rl.start(WANT);
    const w = await reach(t, 'waiting');
    expect(w.target).toBeUndefined();
    await t.rl.deliver(WANT, approve(w));
    await reach(t, 'installed');
    expect(same(bridgeBytes(dir), before)).toBe(true);
  });

  test('both targets wait at once for one email; an approval of one is refused by the other; cancel is per target', async () => {
    const { t } = both();
    await t.rl.start(WANT);
    await t.rl.start(WANT, BRIDGE);
    const host = await reach(t, 'waiting');
    const bridge = await reachBridge(t, 'waiting');
    expect(t.spawned).toHaveLength(2);
    expect(t.rl.list().map((r) => r.target || 'host').sort()).toEqual(['bridge', 'host']);
    await expect(t.rl.deliver(WANT, { ...approve(host), ...BRIDGE })).rejects.toThrow(/does not belong/);
    expect((await t.rl.cancel(WANT, 'bridge')).phase).toBe('cancelled');
    expect(t.rl.get(WANT).phase).toBe('waiting');
    expect(bridge.port).not.toBe(host.port);
    await t.rl.cancel(WANT);
  });

  test('no bridge, or a bridge signed in as another account: refused before anything is spawned', async () => {
    const none = make({ deps: { bridgeHome: () => null } });
    await expect(none.rl.start(WANT, BRIDGE)).rejects.toThrow(/no Duet bridge login/);
    const other = both({ bridgeWho: ACCOUNT_B });
    await expect(other.t.rl.start(WANT, BRIDGE)).rejects.toThrow(/bridge is logged in as b@example.com/);
    expect(none.spawned.length + other.t.spawned.length).toBe(0);
  });

  test('the bridge signed in elsewhere while the renewal waited: failed, the new login tested by nobody and written nowhere', async () => {
    const { t, dir } = both();
    await t.rl.start(WANT, BRIDGE);
    const w = await reachBridge(t, 'waiting');
    fs.writeFileSync(bridgeCfg(dir), JSON.stringify({ oauthAccount: ACCOUNT_B.account }));
    const before = bridgeBytes(dir);
    await t.rl.deliver(WANT, { ...approve(w), ...BRIDGE });
    const s = await reachBridge(t, 'failed');
    expect(s.error).toContain('bridge is logged in as');
    expect(t.tests).toHaveLength(0);
    expect(same(bridgeBytes(dir), before)).toBe(true);
  });

  test('the bridge files unreadable for a moment at finalize: the approved login is kept and can be tried again', async () => {
    const { t, dir } = both();
    await t.rl.start(WANT, BRIDGE);
    const w = await reachBridge(t, 'waiting');
    const good = fs.readFileSync(bridgeCfg(dir));
    fs.writeFileSync(bridgeCfg(dir), ''); // the running bridge session is rewriting it
    await t.rl.deliver(WANT, { ...approve(w), ...BRIDGE });
    const s = await reachBridge(t, 'failed');
    expect(s.retryable).toBe(true);
    expect(s.error).toContain('could not read');
    fs.writeFileSync(bridgeCfg(dir), good);
    await t.rl.start(WANT, BRIDGE); // no new click: the login is held
    await reachBridge(t, 'installed');
  });

  test('a target that is neither host nor bridge is BadInput', async () => {
    const t = make({ deps: { bridgeHome: () => null } });
    for (const target of ['../x', 'Bridge', 1]) await expect(t.rl.start(WANT, { target })).rejects.toThrow(R.BadInput);
    await expect(t.rl.cancel(WANT, 'other')).rejects.toThrow(R.BadInput);
  });
});
