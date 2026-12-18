// @ts-check
// #732 - Now lists what only the removed Questions page did: the supervisor's owner items that are no
// reported wait (a blocked or unanswered close-out, an unsent draft) and the background agents waiting on
// the person. Pure, from SYNTHETIC rows; lib/mc-needs.js `supervisorNeedCards` / `agentCards`.
const { test, expect } = require('@playwright/test');
const M = require('../lib/mc-subjects');
const N = require('../lib/mc-needs');
const sup = require('../lib/supervisor');

const NOW = 1_800_000_000_000;
const MIN = 60 * 1000;
let n = 0;
const uid = (tag) => `${tag}-0000-4000-8000-${String(++n).padStart(12, '0')}`;
const CONV = 'aaaaaaaa-1111-4222-8333-444444444444';

function row(server, over = {}) {
  return { id: uid('live'), name: 'session', status: 'idle', reason: null, waitingFor: null, cwd: 'C:\\dev\\widgets', server, serverUrl: null,
    lastActivity: NOW - 10 * MIN, brief: { items: [], headline: null, reportAt: NOW - 20 * MIN, wait: null, turnAt: NOW - 30 * MIN },
    spawn: { parentId: null, replaces: [], createdAt: NOW - 120 * MIN }, ...over };
}
const nowOf = ({ rows, supervisor = null, agents = null }) => {
  const nodes = M.sessionNodes({ rows, closed: [], now: NOW });
  const view = M.buildView({ nodes, metaByKey: {}, projects: [], now: NOW, platform: 'win32' });
  return N.buildNow({ nodes, view, supervisor, agents, now: NOW });
};
/** What GET /api/supervisor/state says of [rows]: each session's close-out state and draft, and who needs the owner. */
const supState = (rows, { needs = [], drafts = {} } = {}) => {
  const sessions = rows.map((r) => ({ id: r.id, server: r.server, composerDraft: drafts[r.id] || null,
    ...(needs.find((x) => x.id === r.id) ? { closeoutState: { needs: needs.find((x) => x.id === r.id).why, left: needs.find((x) => x.id === r.id).left, at: needs.find((x) => x.id === r.id).at } } : {}) }));
  return { enabled: true, sessions, needsYou: sessions.filter((s) => s.closeoutState || s.composerDraft).map((s) => s.id) };
};

test.describe('#732 Now: close-out and draft needs of the supervisor', () => {
  test('a blocked close-out and an unsent draft each become an ordinary, non-blocking Now card', () => {
    const a = row('alpha', { name: 'closing' });
    const b = row('beta', { name: 'drafting' });
    const supervisor = supState([a, b], { needs: [{ id: a.id, why: 'blocked', left: 'PR 12 is still open', at: NOW - 40 * MIN }],
      drafts: { [b.id]: { since: NOW - 25 * MIN, release: 'send-or-clear' } } });
    const v = nowOf({ rows: [a, b], supervisor });
    const by = Object.fromEntries(v.answerNow.map((c) => [c.kind, c]));
    expect(Object.keys(by).sort()).toEqual(['closeout', 'draft']);
    expect(by.closeout).toMatchObject({ id: `alpha|${a.id}|closeout:${NOW - 40 * MIN}`, sessionId: a.id, sessionName: 'closing', what: 'Close-out: PR 12 is still open',
      blocking: false, askedAt: NOW - 40 * MIN });
    expect(by.closeout.why.ageMin).toBe(40);
    expect(by.draft).toMatchObject({ id: `beta|${b.id}|draft:${NOW - 25 * MIN}`, sessionId: b.id, what: 'Unsent text in its prompt box: send it or clear it', blocking: false });
    expect(v.answerNow.map((c) => c.rank)).toEqual([1, 2]);
    // They hold nobody up: both sessions still count as moving.
    expect(v.moving.total).toBe(2);
  });

  test('a session that already waits on the person has that wait only: no second card', () => {
    const a = row('alpha', { reason: { kind: 'you', text: 'pick one', since: NOW - 5 * MIN, source: 'reported' }, brief: { items: [], reportAt: NOW - 5 * MIN, turnAt: NOW - 6 * MIN,
      wait: { on: 'you', what: 'pick one', at: NOW - 5 * MIN } } });
    const supervisor = supState([a], { needs: [{ id: a.id, why: 'blocked', left: 'x', at: NOW }], drafts: { [a.id]: { since: NOW - MIN, release: 'send' } } });
    const v = nowOf({ rows: [a], supervisor });
    expect(v.answerNow.map((c) => c.kind)).toEqual(['wait']);
  });

  test('a close-out wins over a draft on the same session; one card per session', () => {
    const a = row('alpha');
    const supervisor = supState([a], { needs: [{ id: a.id, why: 'no-answer', left: 'asked to close out, and no answer came', at: NOW - 3 * MIN }], drafts: { [a.id]: { since: NOW - MIN, release: 'send' } } });
    expect(nowOf({ rows: [a], supervisor }).answerNow.map((c) => c.kind)).toEqual(['closeout']);
  });

  test('no card without the supervisor, when it is off, or for a session that is not listed', () => {
    const a = row('alpha');
    const s = supState([a], { drafts: { [a.id]: { since: NOW - MIN, release: 'send' } } });
    expect(nowOf({ rows: [a], supervisor: null }).answerNow).toEqual([]);
    expect(nowOf({ rows: [a], supervisor: { ...s, enabled: false } }).answerNow).toEqual([]);
    expect(nowOf({ rows: [row('alpha')], supervisor: s }).answerNow).toEqual([]);
  });

  test('a card put off with Later, or held on My to-do, leaves Now like any other and parks nothing', () => {
    const a = row('alpha');
    const supervisor = supState([a], { drafts: { [a.id]: { since: NOW - MIN, release: 'send' } } });
    const nodes = M.sessionNodes({ rows: [a], closed: [], now: NOW });
    const view = M.buildView({ nodes, metaByKey: {}, projects: [], now: NOW, platform: 'win32' });
    const card = N.buildNow({ nodes, view, supervisor, now: NOW }).answerNow[0];
    expect(N.buildNow({ nodes, view, supervisor, later: { [card.id]: { until: NOW + 3_600_000 } }, now: NOW }).answerNow).toEqual([]);
    const t = N.newTodo(card, { id: 't1', text: null, now: NOW });
    expect(t.park).toMatchObject({ state: 'none', why: 'not-blocking' });
    expect(N.buildNow({ nodes, view, supervisor, todos: [t], now: NOW }).answerNow).toEqual([]);
  });

  test('stateOf carries the close-out time the card is named by', () => {
    const a = { id: uid('live'), server: 'alpha', status: 'idle', wait: null, composerDraft: null };
    const out = sup.stateOf({ graph: { nodes: [a], at: NOW, complete: true, servers: [] }, verdicts: {}, journal: [], cfg: { everyMs: 1 }, now: NOW,
      closeout: { ready: [], needs: [{ id: a.id, why: 'blocked', left: 'PR 1 open', at: 77 }], why: {} } });
    expect(out.sessions[0].closeoutState).toEqual({ needs: 'blocked', left: 'PR 1 open', at: 77 });
  });
});

test.describe('#732 Now: background agents waiting on the person', () => {
  const agent = (over = {}) => ({ id: 'ab12cd34', sessionId: CONV, name: 'refactor', cwdTail: 'widgets', state: 'blocked', status: 'waiting', waitingFor: 'approval to delete the old table', startedAt: NOW - 50 * MIN, ...over });

  test('an agent that waits becomes a card; one that does not, none; the session it runs in is named', () => {
    const a = row('alpha', { name: 'host', claudeSessionId: CONV });
    const v = nowOf({ rows: [a], agents: [{ server: 'alpha', serverUrl: null, rows: [agent(), agent({ id: 'ee11ee11', sessionId: null, waitingFor: null })] }] });
    expect(v.answerNow).toHaveLength(1);
    expect(v.answerNow[0]).toMatchObject({ kind: 'agent', server: 'alpha', sessionId: a.id, sessionName: 'refactor - widgets', what: 'approval to delete the old table',
      blocking: false, askedAt: NOW - 50 * MIN, id: `alpha|agent-ab12cd34|agent:${NOW - 50 * MIN}` });
  });

  test('an agent in no listed session has no session to open', () => {
    const v = nowOf({ rows: [], agents: [{ server: 'beta', serverUrl: 'https://beta.example.test', rows: [agent({ sessionId: null })] }] });
    expect(v.answerNow[0]).toMatchObject({ kind: 'agent', sessionId: null, serverUrl: 'https://beta.example.test' });
  });

  test('its session already waits on the person: that wait is the card, not a second', () => {
    const a = row('alpha', { claudeSessionId: CONV, reason: { kind: 'you', text: 'pick', since: NOW - MIN, source: 'reported' },
      brief: { items: [], reportAt: NOW - MIN, turnAt: NOW - 2 * MIN, wait: { on: 'you', what: 'pick', at: NOW - MIN } } });
    const v = nowOf({ rows: [a], agents: [{ server: 'alpha', serverUrl: null, rows: [agent()] }] });
    expect(v.answerNow.map((c) => c.kind)).toEqual(['wait']);
  });

  test('a session of another server with the same conversation id is not the agent\'s session; control chars never reach a card', () => {
    const a = row('beta', { claudeSessionId: CONV });
    const v = nowOf({ rows: [a], agents: [{ server: 'alpha', serverUrl: null, rows: [agent({ waitingFor: 'line one\nline\u0007 two' })] }] });
    expect(v.answerNow[0].sessionId).toBeNull();
    expect(v.answerNow[0].what).toBe('line one line two');
  });

  test('two rows with one id make one card', () => {
    const v = nowOf({ rows: [], agents: [{ server: 'alpha', serverUrl: null, rows: [agent(), agent()] }] });
    expect(v.answerNow).toHaveLength(1);
  });
});

test.describe('#732 a peer\'s agent rows are data: shaped before they reach a card', () => {
  test('non-string, over-long or id-less rows are bounded or dropped', () => {
    const rows = [{ id: { x: 1 }, sessionId: null, waitingFor: 'w' }, { id: 'ok1', name: 'n'.repeat(500), cwdTail: 7, waitingFor: 'w', startedAt: 5 }, { id: 'bad id', waitingFor: 'w' }];
    const cards = N.agentCards({ nodes: [], agents: [{ server: 'beta', serverUrl: null, rows }], subjects: new Map(), owed: new Set(), now: NOW });
    expect(cards).toHaveLength(1);
    expect(cards[0].sessionName.length).toBeLessThanOrEqual(103);
    expect(cards[0].id).toBe('beta|agent-ok1|agent:5');
  });
});
