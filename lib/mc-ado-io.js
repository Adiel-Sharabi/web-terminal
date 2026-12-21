'use strict';
// #777 - the ONE module that talks to Azure DevOps work items for the Approve cards (Mission Control). It is built over the
// server's own tracker client (`mcTrackerIo`: the fetcher, the base URL, the org and the PAT readers: one reader of each, never
// a second) and does three things:
//   - READS an item, one of its revisions, or a type's state list, project-scoped (the allow-list's project is in the URL);
//   - WRITES: the single function `write`, which server.js calls from exactly one place, the Approve (tests/mc-ado-request.spec.js
//     scans for that);
//   - says nothing of what an answer MEANS: lib/mc-ado-request.js classifies (`classifyWrite`) and words it.
// The PAT never leaves this module: no result holds it, no header, no ADO answer beyond the JSON body.
const trackerMeta = require('./tracker-meta');
const { NAME_RE } = require('./mc-ado-request');

const API = 'api-version=7.1';
const STATES_TTL_MS = 60 * 60 * 1000;
const WRITE_TIMEOUT_MS = 15000;
const IDENTITY_FIELDS = Object.freeze(['System.Title', 'System.State', 'System.WorkItemType', 'System.TeamProject']);
const REF_RE = /^[A-Za-z][A-Za-z0-9.]{0,99}$/;
const isId = (n) => Number.isInteger(n) && n > 0 && n <= 999999999;
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (typeof v === 'string' ? v : null);
const isName = (v) => typeof v === 'string' && NAME_RE.test(v);

/** What a failed READ means: the one table. down = nothing was learned and nothing changed; token = the token was refused
 *  (a sign-in page, 401/403, a redirect); gone = 404; refused = ADO would not answer the question as asked (its JSON rides along). */
function readFailure(res) {
  const s = res.status;
  if (s === 0 || s === 429 || s >= 500) return { ok: false, kind: 'down' };
  if (s === 401 || s === 403 || s === 203 || (s >= 300 && s < 400)) return { ok: false, kind: 'token' };
  if (s === 404) return { ok: false, kind: 'gone' };
  return { ok: false, kind: 'refused', json: isObj(res.json) ? res.json : null };
}

/** A work item (or one revision) from ADO's answer, or null when it is not the item asked for. */
function itemOf(json, id) {
  if (!isObj(json) || json.id !== id || !Number.isInteger(json.rev) || !isObj(json.fields)) return null;
  const f = json.fields;
  return { id, rev: json.rev, type: str(f['System.WorkItemType']), title: str(f['System.Title']), state: str(f['System.State']), project: str(f['System.TeamProject']), fields: f };
}

/** [io] = `{fetchJson, adoBase, adoOrg(), adoPat()}` (server.js `mcTrackerIo`). */
function createAdoIo(io, { writeTimeoutMs = WRITE_TIMEOUT_MS, now = Date.now } = {}) {
  const statesCache = new Map();

  /** `{headers, o, base}` for a call, or null when the server holds no organization or no token. */
  async function access() {
    const org = io.adoOrg();
    const pat = await io.adoPat();
    if (!org || !pat) return null;
    const { headers, o } = trackerMeta.adoAuth({ org, pat });
    return { headers, o, base: io.adoBase };
  }
  const scope = (a, project) => `${a.base}/${a.o}/${encodeURIComponent(project)}/_apis/wit`;

  /** Whether the server can talk to ADO at all: `{ok:true, org}` or `{ok:false, what:'organization'|'token'}`. Never the token. */
  async function configured() {
    const org = io.adoOrg();
    if (!org) return { ok: false, what: 'organization' };
    if (!(await io.adoPat())) return { ok: false, what: 'token' };
    return { ok: true, org };
  }

  async function read(url, headers, id) {
    const res = await io.fetchJson(url, headers);
    if (res.status === 200) {
      if (res.json === null) return { ok: false, kind: 'token' }; // a sign-in page answers 200 with HTML
      const item = itemOf(res.json, id);
      return item ? { ok: true, item } : { ok: false, kind: 'down' };
    }
    return readFailure(res);
  }

  /** The item [id] of [project] with the fields [refs] (reference names) and the identity fields:
   *  `{ok:true, item:{id, rev, type, title, state, project, fields}}` or `{ok:false, kind}` (down | token | gone | refused | config). */
  async function readItem(id, project, refs) {
    if (!isId(id) || !isName(project) || !(refs || []).every((r) => REF_RE.test(r))) return { ok: false, kind: 'refused', json: null };
    const a = await access();
    if (!a) return { ok: false, kind: 'config' };
    const fields = [...new Set([...IDENTITY_FIELDS, ...(refs || [])])];
    return read(`${scope(a, project)}/workitems/${id}?fields=${fields.join(',')}&${API}`, a.headers, id);
  }

  /** One revision of the item (every field it held then), same answer as `readItem`. */
  async function readRevision(id, rev, project) {
    if (!isId(id) || !isId(rev) || !isName(project)) return { ok: false, kind: 'refused', json: null };
    const a = await access();
    if (!a) return { ok: false, kind: 'config' };
    return read(`${scope(a, project)}/workitems/${id}/revisions/${rev}?${API}`, a.headers, id);
  }

  /** The states of a work-item type with their categories: `{ok:true, states:[{name, category}]}`, cached an hour (a failure is
   *  not); `gone` = the project has no such type. */
  async function typeStates(project, type) {
    if (!isName(project) || !isName(type)) return { ok: false, kind: 'refused', json: null };
    const a = await access();
    if (!a) return { ok: false, kind: 'config' };
    const key = `${a.o}\n${project}\n${type}`; // the organization too: a changed `mc.ado.org` must not read the old one's states
    const hit = statesCache.get(key);
    if (hit && now() - hit.at < STATES_TTL_MS) return { ok: true, states: hit.states };
    const res = await io.fetchJson(`${scope(a, project)}/workitemtypes/${encodeURIComponent(type)}/states?${API}`, a.headers);
    if (res.status !== 200) return readFailure(res);
    if (res.json === null) return { ok: false, kind: 'token' };
    const list = isObj(res.json) && Array.isArray(res.json.value) ? res.json.value.filter((s) => isObj(s) && typeof s.name === 'string') : [];
    if (!list.length) return { ok: false, kind: 'down' };
    const states = list.map((s) => ({ name: s.name, category: str(s.category) || '' }));
    statesCache.set(key, { at: now(), states });
    return { ok: true, states };
  }

  /** THE write: ONE request. `kind` 'update' and 'comment' PATCH the item, 'create' POSTs a new [type]; [patch] is the JSON-patch
   *  document. Returns ADO's answer raw as `{status, json}` (status 0 adds `reason`: the system code or `TimeoutError`), or
   *  `{status:0, json:null, reason:'config', notSent:true}` when nothing was sent for want of an organization or token. */
  async function write({ kind, project, id, type, patch }) {
    if (!['update', 'comment', 'create'].includes(kind)) throw new Error('mc-ado-io write: unknown kind');
    if (!isName(project)) throw new Error('mc-ado-io write: bad project');
    if (kind === 'create' ? !isName(type) : !isId(id)) throw new Error(kind === 'create' ? 'mc-ado-io write: a create needs a valid type' : 'mc-ado-io write: an update needs an id');
    if (!Array.isArray(patch)) throw new Error('mc-ado-io write: the patch is a list of operations');
    const a = await access();
    if (!a) return { status: 0, json: null, reason: 'config', notSent: true };
    const at = scope(a, project);
    const call = kind === 'create'
      ? { method: 'POST', url: `${at}/workitems/$${encodeURIComponent(type)}?${API}` }
      : { method: 'PATCH', url: `${at}/workitems/${id}?${API}` };
    const res = await io.fetchJson(call.url, { ...a.headers, 'Content-Type': 'application/json-patch+json' }, { method: call.method, body: JSON.stringify(patch), timeoutMs: writeTimeoutMs });
    return res.status === 0 ? { status: 0, json: null, reason: res.reason } : { status: res.status, json: res.json };
  }

  return { configured, readItem, readRevision, typeStates, write };
}

module.exports = { createAdoIo, STATES_TTL_MS, WRITE_TIMEOUT_MS, IDENTITY_FIELDS };
