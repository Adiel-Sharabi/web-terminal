// @ts-check
// #646 - a report holding 2 or more `in-progress` items that are not one unit is answered with a warning.
// One unit: an item whose tracker PARENT is also in progress in the same report (an epic and its child).
// A warning only: the report is taken as sent.
//
// No network: the suite server's GitHub API is the fake this spec serves on 127.0.0.1:17688
// (playwright.config.js WT_MC_GITHUB_API), as in mc-routes.spec.js.
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const { test, expect, request: pwRequest } = require('@playwright/test');
const { BASE, authCtx, readHookToken } = require('./test-helpers');
const workItems = require('../lib/work-items');
const briefLib = require('../lib/session-brief');

const keyOf = (ref) => briefLib.globalKey(ref, { kind: 'github', owner: 'acme', repo: 'widgets' });
const item = (ref, state = 'in-progress') => ({ ref, state });
const warned = (items, parents = {}, held = []) => workItems.separateItems(
  workItems.inProgressOf(items, held, keyOf), new Map(Object.entries(parents)));

test.describe('#646 which in-progress items are not one unit', () => {
  test('two unrelated items are warned about, one is not', () => {
    expect(warned([item('#1'), item('#2')])).toEqual(['#1', '#2']);
    expect(warned([item('#1')])).toEqual([]);
    expect(warned([])).toEqual([]);
  });

  test('only items that say in-progress count', () => {
    expect(warned([item('#1'), item('#2', 'planning'), item('#3', 'blocked'), item('#4', 'done')])).toEqual([]);
  });

  test('an epic and its children are one unit', () => {
    const parents = { 'acme/widgets#2': 'acme/widgets#1', 'acme/widgets#3': 'acme/widgets#1' };
    expect(warned([item('#1'), item('#2'), item('#3')], parents)).toEqual([]);
    expect(warned([item('ado:10'), item('ado:11')], { 'ado:11': 'ado:10' })).toEqual([]);
  });

  test('a third item outside the unit is warned about, beside the epic only', () => {
    expect(warned([item('#1'), item('#2'), item('#9')], { 'acme/widgets#2': 'acme/widgets#1' })).toEqual(['#1', '#9']);
  });

  test('two children of an epic that is not itself in progress are two items', () => {
    const parents = { 'acme/widgets#2': 'acme/widgets#1', 'acme/widgets#3': 'acme/widgets#1' };
    expect(warned([item('#2'), item('#3')], parents)).toEqual(['#2', '#3']);
  });

  test('one item named two ways is one item', () => {
    expect(warned([item('#1'), item('acme/widgets#1')])).toEqual([]);
  });

  test('an item the log holds as delivered (#633) is not in progress', () => {
    expect(warned([item('#1'), item('#2')], {}, [{ ref: '#2', state: 'committed' }])).toEqual([]);
  });

  test('the words name the items and say nothing was dropped', () => {
    const lines = workItems.inProgressText(['#1', '#2']);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('#1, #2');
    expect(lines[0]).toContain('taken as sent');
    expect(workItems.inProgressText(undefined)).toEqual([]);
    expect(workItems.inProgressText([])).toEqual([]);
  });
});

// Numbers no earlier run left in the suite's tracker cache.
const N = 100000 + Math.floor(Math.random() * 800000);
const [EPIC, CHILD, OTHER, SLOW] = [N, N + 1, N + 2, N + 3].map((n) => `acme646/widgets#${n}`);

function fakeTracker() {
  const base = '/gh/repos/acme646/widgets/issues/';
  const issue = (n, extra = {}) => ({ number: n, title: `item ${n}`, state: 'open', labels: [], body: '', ...extra });
  const issues = new Map([
    [N, issue(N)],
    [N + 1, issue(N + 1, { parent_issue_url: `https://api.github.com/repos/acme646/widgets/issues/${N}` })],
    [N + 2, issue(N + 2)],
  ]);
  const server = http.createServer((req, res) => {
    const m = req.url.startsWith(base) ? /^(\d+)(\/timeline)?/.exec(req.url.slice(base.length)) : null;
    if (m && Number(m[1]) === N + 3) return; // never answers
    const body = m && issues.get(Number(m[1]));
    res.writeHead(body ? 200 : 404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(m && m[2] ? [] : body || { message: 'Not Found' }));
  });
  return {
    start: () => new Promise((r, j) => { server.once('error', j); server.listen(17688, '127.0.0.1', () => r(undefined)); }),
    stop: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r(undefined)); }),
  };
}

test.describe('#646 the report route and wt-report.js', () => {
  test.describe.configure({ mode: 'serial' });
  const tracker = fakeTracker();
  let ctx;
  let id;

  test.beforeAll(async () => {
    await tracker.start();
    ctx = await authCtx();
    const r = await ctx.post('/api/sessions', { data: { name: `wi646-${Date.now()}` } });
    expect(r.ok()).toBeTruthy();
    id = (await r.json()).id;
  });

  test.afterAll(async () => {
    if (id) await ctx.delete(`/api/sessions/${id}`);
    await ctx.dispose();
    await tracker.stop();
  });

  async function report(body) {
    const c = await pwRequest.newContext({ baseURL: BASE });
    const r = await c.post(`/api/session/${id}/report`, { data: body, headers: { 'X-WT-Hook-Token': readHookToken() } });
    const out = { status: r.status(), json: await r.json() };
    await c.dispose();
    return out;
  }

  test('an epic and its child, as the tracker links them: no warning', async () => {
    const r = await report({ items: [item(EPIC), item(CHILD)] });
    expect(r.status).toBe(200);
    expect(r.json.inProgress).toBeUndefined();
  });

  test('two unrelated items: warned, and both are still on the dashboard', async () => {
    const r = await report({ items: [item(EPIC), item(CHILD), item(OTHER)] });
    expect(r.status).toBe(200);
    expect(r.json.inProgress).toEqual([EPIC, OTHER]);
    expect(r.json.brief.items.map((i) => i.state)).toEqual(['in-progress', 'in-progress', 'in-progress']);
  });

  test('a wait-only report holds no items, so it is not warned about', async () => {
    const r = await report({ wait: { on: 'self', what: 'ci' } });
    expect(r.status).toBe(200);
    expect(r.json.inProgress).toBeUndefined();
  });

  test('an item the log holds as delivered is not counted by the route', async () => {
    expect((await report({ items: [item(CHILD, 'committed')] })).status).toBe(200);
    const r = await report({ items: [item(CHILD), item(OTHER)] });
    expect(r.json.held.map((h) => h.ref)).toEqual([CHILD]);
    expect(r.json.inProgress).toBeUndefined();
  });

  test('a tracker that does not answer does not hold the report up', async () => {
    const t0 = Date.now();
    const r = await report({ items: [item(OTHER), item(SLOW)] });
    expect(r.status).toBe(200);
    expect(Date.now() - t0).toBeLessThan(4000); // wt-report.js gives up at 5 s
    expect(r.json.inProgress).toEqual([OTHER, SLOW]);
  });

  test('wt-report.js prints the warning to the agent', async () => {
    const out = await new Promise((resolve) => {
      const child = spawn(process.execPath, [path.join(__dirname, '..', 'scripts', 'wt-report.js')], {
        env: { ...process.env, WT_SESSION_ID: id, WT_SESSION_PORT: new URL(BASE).port, WT_HOOK_TOKEN: readHookToken() },
        windowsHide: true,
      });
      let s = '';
      child.stdout.on('data', (c) => { s += c; });
      child.stderr.on('data', (c) => { s += c; });
      child.on('close', (code) => resolve({ code, s }));
      child.stdin.end(JSON.stringify({ items: [item(EPIC), item(OTHER)] }));
    });
    expect(out.code).toBe(0);
    expect(out.s).toContain('dashboard updated: 2 work items');
    expect(out.s).toContain(`${EPIC}, ${OTHER}`);
  });
});
