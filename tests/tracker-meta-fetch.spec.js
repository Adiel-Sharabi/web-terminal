// @ts-check
// #777 - the tracker client's fetcher (lib/tracker-meta.js `httpFetchJson`) serves Azure DevOps WRITES too, so it must tell a
// refusal from a sign-in page: it parses a JSON body on ANY status (null when the body is not JSON), takes a timeout per call,
// and never follows a redirect (the target must get no request: an ADO sign-in redirect is a rejected token, not data).
const { test, expect } = require('@playwright/test');
const http = require('http');
const trackerMeta = require('../lib/tracker-meta');

/** A local server: the handler answers every request; `seen` records method, path, body and whether Authorization came. */
async function serve(handler) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { seen.push({ method: req.method, url: req.url, body, auth: !!req.headers.authorization, type: req.headers['content-type'] || null }); handler(req, res, body); });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${srv.address().port}`, seen, close: () => new Promise((r) => { srv.closeAllConnections(); srv.close(r); }) };
}

test.describe('#777 httpFetchJson', () => {
  test('a JSON body is parsed on any status; a body that is not JSON is null; the status is always reported', async () => {
    const s = await serve((req, res) => {
      if (req.url === '/e400') { res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"message":"TF401320: rule"}'); return; }
      if (req.url === '/signin') { res.writeHead(203, { 'content-type': 'text/html' }); res.end('<html>sign in</html>'); return; }
      if (req.url === '/empty404') { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"id":7}');
    });
    try {
      const f = trackerMeta.httpFetchJson();
      expect(await f(`${s.url}/ok`, {})).toMatchObject({ status: 200, json: { id: 7 } });
      expect(await f(`${s.url}/e400`, {})).toMatchObject({ status: 400, json: { message: 'TF401320: rule' } });
      expect(await f(`${s.url}/signin`, {})).toMatchObject({ status: 203, json: null });
      expect(await f(`${s.url}/empty404`, {})).toMatchObject({ status: 404, json: null });
    } finally { await s.close(); }
  });

  test('a POST/PATCH carries its method, body and headers; the default stays a GET', async () => {
    const s = await serve((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });
    try {
      const f = trackerMeta.httpFetchJson();
      await f(`${s.url}/get`, { Authorization: 'Basic x' });
      await f(`${s.url}/patch`, { Authorization: 'Basic x', 'Content-Type': 'application/json-patch+json' }, { method: 'PATCH', body: '[{"op":"add"}]' });
      expect(s.seen.map((x) => [x.method, x.url, x.body, x.auth])).toEqual([['GET', '/get', '', true], ['PATCH', '/patch', '[{"op":"add"}]', true]]);
      expect(s.seen[1].type).toBe('application/json-patch+json');
    } finally { await s.close(); }
  });

  test('a redirect is reported as its status and is NOT followed: the target gets no request', async () => {
    const target = await serve((req, res) => { res.writeHead(200); res.end('{}'); });
    const s = await serve((req, res) => { res.writeHead(302, { location: `${target.url}/landed` }); res.end(); });
    try {
      const r = await trackerMeta.httpFetchJson()(`${s.url}/x`, { Authorization: 'Basic x' });
      expect(r.status).toBe(302);
      expect(r.json).toBeNull();
      expect(target.seen).toHaveLength(0);
    } finally { await s.close(); await target.close(); }
  });

  test('opts.timeoutMs bounds ONE call (shorter than the factory default); a timeout is status 0 with a reason', async () => {
    const s = await serve(() => { /* never answers */ });
    try {
      const f = trackerMeta.httpFetchJson({ timeoutMs: 20000 });
      const t0 = Date.now();
      const r = await f(`${s.url}/hang`, {}, { timeoutMs: 300 });
      expect(r.status).toBe(0);
      expect(r.reason).toBe('TimeoutError');
      expect(Date.now() - t0).toBeLessThan(5000);
    } finally { await s.close(); }
  });

  test('adoAuth is exported: a Basic header from the PAT, the org encoded, a TrackerError when either is missing', () => {
    const a = trackerMeta.adoAuth({ org: 'my org', pat: 'p4t' });
    expect(a.o).toBe('my%20org');
    expect(a.headers.Authorization).toBe(`Basic ${Buffer.from(':p4t').toString('base64')}`);
    expect(() => trackerMeta.adoAuth({ org: null, pat: 'x' })).toThrow(trackerMeta.TrackerError);
    expect(() => trackerMeta.adoAuth({ org: 'o', pat: null })).toThrow(trackerMeta.TrackerError);
  });
});
