// @ts-check
// #1046 end to end on an isolated server: a session reports a question for the owner, the supervisor's scan sees it, and
// one POST reaches the routine endpoint (a stand-in on loopback). Switched off, nothing is posted.
const { test, expect, request: pwRequest } = require('@playwright/test');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { emptyCwd } = require('./test-helpers');
const { ROOT, sleep, until, startServer, bearer } = require('./supervisor-rig');

test.describe.serial('#1046 wake a routine', () => {
  test.setTimeout(120000);
  const LAUNCH = "printf '\\xe2\\x9d\\xaf\\xc2\\xa0 ready\\n\\x1b[>0q'; echo claude";
  const port = 17750 + Math.floor(Math.random() * 40);
  const url = `http://127.0.0.1:${port}`;
  const tok = crypto.randomBytes(32).toString('hex');
  const calls = [];
  let dir; let S; let a; let endpoint; let cwd;
  const config = (wake) => fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    serverName: 'alpha', publicUrl: url, cluster: [{ name: 'alpha', url }], leases: { authority: 'alpha' }, supervisor: { pushAfterMin: 60 }, wake,
  }));
  const live = () => ({ enabled: true, dryRun: false, projects: { [cwd]: { trigger: 'trig_spec', tokenFile: 'spec' } } });
  const post = async (route, data, sid) => {
    const c = await pwRequest.newContext({ baseURL: url });
    const r = await c.post(route, { data, headers: { 'X-WT-Hook-Token': fs.readFileSync(path.join(ROOT, '.hook-token'), 'utf8').trim(), ...(sid ? { 'X-WT-Session-ID': sid } : {}) } });
    const status = r.status();
    await c.dispose();
    expect(status).toBe(200);
  };
  const row = async (sid) => (await (await a.get('/api/sessions')).json()).find((s) => s.id === sid);
  const hook = (event, sid, body = {}) => post('/api/hook', { hook_event_name: event, session_id: `conv-${sid.slice(0, 8)}`, ...body }, sid);
  const ask = async (name, question) => {
    const r = await a.post('/api/sessions', { data: { name, cwd, agent: 'claude', autoCommand: LAUNCH } });
    const sid = (await r.json()).id;
    await until(async () => (await row(sid))?.agentReady === true, `${name} ready`);
    await hook('UserPromptSubmit', sid, { prompt: 'work' });
    await post(`/api/session/${sid}/report`, { items: [{ ref: '#1', title: 'x', state: 'in-progress' }], wait: { on: 'you', what: question } });
    await hook('Stop', sid);
    return sid;
  };
  const log = () => {
    try { return fs.readFileSync(path.join(dir, 'handoffs', 'wake-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; }
  };

  test.beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt1046-'));
    cwd = emptyCwd('w1046');
    endpoint = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => { calls.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(body) }); res.end(JSON.stringify({ claude_code_session_id: 'sess_spec' })); });
    });
    await new Promise((r) => endpoint.listen(0, '127.0.0.1', r));
    config(live());
    fs.writeFileSync(path.join(dir, 'api-tokens.json'), JSON.stringify({ [tok]: { label: 'wake-spec', created: Date.now(), expires: Date.now() + 3600e3 } }));
    fs.writeFileSync(path.join(dir, 'cluster-tokens.json'), '{}');
    fs.mkdirSync(path.join(dir, 'routine-tokens'));
    fs.writeFileSync(path.join(dir, 'routine-tokens', 'spec'), 'routine-token-for-the-spec');
    const address = /** @type {import('net').AddressInfo} */ (endpoint.address());
    // A minute is 300 ms: the 10 minute group is 3 s, the 5 minute question stand 1.5 s.
    S = await startServer(dir, port, 'wake', { WT_SUPERVISOR_MINUTE_MS: '300', WT_WAKE_URL: `http://127.0.0.1:${address.port}`, WT_ROUTINE_TOKENS_DIR: path.join(dir, 'routine-tokens') });
    a = await bearer(S.base, tok);
  });
  test.afterAll(async () => {
    try { await a.dispose(); } catch { /* gone */ }
    try { await S.stop(); } catch { /* gone */ }
    try { endpoint.close(); } catch { /* gone */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  test('a question is posted once, with the token in the header and nowhere else', async () => {
    const sid = await ask('asks', 'Which of the two shapes?');
    await until(async () => calls.length, 'the fire', 30000);
    expect(calls[0].path).toBe('/trig_spec/fire');
    expect(calls[0].auth).toBe('Bearer routine-token-for-the-spec');
    expect(calls[0].body.text).toContain('QUESTION: Which of the two shapes?');
    expect(calls[0].body.text).toContain(sid.slice(0, 8));
    await sleep(5000);
    expect(calls).toHaveLength(1);
    expect(log().filter((l) => l.event === 'fire')).toMatchObject([{ outcome: 'sent', tries: 1, run: 'sess_spec', classes: 'c' }]);
    const files = ['wake-log.jsonl', 'wake-state.json'].map((f) => fs.readFileSync(path.join(dir, 'handoffs', f), 'utf8')).join('');
    expect(files + S.log()).not.toContain('routine-token-for-the-spec');
  });

  test('the cluster list answers since with a cursor, and without it is what it was', async () => {
    const get = async (q) => { const r = await a.get(`/api/cluster/sessions${q}`); return { status: r.status(), json: await r.json() }; };
    expect((await get('')).json.since).toBeUndefined();
    const first = (await get('?since=0')).json.since;
    expect(first.changed.length).toBeGreaterThan(0);
    expect((await get(`?since=${first.cursor}`)).json.since.changed).toEqual([]);
    expect((await get('?since=soon')).status).toBe(400);
  });

  test('dry run logs the message and posts nothing; switched off does not even log', async () => {
    config({ ...live(), dryRun: true });
    await sleep(6000); // config.json is re-read every 5 s
    await ask('dry', 'A second question?');
    await until(async () => log().some((l) => l.event === 'dry-fire'), 'the dry fire', 30000);
    expect(log().find((l) => l.event === 'dry-fire').text).toContain('A second question?');
    expect(calls).toHaveLength(1);
    config({ ...live(), enabled: false });
    await sleep(6000);
    const lines = log().length;
    await ask('off', 'A third question?');
    await sleep(8000);
    expect(log()).toHaveLength(lines);
    expect(calls).toHaveLength(1);
  });
});
