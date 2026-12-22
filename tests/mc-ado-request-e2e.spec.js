// @ts-check
// #777 - an Azure DevOps change REQUEST, end to end: an agent (the Duet bridge) asks for a change to a work item, the server
// READS the item and files the supervisor's `ado-change` card, and ONLY the owner's Approve writes, once. Isolated servers that
// are their own supervisor authority (tests/mc-request-rig.js) talk to a FAKE Azure DevOps (tests/mc-ado-fake.js) that records
// every request, so each case asserts what was and was NOT sent. Never a real Azure DevOps, never a real token.
//
// What these specs do NOT prove: ADO's own atomicity (one PATCH = one revision, all ops or none) and the `test /rev` operation
// are from its documentation; the fake only implements them (docs/findings/operations.md).
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const { sleep, until } = require('./supervisor-rig');
const { bootRig } = require('./mc-request-rig');
const { startFakeAdo, startSink } = require('./mc-ado-fake');

const A = '0b0e1d2c-3a4b-4c5d-8e6f-7a8b9c0d1e2f';
const B = '1b0e1d2c-3a4b-4c5d-8e6f-7a8b9c0d1e2f';
const HEX8 = /^[0-9a-f]{8}$/;

/** The rig options that point the server at the fake Azure DevOps [ado] (org `acme`). [ado] is merged over `mc.ado`. */
const adoRig = (ado, env = {}, mcAdo = {}) => ({ config: { mc: { startCommand: 'echo', ado: { org: ado.org, ...mcAdo } } }, env: { WT_MC_ADO_URL: ado.url, WT_MC_ADO_PAT: ado.pat, ...env } });
const journal = (X, name) => { const p = path.join(X.dir, 'handoffs', name); return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : ''; };
const logLines = (X) => journal(X, 'supervisor-log.jsonl').split('\n').filter(Boolean).map((l) => JSON.parse(l));
/** The audit lines (D19) of card [id]: the `ado-*` events only (the supervisor's generic card/card-retired lines are not audit lines). */
const adoLines = (X, id) => logLines(X).filter((l) => l.cardId === id && /^ado-/.test(l.event));
/** The cases journal's lines of card [id] in write order: the write-ahead `applying` precedes the `decided` of an Approve (D13). */
const caseLines = (X, id) => journal(X, 'supervisor-cases.jsonl').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.cardId === id);
const AUDIT_KEYS = ['at', 'cardId', 'event', 'fields', 'op', 'project', 'rev', 'workItem'];
const pendingCards = async (X) => (await X.cards()).filter((k) => k.cls === 'ado-change' && !k.decision);

/** The helpers of one rig [X] over the fake [ado]. Every answer body is kept in `heard` for the PAT sweep. */
function kit(X, ado) {
  /** @type {string[]} */ const heard = [];
  const take = async (r) => { const text = await r.text(); heard.push(text); let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ } return { status: r.status(), text, json }; };
  const file = async (body, who = 'asker') => take(await X.c[who].post('/api/mc/ado-request', { data: who === 'asker' ? { from: X.from, ...body } : body }));
  const filed = async (body, who) => { const r = await file(body, who); expect(r.status, r.text).toBe(202); expect(r.json.status).toBe('pending'); expect(r.json.id).toMatch(HEX8); return r.json; };
  const status = async (id, who = 'asker') => take(await X.c[who].get(`/api/mc/ado-request/${id}`));
  const approve = async (id) => take(await X.decide('owner', id, { decision: 'approve' }));
  const dismiss = async (id) => take(await X.decide('owner', id, { decision: 'dismiss' }));
  /** Leave no pending card behind (the allowance is five): dismiss it, whatever state it is in. */
  const settle = async (...ids) => { for (const id of ids) await dismiss(id); };
  /** The PAT never leaves (case 22): not in an answer, a journal, a card; every request the fake got was authenticated. */
  const sweep = async () => {
    const b64 = Buffer.from(`:${ado.pat}`).toString('base64');
    for (const t of heard) { expect(t).not.toContain(ado.pat); expect(t).not.toContain(b64); }
    for (const name of ['supervisor-log.jsonl', 'supervisor-cases.jsonl']) { const j = journal(X, name); expect(j, name).not.toContain(ado.pat); expect(j, name).not.toContain(b64); }
    const cards = JSON.stringify(await X.cards());
    expect(cards).not.toContain(ado.pat);
    expect(cards).not.toContain(b64);
    expect(ado.seen.every((r) => r.authOk)).toBe(true);
    expect(X.S.log()).not.toContain(ado.pat);
  };
  return { heard, file, filed, status, approve, dismiss, settle, sweep };
}

/** An isolated authority with the fake Azure DevOps and its asking session. */
async function boot(label, port, { env = {}, mcAdo = {}, items = [], config = {} } = {}) {
  const ado = await startFakeAdo();
  for (const [id, o] of items) ado.addItem(id, o);
  const o = adoRig(ado, env, mcAdo);
  const X = await bootRig(label, port, { config: { ...o.config, ...config, mc: { ...o.config.mc, ...(config.mc || {}) } }, env: o.env });
  X.ado = ado;
  X.from = await X.open(`${label}-asker`, { agent: false });
  await X.inScan(X.from);
  return { X, ado, K: kit(X, ado) };
}
const bugs = (from, to, extra = {}) => { const out = []; for (let i = from; i <= to; i += 1) out.push([i, { type: 'Bug', title: `Bug ${i}`, rev: 2, ...extra }]); return out; };

test.describe.serial('#777 filing: what is read, what is refused, what is never filed', () => {
  test.setTimeout(240000);
  /** @type {any} */ let X; /** @type {any} */ let ado; /** @type {any} */ let K;
  test.beforeAll(async () => {
    ({ X, ado, K } = await boot('e777f', 19000, {
      mcAdo: { states: ['In Progress', 'Committed', 'Ready for test', 'Closed', 'Imaginary'], createTypes: ['Task', 'Bug', 'Feature'] },
      items: [...bugs(12, 14), [31, { type: 'Bug', title: 'Elsewhere', project: 'Elsewhere', rev: 2 }]],
    }));
  });
  test.afterAll(async () => { if (X) await X.stop(); if (ado) await ado.stop(); });

  test('case 7: the project defaults to Amadeus8Core; another is refused and listed; an id of another project is refused, no card', async () => {
    const ok = await K.filed({ op: 'comment', id: 12, comment: 'hello' });
    expect(ok).toMatchObject({ op: 'comment', project: 'Amadeus8Core', workItem: 12 });
    await K.settle(ok.id);
    const other = await K.file({ op: 'comment', id: 12, comment: 'x', project: 'Other' });
    expect(other.status).toBe(400);
    expect(other.json.error).toContain('Amadeus8Core');
    const before = (await pendingCards(X)).length;
    // Item 31 belongs to project `Elsewhere`; the allowed project's URL reaches it, and the allow-list must not be bypassed.
    const foreign = await K.file({ op: 'comment', id: 31, comment: 'x' });
    expect(foreign.status).toBe(400);
    expect(foreign.json.error).toMatch(/not in project Amadeus8Core.*nothing was filed/);
    expect((await pendingCards(X)).length).toBe(before);
    expect(ado.writes()).toEqual([]);
  });

  test('case 8: Done and Removed, a config-allowed Completed state and a state the type lacks are refused; Committed files', async () => {
    for (const [state, re] of [['Done', /state/i], ['Removed', /state/i], ['Closed', /closes an item/], ['Imaginary', /has no state "Imaginary"/]]) {
      const r = await K.file({ op: 'update', id: 12, state });
      expect(r.status, state).toBe(400);
      expect(r.json.error, state).toMatch(re);
    }
    const ok = await K.filed({ op: 'update', id: 12, state: 'committed' });
    // The type's own spelling is what the card holds, whatever the asker typed.
    expect((await X.cardOf(ok.id)).text).toContain('after: "Committed"');
    await K.settle(ok.id);
    expect(ado.writes()).toEqual([]);
  });

  test('case 9: create types - Epic is refused, Bug files, a type the project lacks is 404; nothing is written', async () => {
    const epic = await K.file({ op: 'create', type: 'Epic', title: 'x' });
    expect(epic.status).toBe(400);
    const feature = await K.file({ op: 'create', type: 'Feature', title: 'x' });
    expect(feature.status).toBe(404);
    expect(feature.json.error).toMatch(/no work item type "Feature".*nothing was filed/);
    const bug = await K.filed({ op: 'create', type: 'Bug', title: 'A new one', fields: { description: 'plain <b>text</b>' } });
    expect(bug).toMatchObject({ op: 'create', workItem: null });
    const text = (await X.cardOf(bug.id)).text;
    expect(text).toContain('a new Bug');
    expect(text).toContain('Description:');
    await K.settle(bug.id);
    expect(ado.writes()).toEqual([]);
  });

  test('case 11: the card names org, project, item, type, title and revision; now and after sit on separate lines; asker text is prefixed', async () => {
    const f = await K.filed({ op: 'update', id: 13, fields: { title: 'New "title"' }, comment: 'line one\nline two' });
    const card = await X.cardOf(f.id);
    expect(card).toMatchObject({ cls: 'ado-change', sessionId: null, title: 'Change Azure DevOps' });
    // #829: the pop-up and the card head it with who asks.
    expect(card.request.title).toBe('"e777f-asker" asks to change Azure DevOps');
    expect(card).not.toHaveProperty('askedBy');
    expect(card.text.split('\n')).toEqual(expect.arrayContaining([
      'Azure DevOps acme / Amadeus8Core, work item 13 Bug "Bug 13" (revision 2)', 'Title:', '  now:   "Bug 13"', '  after: "New \\"title\\""', '  > line one', '  > line two']));
    expect(card.does).toContain('once, if it has not changed since filed');
    expect(card.why).toContain('Nothing changes in Azure DevOps unless you approve.');
    await K.settle(f.id);
  });

  test('case 18: a duplicate is 409 with the first id, before the allowance; the sixth distinct request is 429; decided, a new filing is 202', async () => {
    const first = await K.filed({ op: 'comment', id: 12, comment: 'dup me' });
    // Another credential, the same change.
    const dup = await K.file({ op: 'comment', id: 12, comment: 'dup me' }, 'bridge');
    expect(dup.status).toBe(409);
    expect(dup.json.id).toBe(first.id);
    const ids = [first.id];
    for (let i = 2; i <= 5; i += 1) ids.push((await K.filed({ op: 'comment', id: 12, comment: `c${i}` })).id);
    expect((await pendingCards(X)).length).toBe(5);
    const six = await K.file({ op: 'comment', id: 12, comment: 'c6' });
    expect(six.status).toBe(429);
    // The allowance is full, and the duplicate still reads as a duplicate (a retry after a lost answer).
    const again = await K.file({ op: 'comment', id: 12, comment: 'dup me' });
    expect(again.status).toBe(409);
    expect(again.json.id).toBe(first.id);
    await K.settle(...ids);
    const after = await K.file({ op: 'comment', id: 12, comment: 'dup me' });
    expect(after.status, after.text).toBe(202);
    await K.settle(after.json.id);
    // A create with the same title while it waits.
    const c1 = await K.filed({ op: 'create', type: 'Bug', title: 'Same title' });
    const c2 = await K.file({ op: 'create', type: 'Bug', title: 'Same title' });
    expect(c2.status).toBe(409);
    expect(c2.json.id).toBe(c1.id);
    await K.settle(c1.id);
    expect(ado.writes()).toEqual([]);
  });

  test('case 24: the status route - an unknown id and a message card are 404; the answer keys are exactly the D16 set', async () => {
    expect((await K.status('abcd1234')).status).toBe(404);
    const target = await X.finished('e777-target');
    const m = await X.c.bridge.post('/api/mc/message-request', { data: { session: target, text: 'a message card' } });
    expect(m.status(), await m.text()).toBe(202);
    const msgId = (await m.json()).id;
    expect((await K.status(msgId)).status).toBe(404);
    const f = await K.filed({ op: 'update', id: 14, fields: { title: 'Secret after value' } });
    const s = await K.status(f.id, 'bridge');
    expect(s.status).toBe(200);
    expect(Object.keys(s.json).sort()).toEqual(['expiresAt', 'id', 'op', 'project', 'status', 'workItem']);
    expect(s.text).not.toContain('Secret after value');
    expect(s.text).not.toContain('Bug 14');
    await K.settle(f.id);
    const d = await K.status(f.id);
    expect(Object.keys(d.json).sort()).toEqual(['id', 'op', 'project', 'status', 'workItem']);
    expect(d.json.status).toBe('dismissed');
    expect((await X.decide('owner', msgId, { decision: 'dismiss' })).status()).toBe(200);
  });

  test('case 21: send and tell on an Azure DevOps card are 400, nothing typed anywhere, no ADO call', async () => {
    const f = await K.filed({ op: 'comment', id: 12, comment: 'send me' });
    for (const decision of ['send', 'tell']) {
      const r = await X.decide('owner', f.id, { decision, text: 'typed words' });
      expect(r.status(), decision).toBe(400);
      expect((await r.json()).error, decision).toMatch(/Azure DevOps request/);
    }
    expect(ado.writes()).toEqual([]);
    expect((await K.status(f.id)).json.status).toBe('pending');
    await K.settle(f.id);
  });

  test('case 22: the token never left the fake (answers, journals, cards)', async () => {
    await K.sweep();
  });
});

test.describe.serial('#777 Approve: the one write, per op, and what a moved item does', () => {
  test.setTimeout(240000);
  /** @type {any} */ let X; /** @type {any} */ let ado; /** @type {any} */ let K;
  test.beforeAll(async () => { ({ X, ado, K } = await boot('e777a', 19050, { items: bugs(12, 30) })); });
  test.afterAll(async () => { if (X) await X.stop(); if (ado) await ado.stop(); });

  test('cases 13, 6, 23: update - ONE rev-tested PATCH, text escaped to HTML, the status says applied with its revision, one audit line', async () => {
    const f = await K.filed({ op: 'update', id: 12, state: 'Committed', fields: { tags: ['x', 'y'], title: 'Fixed title' }, comment: 'audit-needle <b>x</b>\nsecond & line' });
    expect(ado.writes(), 'nothing is written before Approve').toEqual([]);
    expect((await X.cardOf(f.id)).text).toContain('  > audit-needle <b>x</b>');
    const a = await K.approve(f.id);
    expect(a.status, a.text).toBe(200);
    expect(a.json).toEqual({ applied: true, workItem: 12, rev: 3 });
    const w = ado.writes();
    expect(w.length).toBe(1);
    expect(w[0]).toMatchObject({ method: 'PATCH', path: '/acme/Amadeus8Core/_apis/wit/workitems/12' });
    expect(w[0].contentType).toMatch(/^application\/json-patch\+json/);
    expect(w[0].body[0]).toEqual({ op: 'test', path: '/rev', value: 2 });
    expect(w[0].body.slice(1).map((o) => o.path)).toEqual(['/fields/System.Tags', '/fields/System.Title', '/fields/System.State', '/fields/System.History']);
    expect(w[0].body[w[0].body.length - 1].value).toBe('audit-needle &lt;b&gt;x&lt;/b&gt;<br>second &amp; line');
    expect(ado.item(12).fields).toMatchObject({ 'System.Title': 'Fixed title', 'System.State': 'Committed', 'System.Tags': 'x; y' });
    expect((await K.status(f.id)).json).toMatchObject({ status: 'applied', rev: 3, workItem: 12 });
    // Case 23: exactly one audit line, ids and names only, never a value.
    const lines = adoLines(X, f.id);
    expect(lines.length).toBe(1);
    expect(lines[0]).toMatchObject({ event: 'ado-applied', op: 'update', project: 'Amadeus8Core', workItem: 12, rev: 3 });
    expect(Object.keys(lines[0]).sort()).toEqual(AUDIT_KEYS);
    expect(lines[0].fields.sort()).toEqual(['comment', 'state', 'tags', 'title']);
    for (const value of ['audit-needle', 'Fixed title', 'Committed', 'second & line']) expect(JSON.stringify(lines[0])).not.toContain(value);
    // A decided card is never acted on again.
    const twice = await K.approve(f.id);
    expect(twice.status).toBe(409);
    expect(ado.writes().length).toBe(1);
  });

  test('case 13: a comment alone is ONE PATCH with no rev test; a create is ONE POST to the type, status applied with `created`', async () => {
    ado.reset();
    const c = await K.filed({ op: 'comment', id: 13, comment: 'only a note' });
    expect((await K.approve(c.id)).json).toEqual({ applied: true, workItem: 13, rev: 3 });
    expect(ado.writes().length).toBe(1);
    expect(ado.writes()[0].body).toEqual([{ op: 'add', path: '/fields/System.History', value: 'only a note' }]);
    ado.reset();
    const f = await K.filed({ op: 'create', type: 'Bug', title: 'Made by the bridge', fields: { description: 'first\nsecond' } });
    expect(f.workItem).toBeNull();
    const a = await K.approve(f.id);
    expect(a.status, a.text).toBe(200);
    expect(a.json.applied).toBe(true);
    const made = a.json.created;
    expect(made).toBeGreaterThanOrEqual(5000);
    const w = ado.writes();
    expect(w.length).toBe(1);
    expect(w[0]).toMatchObject({ method: 'POST', path: '/acme/Amadeus8Core/_apis/wit/workitems/$Bug' });
    expect(w[0].body.some((o) => o.op === 'test')).toBe(false);
    expect(ado.item(made).fields).toMatchObject({ 'System.Title': 'Made by the bridge', 'System.Description': 'first<br>second' });
    expect((await K.status(f.id)).json).toMatchObject({ status: 'applied', created: made, workItem: made });
  });

  test('case 14: the item moved after filing - 409 `changed`, NO write, a fresh card shows what it holds now and applies; already holding it - no new card', async () => {
    ado.reset();
    const f = await K.filed({ op: 'update', id: 14, fields: { title: 'Brand new' } });
    ado.change(14, { fields: { 'System.Title': 'Someone renamed "it"' } });
    const a = await K.approve(f.id);
    expect(a.status, a.text).toBe(409);
    expect(a.json).toMatchObject({ applied: false, refused: 'changed', retired: true });
    expect(a.json.next).toMatch(HEX8);
    expect(ado.writes(), 'nothing was written over the new revision').toEqual([]);
    expect((await K.status(f.id)).json).toMatchObject({ status: 'changed', reason: 'changed since filed', next: a.json.next });
    const next = await X.cardOf(a.json.next);
    expect(next.text).toContain('Someone renamed');
    expect(next.text).toContain('(revision 3)');
    // #829: shown again, it is still the same asker's.
    expect(next.request.title).toMatch(/^".*-asker" asks to change Azure DevOps$/);
    expect((await K.status(a.json.next)).json.status).toBe('pending');
    const ok = await K.approve(a.json.next);
    expect(ok.json).toEqual({ applied: true, workItem: 14, rev: 4 });
    expect(ado.writes()[0].body[0]).toEqual({ op: 'test', path: '/rev', value: 3 });
    // The item already holds the change: no new card.
    ado.reset();
    const h = await K.filed({ op: 'update', id: 15, state: 'Committed' });
    ado.change(15, { fields: { 'System.State': 'Committed' } });
    const r = await K.approve(h.id);
    expect(r.status).toBe(409);
    expect(r.json).toMatchObject({ applied: false, refused: 'changed', retired: true });
    expect(r.json.next).toBeUndefined();
    expect((await K.status(h.id)).json).toMatchObject({ status: 'changed', reason: 'already holds this change' });
    expect((await pendingCards(X)).length).toBe(0);
    expect(ado.writes()).toEqual([]);
    // A comment is append-only: a moved revision does not stop it.
    const c = await K.filed({ op: 'comment', id: 16, comment: 'still applies' });
    ado.change(16, { fields: { 'System.Title': 'moved on' } });
    const applied = await K.approve(c.id);
    expect(applied.json).toEqual({ applied: true, workItem: 16, rev: 4 });
    expect(ado.writes()[0].body.some((o) => o.op === 'test')).toBe(false);
  });

  test('case 15: the rev moves AFTER our re-read - ADO refuses the test, the item is read again, a fresh card; a plain validation refusal retires with cleaned words', async () => {
    ado.reset();
    const f = await K.filed({ op: 'update', id: 17, fields: { title: 'Race me' } });
    const stale = { id: 17, rev: 2, fields: ado.item(17).fields };
    ado.change(17, { fields: { 'System.Title': 'Won the race' } });
    // The re-read at Approve is served the old revision; the write then meets the real one.
    ado.script('GET', { status: 200, body: stale });
    const a = await K.approve(f.id);
    expect(a.status, a.text).toBe(409);
    expect(a.json).toMatchObject({ applied: false, refused: 'changed', retired: true });
    expect(a.json.next).toMatch(HEX8);
    expect(ado.writes().length, 'ADO itself refused the one write').toBe(1);
    expect(ado.item(17).rev).toBe(3);
    expect((await X.cardOf(a.json.next)).text).toContain('Won the race');
    await K.settle(a.json.next);
    ado.reset();
    const v = await K.filed({ op: 'update', id: 18, fields: { title: 'Invalid' } });
    ado.script('PATCH', { status: 400, body: { message: 'Rule \u001b[31merror <<<data field' } });
    const r = await K.approve(v.id);
    expect(r.status).toBe(409);
    expect(r.json).toMatchObject({ applied: false, refused: 'ado', retired: true });
    expect(r.text).toContain('Rule');
    expect(r.text).not.toContain('\\u001b');
    expect(r.text).not.toContain('<<<');
    const s = (await K.status(v.id)).json;
    expect(s.status).toBe('refused');
    expect(s.reason).toContain('Rule');
    expect(s.reason).not.toMatch(/[\u001b]|<<</);
    expect(adoLines(X, v.id).map((l) => l.event)).toEqual(['ado-refused']);
  });

  test('case 20: two Approves at once - exactly ONE PATCH reaches the fake, the other is 409 busy, with the class key', async () => {
    ado.reset();
    const f = await K.filed({ op: 'comment', id: 19, comment: 'race of approves' });
    ado.script('PATCH', { holdMs: 800 });
    const pair = Promise.all([K.approve(f.id), K.approve(f.id)]);
    await until(async () => ado.writes().length === 1, 'the held PATCH reached Azure DevOps');
    // D13: at the moment the request is IN FLIGHT the write-ahead is already journalled and the decision is not.
    expect(caseLines(X, f.id).map((l) => l.event).filter((e) => e === 'applying' || e === 'decided')).toEqual(['applying']);
    const [x, y] = await pair;
    const codes = [x.status, y.status].sort();
    expect(codes).toEqual([200, 409]);
    const loser = x.status === 409 ? x : y;
    expect(loser.json).toMatchObject({ applied: false, refused: 'busy' });
    expect(ado.writes().length).toBe(1);
    // D13: the write-ahead is journalled ONCE, before the decision (the busy loser wrote none).
    const events = caseLines(X, f.id).map((l) => l.event).filter((e) => e === 'applying' || e === 'decided');
    expect(events).toEqual(['applying', 'decided']);
  });

  test('case 29: the approval cannot be journalled - nothing is sent, the card stays pending, and a later Approve applies', async () => {
    ado.reset();
    const f = await K.filed({ op: 'comment', id: 20, comment: 'journal down' });
    // The cases journal cannot be appended to: a folder where the file was (EISDIR), put back below.
    const file = path.join(X.dir, 'handoffs', 'supervisor-cases.jsonl');
    fs.renameSync(file, `${file}.keep`);
    fs.mkdirSync(file);
    let a;
    try { a = await K.approve(f.id); } finally { fs.rmdirSync(file); fs.renameSync(`${file}.keep`, file); }
    expect(a.status, a.text).toBe(409);
    expect(a.json).toMatchObject({ applied: false, refused: 'journal' });
    expect(ado.writes(), 'no request without a write-ahead').toEqual([]);
    expect((await K.status(f.id)).json.status).toBe('pending');
    const b = await K.approve(f.id);
    expect(b.json).toMatchObject({ applied: true, workItem: 20 });
    expect(ado.writes().length).toBe(1);
    expect(caseLines(X, f.id).map((l) => l.event).filter((e) => e === 'applying' || e === 'decided')).toEqual(['applying', 'decided']);
  });

  test('case 22: the token never left the fake', async () => { await K.sweep(); });
});

test.describe.serial('#777 Approve outcomes: what Azure DevOps answered decides, never a guess', () => {
  test.setTimeout(300000);
  /** @type {any} */ let X; /** @type {any} */ let ado; /** @type {any} */ let K; /** @type {any} */ let sink;
  test.beforeAll(async () => {
    sink = await startSink();
    ({ X, ado, K } = await boot('e777o', 19100, { env: { WT_MC_ADO_WRITE_TIMEOUT_MS: '400' }, items: bugs(40, 70) }));
  });
  test.afterAll(async () => { if (X) await X.stop(); if (ado) await ado.stop(); if (sink) await sink.stop(); });

  // The fake stopped BEFORE any held request: a later stop reads ECONNRESET, not ECONNREFUSED (tests/mc-ado-fake.spec.js).
  test('case 10, 16: ADO down at filing is 503 and files nothing; down at Approve changes nothing and a later Approve applies', async () => {
    const f = await K.filed({ op: 'comment', id: 40, comment: 'down at approve' });
    await ado.down();
    const none = await K.file({ op: 'comment', id: 41, comment: 'never filed' });
    expect(none.status).toBe(503);
    expect(none.json.error).toMatch(/could not read the item; nothing was filed/);
    expect((await pendingCards(X)).length).toBe(1);
    const a = await K.approve(f.id);
    expect(a.status).toBe(409);
    expect(a.json).toMatchObject({ applied: false, refused: 'down' });
    expect(a.json.reason).toContain('nothing was changed');
    expect((await K.status(f.id)).json.status).toBe('pending');
    await ado.up();
    ado.reset();
    const b = await K.approve(f.id);
    expect(b.json).toEqual({ applied: true, workItem: 40, rev: 3 });
    expect(ado.writes().length).toBe(1);
  });

  for (const code of [503, 429]) {
    test(`case 16: a ${code} to the write leaves the card pending, nothing was changed, a later Approve applies`, async () => {
      ado.reset();
      const f = await K.filed({ op: 'comment', id: code === 503 ? 42 : 48, comment: `answered ${code}` });
      ado.script('PATCH', { status: code, body: {} });
      const a = await K.approve(f.id);
      expect(a.status).toBe(409);
      expect(a.json).toMatchObject({ applied: false, refused: 'down' });
      expect(a.json.reason).toContain('nothing was changed');
      expect((await K.status(f.id)).json.status).toBe('pending');
      expect(ado.item(code === 503 ? 42 : 48).rev, 'the fake changed nothing').toBe(2);
      const b = await K.approve(f.id);
      expect(b.json.applied).toBe(true);
      expect(ado.writes().length).toBe(2);
    });
  }

  for (const [name, answer] of [['401', { status: 401, body: {} }], ['203 with a sign-in page', { html: true }], ['302 to another host', { status: 302, location: '' }]]) {
    test(`case 16: ${name} - pending, "token was refused", and a redirect target gets NO request`, async () => {
      ado.reset();
      const f = await K.filed({ op: 'comment', id: 43, comment: `token ${name}` });
      ado.script('PATCH', answer.location === '' ? { ...answer, location: `${sink.url}/steal` } : answer);
      const a = await K.approve(f.id);
      expect(a.status).toBe(409);
      expect(a.json).toMatchObject({ applied: false, refused: 'token' });
      expect(a.json.reason).toMatch(/token was refused, so nothing was changed/);
      expect((await K.status(f.id)).json.status).toBe('pending');
      expect(sink.seen, 'the redirect target saw nothing').toEqual([]);
      await K.settle(f.id);
    });
  }

  test('case 16: a 404 to the write retires the card `work item gone`', async () => {
    ado.reset();
    const f = await K.filed({ op: 'comment', id: 44, comment: 'gone' });
    ado.script('PATCH', { status: 404, body: { message: 'TF401232: gone' } });
    const a = await K.approve(f.id);
    expect(a.status).toBe(409);
    expect(a.json).toMatchObject({ applied: false, refused: 'gone', retired: true });
    expect((await K.status(f.id)).json).toMatchObject({ status: 'refused', reason: 'work item gone' });
    expect(adoLines(X, f.id).map((l) => l.event)).toEqual(['ado-refused']);
  });

  // From here on the fake holds requests: nothing below may rely on `down()`.
  test('case 16: an update that timed out with the item unchanged is pending; with revision rev+1 holding our values it is applied', async () => {
    ado.reset();
    const f = await K.filed({ op: 'update', id: 45, fields: { title: 'Held, not applied' } });
    ado.script('PATCH', { hold: true });
    const a = await K.approve(f.id);
    expect(a.status).toBe(409);
    expect(a.json).toMatchObject({ applied: false, refused: 'down' });
    expect(a.json.reason).toContain('had not changed when read back');
    expect(a.json.reason).toContain('may still land late');
    expect((await K.status(f.id)).json.status).toBe('pending');
    const b = await K.approve(f.id);
    expect(b.json).toEqual({ applied: true, workItem: 45, rev: 3 });
    ado.reset();
    const g = await K.filed({ op: 'update', id: 46, state: 'Committed', fields: { title: 'Applied, never answered' }, comment: 'held note' });
    ado.script('PATCH', { apply: true, hold: true });
    const c = await K.approve(g.id);
    expect(c.status, c.text).toBe(200);
    expect(c.json).toEqual({ applied: true, workItem: 46, rev: 3 });
    expect((await K.status(g.id)).json).toMatchObject({ status: 'applied', rev: 3 });
    expect(ado.writes().length, 'the write itself was sent once').toBe(1);
  });

  test('case 16: an update that timed out, read back unchanged, and LANDED late - a second Approve re-checks first: "already holds", ONE write', async () => {
    ado.reset();
    const f = await K.filed({ op: 'update', id: 60, fields: { title: 'Lands late' } });
    ado.script('PATCH', { applyAfterMs: 1500, hold: true });
    const a = await K.approve(f.id);
    expect(a.status).toBe(409);
    expect(a.json).toMatchObject({ applied: false, refused: 'down' });
    expect(a.json.reason).toContain('may still land late');
    expect((await K.status(f.id)).json.status).toBe('pending');
    await until(async () => (ado.item(60).rev === 3), 'the late write landed');
    const b = await K.approve(f.id);
    expect(b.status, b.text).toBe(409);
    expect(b.json).toMatchObject({ applied: false, refused: 'changed', retired: true });
    expect(ado.writes().length, 'the second Approve sent nothing: the revision moved, the title is held').toBe(1);
    expect((await K.status(f.id)).json).toMatchObject({ status: 'changed' });
  });

  for (const op of ['create', 'comment']) {
    test(`case 16: a ${op} that timed out is decided uncertain - never repeated, never "nothing was changed"`, async () => {
      ado.reset();
      const f = await K.filed(op === 'create' ? { op, type: 'Bug', title: 'Held create' } : { op, id: 47, comment: 'held comment' });
      ado.script(op === 'create' ? 'POST' : 'PATCH', { hold: true });
      const a = await K.approve(f.id);
      expect(a.status).toBe(409);
      expect(a.json).toMatchObject({ applied: false, uncertain: true, refused: 'uncertain' });
      expect(a.json.reason).toMatch(/may have been written: look at the item/);
      expect((await K.status(f.id)).json.status).toBe('uncertain');
      const again = await K.approve(f.id);
      expect(again.status).toBe(409);
      expect(again.text).toMatch(/already/i);
      expect(ado.writes().length, 'no second request').toBe(1);
      expect(adoLines(X, f.id).map((l) => l.event)).toEqual(['ado-uncertain']);
      expect(Object.keys(adoLines(X, f.id)[0]).sort()).toEqual(AUDIT_KEYS);
      // A create that may have been written is not filed a second time within a day.
      if (op === 'create') {
        const dup = await K.file({ op, type: 'Bug', title: 'Held create' });
        expect(dup.status).toBe(409);
        expect(dup.text).toMatch(/may have created it/);
      }
    });
  }

  test('case 22: the token never left the fake, and the redirect target never saw a request', async () => {
    await K.sweep();
    expect(sink.seen).toEqual([]);
  });
});

test.describe.serial('#777 settings of now: off, no organization, and a change the settings stopped allowing', () => {
  test.setTimeout(180000);
  /** @type {any} */ let X; /** @type {any} */ let ado; /** @type {any} */ let K;
  test.beforeAll(async () => { ({ X, ado, K } = await boot('e777c', 19150, { items: bugs(12, 20) })); });
  test.afterAll(async () => { if (X) await X.stop(); if (ado) await ado.stop(); });
  const flip = async (mc) => {
    const f = path.join(X.dir, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(f, 'utf8'));
    cfg.mc = { ...cfg.mc, ado: { ...cfg.mc.ado, ...mc } };
    for (const k of Object.keys(cfg.mc.ado)) if (cfg.mc.ado[k] === undefined) delete cfg.mc.ado[k];
    fs.writeFileSync(f, JSON.stringify(cfg));
    await sleep(5600); // liveConfig's TTL is 5 s
  };

  test('case 7: `projects: []` is 409 "off"; no organization is 409 at filing and nothing was read', async () => {
    await flip({ projects: [] });
    const off = await K.file({ op: 'comment', id: 12, comment: 'x' });
    expect(off.status).toBe(409);
    expect(off.json.error).toMatch(/Azure DevOps requests are off on this server/);
    await flip({ projects: undefined, org: undefined });
    ado.reset();
    const none = await K.file({ op: 'comment', id: 12, comment: 'x' });
    expect(none.status).toBe(409);
    expect(none.json.error).toMatch(/holds no Azure DevOps organization; nothing was filed/);
    expect(ado.seen, 'nothing was asked of Azure DevOps').toEqual([]);
    expect((await pendingCards(X)).length).toBe(0);
    await flip({ org: 'acme' });
  });

  test('a card whose project the settings no longer allow is retired at Approve, nothing written', async () => {
    const f = await K.filed({ op: 'comment', id: 12, comment: 'will not apply' });
    await flip({ projects: ['Other'] });
    ado.reset();
    const a = await K.approve(f.id);
    expect(a.status).toBe(409);
    expect(a.json).toMatchObject({ applied: false, refused: 'invalid', retired: true });
    expect(ado.writes()).toEqual([]);
    expect((await K.status(f.id)).json).toMatchObject({ status: 'withdrawn', reason: 'no longer valid' });
    await flip({ projects: undefined });
    await K.sweep();
  });
});

test.describe.serial('#777 no token on this server', () => {
  test.setTimeout(90000);
  /** @type {any} */ let X; /** @type {any} */ let ado;
  test.beforeAll(async () => {
    ado = await startFakeAdo();
    ado.addItem(12, { type: 'Bug', title: 'A bug', rev: 2 });
    const o = adoRig(ado);
    delete o.env.WT_MC_ADO_PAT;
    X = await bootRig('e777n', 19200, o);
    X.from = await X.open('e777n-asker', { agent: false });
    await X.inScan(X.from);
  });
  test.afterAll(async () => { if (X) await X.stop(); if (ado) await ado.stop(); });

  test('case 10: no token is 409 at filing, no card, and the fake got nothing', async () => {
    const r = await X.c.asker.post('/api/mc/ado-request', { data: { op: 'comment', id: 12, comment: 'x', from: X.from } });
    expect(r.status()).toBe(409);
    expect((await r.json()).error).toMatch(/holds no Azure DevOps token; nothing was filed/);
    expect((await pendingCards(X)).length).toBe(0);
    expect(ado.seen).toEqual([]);
  });
});

test.describe.serial('#777 a restart between the write-ahead and the answer', () => {
  test.setTimeout(120000);
  /** @type {any} */ let X; /** @type {any} */ let ado; /** @type {any} */ let K;
  test.beforeAll(async () => { ({ X, ado, K } = await boot('e777r', 19300, { items: bugs(80, 90) })); });
  test.afterAll(async () => { if (X) await X.stop(); if (ado) await ado.stop(); });

  test('case 17: a card with `applying` and no decision reads `uncertain` after the restart; a second Approve sends nothing', async () => {
    ado.reset();
    const f = await K.filed({ op: 'comment', id: 80, comment: 'the server died in the call' });
    const file = path.join(X.dir, 'handoffs', 'supervisor-cases.jsonl');
    // The server dies after the write-ahead and before any answer: exactly the two lines a crash would leave.
    await X.restart(async () => { fs.appendFileSync(file, `${JSON.stringify({ at: Date.now(), event: 'applying', cardId: f.id })}\n`); });
    expect((await K.status(f.id)).json).toMatchObject({ status: 'uncertain' });
    expect((await pendingCards(X)).map((k) => k.id)).not.toContain(f.id);
    const again = await K.approve(f.id);
    expect(again.status).toBe(409);
    expect(again.text).toMatch(/already/i);
    expect(ado.writes(), 'nothing was sent by the restarted server').toEqual([]);
  });
});

test.describe.serial('#777 the supervisor switched off here', () => {
  test.setTimeout(60000);
  /** @type {any} */ let X;
  test.beforeAll(async () => { X = await bootRig('e777off', 19250, { config: { supervisor: { enabled: false } } }); });
  test.afterAll(async () => { if (X) await X.stop(); });

  test('case 26: an Azure DevOps request answers exactly what start-request answers', async () => {
    const same = async (a, b) => { const x = await a; const y = await b; expect(x.status()).toBe(y.status()); expect(await x.json()).toEqual(await y.json()); return x.status(); };
    expect(await same(X.c.asker.post('/api/mc/ado-request', { data: { op: 'comment', id: 12, comment: 'x', from: B } }), X.c.asker.post('/api/mc/start-request', { data: { project: 'widgets', server: 'alpha', task: 'x', from: B } }))).toBe(409);
    expect(await same(X.c.asker.get('/api/mc/ado-request/aaaaaaaa'), X.c.asker.get('/api/mc/start-request/aaaaaaaa'))).toBe(409);
    expect((await (await X.c.asker.post('/api/mc/ado-request', { data: { op: 'comment', id: 12, comment: 'x', from: A } })).json()).error).toContain('the supervisor is switched off here');
  });
});
