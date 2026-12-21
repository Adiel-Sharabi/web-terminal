// @ts-check
// #777 - a fake Azure DevOps for the Approve-card specs (tests/mc-request-gate.spec.js walk, tests/mc-ado-request-e2e.spec.js).
// It speaks just the part of the work-item REST API lib/mc-ado-io.js uses, project-scoped under /<org>/<project>/_apis/wit/:
//   GET   workitems/{id}?fields=a,b          only the requested fields that exist; `{id, rev, fields}`
//   GET   workitems/{id}/revisions/{n}       the full snapshot of revision n
//   GET   workitemtypes/{type}/states        `{value:[{name, category}]}`, 404 for an unknown type
//   PATCH workitems/{id}                     JSON-patch (`application/json-patch+json` or 415); a first `test /rev` that does not
//                                            match is a 400 TF26071; `add` on /fields/<ref>; one new revision per request
//   POST  workitems/$<Type>                  a new item (ids from 5000, revision 1, the type's first state)
// A wrong or missing PAT is answered with a 203 HTML sign-in page, as ADO answers a bad token. EVERY request is recorded
// (`seen`) so a spec asserts what was, and what was NOT, sent. Whether a work item's update is ONE atomic revision is ADO's own
// documented behaviour, not something this fake can prove.
//
// `script(method, answer)` queues one scripted answer for the next request of that method (GET | PATCH | POST):
//   { status, body }                  a JSON body (or a string) with that status
//   { html: true }                    a 203 sign-in page
//   { status: 302, location }         a redirect
//   { hold: true }                    never answers (the client's timeout fires); { holdMs } answers late
//   { apply: true, hold: true }       applies the patch, THEN never answers: "it took effect but we timed out"
//   { applyAfterMs: n, hold: true }   never answers, and applies the patch n ms LATER: "we timed out, it landed after"
const http = require('http');

const DEFAULT_TYPES = {
  Bug: [['New', 'Proposed'], ['Approved', 'Proposed'], ['In Progress', 'InProgress'], ['Committed', 'InProgress'], ['Ready for test', 'InProgress'], ['Done', 'Completed'], ['Closed', 'Completed'], ['Removed', 'Removed']],
  Task: [['New', 'Proposed'], ['Approved', 'Proposed'], ['In Progress', 'InProgress'], ['Committed', 'InProgress'], ['Ready for test', 'InProgress'], ['Done', 'Completed'], ['Closed', 'Completed'], ['Removed', 'Removed']],
};
const SIGN_IN = '<!DOCTYPE html><html><head><title>Sign In</title></head><body>Sign in to Azure DevOps</body></html>';

/** @param {{org?: string, pat?: string, port?: number}} [opts] */
async function startFakeAdo({ org = 'acme', pat = 'fake-pat-777-never-leaves', port = 0 } = {}) {
  /** @type {any[]} */ const seen = [];
  /** @type {Map<number, any>} */ const items = new Map();
  /** @type {Map<string, {name: string, category: string}[]>} */ const types = new Map(Object.entries(DEFAULT_TYPES).map(([t, s]) => [t, s.map(([name, category]) => ({ name, category }))]));
  const scripts = { GET: [], PATCH: [], POST: [] };
  const sockets = new Set();
  let nextId = 5000;
  /** @type {http.Server | null} */ let server = null;
  let boundPort = port;

  const snapshot = (it) => { it.revisions.set(it.rev, JSON.parse(JSON.stringify(it.fields))); };
  const fieldsOf = (it, wanted) => {
    if (!wanted) return JSON.parse(JSON.stringify(it.fields));
    const out = {};
    for (const ref of wanted) if (Object.prototype.hasOwnProperty.call(it.fields, ref)) out[ref] = JSON.parse(JSON.stringify(it.fields[ref]));
    return out;
  };

  function addItem(id, { type = 'Bug', title = `Item ${id}`, state = 'New', project = 'Amadeus8Core', rev = 1, fields = {} } = {}) {
    const it = { id, rev, revisions: new Map(), fields: { 'System.Title': title, 'System.State': state, 'System.WorkItemType': type, 'System.TeamProject': project, ...fields } };
    for (let r = 1; r <= rev; r += 1) it.revisions.set(r, JSON.parse(JSON.stringify(it.fields)));
    items.set(id, it);
    return it;
  }
  /** Someone else edits the item: a new revision holding [fields] (reference names). */
  function change(id, { fields = {} } = {}) {
    const it = items.get(id);
    if (!it) throw new Error(`fake ado: no item ${id}`);
    for (const [ref, v] of Object.entries(fields)) it.fields[ref] = v;
    it.rev += 1;
    snapshot(it);
    return it;
  }

  /** Apply a JSON-patch [ops] to [it]; returns null or `{status, json}` for a refusal. Nothing changes on a refusal. */
  function applyPatch(it, ops, type) {
    if (!Array.isArray(ops) || !ops.length) return { status: 400, json: { message: 'VS402337: The patch document was malformed.' } };
    const staged = {};
    let history = null;
    for (let i = 0; i < ops.length; i += 1) {
      const o = ops[i];
      if (!o || typeof o !== 'object') return { status: 400, json: { message: 'VS402337: The patch document was malformed.' } };
      if (o.op === 'test') {
        if (i !== 0 || o.path !== '/rev') return { status: 400, json: { message: 'VS402337: Only a test on /rev is understood here.' } };
        if (it && o.value !== it.rev) return { status: 400, json: { message: 'TF26071: This work item has been changed by someone else since you opened it. You will need to refresh your view and redo your changes.' } };
        continue;
      }
      const m = o.op === 'add' && typeof o.path === 'string' && /^\/fields\/([A-Za-z][A-Za-z0-9.]*)$/.exec(o.path);
      if (!m) return { status: 400, json: { message: `VS402337: Operation ${JSON.stringify(o.op)} on ${JSON.stringify(o.path)} is not supported.` } };
      if (m[1] === 'System.History') history = o.value;
      else staged[m[1]] = m[1] === 'System.AssignedTo' && typeof o.value === 'string' ? { displayName: o.value, uniqueName: o.value } : o.value;
    }
    if (typeof staged['System.State'] === 'string') {
      const states = types.get(type) || [];
      if (!states.some((s) => s.name === staged['System.State'])) return { status: 400, json: { message: `TF401320: Rule Error for field State. The value ${staged['System.State']} is not in the list of supported values.` } };
    }
    return { staged, history };
  }

  function writeJson(res, status, body, extra = {}) {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    // `Connection: close`: no pooled socket outlives a `down()`, so a stopped fake is ECONNREFUSED to the very next request, never a reset.
    res.writeHead(status, { 'Content-Type': typeof body === 'string' ? 'text/html' : 'application/json', Connection: 'close', ...extra });
    res.end(text);
  }

  function handle(req, res, raw) {
    const u = new URL(req.url || '/', 'http://x');
    let body = raw;
    try { body = raw ? JSON.parse(raw) : null; } catch { /* kept raw */ }
    const auth = req.headers.authorization || null;
    const authOk = typeof auth === 'string' && /^Basic /.test(auth) && Buffer.from(auth.slice(6), 'base64').toString('utf8').endsWith(`:${pat}`);
    const rec = { method: req.method, path: decodeURIComponent(u.pathname), query: Object.fromEntries(u.searchParams), body, auth: Boolean(auth), authOk, contentType: req.headers['content-type'] || null };
    seen.push(rec);
    if (!authOk) return writeJson(res, 203, SIGN_IN);

    const queue = scripts[req.method || 'GET'];
    const scripted = queue && queue.length ? queue.shift() : null;
    const route = /^\/([^/]+)\/([^/]+)\/_apis\/wit\/(.+)$/.exec(rec.path);
    const finish = (status, json) => writeJson(res, status, json);
    let outcome = null; // computed lazily so `apply` can run the real handler, then hold
    const real = () => {
      if (outcome) return outcome;
      if (!route || route[1] !== org) { outcome = { status: 404, json: { message: 'no such organization or route' } }; return outcome; }
      const project = route[2];
      const rest = route[3];
      let m;
      if (req.method === 'GET' && (m = /^workitemtypes\/([^/]+)\/states$/.exec(rest))) {
        const list = types.get(m[1]);
        outcome = list ? { status: 200, json: { count: list.length, value: list.map((s) => ({ ...s, color: '000000' })) } } : { status: 404, json: { message: `VS402842: work item type ${m[1]} does not exist in project ${project}` } };
      } else if (req.method === 'GET' && (m = /^workitems\/(\d+)\/revisions\/(\d+)$/.exec(rest))) {
        const it = items.get(Number(m[1]));
        const snap = it && it.revisions.get(Number(m[2]));
        outcome = snap ? { status: 200, json: { id: it.id, rev: Number(m[2]), fields: JSON.parse(JSON.stringify(snap)) } } : { status: 404, json: { message: 'VS402323: no such revision' } };
      } else if (req.method === 'GET' && (m = /^workitems\/(\d+)$/.exec(rest))) {
        const it = items.get(Number(m[1]));
        const wanted = u.searchParams.get('fields');
        outcome = it ? { status: 200, json: { id: it.id, rev: it.rev, fields: fieldsOf(it, wanted ? wanted.split(',') : null) } } : { status: 404, json: { message: `TF401232: Work item ${m[1]} does not exist, or you do not have permissions to read it.` } };
      } else if (req.method === 'PATCH' && (m = /^workitems\/(\d+)$/.exec(rest))) {
        if (!/^application\/json-patch\+json/.test(String(rec.contentType))) outcome = { status: 415, json: { message: 'VS402337: unsupported media type' } };
        else {
          const it = items.get(Number(m[1]));
          if (!it) outcome = { status: 404, json: { message: `TF401232: Work item ${m[1]} does not exist, or you do not have permissions to read it.` } };
          else {
            const r = applyPatch(it, body, it.fields['System.WorkItemType']);
            if (r.status) outcome = r;
            else {
              Object.assign(it.fields, r.staged);
              it.rev += 1;
              snapshot(it);
              if (r.history !== null) it.revisions.get(it.rev)['System.History'] = r.history;
              outcome = { status: 200, json: { id: it.id, rev: it.rev, fields: JSON.parse(JSON.stringify(it.fields)) } };
            }
          }
        }
      } else if (req.method === 'POST' && (m = /^workitems\/\$([^/]+)$/.exec(rest))) {
        const type = m[1];
        if (!/^application\/json-patch\+json/.test(String(rec.contentType))) outcome = { status: 415, json: { message: 'VS402337: unsupported media type' } };
        else if (!types.has(type)) outcome = { status: 400, json: { message: `VS402842: work item type ${type} does not exist in project ${project}` } };
        else {
          const r = applyPatch(null, body, type);
          if (r.status) outcome = r;
          else {
            const id = nextId; nextId += 1;
            const it = addItem(id, { type, title: '', state: types.get(type)[0].name, project });
            Object.assign(it.fields, r.staged);
            snapshot(it);
            outcome = { status: 200, json: { id, rev: 1, fields: JSON.parse(JSON.stringify(it.fields)) } };
          }
        }
      } else outcome = { status: 404, json: { message: 'no such route' } };
      return outcome;
    };

    if (!scripted) { const o = real(); return finish(o.status, o.json); }
    if (scripted.apply) real();
    if (scripted.applyAfterMs) setTimeout(real, scripted.applyAfterMs);
    if (scripted.hold) return; // never answers: the client's timeout fires (stop() drops the socket)
    const answer = () => {
      if (scripted.html) return writeJson(res, 203, SIGN_IN);
      if (scripted.location) { res.writeHead(scripted.status || 302, { Location: scripted.location, Connection: 'close' }); return res.end(); }
      if (scripted.status !== undefined) return writeJson(res, scripted.status, scripted.body === undefined ? {} : scripted.body);
      const o = real();
      return finish(o.status, o.json);
    };
    if (scripted.holdMs) setTimeout(answer, scripted.holdMs); else answer();
  }

  function listen() {
    return new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => { try { handle(req, res, Buffer.concat(chunks).toString('utf8')); } catch (e) { writeJson(res, 500, { message: `fake ado crashed: ${e && e.message}` }); } });
      });
      srv.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
      srv.once('error', reject);
      srv.listen(boundPort, '127.0.0.1', () => { server = srv; boundPort = /** @type {any} */ (srv.address()).port; resolve(undefined); });
    });
  }
  await listen();

  const api = {
    get url() { return `http://127.0.0.1:${boundPort}`; },
    org,
    pat,
    seen,
    types,
    addItem,
    change,
    item: (id) => { const it = items.get(id); return it ? { id: it.id, rev: it.rev, fields: JSON.parse(JSON.stringify(it.fields)) } : null; },
    script: (method, answer) => { scripts[method].push(answer); },
    writes: () => seen.filter((r) => r.method !== 'GET'),
    /** Forget what was seen and any queued answers (a spec between its cases). */
    reset: () => { seen.length = 0; for (const k of Object.keys(scripts)) scripts[k].length = 0; },
    /** Stop answering (the port is kept: `up()` brings the same fake back with its items). */
    down: async () => { const srv = server; server = null; for (const s of sockets) s.destroy(); if (srv) await new Promise((r) => srv.close(() => r(undefined))); },
    up: async () => { if (!server) await listen(); },
    stop: async () => api.down(),
  };
  return api;
}

/** A second server that records every request and answers 200 `{}`: the target a redirect must NEVER reach. */
async function startSink() {
  /** @type {any[]} */ const seen = [];
  const srv = http.createServer((req, res) => { seen.push({ method: req.method, url: req.url, auth: Boolean(req.headers.authorization) }); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(undefined)));
  const port = /** @type {any} */ (srv.address()).port;
  return { url: `http://127.0.0.1:${port}`, seen, stop: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r(undefined)); }) };
}

module.exports = { startFakeAdo, startSink, DEFAULT_TYPES };
