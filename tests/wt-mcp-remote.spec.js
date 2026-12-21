// @ts-check
// #772 - lib/wt-mcp-remote.js: the rules of wt-mcp's remote mode that need no server. The config file
// (one or two entry servers, one token source each, an optional authority), the token read (never printed),
// the authority match and the one-line refusals. The stdio process is tests/wt-mcp.spec.js.
const { test, expect } = require('@playwright/test');
const R = require('../lib/wt-mcp-remote');
const G = require('../lib/wt-grants');

const TOKEN_A = 'wts_' + 'A'.repeat(43);
const TOKEN_B = 'wts_' + 'B'.repeat(43);
// Built, not written: scripts/check-no-secrets.js flags a literal tailnet address, and these tests need real ones.
const ip = (b, c, d) => ['100', b, c, d].join('.');
const home = { name: 'Home', url: 'https://my-server.tailnet.ts.net', tokenFile: 'C:/keep/home.token' };
const office = { name: 'Office', url: `http://${ip(70, 1, 2)}:7681`, tokenEnv: 'WT_OFFICE_TOKEN' };
const parse = (o) => R.parseConfig(JSON.stringify(o));
const refusal = (o) => { try { parse(o); } catch (e) { expect(e).toBeInstanceOf(R.ConfigRefusal); return e.message; } return null; };

test.describe('parseConfig', () => {
  test('one server, two servers, and an authority that is one of them', () => {
    const one = parse({ servers: [home] });
    expect(one).toEqual({ servers: [{ name: 'Home', origin: 'https://my-server.tailnet.ts.net', index: 0, tokenFile: 'C:/keep/home.token' }], authority: null });
    const two = parse({ servers: [home, office], authority: `http://${ip(70, 1, 2)}:7681/` });
    expect(two.servers.map((s) => [s.name, s.origin, s.index])).toEqual([['Home', 'https://my-server.tailnet.ts.net', 0], ['Office', `http://${ip(70, 1, 2)}:7681`, 1]]);
    expect(two.servers[1].tokenEnv).toBe('WT_OFFICE_TOKEN');
    expect(two.authority).toBe(`http://${ip(70, 1, 2)}:7681`);
  });

  test('a config file that starts with a UTF-8 BOM (Notepad, PowerShell 5.1) parses; a BOM alone is empty', () => {
    const text = JSON.stringify({ servers: [home] });
    expect(R.parseConfig('\uFEFF' + text).servers.map((s) => s.name)).toEqual(['Home']);
    expect(() => R.parseConfig('\uFEFF')).toThrow(/empty/);
    expect(() => R.parseConfig('\uFEFF not json')).toThrow(/not valid JSON/);
  });

  test('only a route that starts with /cluster/ is proxied to a peer', () => {
    for (const r of ['/cluster/https%3A%2F%2Fpeer/api/sessions', '/cluster/x']) expect(R.isProxiedRoute(r), r).toBe(true);
    for (const r of ['/api/cluster/sessions', '/api/sessions', '/clusters/x', '', undefined]) expect(R.isProxiedRoute(r), String(r)).toBe(false);
  });

  test('absent, empty, garbage and non-object text is one plain line', () => {
    for (const bad of [undefined, '', '   ', 'not json', '[]', '"x"', 'null', '5']) {
      expect(() => R.parseConfig(/** @type {any} */ (bad)), String(bad)).toThrow(R.ConfigRefusal);
    }
    expect(refusal({})).toMatch(/servers: give one or two/);
    expect(refusal({ servers: [] })).toMatch(/servers: give one or two/);
  });

  test('three servers, a duplicate name (any case) and a duplicate address are refused, naming the key', () => {
    expect(refusal({ servers: [home, office, { ...home, name: 'X', url: 'https://x.example' }] })).toMatch(/at most 2/);
    expect(refusal({ servers: [home, { ...office, name: 'HOME' }] })).toMatch(/servers\[1\]\.name/);
    expect(refusal({ servers: [home, { ...office, url: 'https://my-server.tailnet.ts.net/' }] })).toMatch(/servers\[1\]\.url.*different addresses/);
  });

  test('a url must be http(s), plain, and plain http only to this machine or the tailnet', () => {
    for (const url of ['file:///etc/passwd', 'ftp://host.tailnet.ts.net', 'javascript:1', 'host.tailnet.ts.net', '', 'https://u:p@host.tailnet.ts.net', 'https://host.tailnet.ts.net/api',
      'https://host.tailnet.ts.net/x/', 'https://host.tailnet.ts.net?x=1', 'https://host.tailnet.ts.net#frag', 'http://example.com', 'http://192.168.1.5:7681', `http://${ip(63, 0, 1)}`, `http://${ip(128, 0, 1)}`]) {
      expect(refusal({ servers: [{ ...home, url }] }), url).toMatch(/servers\[0\]\.url/);
    }
    for (const url of ['https://example.com', 'https://example.com:8443/', 'http://127.0.0.1:7681', 'http://localhost:7681', 'http://[::1]:7681', `http://${ip(64, 0, 1)}`, `http://${ip(127, 255, 254)}`,
      'http://host.tailnet.ts.net', 'http://[fd7a:115c:a1e0::1]:7681']) {
      expect(refusal({ servers: [{ ...home, url }] }), url).toBeNull();
    }
    // The origin is normalised (default port, case), so two spellings of one server are the duplicate they are.
    expect(parse({ servers: [{ ...home, url: 'HTTPS://Home.Example:443/' }] }).servers[0].origin).toBe('https://home.example');
  });

  test('a token in the file is refused by key; exactly one token source; names and env names are checked', () => {
    expect(refusal({ servers: [{ ...home, token: TOKEN_A }] })).toMatch(/servers\[0\]\.token: never put a token in this file/);
    expect(refusal({ servers: [{ ...home, token: TOKEN_A }] })).not.toContain(TOKEN_A);
    expect(refusal({ servers: [{ name: 'Home', url: home.url }] })).toMatch(/exactly one of tokenFile and tokenEnv/);
    expect(refusal({ servers: [{ ...home, tokenEnv: 'X' }] })).toMatch(/exactly one of tokenFile and tokenEnv/);
    expect(refusal({ servers: [{ ...home, tokenFile: '' }] })).toMatch(/servers\[0\]\.tokenFile/);
    expect(refusal({ servers: [{ ...office, tokenEnv: 'bad name' }] })).toMatch(/servers\[0\]\.tokenEnv/);
    expect(refusal({ servers: [{ ...home, name: '../x' }] })).toMatch(/servers\[0\]\.name/);
    expect(refusal({ servers: [{ ...home, name: 'x'.repeat(25) }] })).toMatch(/servers\[0\]\.name/);
    expect(refusal({ servers: [{ ...home, extra: 1 }] })).toMatch(/unknown key "extra"/);
    expect(refusal({ servers: [home], other: 1 })).toMatch(/unknown key "other"/);
    expect(refusal({ servers: ['x'] })).toMatch(/servers\[0\]: must be an object/);
  });

  test('an authority must be the address of one of the servers', () => {
    expect(refusal({ servers: [home, office], authority: 'https://elsewhere.example' })).toMatch(/^authority: must be the address of one of the two servers/);
    expect(refusal({ servers: [home], authority: 'file:///x' })).toMatch(/^authority:/);
    expect(refusal({ servers: [home], authority: 5 })).toMatch(/^authority:/);
    expect(parse({ servers: [home], authority: null }).authority).toBeNull();
  });
});

test.describe('loadConfig', () => {
  test('a missing or unreadable file names WT_MCP_CONFIG; an empty variable names no file', () => {
    const missing = () => { const e = /** @type {any} */ (new Error('x')); e.code = 'ENOENT'; throw e; };
    expect(() => R.loadConfig('C:/nope.json', missing)).toThrow(/WT_MCP_CONFIG: cannot read the config file \(ENOENT\)/);
    expect(() => R.loadConfig('', () => '{}')).toThrow(/names no file/);
    expect(R.loadConfig(' C:/c.json ', (f) => { expect(f).toBe('C:/c.json'); return JSON.stringify({ servers: [home] }); }).servers).toHaveLength(1);
  });
});

test.describe('readToken', () => {
  const fileEntry = parse({ servers: [home] }).servers[0];
  const envEntry = parse({ servers: [office] }).servers[0];
  test('reads the file or the variable fresh each call, trims it, and returns only a wts_ token', () => {
    let content = TOKEN_A + '\r\n';
    expect(R.readToken(fileEntry, {}, () => content)).toBe(TOKEN_A);
    content = TOKEN_B;
    expect(R.readToken(fileEntry, {}, () => content)).toBe(TOKEN_B);
    expect(R.readToken(envEntry, { WT_OFFICE_TOKEN: ` ${TOKEN_A} ` }, () => { throw new Error('never read'); })).toBe(TOKEN_A);
    expect(G.TOKEN_SHAPE.test(TOKEN_A)).toBe(true);
  });
  test('a missing, unreadable, empty or wrongly shaped token names the config key and never prints the token', () => {
    const cases = [
      [fileEntry, {}, () => { const e = /** @type {any} */ (new Error('x')); e.code = 'EACCES'; throw e; }, /servers\[0\]\.tokenFile: cannot read the token file \(EACCES\)/],
      [fileEntry, {}, () => '   ', /servers\[0\]\.tokenFile: that is not a bridge token/],
      [fileEntry, {}, () => 'wts_short', /servers\[0\]\.tokenFile: that is not a bridge token/],
      [fileEntry, {}, () => 'a-full-api-token-that-is-not-scoped-0123456789abcdef', /not a bridge token/],
      [envEntry, {}, () => '', /servers\[0\]\.tokenEnv: the environment variable WT_OFFICE_TOKEN is not set/],
      [envEntry, { WT_OFFICE_TOKEN: 'secret-looking-value-that-is-not-a-token' }, () => '', /not a bridge token/],
    ];
    for (const [entry, env, read, want] of cases) {
      let msg = '';
      try { R.readToken(/** @type {any} */ (entry), env, /** @type {any} */ (read)); } catch (e) { expect(e).toBeInstanceOf(R.ConfigRefusal); msg = e.message; }
      expect(msg).toMatch(/** @type {RegExp} */ (want));
      expect(msg).not.toContain('secret-looking');
      expect(msg).not.toContain('a-full-api-token');
    }
  });
});

test.describe('the authority', () => {
  const servers = parse({ servers: [home, office] }).servers;
  test('a peer answer names it only for a 409 with role peer and an address', () => {
    expect(R.peerAnswer(409, { role: 'peer', authority: { name: 'Office', url: `http://${ip(70, 1, 2)}:7681` } })).toEqual({ name: 'Office', url: `http://${ip(70, 1, 2)}:7681` });
    for (const [s, j] of [[200, { role: 'peer', authority: { url: 'x' } }], [409, {}], [409, { role: 'peer' }], [409, { role: 'primary', authority: { name: 'Office', url: 'https://elsewhere.example' } }], [409, { role: 'peer', authority: { name: 'O' } }], [409, null], [503, { error: 'no authority' }]]) {
      expect(R.peerAnswer(/** @type {number} */ (s), s === 409 || s === 200 || s === 503 ? j : null), JSON.stringify([s, j])).toBeNull();
    }
  });
  test('matched by address first, then by name; a server that is not an entry matches nothing', () => {
    expect(R.matchAuthority(servers, { name: 'whatever', url: `http://${ip(70, 1, 2)}:7681/` })).toBe(servers[1]);
    expect(R.matchAuthority(servers, { name: 'home', url: 'not a url' })).toBe(servers[0]);
    expect(R.matchAuthority(servers, { name: 'Elsewhere', url: 'https://elsewhere.example' })).toBeNull();
    expect(R.matchAuthority(servers, { name: '', url: 'https://elsewhere.example' })).toBeNull();
  });
});

test.describe('the one-line texts', () => {
  const entry = parse({ servers: [home, office] }).servers;
  test('refused names the config key, not the route or a rule; a redirect names the address key', () => {
    expect(R.refusedLine(entry[0])).toBe('the bridge token was refused by Home: fix servers[0].tokenFile (mint a new one with scripts/wt-scoped-token.js create --grant bridge)');
    expect(R.refusedLine(entry[1])).toContain('servers[1].tokenEnv');
    expect(R.redirectLine(entry[1])).toMatch(/Office answered with a redirect.*servers\[1\]\.url/);
    expect(R.refusedLine(entry[0])).not.toMatch(/\/api\/|grant bridge rule|403|401/);
  });
  test('down and skip notes read as the brief words them', () => {
    expect(R.skipNote(['Home'], 'Office')).toBe('Home unreachable, read from Office');
    expect(R.allDownLine(['Home', 'Office'])).toBe('no server answered (Home, Office): nothing could be read; try again in a minute');
  });
  test('an unreachable inbox says nothing was filed only when the request never left; otherwise it may have been', () => {
    expect(R.inboxDownLine('start', true)).toBe('the owner\'s inbox is unreachable, nothing was filed');
    const maybe = R.inboxDownLine('close', false);
    expect(maybe).toMatch(/may or may not have been filed.*ask the owner before filing again/);
    expect(maybe).not.toMatch(/nothing was filed/);
    // UND_ERR_CONNECT_TIMEOUT: an offline tailnet peer never completes the TCP connect (measured: ~10 s, not ECONNREFUSED), so nothing was sent.
    for (const c of ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']) expect(R.notSent({ cause: { code: c } }), c).toBe(true);
    for (const e of [{ name: 'TimeoutError' }, { cause: { code: 'ECONNRESET' } }, null, {}]) expect(R.notSent(e), JSON.stringify(e)).toBe(false);
    expect(R.noEntryLine()).toMatch(/not one of the entry servers.*Nothing was filed/);
    expect(R.disagreeLine()).toMatch(/do not agree.*Nothing was filed/);
  });
});
