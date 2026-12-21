// @ts-check
// #777 - lib/mc-ado-io.js: the ONE module that talks to Azure DevOps work items for the Approve cards. It is built over the
// server's tracker client (`mcTrackerIo`: fetcher, base, org, PAT), reads project-scoped, classifies nothing (lib/mc-ado-request.js
// does) and never lets the PAT out in a result. A local http server stands in for ADO and records what it was sent.
const { test, expect } = require('@playwright/test');
const http = require('http');
const trackerMeta = require('../lib/tracker-meta');
const { createAdoIo } = require('../lib/mc-ado-io');

const PAT = 'pat-SECRET-9f3';

async function fake(handler) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, body, auth: req.headers.authorization || null, type: req.headers['content-type'] || null });
      handler(req, res, body);
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${srv.address().port}`, seen, close: () => new Promise((r) => { srv.closeAllConnections(); srv.close(r); }) };
}
const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const mk = (base, over = {}, opts = {}) => createAdoIo({
  fetchJson: trackerMeta.httpFetchJson(), adoBase: base, adoOrg: () => 'my org', adoPat: async () => PAT, ...over,
}, { writeTimeoutMs: 400, ...opts });
const ITEM = { id: 12, rev: 7, fields: { 'System.Title': 'T', 'System.State': 'New', 'System.WorkItemType': 'Bug', 'System.TeamProject': 'Amadeus8Core', 'System.Tags': 'a; b' } };

test.describe('#777 mc-ado-io: configured()', () => {
  test('says what is missing, never returns the token', async () => {
    expect(await mk('http://x', { adoOrg: () => null }).configured()).toEqual({ ok: false, what: 'organization' });
    expect(await mk('http://x', { adoPat: async () => null }).configured()).toEqual({ ok: false, what: 'token' });
    const c = await mk('http://x').configured();
    expect(c).toEqual({ ok: true, org: 'my org' });
    expect(JSON.stringify(c)).not.toContain(PAT);
  });
});

test.describe('#777 mc-ado-io: readItem', () => {
  test('reads project-scoped with the org and project encoded, the touched fields and the identity fields; top-level rev', async () => {
    const f = await fake((req, res) => json(res, 200, ITEM));
    try {
      const r = await mk(f.base).readItem(12, 'Amadeus8 Core', ['System.Tags']);
      expect(r).toEqual({ ok: true, item: { id: 12, rev: 7, type: 'Bug', title: 'T', state: 'New', project: 'Amadeus8Core', fields: ITEM.fields } });
      expect(f.seen).toHaveLength(1);
      const u = new URL(f.base + f.seen[0].url);
      expect(u.pathname).toBe('/my%20org/Amadeus8%20Core/_apis/wit/workitems/12');
      expect(u.searchParams.get('api-version')).toBe('7.1');
      expect(u.searchParams.get('fields').split(',').sort()).toEqual(['System.State', 'System.Tags', 'System.TeamProject', 'System.Title', 'System.WorkItemType']);
      expect(f.seen[0].method).toBe('GET');
      expect(f.seen[0].auth).toBe(`Basic ${Buffer.from(`:${PAT}`).toString('base64')}`);
      expect(JSON.stringify(r)).not.toContain(PAT);
    } finally { await f.close(); }
  });

  test('every answer is one of ok / down / token / gone / refused, by status', async () => {
    const table = [[404, 'gone'], [429, 'down'], [503, 'down'], [401, 'token'], [403, 'token'], [203, 'token'], [302, 'token'], [400, 'refused']];
    for (const [status, kind] of table) {
      const f = await fake((req, res) => json(res, status, { message: 'x' }));
      try {
        const r = await mk(f.base).readItem(12, 'P', []);
        expect(r.ok, `status ${status}`).toBe(false);
        expect(r.kind, `status ${status}`).toBe(kind);
      } finally { await f.close(); }
    }
  });

  test('a refusal carries ADO\'s JSON body for the caller to clean (adoMessage); nothing else of the answer', async () => {
    const f = await fake((req, res) => json(res, 400, { message: 'TF51535: no such field' }));
    try {
      expect(await mk(f.base).readItem(12, 'P', [])).toEqual({ ok: false, kind: 'refused', json: { message: 'TF51535: no such field' } });
    } finally { await f.close(); }
  });

  test('a 200 that is a sign-in page is a refused token; a 200 of the wrong item or without a revision is "down" (nothing was changed)', async () => {
    const page = await fake((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html>sign in</html>'); });
    try { expect(await mk(page.base).readItem(12, 'P', [])).toEqual({ ok: false, kind: 'token' }); } finally { await page.close(); }
    for (const body of [{ id: 99, rev: 1, fields: ITEM.fields }, { id: 12, fields: ITEM.fields }, { id: 12, rev: 1 }, [1]]) {
      const f = await fake((req, res) => json(res, 200, body));
      try { expect(await mk(f.base).readItem(12, 'P', []), JSON.stringify(body)).toEqual({ ok: false, kind: 'down' }); } finally { await f.close(); }
    }
  });

  test('a refused connection is "down"; an id that is not a positive integer never leaves the server', async () => {
    const f = await fake((req, res) => json(res, 200, ITEM));
    const base = f.base;
    try {
      for (const id of ['12', 0, -1, 1.5, '../1', null]) expect(await mk(base).readItem(/** @type {any} */ (id), 'P', [])).toMatchObject({ ok: false, kind: 'refused' });
      expect(f.seen).toHaveLength(0);
    } finally { await f.close(); }
    expect(await mk(base).readItem(12, 'P', [])).toEqual({ ok: false, kind: 'down' });
  });

  test('no org or no token: nothing is sent, the answer says "config"', async () => {
    const f = await fake((req, res) => json(res, 200, ITEM));
    try {
      expect(await mk(f.base, { adoPat: async () => null }).readItem(12, 'P', [])).toEqual({ ok: false, kind: 'config' });
      expect(await mk(f.base, { adoOrg: () => null }).readItem(12, 'P', [])).toEqual({ ok: false, kind: 'config' });
      expect(f.seen).toHaveLength(0);
    } finally { await f.close(); }
  });
});

test.describe('#777 mc-ado-io: readRevision', () => {
  test('reads one revision of the item, project-scoped', async () => {
    const f = await fake((req, res) => json(res, 200, { id: 12, rev: 8, fields: { ...ITEM.fields, 'System.State': 'Committed' } }));
    try {
      const r = await mk(f.base).readRevision(12, 8, 'P');
      expect(r.ok).toBe(true);
      expect(r.item).toMatchObject({ id: 12, rev: 8, state: 'Committed' });
      expect(new URL(f.base + f.seen[0].url).pathname).toBe('/my%20org/P/_apis/wit/workitems/12/revisions/8');
      expect(await mk(f.base).readRevision(12, 0, 'P')).toMatchObject({ ok: false, kind: 'refused' });
    } finally { await f.close(); }
  });
});

test.describe('#777 mc-ado-io: typeStates', () => {
  test('lists a type\'s states with their categories, cached for an hour; a failure is never cached', async () => {
    let n = 0;
    let status = 200;
    const f = await fake((req, res) => { n += 1; json(res, status, { value: [{ name: 'New', category: 'Proposed' }, { name: 'Done', category: 'Completed' }] }); });
    let t = 1_000_000;
    const io = mk(f.base, {}, { now: () => t });
    try {
      const a = await io.typeStates('Amadeus8Core', 'User Story');
      expect(a).toEqual({ ok: true, states: [{ name: 'New', category: 'Proposed' }, { name: 'Done', category: 'Completed' }] });
      expect(new URL(f.base + f.seen[0].url).pathname).toBe('/my%20org/Amadeus8Core/_apis/wit/workitemtypes/User%20Story/states');
      await io.typeStates('Amadeus8Core', 'User Story');
      expect(n).toBe(1);
      t += 59 * 60 * 1000;
      await io.typeStates('Amadeus8Core', 'User Story');
      expect(n).toBe(1);
      t += 2 * 60 * 1000;
      await io.typeStates('Amadeus8Core', 'User Story');
      expect(n).toBe(2);
      await io.typeStates('Amadeus8Core', 'Bug');
      expect(n).toBe(3);
      status = 404;
      t += 3 * 3600 * 1000;
      expect(await io.typeStates('Amadeus8Core', 'User Story')).toEqual({ ok: false, kind: 'gone' });
      status = 200;
      expect((await io.typeStates('Amadeus8Core', 'User Story')).ok).toBe(true);
      expect(n).toBe(5);
    } finally { await f.close(); }
  });

  test('a malformed list is "down", not an empty state list that would refuse every state', async () => {
    const f = await fake((req, res) => json(res, 200, { value: 'no' }));
    try { expect(await mk(f.base).typeStates('P', 'Bug')).toEqual({ ok: false, kind: 'down' }); } finally { await f.close(); }
  });
});

test.describe('#777 mc-ado-io: write', () => {
  test('update and comment PATCH the item; create POSTs $<type>; json-patch content type; the raw answer comes back', async () => {
    const f = await fake((req, res) => json(res, 200, { id: 12, rev: 8 }));
    try {
      const io = mk(f.base);
      const patch = [{ op: 'test', path: '/rev', value: 7 }, { op: 'add', path: '/fields/System.Title', value: 'N' }];
      expect(await io.write({ kind: 'update', project: 'Amadeus8 Core', id: 12, patch })).toEqual({ status: 200, json: { id: 12, rev: 8 } });
      await io.write({ kind: 'comment', project: 'P', id: 12, patch: [{ op: 'add', path: '/fields/System.History', value: 'c' }] });
      await io.write({ kind: 'create', project: 'P', type: 'Bug', patch: [{ op: 'add', path: '/fields/System.Title', value: 'B' }] });
      expect(f.seen.map((s) => [s.method, new URL(f.base + s.url).pathname, new URL(f.base + s.url).searchParams.get('api-version'), s.type])).toEqual([
        ['PATCH', '/my%20org/Amadeus8%20Core/_apis/wit/workitems/12', '7.1', 'application/json-patch+json'],
        ['PATCH', '/my%20org/P/_apis/wit/workitems/12', '7.1', 'application/json-patch+json'],
        ['POST', '/my%20org/P/_apis/wit/workitems/$Bug', '7.1', 'application/json-patch+json'],
      ]);
      expect(JSON.parse(f.seen[0].body)).toEqual(patch);
      expect(f.seen.every((s) => s.auth === `Basic ${Buffer.from(`:${PAT}`).toString('base64')}`)).toBe(true);
    } finally { await f.close(); }
  });

  test('a refusal comes back with its status and JSON body; a sign-in page with json null; never the headers', async () => {
    const f = await fake((req, res) => json(res, 400, { message: 'TF401320' }));
    const g = await fake((req, res) => { res.writeHead(203, { 'content-type': 'text/html' }); res.end('<html/>'); });
    try {
      const a = await mk(f.base).write({ kind: 'update', project: 'P', id: 1, patch: [] });
      expect(a).toEqual({ status: 400, json: { message: 'TF401320' } });
      const b = await mk(g.base).write({ kind: 'update', project: 'P', id: 1, patch: [] });
      expect(b).toEqual({ status: 203, json: null });
    } finally { await f.close(); await g.close(); }
  });

  test('a hold past the write timeout is status 0 / TimeoutError (the caller treats it as "may have been written")', async () => {
    const f = await fake(() => { /* never answers */ });
    try {
      const t0 = Date.now();
      const r = await mk(f.base).write({ kind: 'comment', project: 'P', id: 1, patch: [] });
      expect(r).toMatchObject({ status: 0, reason: 'TimeoutError' });
      expect(Date.now() - t0).toBeLessThan(5000);
      expect(f.seen).toHaveLength(1);
    } finally { await f.close(); }
  });

  test('a refused connection is status 0 with the system code (the caller reads it as "not sent")', async () => {
    const f = await fake((req, res) => json(res, 200, {}));
    const base = f.base;
    await f.close();
    expect(await mk(base).write({ kind: 'update', project: 'P', id: 1, patch: [] })).toMatchObject({ status: 0, reason: 'ECONNREFUSED' });
  });

  test('no token or no org: nothing is sent and the answer says it never left', async () => {
    const f = await fake((req, res) => json(res, 200, {}));
    try {
      const r = await mk(f.base, { adoPat: async () => null }).write({ kind: 'update', project: 'P', id: 1, patch: [] });
      expect(r).toEqual({ status: 0, json: null, reason: 'config', notSent: true });
      expect((await mk(f.base, { adoOrg: () => null }).write({ kind: 'update', project: 'P', id: 1, patch: [] })).notSent).toBe(true);
      expect(f.seen).toHaveLength(0);
    } finally { await f.close(); }
  });

  test('a bad kind, a create without a type, an update without an id never reach the network (a programming error throws)', async () => {
    const f = await fake((req, res) => json(res, 200, {}));
    try {
      const io = mk(f.base);
      await expect(io.write({ kind: 'delete', project: 'P', id: 1, patch: [] })).rejects.toThrow(/kind/);
      await expect(io.write({ kind: 'create', project: 'P', patch: [] })).rejects.toThrow(/type/);
      await expect(io.write({ kind: 'update', project: 'P', patch: [] })).rejects.toThrow(/id/);
      await expect(io.write({ kind: 'create', project: 'P', type: '../x', patch: [] })).rejects.toThrow(/type/);
      expect(f.seen).toHaveLength(0);
    } finally { await f.close(); }
  });
});
