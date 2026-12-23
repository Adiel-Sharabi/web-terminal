// @ts-check
// One session's tokens, out of the usage ledger (wt_session) and into it (wt_usage), and the short bridge calls around them:
// a cloud chat's report REPLACES its last one and never adds up; wt_read final is the last answer whole; a start may carry a
// name, a pin and no work-item words. Pure rules; the route is in tests/fleet-usage-routes.spec.js, the tools in tests/wt-mcp.spec.js.
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const U = require('../lib/usage-tokens');
const { createUsageStore } = require('../lib/usage-store');
const { createUsageService } = require('../lib/usage-service');
const T = require('../lib/wt-mcp-tools');
const S = require('../lib/mc-start');
const R = require('../lib/mc-start-request');
const { buildReport } = require('../lib/usage-report');
const { localDay } = require('../lib/usage-session');
const { unitsOf } = require('../lib/usage-weights');
const { sessionPrice } = require('../lib/model-prices');

const NOW = Date.UTC(2026, 0, 14, 12);
const DAY = 24 * 60 * 60e3;
const body = (over = {}) => ({ source: 'cloud-chat', id: 'chat_example1', model: 'claude-opus-5-6', input: 100, output: 2000, cacheWrite: 30000, cacheRead: 400000, cost: 1.5, ...over });
const draft = (over, records, now = NOW, origin = 'Alpha') => {
  const p = U.parseExternal(body(over));
  expect(p.error).toBeUndefined();
  const d = U.externalDraft(p.value, records, { origin, now });
  return d && { ...d, origin, seq: 1, at: new Date(now).toISOString() };
};

test.describe('a cloud chat reports its totals', () => {
  test('the body: every count is required and whole; an unknown field, a bad name or a bad cost is refused in words', () => {
    expect(U.parseExternal(body()).value).toEqual({ sid: 'cloud-chat:chat_example1', source: 'cloud-chat', model: 'opus-5-6', usd: 1.5,
      tok: { in: 100, out: 2000, cw: 30000, cr: 400000, cw1h: 30000 } });
    expect(U.parseExternal(body({ cost: undefined })).value.usd).toBeNull();
    for (const [over, word] of [[{ output: undefined }, 'output'], [{ input: -1 }, 'input'], [{ cacheRead: 1.5 }, 'cacheRead'], [{ cacheWrite: '5' }, 'cacheWrite'],
      [{ source: 'A|b' }, 'source'], [{ id: '../x' }, 'id'], [{ id: 'a:bcdefg' }, 'id'], [{ model: '<b>' }, 'model'], [{ model: 'constructor' }, 'model'], [{ model: 'opus' }, 'model'], [{ model: 'opus-5-6; x' }, 'model'], [{ model: 'opus-' + '5'.repeat(80) }, 'model'], [{ cacheRead: U.COUNT_MAX + 1 }, 'cacheRead'], [{ cost: -1 }, 'cost'], [{ cost: NaN }, 'cost'], [{ note: 'x' }, 'unknown field "note"']]) {
      expect(U.parseExternal(body(over)).error, JSON.stringify(over)).toContain(word);
    }
    expect(U.parseExternal(null).error).toBeTruthy();
  });

  test('a repeat replaces: the report counts the newest totals once, whichever server took each one', () => {
    const one = draft({}, []);
    const two = draft({ output: 5000, cost: 2 }, [one], NOW + 60e3, 'Beta');
    const rep = buildReport([one, two], { now: NOW + 120e3, days: 7 });
    expect(rep.totals.sessions).toBe(1);
    expect(rep.totals.unitsM).toBeCloseTo(unitsOf(two.tok) / 1e6, 1);
    expect(two.tok.out).toBe(5000);
    expect(two.start).toBe(one.start);
    expect(draft({ output: 5000, cost: 2 }, [one, two], NOW + 180e3), 'the same totals again write nothing').toBeNull();
  });

  test('a model named like a built-in is a row of the report as any other', () => {
    const d = { ...draft({}, []), models: { constructor: { calls: 1, units: 5e6 } }, units: 5e6, byDay: { [localDay(NOW)]: 5e6 } };
    expect(buildReport([d], { now: NOW, days: 7 }).byModel).toMatchObject([{ model: 'constructor', unitsM: 5 }]);
  });

  test('at most PER_HOUR_MAX reports an hour change the ledger; the same totals again are never refused', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-usage-ext-'));
    let clock = NOW;
    const store = createUsageStore({ dir, origin: 'Alpha', now: () => clock });
    const svc = createUsageService({ store, agentSessions: { bySid: () => null, all: () => [] }, statePath: path.join(dir, '_s.json'), now: () => clock });
    for (let i = 1; i <= U.PER_HOUR_MAX; i++) expect(svc.external(body({ output: i })).changed).toBe(true);
    expect(svc.external(body({ output: 999 }))).toMatchObject({ status: 429 });
    expect(svc.external(body({ output: U.PER_HOUR_MAX })).changed).toBe(false);
    expect(store.head('Alpha')).toBe(U.PER_HOUR_MAX);
    clock += 60 * 60e3;
    expect(svc.external(body({ output: 999 })).changed).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('each day gets what was added on it, and the days always add up to the total, also when it shrinks', () => {
    const one = draft({}, [], NOW - DAY);
    const two = draft({ output: 5000 }, [one]);
    expect(two.byDay).toEqual({ [localDay(NOW - DAY)]: one.units, [localDay(NOW)]: two.units - one.units });
    const less = draft({ output: 1000 }, [two]);
    expect(Object.values(less.byDay).reduce((n, u) => n + u, 0)).toBe(less.units);
    expect(less.byDay[localDay(NOW)]).toBeUndefined();
  });

  test('its own cost stands in only where the price table has no price', () => {
    expect(sessionPrice(draft({}, [])).usd).toBeCloseTo((100 * 4 + 2000 * 20 + 30000 * 8 + 400000 * 0.2) / 1e6, 6);
    expect(sessionPrice(draft({ model: 'madeup-9' }, []))).toMatchObject({ usd: 1.5, unpricedUnits: 0 });
    expect(sessionPrice(draft({ model: 'madeup-9', cost: undefined }, [])).unpricedUnits).toBeGreaterThan(0);
  });
});

test.describe('wt_session shows the tokens of a session', () => {
  const W = 'aaaaaaaa-1111-4111-8111-111111111111';
  const rec = (sid, over = {}) => ({ type: 'session', origin: 'Alpha', seq: 1, at: '2026-01-14T11:30:00.000Z', key: `Alpha|${sid}`, sid, wtId: W,
    tok: { in: 10, out: 1000, cw: 2000, cw1h: 0, cr: 3000 }, units: 1, models: { 'opus-5-6': { calls: 1, units: 1 } }, ...over });

  test('every conversation it ran is added up, one counted twice is not, another session\'s is not, and one with no price leaves the cost out', () => {
    const recs = [rec('s1'), rec('s1', { origin: 'Beta', at: '2026-01-14T11:40:00.000Z' }), rec('s2'), rec('s3', { wtId: 'other' }), rec('s4', { wtId: null })];
    const usd = (10 * 4 + 1000 * 20 + 2000 * 5 + 3000 * 0.2) / 1e6;
    expect(U.tokensOf(recs, W.toUpperCase())).toEqual({ in: 20, out: 2000, cw: 4000, cr: 6000, usd: Math.round(200 * usd) / 100, at: '2026-01-14T11:40:00.000Z' });
    expect(U.tokensOf([rec('s1'), rec('s2', { models: { 'madeup-9': { calls: 1, units: 1 } } })], W).usd).toBeNull();
    expect(U.tokensOf(recs, 'bbbbbbbb')).toBeNull();
    expect(U.tokensOf(recs, '')).toBeNull();
    expect(U.tokensOf([rec('s4', { wtId: null })], undefined)).toBeNull();
  });

  test('one short line; none when the ledger or the server has nothing', () => {
    const t = { in: 5, out: 12000, cw: 345000, cr: 6700000, usd: 1.5, at: new Date(NOW - 12 * 60e3).toISOString() };
    expect(T.tokensLine(t, NOW)).toMatch(/^tokens: out 12k, cache write 345k, cache read 6\.7M, \$1\.50 \(12 ?m\w* ago\)$/);
    expect(T.tokensLine({ ...t, usd: null, out: 950, cw: 999600 }, NOW)).toMatch(/^tokens: out 950, cache write 1\.0M, cache read 6\.7M \(/);
    for (const none of [undefined, null, 'x']) expect(T.tokensLine(none, NOW)).toBeNull();
    const row = { id: W, server: 'Alpha', status: 'idle', name: 'n' };
    expect(T.formatSession(row, [row], { tokens: t }, NOW)).toContain('\ntokens: out 12k');
    expect(T.formatSession(row, [row], {}, NOW)).not.toContain('tokens:');
  });
});

test.describe('wt_read final', () => {
  const row = { id: 'x', status: 'idle' };
  const say = (full, r = row) => T.formatFinal(r, { reply: { text: 'cut', full, at: '2026-01-14T11:00:00Z' } });

  test('the last answer whole, line breaks kept, over the usual cap', () => {
    const long = `# Title\n\n${'word '.repeat(3000)}END`;
    const out = say(long);
    expect(out).toContain(long);
    expect(out.length).toBeGreaterThan(T.CAP);
    expect(T.capText(out, undefined, T.capOf('wt_read', { id: 'x', final: true }))).toBe(out);
    expect(T.capOf('wt_read', { id: 'x' })).toBe(T.CAP);
    expect(T.capOf('wt_session', { final: true })).toBe(T.CAP);
  });

  test('longer than one answer may be: cut, said so, inside the cap, never through a character', () => {
    const out = say('\u{1F600}'.repeat(20000));
    expect(out).toMatch(/first \d+ of 40000 chars/);
    expect(out.length).toBeLessThanOrEqual(T.FINAL_CAP);
    expect(out).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(out.trimEnd().endsWith(T.FENCE_CLOSE)).toBe(true);
  });

  test('a session at work is said to be: what it wrote is not its last word; and none yet is said in one line', () => {
    expect(say('half', { ...row, status: 'working' })).toMatch(/^STILL WORKING/);
    expect(say('done')).toMatch(/^answer /);
    expect(T.formatFinal({ ...row, status: 'working' }, { reply: null })).toBe('no answer since its last prompt (still working)');
  });

  test('final goes alone, and is a boolean', () => {
    expect(T.finalArg({ id: 'x', final: true })).toBe(true);
    expect(T.finalArg({ id: 'x', final: false, limit: 3 })).toBe(false);
    expect(T.finalArg({ id: 'x' })).toBe(false);
    expect(() => T.finalArg({ id: 'x', final: 'yes' })).toThrow(/true or false/);
    expect(() => T.finalArg({ id: 'x', final: true, limit: 3 })).toThrow(/leave limit out/);
  });
});

test.describe('a start with a name, a pin and no work item', () => {
  const FROM = '0b0e1d2c-3a4b-4c5d-8e6f-7a8b9c0d1e2f';
  const projects = [{ id: 'widgets', name: 'Widgets', match: { paths: ['C:/x'], repos: ['acme/widgets'] } }];
  const parse = (over) => S.parseStart({ project: 'widgets', server: 'alpha', brief: 'Count the parts', typed: true, ...over }, { projects, parseRef: () => null });

  test('wt_start sends them, the request keeps them, and the card says each', () => {
    const args = { project: 'widgets', machine: 'alpha', task: 'Count the parts', name: 'Parts', favourite: true, noItem: true };
    const { body: b } = T.startArgs(args, FROM);
    expect(b).toEqual({ project: 'widgets', server: 'alpha', task: 'Count the parts', name: 'Parts', favorite: true, noItem: true, from: FROM });
    const { start } = R.parseRequest(b).value;
    expect(start).toMatchObject({ name: 'Parts', favorite: true, noItem: true });
    const c = R.cardOf(start, { project: 'widgets', projectName: 'Widgets', server: 'alpha', command: 'claude' }, null);
    const facts = R.requestView({ cls: 'start', at: NOW, ...c }, '').facts.map((f) => f.label);
    expect(facts).toEqual(['Machine', 'Project', 'Name', 'Favorite', 'Work item', 'Task']);
    expect(T.startArgs({ project: 'widgets', machine: 'alpha', task: 't' }, FROM).body).toEqual({ project: 'widgets', server: 'alpha', task: 't', from: FROM });
    expect(() => T.startArgs({ request: 'abcdef12', name: 'x' }, FROM)).toThrow(/not both/);
  });

  test('a name the card could not show, and a flag that is no flag, are refused', () => {
    for (const name of ['a\nb', `a${String.fromCodePoint(0x202e)}b`]) {
      expect(R.parseRequest({ project: 'p', server: 'h', task: 't', name, from: FROM }).error).toContain('name');
    }
    expect(parse({ favorite: 'yes' }).error).toContain('favorite');
    expect(parse({ noItem: 1 }).error).toContain('noItem');
    expect(parse({ name: 'x'.repeat(101) }).error).toContain('name');
  });

  test('noItem leaves the work-item words out and nothing else: a start with no Approve still says that the owner has not read it', () => {
    const plan = (over, alone) => { const p = S.startPlan(parse(over).value, { command: 'claude', typable: true, alone }); return p.firstPrompt || p.autoCommand; };
    expect(plan({}, true)).toContain('work item');
    const bare = plan({ noItem: true }, true);
    expect(bare).not.toContain('work item');
    expect(bare).toContain('the owner has not read it: ask them before anything that cannot be undone');
    expect(bare).toMatch(/Do the task: Count the parts"$/);
    expect(S.startPlan(parse({ name: 'Parts' }).value, { command: 'claude', typable: true }).name).toBe('Parts');
    expect(parse({ favorite: true }).value.favorite).toBe(true);
    expect(parse({}).value).not.toHaveProperty('favorite');
  });
});
