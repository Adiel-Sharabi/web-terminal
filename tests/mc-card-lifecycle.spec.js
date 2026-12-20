// @ts-check
// #718 - the server's part of the one card lifecycle: every card says when the session last said it
// waits (`saidAt`, the report "not taken" is judged on), an action card names the PRs Done can check
// (`checks`), the pure verdict Done takes from their lookups, and the companion's `card` UI event (a fold
// or a return, names only). Pure, from SYNTHETIC fixtures.
const { test, expect } = require('@playwright/test');
const M = require('../lib/mc-subjects');
const N = require('../lib/mc-needs');
const usageLog = require('../lib/usage-log');

const NOW = 1_800_000_000_000;
const MIN = 60 * 1000;
const SID = '11111111-2222-4333-8444-555555555555';
const node = (over = {}) => ({ id: SID, server: 'alpha', serverUrl: null, name: 'worker', origin: { kind: 'github', owner: 'acme', repo: 'app' }, ...over });

test.describe('#718 saidAt: the latest time the session said it waits', () => {
  test('a reported wait keeps its id from `since` and says its latest `at`; a re-report moves saidAt only', () => {
    const first = M.needsYouCard(node({ wait: { on: 'you', what: 'pick', since: NOW - 10 * MIN, at: NOW - 10 * MIN } }), null, null, null);
    const again = M.needsYouCard(node({ wait: { on: 'you', what: 'pick', since: NOW - 10 * MIN, at: NOW - 1 * MIN } }), null, null, null);
    expect(again.id).toBe(first.id);
    expect(first.saidAt).toBe(NOW - 10 * MIN);
    expect(again.saidAt).toBe(NOW - 1 * MIN);
    expect(again.askedAt).toBe(NOW - 10 * MIN);
  });
  test('a prompt on screen says when it came up; an ask and a possible ask say when they were asked', () => {
    const q = M.needsYouCard(node({ waitingFor: 'question', promptSince: NOW - 2 * MIN }), null, null, null);
    expect(q.saidAt).toBe(NOW - 2 * MIN);
    const a = M.askCard(node(), { question: 'which db?', at: NOW - 3 * MIN, options: [{ label: 'pg' }, { label: 'sqlite' }] }, null, null, null);
    expect(a.saidAt).toBe(NOW - 3 * MIN);
  });
});

test.describe('#718 checks: the PRs Done on an action card can check', () => {
  const action = (w, over) => M.needsYouCard(node({ wait: { on: 'you', kind: 'action', at: NOW, ...w }, ...over }), null, null, null);
  test('the wait target and "PR #N" / "PRs #N and #M" in the words, bare numbers in the session repo, each once', () => {
    const c = action({ what: 'review and merge PRs #703 and #717', steps: ['then land PR other/lib#5', 'merge PR #703 again'],
      target: { kind: 'pr', provider: 'github', repo: 'acme/app', number: 703 } });
    expect(c.kind).toBe('action');
    expect(c.checks).toEqual([
      { kind: 'pr', provider: 'github', repo: 'acme/app', number: 703, label: 'PR #703' },
      { kind: 'pr', provider: 'github', repo: 'acme/app', number: 717, label: 'PR #717' },
      { kind: 'pr', provider: 'github', repo: 'other/lib', number: 5, label: 'PR other/lib#5' },
    ]);
  });
  test('only a PR the words say to merge or land is checked: "try the build of PR #703" promises no merge', () => {
    expect(action({ what: 'try the build of PR #703 on the tablet' }).checks).toEqual([]);
    expect(action({ what: 'test PR #703 on the tablet', steps: ['open the app', 'check the Now tab'] }).checks).toEqual([]);
    expect(action({ what: 'test PR #703 on the tablet. Then merge PR #717' }).checks.map((x) => x.number)).toEqual([717]);
    expect(action({ what: 'squash-merge PR #9', where: 'GitHub' }).checks.map((x) => x.number)).toEqual([9]);
    expect(action({ what: 'PR #11 lands once you approve it' }).checks.map((x) => x.number)).toEqual([11]);
    // A dot inside owner/repo.name#N is not the end of a clause.
    expect(action({ what: 'merge PR acme/app.js#4' }).checks.map((x) => x.repo)).toEqual(['acme/app.js']);
    // "Emerge" or "landscape" are not the verbs.
    expect(action({ what: 'the landscape view of PR #8 should emerge' }).checks).toEqual([]);
  });
  test('a bare #N with no GitHub origin names nothing checkable; an issue is not a PR; at most five', () => {
    expect(action({ what: 'merge PR #12' }, { origin: null }).checks).toEqual([]);
    expect(action({ what: 'close issue #12 and #13' }).checks).toEqual([]);
    expect(action({ what: 'merge PRs #1, #2, #3, #4, #5, #6 and #7' }).checks.map((x) => x.number)).toEqual([1, 2, 3, 4, 5]);
    // An ADO PR target is checked as it is.
    expect(action({ what: 'approve it', target: { kind: 'pr', provider: 'ado', repo: 'Core/am8', number: 9 } }).checks)
      .toEqual([{ kind: 'pr', provider: 'ado', repo: 'Core/am8', number: 9, label: 'PR Core/am8#9' }]);
  });
  test('only an action carries checks', () => {
    expect(M.needsYouCard(node({ wait: { on: 'you', what: 'merge PR #3?', at: NOW } }), null, null, null).checks).toBeUndefined();
  });
});

test.describe('#718 the Done Must Be True Rule: the verdict on the lookups', () => {
  const pr = (n) => ({ kind: 'pr', provider: 'github', repo: 'acme/app', number: n, label: `PR #${n}` });
  test('merged everywhere passes; open or closed unmerged refuses with the reason; unread PRs are named, not refused', () => {
    expect(N.doneCheckVerdict([pr(1)], [{ kind: 'gh-pr', json: { state: 'MERGED' } }])).toEqual({ ok: true, unchecked: [] });
    expect(N.doneCheckVerdict([pr(703), pr(717)], [{ kind: 'gh-pr', json: { state: 'OPEN' } }, { kind: 'gh-pr', json: { state: 'OPEN' } }]))
      .toEqual({ ok: false, reason: 'Still open: PR #703, PR #717' });
    expect(N.doneCheckVerdict([pr(1), pr(2)], [{ kind: 'gh-pr', json: { state: 'MERGED' } }, { kind: 'gh-pr', json: { state: 'CLOSED' } }]))
      .toEqual({ ok: false, reason: 'Closed without merging: PR #2' });
    expect(N.doneCheckVerdict([pr(1), pr(2)], [{ state: 'unknown' }, { kind: 'gh-pr', json: { state: 'MERGED' } }]))
      .toEqual({ ok: true, unchecked: ['PR #1'] });
    expect(N.doneCheckVerdict([], [])).toEqual({ ok: true, unchecked: [] });
  });
  test('ADO: completed is merged, active is open, abandoned is closed', () => {
    expect(N.prOutcome({ kind: 'ado-pr', json: { status: 'completed' } })).toBe('merged');
    expect(N.prOutcome({ kind: 'ado-pr', json: { status: 'active' } })).toBe('open');
    expect(N.prOutcome({ kind: 'ado-pr', json: { status: 'abandoned' } })).toBe('closed');
    expect(N.prOutcome({ ok: false, status: 401 })).toBe('unknown');
    expect(N.prOutcome({ kind: 'gh-checks', json: {} })).toBe('unknown');
  });
});

test.describe('#718 the card UI event: every fold and return, names only', () => {
  test('a card step is kept with its slugs; a card id, a bad slug or a missing state is never kept', () => {
    const T = Date.parse('2026-12-17T10:00:00Z');
    const out = usageLog.uiBatchRecords({ device: { kind: 'tablet', platform: 'android', app: '1.130.0' }, events: [
      { type: 'card', at: T, session: SID, kind: 'decision', from: 'answered', to: 'open', reason: 'not-taken' },
      { type: 'card', at: T, session: 'alpha|x|wait:1', kind: 'wait', from: 'open', to: 'later', reason: 'Later Ended!' },
      { type: 'card', at: T, session: SID, kind: 'wait', from: 'open' },
    ] }, { src: 'dev', server: 'alpha', now: T });
    expect(out.dropped).toBe(1);
    expect(out.records).toEqual([
      expect.objectContaining({ event: 'card', session: SID, kind: 'decision', from: 'answered', to: 'open', reason: 'not-taken' }),
      expect.objectContaining({ event: 'card', session: null, kind: 'wait', from: 'open', to: 'later', reason: null }),
    ]);
  });
});
