// @ts-check
// #1021 - the retrospective's pull-request figures and account lines, wired: what lib/usage-pr-facts.js
// and the hourly account rows say reaches the scorecard and both pages, and never the model.
const { test, expect } = require('@playwright/test');
const retro = require('../lib/usage-retro');
const art = require('../lib/retro-artifact');

const WEEK = '2026-12-07';
const NOW = Date.parse('2026-12-15T09:00:00Z');
const HOUR = 36e5;
const DAY = 24 * HOUR;
const FROM = Date.parse(`${WEEK}T00:00:00Z`);
const RESET = FROM + 3 * DAY;

const records = [
  { type: 'work-item', key: 'A|item|o/r#1', origin: 'A', item: 'o/r#1', first: '2026-12-08T08:00:00Z', done: null, lastDay: '2026-12-08', sessions: [] },
  { type: 'session', origin: 'A', sid: 's1', wtId: 'w1', project: 'r', start: '2026-12-08T08:00:00Z', end: '2026-12-08T09:00:00Z', units: 8e6, byDay: { '2026-12-08': 8e6 }, cls: 'interactive' },
];
const gh = async (args) => {
  if (args[0] === 'pr' && args.includes('-R')) {
    return JSON.stringify([{ number: 2, title: 'work (#1)', body: '', headRefName: 'feat/1-x', isDraft: false, createdAt: '2026-12-08T10:00:00Z', mergedAt: null, closedAt: null }]);
  }
  return '[]';
};
const rows = [
  { t: FROM, account: 'first@x.test', used: 40, reset: RESET },
  { t: FROM + 2 * DAY, account: 'first@x.test', used: 55, reset: RESET },
  { t: RESET + HOUR, account: 'first@x.test', used: 5, reset: RESET + 7 * DAY },
];
const build = (io = {}) => retro.buildRetro(WEEK, { records, now: NOW, gh, model: null, previous: null, waiting: null, limit: null, accounts: () => rows, ...io });
const of = (data, id) => data.card.find((m) => m.id === id);

test.describe('#1021 the retrospective lines', () => {
  test('a ready pull request and an account week reach the scorecard and the page', async () => {
    const data = await build();
    expect(of(data, 'items_ready').value).toBe(1);
    expect(of(data, 'items_merged').value).toBe(0);
    expect(of(data, 'items_waiting').value).toBe(1);
    expect(of(data, 'units_per_ready').value).toBe(8);
    expect(data.pullRequests).toMatchObject({ itemsWaiting: 1, unattributed: 0 });
    expect(data.accounts).toEqual([{ account: 'first@x.test', gained: 20, used: 5 }]);
    const html = retro.renderHtml(data);
    expect(html).toContain('Waiting for a merge');
    expect(html).toContain('Claude accounts');
    expect(html, 'an account is named by what stands before the @').not.toContain('@x.test');
    const model = art.artifactModel({ retro: data, series: [] });
    expect(model.accounts).toEqual([{ name: 'first', gained: 20, used: 5 }]);
    expect(model.kpis.map((k) => k.id)).toEqual(expect.arrayContaining(['items_ready', 'items_waiting', 'units_per_ready', 'management_share']));
    expect(JSON.stringify(model)).not.toContain('@x.test');
  });

  test('an unreadable source is an error a rebuild can mend; a missing one is named and not rebuilt for', async () => {
    const failed = await build({ gh: async (args) => { if (args.includes('-R')) throw new Error('boom'); return '[]'; } });
    expect(of(failed, 'items_ready').value).toBeNull();
    expect(failed.sources.githubErrors.join(' ')).toContain('o/r');
    expect(retro.needsBuild(failed, NOW + 2 * HOUR)).toBe(true);

    const noAdo = await build({ records: [...records, { ...records[0], key: 'A|item|ado:5', item: 'ado:5' }] });
    expect(of(noAdo, 'items_ready').value).toBeNull();
    expect(noAdo.sources.notAvailable).toEqual(['Azure DevOps pull requests']);
    expect(noAdo.sources.githubErrors).toEqual([]);
    expect(retro.renderHtml(noAdo)).toContain('Not available: Azure DevOps pull requests');
  });

  test('two accounts with one local part are told apart, and an unknown end of week is said', async () => {
    expect(retro.accountNames(['a@x.test', 'b@x.test'])).toEqual(['a', 'b']);
    expect(retro.accountNames(['a@one.test', 'a@two.test', 'b@x.test'])).toEqual(['a@one', 'a@two', 'b']);
    expect(retro.accountNames(['a@one.test', 'a@one.example'])).toEqual(['a@one.test', 'a@one.example']);
    const data = await build();
    data.accounts = [{ account: 'a@one.test', gained: 3, used: null }, { account: 'a@two.test', gained: 1, used: 4 }];
    const page = retro.renderHtml(data);
    expect(page).toContain('a@one');
    expect(page).toContain('<span class="dim">not recorded</span>');
    expect(art.artifactModel({ retro: data, series: [] }).accounts.map((a) => [a.name, a.used])).toEqual([['a@one', null], ['a@two', 4]]);
  });

  test('an Azure DevOps error is not printed as GitHub\'s', async () => {
    const data = await build();
    data.sources.githubErrors = ['CI runs: timed out', 'GitHub pull requests of o/r unreadable', 'Azure DevOps pull request unreadable (HTTP 500)'];
    expect(retro.renderHtml(data)).toContain('GitHub: CI runs: timed out. GitHub pull requests of o/r unreadable. Azure DevOps pull request unreadable (HTTP 500).');
  });

  test('no account record is no section, and the model is never told an account', async () => {
    expect((await build({ accounts: () => null })).accounts).toBeNull();
    expect((await build({ accounts: () => [] })).accounts).toBeNull();
    let asked = '';
    await build({ model: async (prompt) => { asked = prompt; return { ok: false, reason: 'no' }; } });
    expect(asked).toContain('ready');
    expect(asked).not.toContain('first@x.test');
  });
});
