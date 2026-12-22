// @ts-check
// #771 - one isolated authority for the request specs (tests/mc-close-request.spec.js, tests/mc-request-gate.spec.js): its own
// config, tokens, worker pipe and state (tests/supervisor-rig.js), the supervisor on, a project `widgets` that Start work
// runs `echo` for, and R5 (the supervisor's own close-out and close) held off for the whole run (asked after 1440
// "minutes" of 300 ms), so nothing closes a session behind a spec's back. Never the suite server, never a real claude:
// the agent is the printf "agent" the supervisor specs use.
const { expect, request: pwRequest } = require('@playwright/test');
const { spawnSync } = require('child_process');
const WebSocket = require('ws');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const rt = require('../lib/scoped-tokens');
const { emptyCwd } = require('./test-helpers');
const { ROOT, sleep, until, startServer, bearer } = require('./supervisor-rig');

const LAUNCH = "printf '\\xe2\\x9d\\xaf\\xc2\\xa0 ready\\n\\x1b[>0q'; echo claude";
const DONE = { on: 'done', what: 'finished' };

/** Boot the rig. [config] is merged over the default config.json, [env] over the default env, [peerUrl] adds a cluster
 *  peer `beta` (a stub the spec serves). Tokens: `owner` (a full bearer labelled like the companion's), `asker` (a full
 *  bearer: the MCP client's), `bridge` and `bridge2` (scoped `bridge` tokens of one label) and `read` (scoped). */
async function bootRig(label, portBase, { config = {}, env = {}, peerUrl = null } = {}) {
  const port = portBase + Math.floor(Math.random() * 40);
  const url = `http://127.0.0.1:${port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt771-'));
  const projectDir = emptyCwd(`w771-${label}-project`);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    serverName: 'alpha', publicUrl: url, leases: { authority: 'alpha' },
    cluster: [{ name: 'alpha', url }, ...(peerUrl ? [{ name: 'beta', url: peerUrl }] : [])],
    supervisor: { closeout: { askAfterMin: 1440, closeAfterMin: 10000, closingMin: 1440 } },
    projects: [{ id: 'widgets', name: 'Widgets', match: { repos: ['acme/widgets'], paths: [projectDir] } }],
    mc: { startCommand: 'echo' }, checkIn: { typingQuietMin: 0.01, deliverMs: 1000 },
    ...config,
  }));
  const t = (name) => ({ label: name, created: Date.now(), expires: Date.now() + 3600e3 });
  const full = { owner: crypto.randomBytes(32).toString('hex'), asker: crypto.randomBytes(32).toString('hex') };
  fs.writeFileSync(path.join(dir, 'api-tokens.json'), JSON.stringify({ [full.owner]: t('companion'), [full.asker]: t('client:wt-mcp') }));
  fs.writeFileSync(path.join(dir, 'cluster-tokens.json'), JSON.stringify(peerUrl ? { [peerUrl]: { token: 'x', name: 'beta' } } : {}));
  const store = rt.createStore(path.join(dir, 'scoped-tokens.json'));
  const entries = {};
  const scoped = { bridge: rt.mint(entries, 'duet-bridge', ['bridge']), bridge2: rt.mint(entries, 'duet-bridge', ['bridge']), read: rt.mint(entries, 'spec-read', ['read']) };
  store.save(entries);
  const serverEnv = { WT_SUPERVISOR_DISPATCHER_CMD: LAUNCH, WT_SUPERVISOR_MINUTE_MS: '300', WT_SPAWN_CLASSIFY_MS: '1500', ...env };
  let S = await startServer(dir, port, label, serverEnv);
  const c = { owner: await bearer(S.base, full.owner), asker: await bearer(S.base, full.asker) };
  for (const k of Object.keys(scoped)) c[k] = await bearer(S.base, scoped[k]);
  /** @type {any} */
  const X = { dir, S, port, tok: { ...full, ...scoped }, c, made: [], hookToken: () => fs.readFileSync(path.join(ROOT, '.hook-token'), 'utf8').trim() };

  X.rows = async () => (await c.owner.get('/api/sessions')).json();
  X.row = async (id) => (await X.rows()).find((s) => s.id === id);
  X.state = async () => (await c.owner.get('/api/supervisor/state')).json();
  X.node = async (id) => ((await X.state()).sessions || []).find((n) => n.id === id);
  X.cards = async () => ((await X.state()).cards || []);
  X.cardOf = async (id) => (await X.cards()).find((k) => k.id === id);
  X.decide = (who, id, data) => c[who].post(`/api/supervisor/cards/${id}`, { data });
  /** The card's `askedBy` as stored (the state route never serves it). */
  X.askedBy = (id) => {
    for (const line of fs.readFileSync(path.join(dir, 'handoffs', 'supervisor-cases.jsonl'), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let ev; try { ev = JSON.parse(line); } catch { continue; }
      if (ev.event === 'card' && ev.card && ev.card.id === id) return ev.card.askedBy;
    }
    return undefined;
  };
  X.hook = async (id, data) => {
    const ctx = await pwRequest.newContext({ baseURL: S.base });
    const r = await ctx.post('/api/hook', { data, headers: { 'X-WT-Hook-Token': X.hookToken(), 'X-WT-Session-ID': id } });
    expect(r.status(), await r.text()).toBe(200);
    await ctx.dispose();
  };
  X.report = async (id, body) => {
    const ctx = await pwRequest.newContext({ baseURL: S.base });
    const r = await ctx.post(`/api/session/${id}/report`, { data: body, headers: { 'X-WT-Hook-Token': X.hookToken(), 'X-WT-Session-ID': id } });
    expect(r.status(), await r.text()).toBe(200);
    await ctx.dispose();
  };
  /** A session made by POST. With [agent] (the default) it is the fake claude and `agent`-opened (#351: nobody attached
   *  inside the classify window); [person] attaches an ACTIVE viewer at once, which makes it the owner's (`human`). */
  X.open = async (name, { person = false, agent = true, parentId = undefined } = {}) => {
    const r = await c.owner.post('/api/sessions', { data: { name, cwd: emptyCwd(name), ...(agent ? { agent: 'claude', autoCommand: LAUNCH } : {}), ...(parentId ? { parentId } : {}) } });
    expect(r.ok(), await r.text()).toBe(true);
    const id = (await r.json()).id;
    X.made.push(id);
    if (person) await X.attach(id, true);
    if (agent) {
      await until(async () => (await X.row(id))?.agentReady === true, `${name} ready`);
      await until(async () => (await X.row(id))?.spawn?.by === (person ? 'human' : 'agent'), `${name} classified`);
    }
    return id;
  };
  /** An ACTIVE viewer on [id]; with [leave] it detaches again after a moment, else the open socket is returned. */
  X.attach = async (id, leave) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/${id}?token=${full.owner}`);
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    ws.send(JSON.stringify({ mode: 'active', browserId: `p-${id.slice(0, 8)}` }));
    await sleep(300);
    if (!leave) return ws;
    const closed = new Promise((res) => ws.once('close', res));
    ws.close();
    await closed;
    return null;
  };
  /** One turn that ends reporting [wait] (and [extra], e.g. `asks`); the session is idle again. */
  X.turn = async (id, wait, extra = {}) => {
    const conv = crypto.randomUUID();
    await X.hook(id, { hook_event_name: 'UserPromptSubmit', session_id: conv, prompt: 'work' });
    await X.report(id, { items: [{ ref: '#1', title: 'request spec', state: 'done' }], wait, ...extra });
    await X.hook(id, { hook_event_name: 'Stop', session_id: conv });
    await until(async () => (await X.row(id))?.status === 'idle', `${id} idle`);
  };
  /** The real answer: scripts/wt-closeout.js, run as the session's agent would run it. */
  X.closeout = (id, ...args) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'wt-closeout.js'), ...args], {
    env: { ...process.env, WT_SESSION_ID: id, WT_SESSION_PORT: String(port), WT_HOOK_TOKEN: X.hookToken() }, encoding: 'utf8', windowsHide: true });
  /** The scan shows [id] with a clean close-out newer than [after]: its `at`, which Approve sends. */
  X.cleanAt = async (id, after = 0) => until(async () => { const n = await X.node(id); const co = n && n.closeout; return co && co.state === 'clean' && co.at > after ? co.at : null; }, `${id} clean in the scan`);
  /** An agent-opened session that finished, closed out clean and is idle: what a close request is for. */
  X.finished = async (name, opts) => {
    const id = await X.open(name, opts);
    await X.turn(id, DONE);
    const r = X.closeout(id, 'clean');
    expect(r.status, r.stderr + r.stdout).toBe(0);
    await X.cleanAt(id);
    return id;
  };
  /** [id] is the supervisor's dispatcher from now on (the settings file the server reads, at most 2 s old): the scan shows it
   *  as `role: 'supervisor'`. The rig starts no dispatcher of its own (no case opens), so this is how a spec meets one. */
  X.dispatcherFile = path.join(dir, 'handoffs', 'supervisor-settings.json');
  X.markDispatcher = async (id) => {
    fs.mkdirSync(path.dirname(X.dispatcherFile), { recursive: true });
    fs.writeFileSync(X.dispatcherFile, JSON.stringify({ dispatcherId: id }));
    await until(async () => ((await X.node(id)) || {}).role === 'supervisor', 'the dispatcher in the scan');
  };
  X.unmarkDispatcher = async (id) => {
    fs.writeFileSync(X.dispatcherFile, '{}');
    await until(async () => { const n = await X.node(id); return n && n.role !== 'supervisor'; }, 'the dispatcher mark gone from the scan');
  };
  /** Close every session this rig opened except [keep]: a long serial spec keeps no fake agents it no longer needs. */
  X.sweep = async (keep = []) => {
    for (const id of X.made.splice(0)) {
      if (keep.includes(id)) { X.made.push(id); continue; }
      try { await c.owner.delete(`/api/sessions/${id}`); } catch { /* gone */ }
    }
  };
  X.inScan = async (...ids) => until(async () => { const have = ((await X.state()).sessions || []).map((n) => n.id); return ids.every((i) => have.includes(i)); }, 'the sessions in the scan');
  /** Stop the server, run [between] (a spec edits the journals the dead server left), start it again on the same state and port:
   *  the sessions are gone (a new worker), the tokens and every journal are not. The clients in `c` are rebuilt in place. */
  X.restart = async (between) => {
    for (const k of Object.keys(c)) { try { await c[k].dispose(); } catch { /* gone */ } }
    try { await S.stop(); } catch { /* gone */ }
    if (between) await between();
    S = await startServer(dir, port, label, serverEnv);
    X.S = S;
    for (const k of ['owner', 'asker']) c[k] = await bearer(S.base, full[k]);
    for (const k of Object.keys(scoped)) c[k] = await bearer(S.base, scoped[k]);
  };
  X.stop = async () => {
    for (const id of X.made) { try { await c.owner.delete(`/api/sessions/${id}`); } catch { /* gone */ } }
    for (const k of Object.keys(c)) { try { await c[k].dispose(); } catch { /* gone */ } }
    try { await S.stop(); } catch { /* gone */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  };
  return X;
}

module.exports = { bootRig, LAUNCH, DONE };
