'use strict';
// #1021 - the weekly retrospective's pull-request figures: per week, how many WORK ITEMS of the usage
// ledger had a ready pull request, how many got merged, and how many waited for merge at the week's end.
//
// Ready = the item's first non-draft PR, from the time it was OPENED (GitHub gives no ready-for-review
// date); a PR that is a draft now never counts. Merged = the first merge. A batch PR counts each item.
//
// NEVER A PART COUNT. One unreadable answer makes every figure null and is named in `errors` (which
// buys a paid rebuild). A source that no retry can give (no `gh`, no ADO token) is named in
// `notAvailable` instead. No I/O of its own: `gh` and `ado` are injected.
const { weekOf } = require('./usage-week');
const { parseRef, adoPrLinks, adoAuth, httpFetchJson } = require('./tracker-meta');
const { isUnfiledRef } = require('./session-brief');

const PR_LIMIT = 1000; // gh's own default is 30, and GitHub's search stops at 1000
const COMMIT_PAGE = 100;
const COMMIT_PAGES = 10;
const ADO_BATCH = 200; // ids per work-items request, ADO's cap
const ADO_CONCURRENCY = 6;
const LOOKBACK_DAYS = 28; // a PR opened this long before the oldest week may still wait or merge in it
const HOUR_MS = 3600e3;
const DAY_MS = 24 * HOUR_MS;
const PR_FIELDS = 'number,title,body,headRefName,isDraft,createdAt,mergedAt,closedAt';

/** Its message is the short, safe string `errors` gets: never a token, an answer or a thrown text. */
class Unreadable extends Error {}

/** `async (path) => ({status, json})` under the organization's URL; null when ADO is not configured. */
function createAdo({ org, pat, httpGet = httpFetchJson() } = {}) {
  if (!org || !pat) return null;
  const { headers, o } = adoAuth({ org, pat });
  return async (path) => {
    const r = await httpGet(`https://dev.azure.com/${o}/${path}`, headers);
    return { status: r.status, json: r.json };
  };
}

const time = (v) => { const t = typeof v === 'string' ? Date.parse(v) : NaN; return Number.isFinite(t) ? t : null; };

/** One pull request (or commit): the items it carries, when it was ready, merged and closed. */
function change(items, created, merged, closed, what) {
  const ready = time(created);
  if (ready === null) throw new Unreadable(`${what} unreadable`);
  return { items, ready, merged: time(merged), closed: time(closed) };
}

// ---- Which items a text names ----------------------------------------------------------

/** The `#N` of [repo] in [text]: bare, or qualified with its own name. `other/repo#5` is not its #5. */
function numbersIn(text, repo) {
  const out = [];
  for (const m of String(text || '').matchAll(/([\w.&/-]*)#(\d+)(?!\w)/g)) {
    const prefix = m[1].toLowerCase();
    if (prefix === repo || !/[\w&]/.test(prefix)) out.push(Number(m[2]));
  }
  return out;
}

const REF = '[\\w./-]*#\\d+';
const BODY_RE = new RegExp(`\\b(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?|part[ -]of)\\b\\s*:?\\s*(${REF}(?:(?:\\s*,\\s*|\\s+and\\s+)${REF})*)`, 'gi');
// A number opening a path part (feat/1021-x, fix/issue-12). One that goes on as more digits is a date
// or a version (fix/2026-12-07, release/1.222.0), not an item.
const BRANCH_RE = /(?:^|(?<!\d)\/)(?:(?:issue|item|wi|gh|bug)[-_]?)?(\d+)(?=$|[-_/](?!\d))/gi;

function prNumbers(pr, repo) {
  return [
    ...numbersIn(pr.title, repo),
    ...[...String(pr.headRefName || '').matchAll(BRANCH_RE)].map((m) => Number(m[1])),
    ...[...String(pr.body || '').matchAll(BODY_RE)].flatMap((m) => numbersIn(m[1], repo)),
  ];
}

const keysOf = (numbers, repo, known) => [...new Set(numbers.map((n) => `${repo}#${n}`))].filter((k) => known.has(k));

// ---- GitHub ----------------------------------------------------------------------------

async function ghJson(gh, args, what) {
  try { return JSON.parse(await gh(args)); } catch { throw new Unreadable(`${what} unreadable`); }
}
async function ghList(gh, args, what) {
  const v = await ghJson(gh, args, what);
  if (!Array.isArray(v)) throw new Unreadable(`${what} unreadable`);
  return v;
}

/** A repo that has never had a pull request: the owner's commits on the default branch, ready and merged at once. */
async function commitChanges(gh, repo, since, known) {
  const what = `GitHub commits of ${repo}`;
  const user = await ghJson(gh, ['api', 'user'], 'GitHub login');
  // no login would ask for everybody's commits
  if (!user || typeof user.login !== 'string' || !user.login) throw new Unreadable('GitHub login unreadable');
  const out = [];
  for (let page = 1; page <= COMMIT_PAGES; page++) {
    const got = await ghList(gh, ['api', `repos/${repo}/commits?author=${encodeURIComponent(user.login)}&since=${since}T00:00:00Z&per_page=${COMMIT_PAGE}&page=${page}`], what);
    for (const c of got) {
      const by = (c && c.commit) || {};
      const at = by.committer && by.committer.date;
      out.push(change(keysOf(numbersIn(by.message, repo), repo, known), at, at, at, what));
    }
    if (got.length < COMMIT_PAGE) return out;
  }
  throw new Unreadable(`${what}: ${COMMIT_PAGE * COMMIT_PAGES} or more, not read whole`);
}

async function githubChanges(gh, repo, since, known) {
  const what = `GitHub pull requests of ${repo}`;
  const list = await ghList(gh, ['pr', 'list', '-R', repo, '--state', 'all', '--limit', String(PR_LIMIT),
    '--search', `author:@me created:>=${since}`, '--json', PR_FIELDS], what);
  if (list.length >= PR_LIMIT) throw new Unreadable(`${what}: ${PR_LIMIT} or more, not read whole`);
  if (!list.length && !(await ghList(gh, ['pr', 'list', '-R', repo, '--state', 'all', '--limit', '1', '--json', 'number'], what)).length) {
    return commitChanges(gh, repo, since, known);
  }
  return list.filter((p) => !p.isDraft).map((p) => change(keysOf(prNumbers(p, repo), repo, known), p.createdAt, p.mergedAt, p.closedAt, what));
}

// ---- Azure DevOps ----------------------------------------------------------------------

async function adoJson(ado, path, what) {
  let r;
  try { r = await ado(path); } catch { throw new Unreadable(`${what} unreadable`); }
  if (!r || r.status !== 200 || !r.json || typeof r.json !== 'object') {
    throw new Unreadable(`${what} unreadable (HTTP ${Number(r && r.status) || 0})`);
  }
  return r.json;
}

/** `{changes, omitted}`: the owner's own pull requests linked to work items [ids]. */
async function adoChanges(ado, ids) {
  const conn = await adoJson(ado, '_apis/connectionData', 'Azure DevOps identity');
  const me = String((conn.authenticatedUser && conn.authenticatedUser.id) || '').toLowerCase();
  if (!me) throw new Unreadable('Azure DevOps identity unreadable');
  const links = new Map(); // pull request id -> the items linking it
  let omitted = 0;
  for (let i = 0; i < ids.length; i += ADO_BATCH) {
    const what = 'Azure DevOps work items';
    const got = await adoJson(ado, `_apis/wit/workitems?ids=${ids.slice(i, i + ADO_BATCH).join(',')}&$expand=relations&errorPolicy=omit&api-version=7.1`, what);
    if (!Array.isArray(got.value)) throw new Unreadable(`${what} unreadable`);
    for (const wi of got.value) {
      if (!wi) { omitted += 1; continue; } // errorPolicy=omit: deleted, or not ours to read
      // one relation at a time: adoPrLinks keeps only the first 10 of a list
      for (const { prId } of (Array.isArray(wi.relations) ? wi.relations : []).flatMap((rel) => adoPrLinks([rel]))) {
        if (!links.has(prId)) links.set(prId, new Set());
        links.get(prId).add(`ado:${wi.id}`);
      }
    }
  }
  const changes = [];
  const all = [...links];
  const what = 'Azure DevOps pull request';
  for (let i = 0; i < all.length; i += ADO_CONCURRENCY) {
    await Promise.all(all.slice(i, i + ADO_CONCURRENCY).map(async ([prId, items]) => {
      const pr = await adoJson(ado, `_apis/git/pullrequests/${prId}?api-version=7.1`, what);
      if (String((pr.createdBy && pr.createdBy.id) || '').toLowerCase() !== me || pr.isDraft) return;
      // an abandoned PR has a closedDate too: only `completed` is a merge
      const merged = pr.status === 'completed';
      const ended = merged || pr.status === 'abandoned';
      if (ended && time(pr.closedDate) === null) throw new Unreadable(`${what} unreadable`);
      changes.push(change([...items], pr.creationDate, merged ? pr.closedDate : null, ended ? pr.closedDate : null, what));
    }));
  }
  return { changes, omitted };
}

// ---- The figures -----------------------------------------------------------------------

const round = (n) => Math.round(n * 10) / 10;
const median = (sorted) => (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.ceil((sorted.length - 1) / 2)]) / 2;

function weekFigures(byItem, week, nowMs) {
  const end = Math.min(Date.parse(`${week}T00:00:00Z`) + 7 * DAY_MS, nowMs);
  let itemsReady = 0;
  let itemsMerged = 0;
  const ages = [];
  for (const list of byItem.values()) {
    const merges = list.filter((c) => c.merged !== null).map((c) => c.merged);
    const firstMerge = merges.length ? Math.min(...merges) : null;
    // weekOf is UTC: a PR made Monday 00:30 Israel time (Sunday 22:30 UTC) belongs to the week before.
    if (weekOf(Math.min(...list.map((c) => c.ready))) === week) itemsReady += 1;
    if (firstMerge !== null && weekOf(firstMerge) === week) itemsMerged += 1;
    if (firstMerge !== null && firstMerge < end) continue;
    // as of the week's END: what was merged or closed later was still waiting then
    const open = list.filter((c) => c.ready < end && (c.closed === null || c.closed >= end));
    if (open.length) ages.push((end - Math.min(...open.map((c) => c.ready))) / HOUR_MS);
  }
  ages.sort((a, b) => a - b);
  return {
    itemsReady, itemsMerged, itemsWaiting: ages.length,
    waitingMedianH: ages.length ? round(median(ages)) : null,
    waitingOldestH: ages.length ? round(ages[ages.length - 1]) : null,
  };
}

const NO_FIGURES = Object.freeze({ itemsReady: null, itemsMerged: null, itemsWaiting: null, waitingMedianH: null, waitingOldestH: null });

/** `{byWeek: {week: figures}, errors, notAvailable, unattributed}` for the work items in [records]. */
async function prFacts({ records, weeks, now, gh, ado }) {
  const since = weeks.length ? new Date(Date.parse(`${weeks[0]}T00:00:00Z`) - LOOKBACK_DAYS * DAY_MS).toISOString().slice(0, 10) : null;
  // an item untouched since before that is not asked about: a repo long gone would blank every week
  const known = new Set((records || []).filter((r) => r && r.type === 'work-item' && typeof r.item === 'string' && !(since && r.lastDay < since)).map((r) => r.item));
  const repos = new Set();
  const adoIds = [];
  let unattributed = 0;
  for (const key of known) {
    if (isUnfiledRef(key)) continue;
    const r = parseRef(key);
    if (!r || r.unqualified) unattributed += 1; // a bare #N names no repo: never guessed
    else if (r.tracker === 'ado') adoIds.push(r.id);
    else repos.add(`${r.owner}/${r.repo}`);
  }
  const errors = [];
  const notAvailable = [];
  if (repos.size && !gh) notAvailable.push('GitHub pull requests');
  if (adoIds.length && !ado) notAvailable.push('Azure DevOps pull requests');

  const changes = [];
  // with a source missing there is no figure to make, so nothing is read and nothing can ask for a retry
  if (!notAvailable.length && weeks.length) {
    const read = async (what, fn) => {
      try { await fn(); } catch (e) { errors.push(e instanceof Unreadable ? e.message : `${what} unreadable`); }
    };
    for (const repo of repos) {
      await read(`GitHub ${repo}`, async () => { changes.push(...await githubChanges(gh, repo, since, known)); });
    }
    if (adoIds.length) {
      await read('Azure DevOps', async () => {
        const got = await adoChanges(ado, adoIds);
        changes.push(...got.changes);
        unattributed += got.omitted;
      });
    }
  }

  const byItem = new Map();
  for (const c of changes) {
    for (const item of c.items) {
      if (!byItem.has(item)) byItem.set(item, []);
      byItem.get(item).push(c);
    }
  }
  const whole = !errors.length && !notAvailable.length;
  const nowMs = new Date(now).getTime();
  const byWeek = Object.fromEntries(weeks.map((w) => [w, whole ? weekFigures(byItem, w, nowMs) : { ...NO_FIGURES }]));
  return { byWeek, errors, notAvailable, unattributed };
}

module.exports = { prFacts, createAdo };
