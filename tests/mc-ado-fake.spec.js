// @ts-check
// #777 - the fake Azure DevOps (tests/mc-ado-fake.js) is what the gate walk and the end-to-end spec lean on, so it is checked on its
// own, through the real lib/mc-ado-io.js and the real fetcher: a fake that is more forgiving than ADO would make every case vacuous.
const { test, expect } = require('@playwright/test');
const trackerMeta = require('../lib/tracker-meta');
const { createAdoIo } = require('../lib/mc-ado-io');
const { startFakeAdo, startSink } = require('./mc-ado-fake');

const mk = (ado, opts = {}) => createAdoIo({ fetchJson: trackerMeta.httpFetchJson(), adoBase: ado.url, adoOrg: () => ado.org, adoPat: async () => ado.pat }, { writeTimeoutMs: 400, ...opts });

test.describe.serial('#777 the fake Azure DevOps behaves like the part of ADO the cards use', () => {
  /** @type {any} */ let ado;
  test.beforeEach(async () => { ado = await startFakeAdo(); ado.addItem(12, { type: 'Bug', title: 'A bug', rev: 3, fields: { 'System.Tags': 'a; b' } }); });
  test.afterEach(async () => { await ado.stop(); });

  test('a read returns only the fields asked for, the revision at the top; a wrong token is a 203 sign-in page', async () => {
    const r = await mk(ado).readItem(12, 'Amadeus8Core', ['System.Tags', 'Nope.Field']);
    expect(r).toMatchObject({ ok: true, item: { id: 12, rev: 3, type: 'Bug', title: 'A bug', project: 'Amadeus8Core' } });
    expect(Object.keys(r.item.fields).sort()).toEqual(['System.State', 'System.Tags', 'System.TeamProject', 'System.Title', 'System.WorkItemType']);
    const bad = createAdoIo({ fetchJson: trackerMeta.httpFetchJson(), adoBase: ado.url, adoOrg: () => ado.org, adoPat: async () => 'wrong' });
    expect(await bad.readItem(12, 'Amadeus8Core', [])).toEqual({ ok: false, kind: 'token' });
    expect(ado.seen.at(-1)).toMatchObject({ auth: true, authOk: false });
    expect(await mk(ado).readItem(99, 'Amadeus8Core', [])).toEqual({ ok: false, kind: 'gone' });
  });

  test('a PATCH needs the json-patch media type, honours a `test /rev`, adds fields, bumps the revision once', async () => {
    const io = mk(ado);
    const ok = await io.write({ kind: 'update', project: 'Amadeus8Core', id: 12, patch: [{ op: 'test', path: '/rev', value: 3 }, { op: 'add', path: '/fields/System.Tags', value: 'a; b; c' }, { op: 'add', path: '/fields/System.State', value: 'Committed' }, { op: 'add', path: '/fields/System.History', value: 'hi' }] });
    expect(ok).toMatchObject({ status: 200, json: { rev: 4 } });
    expect(ado.item(12)).toMatchObject({ rev: 4, fields: { 'System.Tags': 'a; b; c', 'System.State': 'Committed' } });
    expect(ado.item(12).fields['System.History']).toBeUndefined();
    expect((await io.readRevision(12, 4, 'Amadeus8Core')).item.fields['System.History']).toBe('hi');
    expect((await io.readRevision(12, 5, 'Amadeus8Core')).kind).toBe('gone');
    // A stale rev test is a 400 and changes nothing; a state the type lacks is a 400.
    const stale = await io.write({ kind: 'update', project: 'Amadeus8Core', id: 12, patch: [{ op: 'test', path: '/rev', value: 3 }, { op: 'add', path: '/fields/System.Tags', value: 'x' }] });
    expect(stale.status).toBe(400);
    expect(JSON.stringify(stale.json)).toContain('TF26071');
    expect((await io.write({ kind: 'update', project: 'Amadeus8Core', id: 12, patch: [{ op: 'add', path: '/fields/System.State', value: 'Nonsense' }] })).status).toBe(400);
    expect(ado.item(12).rev).toBe(4);
    // Without the media type: 415 (the lib always sends it, so ask the raw way).
    const raw = await trackerMeta.httpFetchJson()(`${ado.url}/acme/Amadeus8Core/_apis/wit/workitems/12?api-version=7.1`, { Authorization: `Basic ${Buffer.from(`:${ado.pat}`).toString('base64')}`, 'Content-Type': 'application/json' }, { method: 'PATCH', body: '[]' });
    expect(raw.status).toBe(415);
  });

  test('a create makes item 5000+ at revision 1 in the type\'s first state; an unknown type is a 400; AssignedTo is an identity', async () => {
    const io = mk(ado);
    const made = await io.write({ kind: 'create', project: 'Amadeus8Core', type: 'Task', patch: [{ op: 'add', path: '/fields/System.Title', value: 'New task' }, { op: 'add', path: '/fields/System.AssignedTo', value: 'Ada' }] });
    expect(made).toMatchObject({ status: 200, json: { id: 5000, rev: 1 } });
    expect(ado.item(5000).fields).toMatchObject({ 'System.Title': 'New task', 'System.State': 'New', 'System.WorkItemType': 'Task', 'System.TeamProject': 'Amadeus8Core', 'System.AssignedTo': { displayName: 'Ada', uniqueName: 'Ada' } });
    expect((await io.write({ kind: 'create', project: 'Amadeus8Core', type: 'Epic', patch: [] })).status).toBe(400);
    expect((await io.typeStates('Amadeus8Core', 'Bug'))).toMatchObject({ ok: true });
    expect((await io.typeStates('Amadeus8Core', 'Epic'))).toEqual({ ok: false, kind: 'gone' });
    expect((await io.typeStates('Amadeus8Core', 'Bug')).states).toContainEqual({ name: 'Done', category: 'Completed' });
  });

  test('scripts: a 503, a 302 whose target is never visited, a held PATCH that did or did not take effect, down and up again', async () => {
    const io = mk(ado);
    const sink = await startSink();
    try {
      const patch = [{ op: 'add', path: '/fields/System.Tags', value: 'z' }];
      ado.script('PATCH', { status: 503, body: {} });
      expect((await io.write({ kind: 'update', project: 'Amadeus8Core', id: 12, patch })).status).toBe(503);
      ado.script('PATCH', { status: 302, location: `${sink.url}/signin` });
      expect((await io.write({ kind: 'update', project: 'Amadeus8Core', id: 12, patch })).status).toBe(302);
      expect(sink.seen).toEqual([]);
      expect(ado.item(12).rev).toBe(3);
      // Down and up first: after a request the client gave up on (the held ones below) undici may reuse a socket the stopped fake
      // reset, so a later "down" reads ECONNRESET instead of ECONNREFUSED (seen 2026-12-21). A spec that needs REFUSED goes before any hold.
      await ado.down();
      expect((await io.write({ kind: 'update', project: 'Amadeus8Core', id: 12, patch })).reason).toBe('ECONNREFUSED');
      await ado.up();
      expect((await io.readItem(12, 'Amadeus8Core', [])).ok).toBe(true);
      ado.script('PATCH', { hold: true });
      const held = await io.write({ kind: 'update', project: 'Amadeus8Core', id: 12, patch });
      expect(held).toMatchObject({ status: 0, reason: 'TimeoutError' });
      expect(ado.item(12).rev).toBe(3);
      ado.script('PATCH', { apply: true, hold: true });
      expect((await io.write({ kind: 'update', project: 'Amadeus8Core', id: 12, patch })).status).toBe(0);
      expect(ado.item(12)).toMatchObject({ rev: 4, fields: { 'System.Tags': 'z' } });
      ado.script('GET', { html: true });
      expect(await io.readItem(12, 'Amadeus8Core', [])).toEqual({ ok: false, kind: 'token' });
      // Every request is recorded; the writes are the non-GETs.
      expect(ado.writes().length).toBe(4); // the one sent while the fake was down never arrived
    } finally { await sink.stop(); }
  });
});
