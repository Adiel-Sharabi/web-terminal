// #1021 - the weekly retrospective's pull-request figures. Pure: `gh` and `ado` are fakes, every
// repo, number and login is made up. No server.
const { test, expect } = require('@playwright/test');
const { prFacts, createAdo } = require('../lib/usage-pr-facts');

const W1 = '2026-03-02'; // a Monday
const W2 = '2026-03-09';
const W3 = '2026-03-16';
const WEEKS = [W1, W2, W3];
const NOW = Date.parse('2026-03-19T00:00:00Z');
const REPO = 'acme/widgets';
const ME = 'aaaaaaaa-0000-0000-0000-000000000001';

const items = (...keys) => keys.map((item) => ({ type: 'work-item', item }));
const pr = (title, createdAt, more = {}) => ({
  number: 900, title, body: '', headRefName: 'topic', isDraft: false, createdAt, mergedAt: null, closedAt: null, ...more,
});
const merged = (at) => ({ mergedAt: at, closedAt: at });

/** A gh that answers from `repos[name] = {prs, any, commits}` and records every call. */
function fakeGh(repos) {
  const calls = [];
  const gh = async (args) => {
    calls.push(args);
    if (args[0] === 'api' && args[1] === 'user') return JSON.stringify({ login: 'somebody' });
    if (args[0] === 'api') {
      const u = new URL(args[1], 'https://x/');
      const name = u.pathname.split('/').slice(2, 4).join('/');
      const page = Number(u.searchParams.get('page'));
      return JSON.stringify((repos[name].commits || []).slice((page - 1) * 100, page * 100));
    }
    const repo = repos[args[args.indexOf('-R') + 1]];
    if (!args.includes('--search')) return JSON.stringify(repo.any || (repo.prs || []).slice(0, 1));
    // like the real one: 30 unless told otherwise
    const limit = args.includes('--limit') ? Number(args[args.indexOf('--limit') + 1]) : 30;
    return JSON.stringify((repo.prs || []).slice(0, limit));
  };
  gh.calls = calls;
  return gh;
}

const link = (id) => ({ rel: 'ArtifactLink', url: `vstfs:///Git/PullRequestId/proj%2Frepo%2F${id}` });
const adoPr = (creationDate, more = {}) => ({ createdBy: { id: ME }, creationDate, status: 'active', isDraft: false, ...more });

/** An ado that answers work items (`wis[id]` = linked PR ids) and pull requests (`prs[id]`). */
function fakeAdo(wis, prs, override = () => null) {
  const calls = [];
  const ado = async (path) => {
    calls.push(path);
    const forced = override(path);
    if (forced) return forced;
    if (path.startsWith('_apis/connectionData')) return { status: 200, json: { authenticatedUser: { id: ME } } };
    if (path.startsWith('_apis/wit/workitems')) {
      const ids = /ids=([\d,]+)/.exec(path)[1].split(',').map(Number);
      return { status: 200, json: { value: ids.map((id) => (wis[id] ? { id, relations: wis[id].map(link) } : null)) } };
    }
    const id = /pullrequests\/(\d+)/.exec(path)[1];
    return prs[id] ? { status: 200, json: prs[id] } : { status: 404, json: null };
  };
  ado.calls = calls;
  return ado;
}

const run = (records, { gh = null, ado = null, weeks = WEEKS, now = NOW } = {}) => prFacts({ records, weeks, now, gh, ado });
const column = (got, name) => Object.values(got.byWeek).map((w) => w[name]);
const allNull = (got) => Object.values(got.byWeek).every((w) => Object.values(w).every((v) => v === null));

test('ready, merged and waiting per week, a batch PR counting each item', async () => {
  const gh = fakeGh({
    [REPO]: {
      prs: [
        pr('one and two (#1, #2)', '2026-03-03T00:00:00Z', merged('2026-03-11T00:00:00Z')),
        pr('three (#3)', '2026-03-04T00:00:00Z'),
        pr('again (#3)', '2026-03-10T00:00:00Z'),
        pr('not in the ledger (#77)', '2026-03-04T00:00:00Z'),
      ],
    },
  });
  const got = await run([...items(`${REPO}#1`, `${REPO}#2`, `${REPO}#3`), ...items(`${REPO}#1`), { type: 'other', item: `${REPO}#77` }], { gh });
  expect(got.errors).toEqual([]);
  expect(column(got, 'itemsReady')).toEqual([3, 0, 0]);
  expect(column(got, 'itemsMerged')).toEqual([0, 2, 0]);
  // W1's end: all three wait (1 and 2 merged later). W3 ends at `now`.
  expect(column(got, 'itemsWaiting')).toEqual([3, 1, 1]);
  expect(got.byWeek[W1]).toMatchObject({ waitingMedianH: 144, waitingOldestH: 144 });
  expect(got.byWeek[W3]).toMatchObject({ waitingMedianH: 360, waitingOldestH: 360 });
  const list = gh.calls[0];
  expect(list[list.indexOf('--search') + 1]).toBe('author:@me created:>=2026-02-02');
});

test('a draft never counts, and a follow-up PR of a merged item does not make it wait', async () => {
  const gh = fakeGh({
    [REPO]: {
      prs: [
        pr('#1', '2026-03-03T00:00:00Z', { isDraft: true }),
        pr('#2', '2026-03-03T00:00:00Z', merged('2026-03-04T00:00:00Z')),
        pr('#2 follow-up', '2026-03-05T00:00:00Z'),
      ],
    },
  });
  const got = await run(items(`${REPO}#1`, `${REPO}#2`), { gh });
  expect(column(got, 'itemsReady')).toEqual([1, 0, 0]);
  expect(column(got, 'itemsWaiting')).toEqual([0, 0, 0]);
  expect(got.byWeek[W1].waitingMedianH).toBeNull();
});

test('1: the list asks for a large limit, and a filled answer is unreadable, never a part count', async () => {
  const gh = fakeGh({ [REPO]: { prs: Array.from({ length: 40 }, (_, i) => pr(`#${i + 1}`, '2026-03-03T00:00:00Z')) } });
  const got = await run(items(...Array.from({ length: 40 }, (_, i) => `${REPO}#${i + 1}`)), { gh });
  expect(got.byWeek[W1].itemsReady).toBe(40);
  const limit = Number(gh.calls[0][gh.calls[0].indexOf('--limit') + 1]);
  expect(limit).toBeGreaterThanOrEqual(1000);

  const full = fakeGh({ [REPO]: { prs: Array.from({ length: limit }, () => pr('#1', '2026-03-03T00:00:00Z')) } });
  const over = await run(items(`${REPO}#1`), { gh: full });
  expect(allNull(over)).toBe(true);
  expect(over.errors).toEqual([`GitHub pull requests of ${REPO}: ${limit} or more, not read whole`]);
});

test('2: a thrown gh makes every figure null, with no token or answer in the error', async () => {
  const good = fakeGh({ [REPO]: { prs: [pr('#1', '2026-03-03T00:00:00Z')] } });
  const gh = async (args) => {
    if (args.includes('acme/gadgets')) throw new Error('token ghp_secret rejected');
    return good(args);
  };
  const got = await run(items(`${REPO}#1`, 'acme/gadgets#2'), { gh });
  expect(Object.keys(got.byWeek)).toEqual(WEEKS);
  expect(allNull(got)).toBe(true);
  expect(got.errors).toEqual(['GitHub pull requests of acme/gadgets unreadable']);
  expect(got.notAvailable).toEqual([]);

  const garbage = await run(items(`${REPO}#1`), { gh: async () => '<html>sign in</html>' });
  expect(allNull(garbage)).toBe(true);
  expect(garbage.errors).toHaveLength(1);
});

test('2: a non-200 from ADO, or one failed PR read, makes every figure null', async () => {
  const wis = { 5: [11, 12] };
  const prs = { 11: adoPr('2026-03-03T00:00:00Z'), 12: adoPr('2026-03-03T00:00:00Z') };
  const gh = fakeGh({ [REPO]: { prs: [pr('#1', '2026-03-03T00:00:00Z')] } });
  const records = items('ado:5', `${REPO}#1`);
  expect((await run(records, { gh, ado: fakeAdo(wis, prs) })).byWeek[W1].itemsReady).toBe(2);
  for (const part of ['connectionData', 'wit/workitems', 'pullrequests/12']) {
    for (const status of [0, 203, 302, 500]) {
      const ado = fakeAdo(wis, prs, (p) => (p.includes(part) ? { status, json: { message: 'secret body' } } : null));
      const got = await run(records, { gh, ado });
      expect(allNull(got), `${part} ${status}`).toBe(true);
      expect(got.errors).toHaveLength(1);
      expect(got.errors[0]).toContain(`(HTTP ${status})`);
      expect(got.errors[0]).not.toContain('secret');
    }
  }
  const signIn = fakeAdo(wis, prs, (p) => (p.includes('wit/workitems') ? { status: 200, json: null } : null));
  expect(allNull(await run(records, { gh, ado: signIn }))).toBe(true);
});

test('3: a source that cannot be had is not available, not an error', async () => {
  const gh = fakeGh({ [REPO]: { prs: [pr('#1', '2026-03-03T00:00:00Z')] } });
  const noAdo = await run(items('ado:5', `${REPO}#1`), { gh });
  expect(allNull(noAdo)).toBe(true);
  expect(noAdo.notAvailable).toEqual(['Azure DevOps pull requests']);
  expect(noAdo.errors).toEqual([]);

  const noGh = await run(items(`${REPO}#1`), {});
  expect(allNull(noGh)).toBe(true);
  expect(noGh.notAvailable).toEqual(['GitHub pull requests']);
  expect(noGh.errors).toEqual([]);

  // no ADO item in the ledger: ADO is not needed
  const got = await run(items(`${REPO}#1`), { gh });
  expect(got.notAvailable).toEqual([]);
  expect(got.byWeek[W1].itemsReady).toBe(1);
  // and no GitHub item: gh is not needed
  expect((await run(items('ado:5'), { ado: fakeAdo({ 5: [] }, {}) })).notAvailable).toEqual([]);
});

test('4: omitted work items are unattributed, not a crash', async () => {
  const ado = fakeAdo({ 5: [11] }, { 11: adoPr('2026-03-03T00:00:00Z') });
  const got = await run(items('ado:5', 'ado:6', 'ado:7'), { ado });
  expect(got.errors).toEqual([]);
  expect(got.unattributed).toBe(2);
  expect(got.byWeek[W1].itemsReady).toBe(1);
});

test('5: the 11th pull request of a work item still counts', async () => {
  const ids = Array.from({ length: 11 }, (_, i) => 100 + i);
  const prs = Object.fromEntries(ids.map((id) => [id, adoPr('2026-03-03T00:00:00Z', { status: 'abandoned', closedDate: '2026-03-04T00:00:00Z' })]));
  prs[110] = adoPr('2026-03-10T00:00:00Z', { status: 'completed', closedDate: '2026-03-11T00:00:00Z' });
  const got = await run(items('ado:5'), { ado: fakeAdo({ 5: ids }, prs) });
  expect(column(got, 'itemsMerged')).toEqual([0, 1, 0]);
});

test('ADO: only my own PRs, only completed is merged, ids in batches of 200', async () => {
  const wis = { 1: [11], 2: [12], 3: [13], 4: [14], 5: [15, 11] };
  const prs = {
    11: adoPr('2026-03-03T00:00:00Z', { status: 'completed', closedDate: '2026-03-10T00:00:00Z' }),
    12: adoPr('2026-03-03T00:00:00Z', { status: 'abandoned', closedDate: '2026-03-10T00:00:00Z' }),
    13: adoPr('2026-03-03T00:00:00Z', { createdBy: { id: 'bbbbbbbb-0000-0000-0000-000000000002' } }),
    14: adoPr('2026-03-03T00:00:00Z', { isDraft: true }),
    15: adoPr('2026-03-04T00:00:00Z'),
  };
  const ado = fakeAdo(wis, prs);
  const got = await run(items(...Array.from({ length: 201 }, (_, i) => `ado:${i + 1}`)), { ado });
  expect(column(got, 'itemsReady')).toEqual([3, 0, 0]); // 1, 2, 5
  expect(column(got, 'itemsMerged')).toEqual([0, 2, 0]); // 11 carries 1 and 5
  expect(column(got, 'itemsWaiting')).toEqual([3, 0, 0]);
  expect(ado.calls.filter((p) => p.includes('wit/workitems'))).toHaveLength(2);
  expect(ado.calls.filter((p) => p.includes('pullrequests/11?'))).toHaveLength(1);
});

test('6: a bare #N is unattributed, never guessed and never counted twice', async () => {
  const gh = fakeGh({ [REPO]: { prs: [pr('#1', '2026-03-03T00:00:00Z')] } });
  const got = await run([...items('#1', `${REPO}#1`, '#2'), ...items('#2', '#0')], { gh });
  expect(got.byWeek[W1].itemsReady).toBe(1);
  expect(got.unattributed).toBe(2);
});

test('7: another repo\'s #5, a longer number, a date and a version are not items', async () => {
  const at = '2026-03-03T00:00:00Z';
  const count = async (fields, number) => {
    const gh = fakeGh({ [REPO]: { prs: [pr('tidy', at, fields)] } });
    return (await run(items(`${REPO}#${number}`), { gh })).byWeek[W1].itemsReady;
  };
  expect(await count({ body: 'Fixes other/repo#5' }, 5)).toBe(0);
  expect(await count({ title: 'port of other/repo#5' }, 5)).toBe(0);
  expect(await count({ body: `Fixes ${REPO}#5` }, 5)).toBe(1);
  expect(await count({ body: 'see #5' }, 5)).toBe(0); // a mention is not a claim
  for (const body of ['closes #5', 'Resolved: #5', 'Part of #5', 'fixes #4, #5', 'fix #4 and #5']) expect(await count({ body }, 5), body).toBe(1);
  expect(await count({ body: 'fixes #123' }, 12)).toBe(0);
  expect(await count({ title: 'tidy (#123)' }, 12)).toBe(0);
  for (const headRefName of ['feat/1021-x', '1021-x', 'fix/issue-1021', 'bug/1021']) expect(await count({ headRefName }, 1021), headRefName).toBe(1);
  for (const n of [2026, 12, 7]) {
    expect(await count({ headRefName: 'fix/2026-12-07' }, n), `date ${n}`).toBe(0);
    expect(await count({ headRefName: 'snap/2026/12/07' }, n), `path date ${n}`).toBe(0);
  }
  for (const n of [1, 222]) expect(await count({ headRefName: 'release/1.222.0' }, n), `version ${n}`).toBe(0);
});

test('8: a week is the UTC one', async () => {
  // Monday 9 March 00:30 in Israel is Sunday 22:30 UTC: the week before
  const gh = fakeGh({ [REPO]: { prs: [pr('#1', '2026-03-08T22:30:00Z', merged('2026-03-08T22:45:00Z'))] } });
  const got = await run(items(`${REPO}#1`), { gh });
  expect(column(got, 'itemsReady')).toEqual([1, 0, 0]);
  expect(column(got, 'itemsMerged')).toEqual([1, 0, 0]);
});

test('9: a PR closed unmerged in a later week was ready, and waited until it closed', async () => {
  const gh = fakeGh({
    [REPO]: {
      prs: [
        pr('#1', '2026-03-03T00:00:00Z', { closedAt: '2026-03-17T00:00:00Z' }),
        pr('#2', '2026-03-04T00:00:00Z', { closedAt: '2026-03-05T00:00:00Z' }),
      ],
    },
  });
  const got = await run(items(`${REPO}#1`, `${REPO}#2`), { gh });
  expect(column(got, 'itemsReady')).toEqual([2, 0, 0]);
  expect(column(got, 'itemsWaiting')).toEqual([1, 1, 0]);
  expect(column(got, 'itemsMerged')).toEqual([0, 0, 0]);
});

test('a repo that never had a pull request is read from my commits', async () => {
  const commit = (message, date) => ({ commit: { message, committer: { date } } });
  const gh = fakeGh({ [REPO]: { commits: [commit('fix the thing (#1)', '2026-03-10T00:00:00Z'), commit('see other/repo#2', '2026-03-10T00:00:00Z')] } });
  const got = await run(items(`${REPO}#1`, `${REPO}#2`), { gh });
  expect(column(got, 'itemsReady')).toEqual([0, 1, 0]);
  expect(column(got, 'itemsMerged')).toEqual([0, 1, 0]);
  expect(column(got, 'itemsWaiting')).toEqual([0, 0, 0]);
  expect(gh.calls.some((a) => String(a[1]).startsWith(`repos/${REPO}/commits?author=somebody&since=2026-02-02`))).toBe(true);

  // a repo whose PRs are all older than the window is NOT read from commits
  const old = fakeGh({ [REPO]: { prs: [], any: [{ number: 1 }], commits: [commit('#1', '2026-03-10T00:00:00Z')] } });
  expect((await run(items(`${REPO}#1`), { gh: old })).byWeek[W2].itemsReady).toBe(0);
  expect(old.calls.some((a) => a[0] === 'api')).toBe(false);

  const many = fakeGh({ [REPO]: { commits: Array.from({ length: 1000 }, () => commit('#1', '2026-03-10T00:00:00Z')) } });
  expect(allNull(await run(items(`${REPO}#1`), { gh: many }))).toBe(true);
});

test('an item long untouched is not asked about, so a repo long gone blanks nothing', async () => {
  const gh = fakeGh({ [REPO]: { prs: [pr('one (#1)', '2026-03-03T00:00:00Z')] } });
  const records = [
    { type: 'work-item', item: `${REPO}#1`, lastDay: '2026-03-03' },
    { type: 'work-item', item: 'acme/gone#4', lastDay: '2025-11-02' },
  ];
  const got = await run(records, { gh });
  expect(got.errors).toEqual([]);
  expect(column(got, 'itemsReady')).toEqual([1, 0, 0]);
  expect(gh.calls.some((a) => a.includes('acme/gone'))).toBe(false);
});

test('createAdo: null unless configured, else a GET under the organization', async () => {
  expect(createAdo({ org: 'acme' })).toBeNull();
  expect(createAdo({ pat: 'p' })).toBeNull();
  const seen = [];
  const ado = createAdo({ org: 'acme', pat: 'p', httpGet: async (url, headers) => { seen.push([url, headers.Authorization]); return { status: 200, json: { a: 1 }, headers: {} }; } });
  expect(await ado('_apis/connectionData')).toEqual({ status: 200, json: { a: 1 } });
  expect(seen).toEqual([['https://dev.azure.com/acme/_apis/connectionData', `Basic ${Buffer.from(':p').toString('base64')}`]]);
});
