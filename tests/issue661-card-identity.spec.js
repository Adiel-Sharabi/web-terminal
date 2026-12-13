// @ts-check
// #661 - a Mission Control card's identity is the QUESTION, not the time of the report that carried
// it. A session re-reports every turn; before this, each report renamed the card, so an answer typed
// on it was refused ("no longer asks that") and a "later" made for it came back.
const { test, expect } = require('@playwright/test');
const B = require('../lib/session-brief');
const { needsYouCard, answeredElsewhere } = require('../lib/mc-subjects');
const { promptRefusal } = require('../lib/safe-prompt');

const T1 = 1_800_000_000_000;
const MIN = 60_000;

const report = (wait) => B.validateReport({ headline: 'h', wait }).report;
const reported = (entry, wait, at) => B.applyReport(entry, report(wait), at);
const cardOf = (wait) => needsYouCard(
  { server: 'S', id: 'x', name: 'n', wait, reason: { kind: 'you', text: wait.what, since: wait.at } }, null, null, null);

test.describe('the same wait re-reported is the same wait', () => {
  test('first-asked time stands; `at` is still the latest report (check-in, session-reason read it)', () => {
    let e = reported(B.emptyEntry(), { on: 'you', what: 'pick a name' }, T1);
    e = reported(e, { on: 'you', what: 'pick a name' }, T1 + MIN);
    expect(e.reported.wait.since).toBe(T1);
    expect(e.reported.wait.at).toBe(T1 + MIN);
  });

  test('a changed wait starts over: words, side, or decision question', () => {
    const decision = (question) => ({ question, context: 'c', options: [{ label: 'a' }, { label: 'b' }] });
    const first = reported(B.emptyEntry(), { on: 'you', what: 'w', decision: decision('Which one?') }, T1);
    for (const next of [{ on: 'you', what: 'other words', decision: decision('Which one?') },
      { on: 'external', what: 'w' },
      { on: 'you', what: 'w', decision: decision('Which other one?') }]) {
      expect(reported(first, next, T1 + MIN).reported.wait.since, JSON.stringify(next)).toBe(T1 + MIN);
    }
  });

  test('a wait a typed prompt cleared and the session asks again is new', () => {
    let e = reported(B.emptyEntry(), { on: 'you', what: 'say done' }, T1);
    e = B.foldHook(e, 'UserPromptSubmit', { prompt: 'done' }, T1 + 1);
    expect(reported(e, { on: 'you', what: 'say done' }, T1 + MIN).reported.wait.since).toBe(T1 + MIN);
  });

  test('a wait stored by an older server (no `since`) keeps its time when re-reported', () => {
    const old = { ...B.emptyEntry(), reported: { items: [], headline: 'h', at: T1, wait: { on: 'you', what: 'w', at: T1 } } };
    expect(reported(old, { on: 'you', what: 'w' }, T1 + MIN).reported.wait.since).toBe(T1);
  });
});

test.describe('the card', () => {
  test('keeps its id and age across re-reports, and gets a new one for a new question', () => {
    const e1 = reported(B.emptyEntry(), { on: 'you', what: 'pick a name' }, T1);
    const e2 = reported(e1, { on: 'you', what: 'pick a name' }, T1 + MIN);
    const e3 = reported(e2, { on: 'you', what: 'pick a colour' }, T1 + 2 * MIN);
    const [a, b, c] = [e1, e2, e3].map((e) => cardOf(e.reported.wait));
    expect(b.id).toBe(a.id);
    expect(b.askedAt).toBe(T1);
    expect(c.id).not.toBe(a.id);
  });

  test('an answer naming the card\'s wait is taken after a re-report, and clears it', () => {
    // The card was drawn from the first report; the session reported again before the answer.
    const first = reported(B.emptyEntry(), { on: 'you', what: 'w' }, T1);
    const card = cardOf(first.reported.wait);
    const e = reported(first, { on: 'you', what: 'w' }, T1 + MIN);
    const ctx = { brief: { reported: e.reported }, now: T1 + 2 * MIN, cfg: {}, expectWaitAt: card.askedAt };
    expect(promptRefusal({}, ctx)).not.toBe('stale');
    expect(B.clearWait(e, card.askedAt).reported.wait).toBeNull();
    // ...and a wait the card does not name is still refused and left standing.
    expect(promptRefusal({}, { ...ctx, expectWaitAt: T1 - 1 })).toBe('stale');
    expect(B.clearWait(e, T1 - 1)).toBeNull();
  });

  test('"answered in another session" still counts from the latest report', () => {
    const e = reported(reported(B.emptyEntry(), { on: 'you', what: 'w' }, T1), { on: 'you', what: 'w' }, T1 + 10 * MIN);
    const node = { server: 'S', id: 'x', name: 'n', items: [], wait: e.reported.wait };
    // A prompt typed below it BEFORE the session last said it still waits settled nothing.
    const child = { server: 'S', id: 'k', name: 'kid', items: [], createdAt: T1 - MIN, promptAt: T1 + 5 * MIN };
    const tree = { descendantsOf: () => [child] };
    expect(answeredElsewhere(cardOf(e.reported.wait), node, { tree, nodes: [node, child] })).toBeNull();
    child.promptAt = T1 + 11 * MIN;
    expect(answeredElsewhere(cardOf(e.reported.wait), node, { tree, nodes: [node, child] })).not.toBeNull();
  });
});
