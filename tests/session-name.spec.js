// @ts-check
// The work item's number in the name of every NEW session opened for one (lib/session-name.js): from the goal it is created with, from the
// session it takes over, from the item Mission Control starts, else from the first item its agent reports. Never a guess (several items,
// or a pull request's number), never twice, never on a session that ran before, and never by typing into an idle agent.
const { test, expect, request } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const N = require('../lib/session-name');
const S = require('../lib/mc-start');
const CO = require('../lib/closeout');
const { emptyCwd } = require('./test-helpers');
const { bootRig, DONE } = require('./mc-request-rig');
const { until } = require('./supervisor-rig');

test.describe('a session name\'s work item: the rules (pure)', () => {
  test('the one item a text names, whatever way it is written', () => {
    for (const [text, n] of [['Fix ado:24815 in project X.', '24815'], ['Fix acme/widgets#12 (a title) in project Widgets.', '12'], ['AB#24815: crash', '24815'], ['WI 24815', '24815'],
      ['bug 24815: crash', '24815'], ['close out #612.', '612'], ['(#612)', '612'], ['ado:5, again AB#5', '5'], ['fix PR #867 for #763', '763'], ['merge PRs 12, 13 and 14 for ado:5', '5'],
      ['after PRs #12, #13, and #14: #763', '763'], ['PR acme/w#867 for ado:5', '5'], ['ADO 24815 crash', '24815'], ['Bug: 24815', '24815']]) {
      expect(N.itemInText(text), text).toBe(n);
    }
  });

  test('no number is guessed: none, several, a pull request, an unfiled item, a place in a list, a link', () => {
    for (const text of [null, undefined, 7, '', 'tidy the docs', 'ado:1 and ado:2', '#1 #2', 'review PR #867', 'pull request 1327', 'fix #0', 'step 3 of item 2', 'in 2026',
      'https://github.com/a/b/issues/12', 'color #12ab34', 'v1.204.0',
      'ado:24815, 24816', 'bug 24815 and 24816', '#612/#613', '#612 and 613', 'PR: #867', 'PRs #12, #13, and #14', 'PR acme/w#867', 'task 1.204.0']) expect(N.itemInText(text), String(text)).toBeNull();
  });

  test('the number goes in once, before a hand-off\'s counter, and the words are cut to fit, never the number', () => {
    expect(N.withItem('BH worker', '24815')).toBe('BH worker #24815');
    expect(N.withItem('BH worker (3)', '24815')).toBe('BH worker #24815 (3)');
    const long = N.withItem(`${'y'.repeat(98)} (2)`, '24815');
    expect(long).toHaveLength(N.NAME_MAX);
    expect(long.endsWith('y #24815 (2)')).toBe(true);
    expect(N.withItem(`${'y'.repeat(93)}\u{1F600}z`, '12345')).toBe(`${'y'.repeat(93)} #12345`);
    for (const name of ['BH worker #24815', '24815 crash', 'ado:24815', 'worker #7', '25407 + 19335 batch']) expect(N.withItem(name, '24815'), name).toBe(name);
    expect(N.withItem('Hila M1-T9 (119)', '118')).toBe('Hila M1-T9 #118 (119)'); // a counter is no item
    expect(N.withItem('x', null)).toBe('x');
    for (const [name, n] of [['worker (2)', '2'], ['Phase 5 docs', '5'], ['review PR #867', '763']]) expect(N.withItem(name, n), name).toContain(` #${n}`);
  });

  test('a session is still found by the name it was opened with', () => {
    for (const [name, said] of [['worker #24815', 'worker'], ['worker #24815', 'worker #24815'], ['worker #24815 (2)', 'worker (2)'], ['plain', 'plain']]) expect(N.isNamed(name, said), said).toBe(true);
    for (const [name, said] of [['worker #24815', 'work'], ['worker #24815', 'worker #2481'], ['worker #24815', ''], [null, 'worker'], ['worker (2)', 'worker']]) expect(N.isNamed(name, said), String(said)).toBe(false);
    const nodes = [{ id: 'a', name: 'worker #24815', role: null }, { id: 'b', name: 'other' }];
    expect(CO.ownerNode(nodes, 'worker')).toMatchObject({ id: 'a' });
    expect(CO.ownerNode([...nodes, { id: 'c', name: 'worker' }], 'worker')).toMatchObject({ id: 'c' }); // its exact name first
  });

  test('a report names the session only when it is new, holds one item, and is its first that holds any', () => {
    const now = 1e12;
    const ok = { name: 'worker', seen: false, items: [{ ref: 'ado:24815' }], openedAt: now - 60_000, now };
    expect(N.nameFromReport(ok)).toBe('worker #24815');
    for (const no of [{ seen: true }, { items: [] }, { items: undefined }, { items: [{ ref: 'ado:1' }, { ref: 'ado:2' }] }, { items: [{ ref: '#0' }] }, { items: [{ ref: 'PR 867' }] }, { items: [{ ref: 'release-1.204.0' }] }, { items: [{ ref: 'JIRA-123' }] },
      { openedAt: null }, { openedAt: now - N.NEW_MS - 1 }, { name: 'worker #24815' }, { name: null }]) expect(N.nameFromReport({ ...ok, ...no }), JSON.stringify(no)).toBeNull();
  });

  test('Mission Control: a name the person gave carries the item it starts; of several, the first', () => {
    const start = { project: { name: 'Widgets' }, hunt: false, brief: null, subjects: [{ key: 'ado:24815', ref: 'ado:24815' }] };
    expect(S.startPlan({ ...start, name: 'My words' }).name).toBe('My words #24815');
    expect(S.startPlan({ ...start, name: 'My words', subjects: [...start.subjects, { key: 'ado:9', ref: 'ado:9' }] }).name).toBe('My words #24815');
    expect(S.startPlan({ ...start, name: null }).name).toBe('Widgets ado:24815');
    expect(S.startPlan({ ...start, name: 'My words', subjects: [], brief: 'tidy' }).name).toBe('My words');
  });
});

test.describe.serial('a session name\'s work item, end to end', () => {
  test.setTimeout(120000);
  /** @type {any} */ let X;
  test.beforeAll(async () => { X = await bootRig('wname', 19600); });
  test.afterAll(async () => { if (X) await X.stop(); });

  const nameOf = async (id) => (await X.row(id)).name;
  const create = async (data) => {
    const r = await X.c.owner.post('/api/sessions', { data: { cwd: emptyCwd('wname'), ...data } });
    expect(r.status(), await r.text()).toBe(200);
    return r.json();
  };
  const conv = () => crypto.randomUUID();
  const item = (ref) => ({ ref, title: 'x', state: 'in-progress' });

  test('created with a goal that names one item: the number is in the name from the start', async () => {
    const j = await create({ name: 'worker', goal: 'Fix ado:24815: the export fails' });
    expect(j.name).toBe('worker #24815');
    expect(await nameOf(j.id)).toBe('worker #24815');
    expect((await create({ name: 'lead', goal: 'Run ado:1 and ado:2' })).name).toBe('lead');
    expect((await create({ name: 'plain' })).name).toBe('plain');
    expect((await create({ name: 'keeper', goal: 'serves #763', service: 'duet-bridge' })).name).toBe('keeper');
  });

  test('its first reported item names it, inside its turn; the next report changes nothing', async () => {
    const id = await X.open('late');
    const c = conv();
    await X.hook(id, { hook_event_name: 'UserPromptSubmit', session_id: c, prompt: 'work' });
    await X.report(id, { headline: 'looking', items: [] });
    expect(await nameOf(id)).toBe('late');
    await X.report(id, { items: [item('ado:24815')] });
    expect(await nameOf(id)).toBe('late #24815');
    // The owner's own name for it afterwards stands, also once the list was empty again.
    expect((await X.c.owner.patch(`/api/sessions/${id}`, { data: { name: 'my own' } })).status()).toBe(200);
    await X.report(id, { headline: 'between two', items: [] });
    await X.report(id, { items: [item('ado:24816')] });
    expect(await nameOf(id)).toBe('my own');
  });

  test('a session that leads others is not named by the one item it reports', async () => {
    const lead = await X.open('team');
    await X.open('team-child', { parentId: lead });
    const c = conv();
    await X.hook(lead, { hook_event_name: 'UserPromptSubmit', session_id: c, prompt: 'work' });
    await X.report(lead, { items: [item('ado:24815')] });
    expect(await nameOf(lead)).toBe('team');
  });

  test('a report outside a turn never renames: the worker would type the rename into the idle agent', async () => {
    const id = await X.open('idle');
    await until(async () => ['idle', 'active'].includes((await X.row(id)).status), 'not working');
    await X.report(id, { items: [item('ado:24815')] });
    expect(await nameOf(id)).toBe('idle');
    const data = (await (await X.c.owner.get(`/api/sessions/${id}/scrollback`)).json()).data || '';
    expect(data).not.toContain('/rename');
  });

  test('a hand-off\'s successor carries the item of the session it takes over; a lead\'s does not', async () => {
    const handOff = async (name, child) => {
      const id = await X.open(name);
      if (child) await X.turn(await X.open(`${name}-child`, { parentId: id }), DONE); // idle: a child at work would hold the hand-off
      const c = conv();
      await X.hook(id, { hook_event_name: 'UserPromptSubmit', session_id: c, prompt: 'work' });
      await X.hook(id, { hook_event_name: 'Stop', session_id: c });
      await until(async () => (await X.row(id)).status === 'idle', 'idle');
      await X.report(id, { items: [item('ado:24815')], wait: { on: 'external', what: 'a review' } });
      expect(await nameOf(id)).toBe(name);
      expect((await X.c.owner.post('/api/claude-status', { data: { session_id: c, context_window: { context_window_size: 1_000_000, used_percentage: 80 } } })).status()).toBe(200);
      const h = await X.c.owner.post(`/api/sessions/${id}/handoff`, { data: { force: true } });
      expect(h.status(), await h.text()).toBe(200);
      fs.writeFileSync(path.join(X.dir, 'handoffs', `handoff-${id}.md`), '# brief\nnext\n');
      const ctx = await request.newContext({ baseURL: X.S.base });
      const v = await ctx.post(`/api/session/${id}/handoff-report`, { data: { canClose: true, why: 'all pushed' }, headers: { 'X-WT-Hook-Token': X.hookToken() } });
      expect(v.status(), await v.text()).toBe(200);
      await ctx.dispose();
      return until(async () => (await X.rows()).find((r) => r.name.startsWith(name) && / \(2\)$/.test(r.name)), 'the successor');
    };
    expect((await handOff('solo', false)).name).toBe('solo #24815 (2)');
    expect((await handOff('boss', true)).name).toBe('boss (2)');
  });
});
