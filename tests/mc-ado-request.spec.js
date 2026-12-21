// @ts-check
// #777 - an Azure DevOps change as an Approve card. The pure rules (lib/mc-ado-request.js): the request body, the field table,
// the text rules, the HTML escape, the card's own text, duplicates, the allowance and the outcome table. The routes are
// tests/mc-ado-request-e2e.spec.js; the ADO I/O is lib/mc-ado-io.js.
//
// What these do NOT prove: that ADO applies a work-item PATCH as ONE revision (all operations or none) and that a `test`
// operation on /rev refuses a stale write: both are from Microsoft's documentation, not measured here (the fake cannot prove
// either; docs/findings/operations.md says so).
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const K = require('../lib/mc-ado-request');
const R = require('../lib/mc-start-request');

const A = '0b0e1d2c-3a4b-4c5d-8e6f-7a8b9c0d1e2f';
const NOW = 1_800_000_000_000;
const S = K.settingsOf(null);
const parse = (b, o = {}) => K.parseRequest(b, { scoped: false, settings: S, ...o });
const ok = (b, o) => { const p = parse({ from: A, ...b }, o); expect(p.error, JSON.stringify(b)).toBeUndefined(); return p.value; };
const bad = (b, re, o) => { const p = parse({ from: A, ...b }, o); expect(p.error, JSON.stringify(b)).toMatch(re); return p; };
const ESC = (...cp) => String.fromCodePoint(...cp);

test.describe('#777 settings (config mc.ado.*)', () => {
  test('defaults: Amadeus8Core, In Progress / Committed / Ready for test, Task and Bug', () => {
    expect(S).toEqual({ projects: ['Amadeus8Core'], states: ['In Progress', 'Committed', 'Ready for test'], createTypes: ['Task', 'Bug'] });
  });
  test('config replaces each list; Done and Removed are never allowed, whatever the config says; [] projects is "off"', () => {
    const s = K.settingsOf({ projects: ['A b', 'C'], states: ['Done', 'removed', 'Parked', 'Ready for test'], createTypes: ['Epic'] });
    expect(s).toEqual({ projects: ['A b', 'C'], states: ['Parked', 'Ready for test'], createTypes: ['Epic'] });
    expect(K.settingsOf({ projects: [] }).projects).toEqual([]);
    // a name that could change the URL path or query is dropped, not escaped
    expect(K.settingsOf({ projects: ['a/b', 'a?b', 'a%2f', '../x', 'ok'] }).projects).toEqual(['ok']);
    expect(K.settingsOf({ projects: 'nope' }).projects).toEqual(['Amadeus8Core']);
  });
});

test.describe('#777 case 2: the request body (parseRequest)', () => {
  test('a minimal request of each op parses; the value holds only what the card will show', () => {
    expect(ok({ op: 'comment', id: 12, comment: 'hello' })).toEqual({ op: 'comment', project: 'Amadeus8Core', id: 12, type: null, fields: {}, state: null, comment: 'hello', from: A });
    expect(ok({ op: 'update', id: '12', state: 'Committed', fields: { tags: ['a', 'b'] }, comment: 'c' })).toMatchObject({ id: 12, state: 'Committed', fields: { tags: 'a; b' }, comment: 'c' });
    expect(ok({ op: 'create', type: 'bug', title: 'T', fields: { priority: 2 } })).toMatchObject({ op: 'create', type: 'Bug', id: null, fields: { title: 'T', priority: 2 }, state: null, comment: null });
  });
  test('an unknown key is named; an op outside create/update/comment (delete, link, none) is refused', () => {
    bad({ op: 'comment', id: 1, comment: 'x', area: 'y' }, /unknown field "area"/);
    bad({ op: 'delete', id: 1 }, /op must be/);
    bad({ op: 'link', id: 1 }, /op must be/);
    bad({ id: 1, comment: 'x' }, /op must be/);
    bad({ op: ['comment'], id: 1 }, /op must be/);
  });
  test('each op needs its own parts and refuses the others', () => {
    bad({ op: 'comment', comment: 'x' }, /id is required/);
    bad({ op: 'comment', id: 1 }, /comment is required/);
    bad({ op: 'comment', id: 1, comment: 'x', state: 'Committed' }, /comment takes/);
    bad({ op: 'update', id: 1 }, /at least one of fields or state/);
    bad({ op: 'update', id: 1, fields: {} }, /at least one of fields or state/);
    bad({ op: 'update', id: 1, title: 'x' }, /use fields.title/);
    bad({ op: 'update', id: 1, type: 'Bug', state: 'Committed' }, /type/);
    bad({ op: 'create', title: 'T' }, /type is required/);
    bad({ op: 'create', type: 'Bug' }, /title is required/);
    bad({ op: 'create', type: 'Bug', title: 'T', state: 'Committed' }, /create takes/);
    bad({ op: 'create', type: 'Bug', title: 'T', comment: 'c' }, /create takes/);
    bad({ op: 'create', type: 'Bug', title: 'T', id: 5 }, /create takes/);
    bad({ op: 'create', type: 'Bug', title: 'T', fields: { title: 'U' } }, /title once/);
  });
  test('an id is 1..9 digits: 12a, -1, 1e3, 0, ../1, 1.5, an object are refused', () => {
    for (const id of ['12a', '-1', '1e3', '0', '../1', 1.5, {}, '', '1234567890', 0, -3, null, true]) bad({ op: 'comment', id, comment: 'x' }, /id/);
    expect(ok({ op: 'comment', id: '123456789', comment: 'x' }).id).toBe(123456789);
  });
  test('from: a full bearer must send it; a scoped credential may leave it out (then null)', () => {
    expect(parse({ op: 'comment', id: 1, comment: 'x' }).error).toMatch(/from is required/);
    expect(parse({ op: 'comment', id: 1, comment: 'x' }, { scoped: true }).value.from).toBeNull();
  });
  test('the project: omitted = the first allowed; another is refused with the list; [] is off (409)', () => {
    expect(ok({ op: 'comment', id: 1, comment: 'x', project: 'amadeus8core' }).project).toBe('Amadeus8Core');
    const p = bad({ op: 'comment', id: 1, comment: 'x', project: 'Other' }, /Amadeus8Core/);
    expect(p.status).toBeUndefined();
    const off = parse({ from: A, op: 'comment', id: 1, comment: 'x' }, { settings: K.settingsOf({ projects: [] }) });
    expect(off.status).toBe(409);
    expect(off.error).toMatch(/off on this server/);
  });
  test('create types: Epic is refused, Bug accepted (case-insensitive, stored as configured)', () => {
    bad({ op: 'create', type: 'Epic', title: 'T' }, /Task, Bug/);
    expect(ok({ op: 'create', type: 'bug', title: 'T' }).type).toBe('Bug');
    expect(ok({ op: 'create', type: 'Epic', title: 'T' }, { settings: K.settingsOf({ createTypes: ['Epic'] }) }).type).toBe('Epic');
  });
  test('states: only the allowed list; Done and Removed never, even if configured', () => {
    expect(ok({ op: 'update', id: 1, state: 'committed' }).state).toBe('Committed');
    bad({ op: 'update', id: 1, state: 'Done' }, /state must be one of/);
    bad({ op: 'update', id: 1, state: 'Removed' }, /state must be one of/);
    bad({ op: 'update', id: 1, state: 'Done' }, /state must be one of/, { settings: K.settingsOf({ states: ['Done', 'Parked'] }) });
    expect(ok({ op: 'update', id: 1, state: 'Parked' }, { settings: K.settingsOf({ states: ['Done', 'Parked'] }) }).state).toBe('Parked');
  });
});

test.describe('#777 case 3: the field table', () => {
  test('exactly seven short names; a reference name, areaPath and history are refused naming the field and the seven', () => {
    expect(Object.keys(K.FIELDS)).toEqual(['title', 'description', 'reproSteps', 'acceptanceCriteria', 'assignedTo', 'tags', 'priority']);
    for (const name of ['areaPath', 'System.Title', 'history', 'iterationPath', '__proto__', 'constructor']) {
      const p = parse({ from: A, op: 'update', id: 1, fields: JSON.parse(`{${JSON.stringify(name)}: "x"}`) });
      expect(p.error, name).toMatch(/not allowed.*title, description, reproSteps, acceptanceCriteria, assignedTo, tags, priority/);
    }
    expect(K.FIELDS.description.ref).toBe('System.Description');
    expect(K.FIELDS.reproSteps.ref).toBe('Microsoft.VSTS.TCM.ReproSteps');
  });
  test('priority is an integer 1..4: 0, 5, "2", 2.5 are refused', () => {
    for (const v of [0, 5, '2', 2.5, null, -1]) bad({ op: 'update', id: 1, fields: { priority: v } }, /priority/);
    expect(ok({ op: 'update', id: 1, fields: { priority: 4 } }).fields.priority).toBe(4);
  });
});

test.describe('#777 case 4: text caps, both sides of each boundary', () => {
  const lines = (n) => Array.from({ length: n }, () => 'a').join('\n');
  test('comment: 600 chars ok / 601 no; 6 lines ok / 7 no', () => {
    ok({ op: 'comment', id: 1, comment: 'a'.repeat(600) });
    bad({ op: 'comment', id: 1, comment: 'a'.repeat(601) }, /comment must be at most 600 characters/);
    ok({ op: 'comment', id: 1, comment: lines(6) });
    bad({ op: 'comment', id: 1, comment: lines(7) }, /comment must be at most 6 lines/);
    bad({ op: 'comment', id: 1, comment: '   ' }, /comment is required|empty/);
  });
  test('description, reproSteps, acceptanceCriteria: 1500 chars / 15 lines', () => {
    for (const f of ['description', 'reproSteps', 'acceptanceCriteria']) {
      ok({ op: 'update', id: 1, fields: { [f]: 'a'.repeat(1500) } });
      bad({ op: 'update', id: 1, fields: { [f]: 'a'.repeat(1501) } }, /at most 1500 characters/);
      ok({ op: 'update', id: 1, fields: { [f]: lines(15) } });
      bad({ op: 'update', id: 1, fields: { [f]: lines(16) } }, /at most 15 lines/);
    }
  });
  test('title 1..255, one line; tags: 10, each 1..40, no `;`; assignedTo one line, at most 100', () => {
    ok({ op: 'update', id: 1, fields: { title: 'a'.repeat(255) } });
    bad({ op: 'update', id: 1, fields: { title: 'a'.repeat(256) } }, /title must be at most 255/);
    bad({ op: 'update', id: 1, fields: { title: '' } }, /title/);
    bad({ op: 'update', id: 1, fields: { title: 'a\nb' } }, /title must be one line/);
    ok({ op: 'update', id: 1, fields: { tags: Array.from({ length: 10 }, (_, i) => `t${i}`) } });
    bad({ op: 'update', id: 1, fields: { tags: Array.from({ length: 11 }, (_, i) => `t${i}`) } }, /at most 10 tags/);
    bad({ op: 'update', id: 1, fields: { tags: ['a;b'] } }, /tag/);
    bad({ op: 'update', id: 1, fields: { tags: ['a'.repeat(41)] } }, /tag/);
    bad({ op: 'update', id: 1, fields: { tags: 'a; b' } }, /tags must be a list/);
    ok({ op: 'update', id: 1, fields: { tags: ['a'.repeat(40)] } });
    bad({ op: 'update', id: 1, fields: { assignedTo: 'x\ny' } }, /assignedTo must be one line/);
    bad({ op: 'update', id: 1, fields: { assignedTo: 'a'.repeat(101) } }, /assignedTo must be at most 100/);
    ok({ op: 'update', id: 1, fields: { assignedTo: 'a'.repeat(100) } });
    bad({ op: 'update', id: 1, fields: { title: 5 } }, /title must be text/);
  });
});

test.describe('#777 case 5: hidden text is refused, never sanitised (one owner: hides in lib/mc-message-request.js)', () => {
  test('bidi override and isolate, zero-width, a run of two marks, a tag character -> refused; one Hebrew mark and an emoji selector pass', () => {
    for (const bad1 of [ESC(0x202e), ESC(0x2066), ESC(0x200b), ESC(0x200f, 0x200f), ESC(0xe0041), ESC(0x2800)]) {
      bad({ op: 'comment', id: 1, comment: `a${bad1}b` }, /hidden or direction-changing/);
      bad({ op: 'update', id: 1, fields: { title: `a${bad1}b` } }, /hidden or direction-changing/);
      bad({ op: 'update', id: 1, state: `Committed${bad1}` }, /state must be one of|hidden/);
    }
    ok({ op: 'comment', id: 1, comment: `שלום${ESC(0x200f)} עולם` });
    ok({ op: 'comment', id: 1, comment: `ok ${ESC(0x2764, 0xfe0f)}` });
  });
  test('CR, a C0 control, DEL, C1, a tab in a title, a lone surrogate -> refused', () => {
    bad({ op: 'comment', id: 1, comment: 'a\r\nb' }, /use \\n/);
    bad({ op: 'comment', id: 1, comment: `a${ESC(7)}b` }, /control character/);
    bad({ op: 'comment', id: 1, comment: `a${ESC(0x7f)}b` }, /control character/);
    bad({ op: 'comment', id: 1, comment: `a${ESC(0x85)}b` }, /control character/);
    bad({ op: 'update', id: 1, fields: { title: 'a\tb' } }, /control character/);
    bad({ op: 'comment', id: 1, comment: `a${String.fromCharCode(0xd800)}b` }, /not valid text/);
    ok({ op: 'comment', id: 1, comment: 'a\nb' });
  });
  test('the lib reuses `hides` and keeps no hidden-character table of its own (source scan)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'mc-ado-request.js'), 'utf8');
    expect(src).toMatch(/require\('\.\/mc-message-request'\)/);
    expect(src).not.toMatch(/HIDDEN_RE|Default_Ignorable_Code_Point|\\p\{Cf\}/);
  });
});

test.describe('#777 case 6: text is plain text, escaped for HTML fields (toHtml)', () => {
  test('the five HTML characters are escaped and a newline becomes <br>', () => {
    expect(K.toHtml('<img src=x onerror=1>')).toBe('&lt;img src=x onerror=1&gt;');
    expect(K.toHtml('a & b\nc')).toBe('a &amp; b<br>c');
    expect(K.toHtml(`"q" 'q'`)).toBe('&quot;q&quot; &#39;q&#39;');
  });
  test('patchOf: update = test /rev first, then each field, then System.History; comment alone has no test; HTML fields are escaped, others raw', () => {
    const v = ok({ op: 'update', id: 7, state: 'Committed', fields: { title: 'A <b>', description: 'x<y', tags: ['p', 'q'], priority: 2 }, comment: 'c & d' });
    const patch = K.patchOf({ op: 'update', rev: 5, fields: Object.entries(v.fields).map(([name, after]) => ({ name, ref: K.FIELDS[name].ref, after })), state: v.state, comment: v.comment });
    expect(patch[0]).toEqual({ op: 'test', path: '/rev', value: 5 });
    expect(patch.slice(1)).toEqual([
      { op: 'add', path: '/fields/System.Title', value: 'A <b>' },
      { op: 'add', path: '/fields/System.Description', value: 'x&lt;y' },
      { op: 'add', path: '/fields/System.Tags', value: 'p; q' },
      { op: 'add', path: '/fields/Microsoft.VSTS.Common.Priority', value: 2 },
      { op: 'add', path: '/fields/System.State', value: 'Committed' },
      { op: 'add', path: '/fields/System.History', value: 'c &amp; d' },
    ]);
    const c = K.patchOf({ op: 'comment', rev: 5, fields: [], state: null, comment: 'hi' });
    expect(c).toEqual([{ op: 'add', path: '/fields/System.History', value: 'hi' }]);
    const cr = K.patchOf({ op: 'create', rev: null, fields: [{ name: 'title', ref: 'System.Title', after: 'T' }], state: null, comment: null });
    expect(cr).toEqual([{ op: 'add', path: '/fields/System.Title', value: 'T' }]);
  });
});

test.describe('#777 case 11: the card text', () => {
  const desc = (extra = {}) => ({ op: 'update', org: 'acme', project: 'Amadeus8Core', workItem: 42, type: 'Bug', rev: 7,
    fields: [{ name: 'title', ref: 'System.Title', after: 'New title' }, { name: 'description', ref: 'System.Description', after: 'line one\nline two' }], state: 'Committed', comment: 'a\nb', ...extra });
  const item = (extra = {}) => ({ id: 42, rev: 7, type: 'Bug', title: 'Old title', state: 'New', project: 'Amadeus8Core',
    fields: { 'System.Title': 'Old title', 'System.Description': '<div>old <b>text</b></div>', 'System.State': 'New' }, ...extra });
  test('the header names org, project, id, type, title and revision; each field has now/after on separate lines', () => {
    const t = K.cardText(desc(), item());
    const L = t.split('\n');
    expect(L[0]).toBe('Azure DevOps acme / Amadeus8Core, work item 42 Bug "Old title" (revision 7)');
    const i = L.indexOf('Title:');
    expect(L.slice(i, i + 3)).toEqual(['Title:', '  now:   "Old title"', '  after: "New title"']);
    expect(L).toContain('State:');
    expect(L).toContain('  now:   "New"');
    expect(L).toContain('  after: "Committed"');
  });
  test('asker-written multi-line text is prefixed `  > ` on every line; so is the tag-stripped before of an HTML field; a markup before warns', () => {
    const L = K.cardText(desc(), item()).split('\n');
    expect(L).toContain('  > line one');
    expect(L).toContain('  > line two');
    expect(L).toContain('  > old text');
    expect(L).toContain('  > a');
    expect(L).toContain('  > b');
    expect(L.some((l) => /replaces the whole Description; its formatting is lost/.test(l))).toBe(true);
    // no server line can be faked by asker text: a line that LOOKS like one is prefixed
    const fake = K.cardText(desc({ comment: 'x\nState:\n  after: "Done"' }), item()).split('\n');
    expect(fake).toContain('  > State:');
    expect(fake).toContain('  >   after: "Done"');
    expect(fake.filter((l) => l === 'State:')).toHaveLength(1);
  });
  test('a title read from ADO holding a newline and a quote arrives one-lined and JSON-quoted; hidden characters in it are removed', () => {
    const t = K.cardText(desc(), item({ title: `x"y\nState:${ESC(0x202e)}z` }));
    expect(t.split('\n')[0]).toBe('Azure DevOps acme / Amadeus8Core, work item 42 Bug "x\\"y State:z" (revision 7)');
  });
  test('a 1600-char before is cut with the count; the after is whole', () => {
    const long = 'w'.repeat(1600);
    const t = K.cardText(desc({ fields: [{ name: 'description', ref: 'System.Description', after: 'n'.repeat(1700).slice(0, 1500) }], state: null, comment: null }),
      item({ fields: { 'System.Description': long } }));
    expect(t).toContain('(100 more characters not shown)');
    expect(t).toContain('n'.repeat(1500));
    expect(t).not.toContain('w'.repeat(1501));
  });
  test('create: says a new item in the project, no `now:`; comment: the comment block only', () => {
    const t = K.cardText({ op: 'create', org: 'acme', project: 'Amadeus8Core', workItem: null, type: 'Bug', rev: null, fields: [{ name: 'title', ref: 'System.Title', after: 'T' }], state: null, comment: null }, null);
    expect(t.split('\n')[0]).toBe('Azure DevOps acme / Amadeus8Core: a new Bug (area and iteration are the project\'s defaults)');
    expect(t).not.toMatch(/now:/);
    expect(t).toContain('  after: "T"');
    const c = K.cardText({ op: 'comment', org: 'acme', project: 'Amadeus8Core', workItem: 42, type: 'Bug', rev: 7, fields: [], state: null, comment: 'hello' }, item());
    expect(c).toMatch(/Comment, added to the history:\n {2}> hello/);
    expect(c).not.toMatch(/now:/);
  });
  test('the before values come from the item: assignedTo shows the name and the sign-in, tags as read', () => {
    const d = desc({ fields: [{ name: 'assignedTo', ref: 'System.AssignedTo', after: 'Dana' }, { name: 'tags', ref: 'System.Tags', after: 'a; b' }], state: null, comment: null });
    const t = K.cardText(d, item({ fields: { 'System.AssignedTo': { displayName: 'Lee', uniqueName: 'lee@example.com' }, 'System.Tags': 'x; y' } }));
    expect(t).toContain('  now:   "Lee <lee@example.com>"');
    expect(t).toContain('  now:   "x; y"');
  });
  test('doesOf is the one sentence; statusOf never carries the text', () => {
    const k = { id: 'a1b2c3d4', cls: 'ado-change', at: NOW, ado: desc(), text: 'SECRET TEXT' };
    expect(K.doesOf(k)).toBe('Approve writes this to acme/Amadeus8Core work item 42 as this server\'s Azure DevOps account, once, if it has not changed since filed; otherwise it is shown to you again.');
    expect(K.doesOf({ ...k, ado: { ...desc(), op: 'create', workItem: null } })).toMatch(/^Approve creates a new Bug in acme\/Amadeus8Core as this server's Azure DevOps account, once\./);
    expect(K.doesOf({ ...k, ado: { ...desc(), op: 'comment' } })).toMatch(/^Approve adds this comment to acme\/Amadeus8Core work item 42 /);
    expect(JSON.stringify(K.statusOf(k, NOW))).not.toMatch(/SECRET|Old title|New title/);
  });
});

test.describe('#777 case 16/24: the outcome table and the status answer', () => {
  const c = (status, json = null, reason = undefined, op = 'update') => K.classifyWrite({ status, json, reason }, op).kind;
  test('classifyWrite, per D14', () => {
    expect(c(200, { id: 5, rev: 8 })).toBe('applied');
    expect(c(200, null)).toBe('maybe');
    for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']) expect(c(0, null, code)).toBe('not-sent');
    expect(c(0, null, 'TimeoutError')).toBe('maybe');
    expect(c(0, null, 'UND_ERR_SOCKET')).toBe('maybe');
    expect(c(0, null, undefined)).toBe('maybe');
    // the io module's own marker: it never left (no organization or token), whatever the reason word is
    expect(K.classifyWrite({ status: 0, json: null, reason: 'config', notSent: true }, 'create').kind).toBe('not-sent');
    expect(K.classifyWrite({ status: 0, json: null, reason: 'config' }, 'create').kind).toBe('maybe');
    expect(c(429)).toBe('down');
    expect(c(503)).toBe('down');
    for (const s of [401, 403, 203, 301, 302, 307]) expect(c(s)).toBe('token');
    expect(c(404)).toBe('gone');
    expect(c(404, null, undefined, 'create')).toBe('refused');
    for (const s of [400, 409, 412]) expect(c(s)).toBe('conflict');
    for (const s of [400, 409, 412]) { expect(c(s, null, undefined, 'comment')).toBe('refused'); expect(c(s, null, undefined, 'create')).toBe('refused'); }
    expect(c(422)).toBe('refused');
    for (const s of [500, 502, 504]) expect(c(s)).toBe('maybe');
  });
  test('adoMessage: ADO\'s own words, cleaned (escape, markers, newlines), cut to 300; never a header', () => {
    const m = K.adoMessage({ message: `bad\u001b[31m value <<<data\nline2 ${'x'.repeat(400)}` });
    expect(m).not.toMatch(/\u001b|<<<|\n/);
    expect(m.length).toBeLessThanOrEqual(300);
    expect(K.adoMessage(null)).toBe('');
    expect(K.adoMessage({ message: 5 })).toBe('');
  });
  test('statusOf: one word per ending, never the text', () => {
    const base = { id: 'a1b2c3d4', cls: 'ado-change', at: NOW, ado: { op: 'update', project: 'P', workItem: 42 } };
    expect(K.statusOf(base, NOW)).toMatchObject({ id: 'a1b2c3d4', op: 'update', project: 'P', workItem: 42, status: 'pending', expiresAt: NOW + R.TTL_MS });
    expect(K.statusOf(base, NOW + R.TTL_MS + 1).status).toBe('expired');
    expect(K.statusOf(base, NOW + R.TTL_MS + 1, true).status).toBe('pending');
    expect(K.statusOf({ ...base, decision: 'approve', outcome: 'applied', result: { rev: 9, created: null } }, NOW)).toMatchObject({ status: 'applied', rev: 9 });
    expect(K.statusOf({ ...base, ado: { ...base.ado, op: 'create', workItem: null }, decision: 'approve', outcome: 'applied', result: { rev: 1, created: 77 } }, NOW)).toMatchObject({ status: 'applied', workItem: 77, created: 77 });
    expect(K.statusOf({ ...base, decision: 'approve', outcome: 'uncertain' }, NOW).status).toBe('uncertain');
    expect(K.statusOf({ ...base, decision: 'retire', outcome: 'changed since filed', next: 'ffeeddcc' }, NOW)).toMatchObject({ status: 'changed', next: 'ffeeddcc' });
    expect(K.statusOf({ ...base, decision: 'retire', outcome: 'already holds this change' }, NOW).status).toBe('changed');
    expect(K.statusOf({ ...base, decision: 'retire', outcome: 'refused by Azure DevOps', note: 'TF401320: Rule Error' }, NOW)).toMatchObject({ status: 'refused', reason: 'TF401320: Rule Error' });
    expect(K.statusOf({ ...base, decision: 'retire', outcome: 'work item gone' }, NOW).status).toBe('refused');
    expect(K.statusOf({ ...base, decision: 'retire', outcome: 'expired' }, NOW).status).toBe('expired');
    expect(K.statusOf({ ...base, decision: 'retire', outcome: 'no longer valid' }, NOW).status).toBe('withdrawn');
    expect(K.statusOf({ ...base, decision: 'dismiss' }, NOW).status).toBe('dismissed');
    const keys = Object.keys(K.statusOf({ ...base, decision: 'approve', outcome: 'applied', result: { rev: 9 }, text: 'T', before: 'b', after: 'a' }, NOW)).sort();
    expect(keys).toEqual(['id', 'op', 'project', 'rev', 'status', 'workItem']);
  });
});

test.describe('#777 case 18/19: duplicates and the allowance', () => {
  const card = (id, ado, extra = {}) => ({ id, cls: 'ado-change', at: NOW - 1000, decision: null, ado, ...extra });
  const upd = { op: 'update', project: 'P', workItem: 5, type: 'Bug', fields: [{ name: 'title', ref: 'System.Title', after: 'T' }], state: null, comment: null };
  const val = (extra = {}) => ({ op: 'update', project: 'P', id: 5, type: null, fields: { title: 'T' }, state: null, comment: null, from: A, ...extra });
  test('the same change pending (any asker) is a duplicate; another value, item, comment or state is not; a decided one is not', () => {
    const cards = { a: card('a', upd) };
    expect(K.pendingDuplicate(cards, val(), NOW).id).toBe('a');
    expect(K.pendingDuplicate(cards, val({ fields: { title: 'U' } }), NOW)).toBeNull();
    expect(K.pendingDuplicate(cards, val({ id: 6 }), NOW)).toBeNull();
    expect(K.pendingDuplicate(cards, val({ comment: 'c' }), NOW)).toBeNull();
    expect(K.pendingDuplicate(cards, val({ state: 'Committed' }), NOW)).toBeNull();
    expect(K.pendingDuplicate({ a: card('a', { ...upd, state: 'In Progress' }) }, val({ state: 'in progress' }), NOW).id).toBe('a'); // the state's case is the type's, not the asker's
    expect(K.pendingDuplicate({ a: card('a', upd, { decision: 'approve', outcome: 'applied' }) }, val(), NOW)).toBeNull();
    expect(K.pendingDuplicate({ a: card('a', upd, { at: NOW - R.TTL_MS - 1 }) }, val(), NOW)).toBeNull(); // expired
    expect(K.pendingDuplicate({ a: { id: 'a', cls: 'close-request', decision: null, ado: upd, at: NOW } }, val(), NOW)).toBeNull(); // other class
  });
  test('a create with the same project/type/title: pending, or decided `uncertain` in the last 24 h, is a duplicate; 25 h ago is not', () => {
    const cr = { op: 'create', project: 'P', workItem: null, type: 'Bug', fields: [{ name: 'title', ref: 'System.Title', after: 'T' }], state: null, comment: null };
    const v = { op: 'create', project: 'P', id: null, type: 'Bug', fields: { title: 'T' }, state: null, comment: null, from: A };
    expect(K.pendingDuplicate({ a: card('a', cr) }, v, NOW).id).toBe('a');
    const unc = (h) => ({ a: card('a', cr, { decision: 'approve', outcome: 'uncertain', decidedAt: NOW - h * 3600_000 }) });
    expect(K.pendingDuplicate(unc(23), v, NOW).id).toBe('a');
    expect(K.pendingDuplicate(unc(25), v, NOW)).toBeNull();
    expect(K.pendingDuplicate({ a: card('a', cr, { decision: 'approve', outcome: 'applied', decidedAt: NOW - 1000 }) }, v, NOW)).toBeNull();
    expect(K.pendingDuplicate({ a: card('a', cr) }, { ...v, fields: { title: 'Other' } }, NOW)).toBeNull();
    // an `update` uncertain 1 h ago is NOT a duplicate (it can be looked at and re-filed); only a create repeats an effect
    expect(K.pendingDuplicate({ a: card('a', upd, { decision: 'approve', outcome: 'uncertain', decidedAt: NOW - 3600_000 }) }, val(), NOW)).toBeNull();
  });
  test('the allowance (the one gate\'s table): the 6th pending -> refused, the 21st in an hour -> refused; a re-card and other classes do not count', () => {
    const mk = (n, extra = {}) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`c${i}`, card(`c${i}`, upd, { at: NOW - 1000, ...extra(i) })]));
    expect(R.rateRefusal(mk(4, () => ({})), NOW, 'ado-change')).toBeNull();
    expect(R.rateRefusal(mk(5, () => ({})), NOW, 'ado-change')).toMatch(/5 Azure DevOps requests already wait/);
    const decided = mk(20, (i) => ({ decision: 'dismiss', at: NOW - 60_000 - i }));
    expect(R.rateRefusal(decided, NOW, 'ado-change')).toMatch(/20 Azure DevOps requests in the last hour/);
    expect(R.rateRefusal(mk(19, () => ({ decision: 'dismiss' })), NOW, 'ado-change')).toBeNull();
    // a D11 re-card is the owner's own change shown again: it is not counted in the hour
    expect(R.rateRefusal(mk(20, () => ({ decision: 'retire', recard: true })), NOW, 'ado-change')).toBeNull();
    const other = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`m${i}`, { id: `m${i}`, cls: 'message', at: NOW - 1000, decision: null }]));
    expect(R.rateRefusal(other, NOW, 'ado-change')).toBeNull();
  });
});

test.describe('#777 holds / already-held (the revision rule)', () => {
  const d = (extra = {}) => ({ op: 'update', fields: [{ name: 'title', ref: 'System.Title', after: 'T' }, { name: 'tags', ref: 'System.Tags', after: 'b; a' }, { name: 'description', ref: 'System.Description', after: 'x < y' }, { name: 'assignedTo', ref: 'System.AssignedTo', after: 'Lee' }, { name: 'priority', ref: 'Microsoft.VSTS.Common.Priority', after: 2 }], state: 'Committed', comment: null, ...extra });
  const f = { 'System.Title': 'T', 'System.Tags': 'a;  b', 'System.Description': 'x &lt; y', 'System.AssignedTo': { displayName: 'Lee', uniqueName: 'lee@e.com' }, 'Microsoft.VSTS.Common.Priority': 2, 'System.State': 'committed' };
  test('every field and the state equal (tags as a set, HTML as escaped, a person by name or sign-in, state ignoring case) -> held', () => {
    expect(K.alreadyHolds(d(), { fields: f })).toBe(true);
    expect(K.alreadyHolds(d(), { fields: { ...f, 'System.Title': 'U' } })).toBe(false);
    expect(K.alreadyHolds(d(), { fields: { ...f, 'System.Tags': 'a' } })).toBe(false);
    expect(K.alreadyHolds(d(), { fields: { ...f, 'System.State': 'New' } })).toBe(false);
    expect(K.alreadyHolds(d(), { fields: { ...f, 'System.Description': 'x < y' } })).toBe(false);
    expect(K.alreadyHolds(d({ fields: [{ name: 'assignedTo', ref: 'System.AssignedTo', after: 'lee@e.com' }], state: null }), { fields: f })).toBe(true);
  });
  test('a comment is never "already held"; a revision holds the change only with its History', () => {
    expect(K.alreadyHolds(d({ comment: 'c' }), { fields: f })).toBe(false);
    expect(K.revisionHolds(d({ comment: 'c & d' }), { fields: { ...f, 'System.History': 'c &amp; d' } })).toBe(true);
    expect(K.revisionHolds(d({ comment: 'c' }), { fields: f })).toBe(false);
    expect(K.revisionHolds(d(), { fields: f })).toBe(true);
  });
});

test.describe('#777 case 28: the write goes through ONE function', () => {
  test('lib/mc-ado-io.js is the only lib that sends a work-item PATCH or a create (POST workitems/$<type>); the filing route holds none', () => {
    const lib = path.join(__dirname, '..', 'lib');
    const holders = fs.readdirSync(lib).filter((f) => f.endsWith('.js') && /method:\s*['"]PATCH['"]|workitems\/\$(?:\$|[A-Za-z])/.test(fs.readFileSync(path.join(lib, f), 'utf8')));
    expect(holders).toEqual(['mc-ado-io.js']);
    const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8').split('\n').filter((l) => l.length < 2000).join('\n');
    expect(server.match(/adoIo\.write\(/g) || []).toHaveLength(1);
    // no work-item PATCH or create written inline in the route layer, whatever client it would go through
    expect(server).not.toMatch(/method:\s*['"](?:PATCH|POST)['"][^\n]*workitems|workitems\/\$(?:\$|[A-Za-z])/);
    const at = server.indexOf('adoIo.write(');
    const fn = server.lastIndexOf('async function mcAdoApprove', at);
    expect(fn).toBeGreaterThan(-1);
    // nothing between the start of mcAdoApprove and the write closes the function: the write is INSIDE it
    expect(server.slice(fn, at)).not.toMatch(/\n}\n/);
  });
});
