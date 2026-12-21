'use strict';
// #777 - an Azure DevOps change as an Approve card. An agent that may not write to the tracker (the Duet bridge, which
// reads text other people wrote) asks with POST /api/mc/ado-request {op, project, id, ...}; the server reads the item,
// files the supervisor's `ado-change` card showing the exact change, and only the owner's Approve writes it, once, as this
// server's own Azure DevOps account (the asker never holds a write tool or the token). docs/mission-control.md
// "Azure DevOps requests". The allowance, the expiry and "the credential that asked never approves" are the one request
// gate's (lib/mc-start-request.js requestRefusal); the ADO calls are lib/mc-ado-io.js; this file is the pure rules.
//
// Pure: the server passes the config, the cards and the clock.
const { TTL_MS, expired, parseFrom, peerMayHaveActed } = require('./mc-start-request');
const { hides, visible } = require('./mc-message-request');
const { oneLine } = require('./one-line');
const { stripAnsi } = require('./ansi');

const KEYS = Object.freeze(['op', 'project', 'id', 'type', 'title', 'fields', 'state', 'comment', 'from']);
const OPS = Object.freeze(['create', 'update', 'comment']);
/** The fields a request may set, by SHORT name (never an ADO reference name: no Area, no Iteration, no History). `kind`:
 *  `line` one line of text, `html` an ADO HTML field (the text is escaped, see toHtml), `person`, `tags`, `int`. */
const FIELDS = Object.freeze({
  title: Object.freeze({ ref: 'System.Title', label: 'Title', kind: 'line', max: 255 }),
  description: Object.freeze({ ref: 'System.Description', label: 'Description', kind: 'html' }),
  reproSteps: Object.freeze({ ref: 'Microsoft.VSTS.TCM.ReproSteps', label: 'Repro steps', kind: 'html' }),
  acceptanceCriteria: Object.freeze({ ref: 'Microsoft.VSTS.Common.AcceptanceCriteria', label: 'Acceptance criteria', kind: 'html' }),
  assignedTo: Object.freeze({ ref: 'System.AssignedTo', label: 'Assigned to', kind: 'person', max: 100 }),
  tags: Object.freeze({ ref: 'System.Tags', label: 'Tags', kind: 'tags' }),
  priority: Object.freeze({ ref: 'Microsoft.VSTS.Common.Priority', label: 'Priority', kind: 'int' }),
});
const DEFAULTS = Object.freeze({ projects: Object.freeze(['Amadeus8Core']), states: Object.freeze(['In Progress', 'Committed', 'Ready for test']), createTypes: Object.freeze(['Task', 'Bug']) });
/** A state the owner never lets an agent set (the type's own Completed / Removed categories are refused too: lib/mc-ado-io.js). */
const NEVER_STATES = Object.freeze(['done', 'removed']);
/** The global work-item writing rule (a comment <= 6 lines / 600 chars; a description <= 15 lines / 1500 chars), enforced at FILING. */
const CAPS = Object.freeze({ comment: { chars: 600, lines: 6 }, long: { chars: 1500, lines: 15 } });
const TAGS_MAX = 10, TAG_MAX = 40;
const SHOWN_BEFORE_MAX = 1500;
/** A name from config or a request that goes into an ADO URL path: letters, digits, spaces, `_ . -`; never `/ ? # %`. */
const NAME_RE = /^[A-Za-z0-9_](?:[A-Za-z0-9 _.-]{0,62}[A-Za-z0-9_.-])?$/;
const ID_RE = /^[1-9]\d{0,8}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

const lower = (s) => String(s).toLowerCase();
const listOf = (v, fallback) => (Array.isArray(v) ? v.filter((s) => typeof s === 'string' && NAME_RE.test(s)) : [...fallback]);

/** The config `mc.ado` lists: `{projects, states, createTypes}`, each the default unless config gives a list. `projects: []`
 *  switches the requests off. Done and Removed are never in `states`, whatever the config says. */
function settingsOf(raw) {
  const a = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    projects: listOf(a.projects, DEFAULTS.projects),
    states: listOf(a.states, DEFAULTS.states).filter((s) => !NEVER_STATES.includes(lower(s))),
    createTypes: listOf(a.createTypes, DEFAULTS.createTypes),
  };
}

/** Why text [v] (field [name]) is refused, or null. Never sanitised: the owner reads exactly what ADO will hold. */
function textError(name, v, { multi = false, max = null, maxLines = null } = {}) {
  if (typeof v !== 'string') return `${name} must be text`;
  if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(v)) return `${name} is not valid text`;
  if (v.includes('\r')) return `${name} holds a carriage return: use \\n for a line break`;
  if (/[\x00-\x09\x0b-\x1f\x7f-\x9f]/.test(v)) return `${name} holds a control character`;
  if (!multi && v.includes('\n')) return `${name} must be one line`;
  if (!v.trim()) return `${name} must not be empty`;
  if (hides(v)) return `${name} must not hold hidden or direction-changing characters`;
  if (max !== null && v.length > max) return `${name} must be at most ${max} characters`;
  if (maxLines !== null && v.split('\n').length > maxLines) return `${name} must be at most ${maxLines} lines`;
  return null;
}

const FIELD_NAMES = Object.keys(FIELDS).join(', ');
/** One field value, checked: `{value}` (tags joined with `; `) or `{error}`. */
function fieldValue(name, v) {
  const f = FIELDS[name];
  if (f.kind === 'int') return Number.isInteger(v) && v >= 1 && v <= 4 ? { value: v } : { error: 'priority must be a whole number from 1 to 4' };
  if (f.kind === 'tags') {
    if (!Array.isArray(v) || !v.length) return { error: 'tags must be a list of text' };
    if (v.length > TAGS_MAX) return { error: `tags: at most ${TAGS_MAX} tags` };
    const out = [];
    for (const t of v) {
      const e = textError('a tag', t, { max: TAG_MAX });
      if (e) return { error: `tag refused: ${e}` };
      if (t.includes(';')) return { error: 'tag refused: a tag must not hold ";"' };
      out.push(t.trim());
    }
    return { value: out.join('; ') };
  }
  const html = f.kind === 'html';
  const e = textError(name, v, html ? { multi: true, max: CAPS.long.chars, maxLines: CAPS.long.lines } : { max: f.max });
  return e ? { error: e } : { value: html ? v : v.trim() };
}

/** The request body. [settings] is settingsOf(config.mc.ado); a [scoped] credential (#769) may leave `from` out. Returns
 *  `{value: {op, project, id, type, fields, state, comment, from}}` or `{error, status?}` (status 409: requests are off). */
function parseRequest(body, { scoped = false, settings = settingsOf(null) } = {}) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const extra = Object.keys(b).filter((k) => !KEYS.includes(k));
  if (extra.length) return { error: `unknown field ${JSON.stringify(extra[0].slice(0, 30))}: an Azure DevOps request takes ${KEYS.join(', ')}` };
  if (!OPS.includes(b.op)) return { error: `op must be one of ${OPS.join(', ')} (nothing else exists: no delete, link, attachment, query or pipeline)` };
  if (!settings.projects.length) return { error: 'Azure DevOps requests are off on this server', status: 409 };
  const f = parseFrom(b, scoped);
  if (f.error) return { error: f.error };
  let project = settings.projects[0];
  if (b.project !== undefined) {
    project = typeof b.project === 'string' ? settings.projects.find((p) => lower(p) === lower(b.project.trim())) : undefined;
    if (!project) return { error: `project must be one of: ${settings.projects.join(', ')}` };
  }
  const v = { op: b.op, project, id: null, type: null, fields: {}, state: null, comment: null, from: f.from };
  if (b.op === 'create') {
    for (const k of ['id', 'state', 'comment']) if (b[k] !== undefined) return { error: `create takes type, title and fields: not ${k} (a new item starts in its type's first state)` };
    if (typeof b.type !== 'string' || !b.type.trim()) return { error: 'type is required: the kind of item to create' };
    v.type = settings.createTypes.find((t) => lower(t) === lower(b.type.trim())) || null;
    if (!v.type) return { error: `type must be one of: ${settings.createTypes.join(', ')}` };
    if (b.title === undefined) return { error: 'title is required: the new item\'s title' };
  } else {
    if (!(typeof b.id === 'number' && Number.isInteger(b.id) ? ID_RE.test(String(b.id)) : typeof b.id === 'string' && ID_RE.test(b.id))) return { error: 'id is required: the work item number (1 to 9 digits)' };
    v.id = Number(b.id);
    if (b.type !== undefined) return { error: 'type is not taken here: it is read from the work item' };
    if (b.title !== undefined) return { error: 'use fields.title to change a title' };
  }
  if (b.fields !== undefined && (!b.fields || typeof b.fields !== 'object' || Array.isArray(b.fields))) return { error: 'fields must be an object of short field names' };
  const given = { ...(b.fields || {}) };
  if (b.op === 'create') {
    if (Object.prototype.hasOwnProperty.call(given, 'title')) return { error: 'give the title once: as title, not also in fields' };
    given.title = b.title;
  }
  if (b.op === 'comment' && (b.state !== undefined || b.fields !== undefined)) return { error: 'comment takes id and comment only' };
  for (const name of Object.keys(given)) {
    if (!Object.prototype.hasOwnProperty.call(FIELDS, name)) return { error: `field ${JSON.stringify(String(name).slice(0, 40))} is not allowed: use ${FIELD_NAMES}` };
    const r = fieldValue(name, given[name]);
    if (r.error) return { error: r.error };
    v.fields[name] = r.value;
  }
  if (b.state !== undefined) {
    const s = typeof b.state === 'string' && !hides(b.state) ? settings.states.find((x) => lower(x) === lower(b.state.trim())) : null;
    if (!s) return { error: `state must be one of: ${settings.states.join(', ')} (Done and Removed are never set from here)` };
    v.state = s;
  }
  if (b.comment !== undefined || b.op === 'comment') {
    if (b.comment === undefined) return { error: 'comment is required: the text to add to the item\'s history' };
    const e = textError('comment', b.comment, { multi: true, max: CAPS.comment.chars, maxLines: CAPS.comment.lines });
    if (e) return { error: e };
    v.comment = b.comment;
  }
  if (b.op === 'update' && !Object.keys(v.fields).length && v.state === null) return { error: 'an update needs at least one of fields or state' };
  return { value: v };
}

/** [text] as the HTML an ADO HTML field holds: plain text, escaped, so the card shows exactly what ADO will (no markup, no
 *  link over another address, no image, no mention). A newline becomes `<br>`. */
function toHtml(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/\n/g, '<br>');
}

/** The value ADO is sent for [f] ({name, ref, after}). */
const sentValue = (f) => (FIELDS[f.name].kind === 'html' ? toHtml(f.after) : f.after);

/** The JSON-patch of card descriptor [ado] ({op, rev, fields, state, comment}). An `update` tests the revision first (ADO
 *  refuses it if the item moved since [rev]); a `comment` alone is append-only and carries no test. */
function patchOf(ado) {
  const patch = [];
  if (ado.op === 'update') patch.push({ op: 'test', path: '/rev', value: ado.rev });
  for (const f of ado.fields) patch.push({ op: 'add', path: `/fields/${f.ref}`, value: sentValue(f) });
  if (ado.state) patch.push({ op: 'add', path: '/fields/System.State', value: ado.state });
  if (ado.comment) patch.push({ op: 'add', path: '/fields/System.History', value: toHtml(ado.comment) });
  return patch;
}

/** The descriptor stored on the card (what the card shows and Approve writes; never a before value). [item] is the item
 *  as read at filing (null for a create). */
function adoOf(v, org, item) {
  return {
    op: v.op, org, project: v.project, workItem: item ? item.id : null, type: item ? item.type : v.type, rev: item ? item.rev : null,
    fields: Object.entries(v.fields).map(([name, after]) => ({ name, ref: FIELDS[name].ref, after })),
    state: v.state, comment: v.comment,
  };
}

// --- reading an item's field values, for the card and for "does it already hold this" ---------------------------------

const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' };
/** ADO HTML as plain lines, for the card's "now" (tags removed, entities decoded, only what a person reads). */
function stripTags(html) {
  return String(html).replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n').replace(/<[^>]*>/g, '')
    .replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, (m) => ENTITIES[m]).replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
/** Text someone ELSE wrote (ADO) as the card shows it: control and hidden characters taken out, newlines kept. */
const quoted = (s) => visible(String(s).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029]/g, ' '));
const personName = (v) => (v && typeof v === 'object' ? [v.displayName, v.uniqueName ? `<${v.uniqueName}>` : ''].filter(Boolean).join(' ') : v == null ? '' : String(v));

/** One field's value in [fields] (an ADO `fields` object) as a plain string. */
function plainOf(name, fields) {
  const v = fields ? fields[FIELDS[name].ref] : undefined;
  if (v === undefined || v === null) return '';
  if (FIELDS[name].kind === 'person') return personName(v);
  return String(v);
}

const tagSet = (s) => new Set(String(s).split(';').map((t) => t.trim().toLowerCase()).filter(Boolean));
const sameSet = (a, b) => a.size === b.size && [...a].every((x) => b.has(x));
/** Does [fields] already hold field [f] ({name, after})? */
function fieldHolds(f, fields) {
  const k = FIELDS[f.name].kind;
  const cur = fields ? fields[FIELDS[f.name].ref] : undefined;
  if (k === 'html') return typeof cur === 'string' && cur === toHtml(f.after);
  if (k === 'tags') return typeof cur === 'string' && sameSet(tagSet(cur), tagSet(f.after));
  if (k === 'int') return cur === f.after;
  if (k === 'person') {
    const names = cur && typeof cur === 'object' ? [cur.displayName, cur.uniqueName] : [cur];
    return names.some((n) => typeof n === 'string' && lower(n) === lower(f.after));
  }
  return cur === f.after;
}
const stateHolds = (ado, fields) => !ado.state || lower((fields || {})['System.State'] || '') === lower(ado.state);

/** Does [item] already hold every change of [ado] (no comment: a comment adds a line, it is never "already there")? */
function alreadyHolds(ado, item) {
  const fields = (item && item.fields) || {};
  return !ado.comment && ado.fields.every((f) => fieldHolds(f, fields)) && stateHolds(ado, fields);
}
/** Does revision [rev] (an item as ADO returned it for one revision) hold exactly what [ado] writes: the one write that may
 *  have landed although no answer came back? */
function revisionHolds(ado, rev) {
  const fields = (rev && rev.fields) || {};
  return ado.fields.every((f) => fieldHolds(f, fields)) && stateHolds(ado, fields) && (!ado.comment || fields['System.History'] === toHtml(ado.comment));
}

// --- the card's own text -----------------------------------------------------------------------------------------------

const lines = (s, prefix = '  > ') => String(s).split('\n').map((l) => `${prefix}${l}`);
const cutBefore = (s) => (s.length > SHOWN_BEFORE_MAX ? `${s.slice(0, SHOWN_BEFORE_MAX)}\n(${s.length - SHOWN_BEFORE_MAX} more characters not shown)` : s);
const quote = (s) => JSON.stringify(s);

/** The card's `text` for descriptor [ado] against [item] as read at filing (null for a create): every value on its own
 *  line, so no value can reorder across lines or pass for a server line. What the asker wrote is shown whole, every line
 *  prefixed `  > `; what ADO holds now is shown tag-stripped and cut; names read from ADO are one-lined and quoted. */
function cardText(ado, item) {
  const out = [];
  const label = (n) => FIELDS[n].label;
  if (ado.op === 'create') {
    out.push(`Azure DevOps ${ado.org} / ${ado.project}: a new ${ado.type} (area and iteration are the project's defaults)`);
  } else {
    const title = visible(oneLine(item.title, 200));
    out.push(`Azure DevOps ${ado.org} / ${ado.project}, work item ${ado.workItem} ${visible(oneLine(ado.type, 40))} ${quote(title)} (revision ${ado.rev})`);
  }
  for (const f of ado.fields) {
    const k = FIELDS[f.name].kind;
    out.push(`${label(f.name)}:`);
    if (k === 'html') {
      if (item) {
        const rawBefore = (item.fields || {})[FIELDS[f.name].ref];
        out.push('  now:', ...lines(quoted(cutBefore(stripTags(rawBefore == null ? '' : rawBefore)))));
        if (typeof rawBefore === 'string' && /<[a-z!/][^>]*>/i.test(rawBefore.replace(/<br\s*\/?>/gi, ''))) out.push(`  (replaces the whole ${label(f.name)}; its formatting is lost)`);
      }
      out.push('  after:', ...lines(f.after));
    } else {
      if (item) out.push(`  now:   ${quote(visible(oneLine(plainOf(f.name, item.fields), 300)))}`);
      out.push(`  after: ${quote(f.after)}`);
    }
  }
  if (ado.state) {
    out.push('State:');
    if (item) out.push(`  now:   ${quote(visible(oneLine(item.state || (item.fields || {})['System.State'] || '', 80)))}`);
    out.push(`  after: ${quote(ado.state)}`);
  }
  if (ado.comment) out.push('Comment, added to the history:', ...lines(ado.comment));
  return out.join('\n');
}

/** What Approve does to card [k], in plain words (the companion shows it as the card's main words). */
function doesOf(k) {
  const a = k.ado || {};
  const where = `${oneLine(a.org, 60)}/${oneLine(a.project, 60)}`;
  const tail = 'as this server\'s Azure DevOps account, once';
  if (a.op === 'create') return `Approve creates a new ${oneLine(a.type, 40)} in ${where} ${tail}. It cannot be undone from here: remove the item in Azure DevOps if you change your mind.`;
  if (a.op === 'comment') return `Approve adds this comment to ${where} work item ${a.workItem} ${tail}, and it is never edited or removed from here.`;
  return `Approve writes this to ${where} work item ${a.workItem} ${tail}, if it has not changed since filed; otherwise it is shown to you again.`;
}

// --- duplicates and the answer ----------------------------------------------------------------------------------------

const fieldsKey = (list) => JSON.stringify([...list].map((f) => [f.name, f.after]).sort((x, y) => (x[0] < y[0] ? -1 : 1)));
/** Is the request value [v] the change card descriptor [a] already holds? */
function sameChange(a, v) {
  if (a.op !== v.op || a.project !== v.project) return false;
  const mine = Object.entries(v.fields).map(([name, after]) => ({ name, after }));
  if (v.op === 'create') return a.type === v.type && fieldsKey(a.fields.filter((f) => f.name === 'title')) === fieldsKey(mine.filter((f) => f.name === 'title'));
  return a.workItem === v.id && String(a.state || '').toLowerCase() === String(v.state || '').toLowerCase() && (a.comment || null) === (v.comment || null) && fieldsKey(a.fields) === fieldsKey(mine);
}

/** The pending card that already holds request [v] (any asker), or null; a `create` also counts when an earlier card for it
 *  was decided `uncertain` in the last 24 h (it may have created the item: look first). */
function pendingDuplicate(cards, v, now) {
  for (const k of Object.values(cards || {})) {
    if (!k || k.cls !== 'ado-change' || !k.ado) continue;
    if (!k.decision) { if (!expired(k, now) && sameChange(k.ado, v)) return k; continue; }
    if (v.op === 'create' && k.decision === 'approve' && k.outcome === 'uncertain' && Number.isFinite(k.decidedAt) && now - k.decidedAt < DAY_MS && sameChange(k.ado, v)) return k;
  }
  return null;
}

/** What GET /api/mc/ado-request/:id answers for card [k] at [now]: never the text, a before or an after. [acting]: an
 *  Approve is being carried out right now, so it is not expired whatever the clock says. */
function statusOf(k, now, acting = false) {
  const a = k.ado || {};
  const base = { id: k.id, op: a.op || null, project: a.project || null, workItem: a.workItem || null };
  if (!k.decision) {
    if (!acting && expired(k, now)) return { ...base, status: 'expired' };
    return { ...base, status: 'pending', expiresAt: (k.at || 0) + TTL_MS, ...(k.laterUntil ? { laterUntil: k.laterUntil } : {}) };
  }
  const r = k.result || {};
  if (k.decision === 'approve') {
    if (k.outcome === 'applied') return { ...base, status: 'applied', ...(Number.isInteger(r.rev) ? { rev: r.rev } : {}), ...(Number.isInteger(r.created) ? { workItem: r.created, created: r.created } : {}) };
    return { ...base, status: 'uncertain' };
  }
  if (k.decision === 'retire') {
    if (k.outcome === 'changed since filed' || k.outcome === 'already holds this change') return { ...base, status: 'changed', reason: k.outcome, ...(k.next ? { next: k.next } : {}) };
    if (k.outcome === 'refused by Azure DevOps') return { ...base, status: 'refused', reason: k.note || k.outcome };
    if (k.outcome === 'work item gone') return { ...base, status: 'refused', reason: k.outcome };
    if (k.outcome === 'expired') return { ...base, status: 'expired' };
    return { ...base, status: 'withdrawn', reason: k.outcome || null };
  }
  return { ...base, status: 'dismissed' };
}

// --- what ADO answered to the write --------------------------------------------------------------------------------------

/** ADO's own error words from a JSON answer, as one cleaned line of at most 300 characters (no escape sequence, no
 *  fence marker, nothing hidden), or ''. Never a header: only `message` is read. */
function adoMessage(json) {
  const m = json && typeof json === 'object' && typeof json.message === 'string' ? json.message : '';
  return visible(oneLine(stripAnsi(m).replace(/<<<|>>>/g, ' '), 300));
}

/** How write answer [res] (`{status, json, reason}`) for op [op] reads, per the request's rules:
 *  `applied` · `not-sent` (it never reached ADO) · `down` (429/503: nothing was changed) · `token` (a sign-in page, 401/403,
 *  a redirect: the token was refused) · `gone` (404) · `conflict` (400/409/412 of an update: a moved revision or a refusal,
 *  the caller re-reads to tell) · `refused` (ADO would not take it as written) · `maybe` (it may have been written). */
function classifyWrite(res, op) {
  const status = res && Number.isInteger(res.status) ? res.status : 0;
  if (status === 0 && res.notSent === true) return { kind: 'not-sent' }; // lib/mc-ado-io.js: nothing was sent (no organization or token)
  if (status === 0) return { kind: peerMayHaveActed({ err: { code: res && res.reason } }) ? 'maybe' : 'not-sent' };
  if (status === 200) return { kind: res.json && typeof res.json === 'object' ? 'applied' : 'maybe' };
  if (status === 429 || status === 503) return { kind: 'down' };
  if (status === 401 || status === 403 || status === 203 || (status >= 300 && status < 400)) return { kind: 'token' };
  if (status === 404) return { kind: op === 'create' ? 'refused' : 'gone' };
  if (status === 400 || status === 409 || status === 412) return { kind: op === 'update' ? 'conflict' : 'refused' };
  if (status < 500) return { kind: 'refused' };
  return { kind: 'maybe' };
}

module.exports = {
  KEYS, OPS, FIELDS, DEFAULTS, CAPS, NAME_RE, settingsOf, parseRequest, toHtml, patchOf, adoOf, stripTags, plainOf, alreadyHolds, revisionHolds,
  cardText, doesOf, pendingDuplicate, statusOf, adoMessage, classifyWrite,
};
