// @ts-check
// #763 - what the owner lets the Duet bridge do with no Approve per request (lib/mc-no-approve.js, config `mc.withoutApprove`):
// a message to a running session, a hot restart, a start and a close, each its own switch. Off unless the config lists it; only for the
// bridge's own scoped credential; never an Azure DevOps change; a message never into a question or a permission prompt on the screen, and
// always under a tag that says it is not the owner's word (nor their answer, where the session waits for one); a close never of what only
// the owner may decide. One that cannot be done ends and says why: it never becomes a card. What went this way stays on record.
const { test, expect } = require('@playwright/test');
const crypto = require('crypto');
const http = require('http');
const fs = require('fs');
const path = require('path');
const A = require('../lib/mc-no-approve');
const R = require('../lib/mc-start-request');
const M = require('../lib/mc-message-request');
const H = require('../lib/mc-restart-request');
const SP = require('../lib/safe-prompt');
const C = require('../lib/supervisor-cases');
const B = require('../lib/session-brief');
const K = require('../lib/mc-close-request');
const S = require('../lib/mc-start');
const CO = require('../lib/closeout');
const { classifyUserTurn, USER_KINDS, DUET_PROMPT_TAG, DUET_ASK_PROMPT_TAG, DUET_ANSWER_PROMPT_TAG, SUPERVISOR_PROMPT_TAG } = require('../lib/user-turn');
const { wakeCause } = require('../lib/usage-wake');
const { formatSend, formatStart, formatClose } = require('../lib/wt-mcp-tools');
const { bootRig, DONE } = require('./mc-request-rig');
const { until, sleep } = require('./supervisor-rig');

const BOTH = { withoutApprove: ['message', 'hot-restart'] };
const ALL = { withoutApprove: ['message', 'hot-restart', 'start', 'close'] };
const NOW = 1_000_000_000_000;

test.describe('#763 without Approve: the rules (pure)', () => {
  const duet = R.askerOf(null, 'scoped:azure:duet-bridge');
  const ok = { mc: BOTH, asker: duet, scoped: true };

  test('nothing goes alone unless the config names it, and an Azure DevOps change never does', () => {
    for (const mc of [null, undefined, {}, { withoutApprove: true }, { withoutApprove: 'message' }, { withoutApprove: ['*', 'all', 'close-request', 'restart-request', 'ado-change', 'ado', 'restart', 'cold-restart'] }]) {
      expect(A.allowedBy(mc), JSON.stringify(mc)).toEqual([]);
      for (const cls of Object.keys(R.REQUEST_CLASSES)) expect(A.goesAlone(cls, { ...ok, mc }), `${cls} ${JSON.stringify(mc)}`).toBe(false);
    }
    const all = { withoutApprove: [...Object.keys(R.REQUEST_CLASSES), ...A.ALLOWED] };
    expect(Object.keys(R.REQUEST_CLASSES).filter((cls) => A.goesAlone(cls, { ...ok, mc: all })).sort()).toEqual(['close-request', 'message', 'restart-request', 'start']);
    // Each name is its own switch.
    const lets = { message: 'message', 'hot-restart': 'restart-request', start: 'start', close: 'close-request' };
    for (const [name, cls] of Object.entries(lets)) {
      const mc = { withoutApprove: [name] };
      expect(Object.keys(R.REQUEST_CLASSES).filter((c) => A.goesAlone(c, { ...ok, mc })), name).toEqual([cls]);
      expect(Object.keys(R.REQUEST_CLASSES).filter((c) => A.stillAllowed(c, mc)), name).toEqual([cls]);
    }
  });

  test('only the bridge\'s own scoped credential: never a session that calls itself one, never another token', () => {
    expect(A.goesAlone('message', ok)).toBe(true);
    expect(A.goesAlone('message', { ...ok, scoped: false })).toBe(false);
    expect(A.goesAlone('message', { ...ok, asker: R.askerOf({ id: 'x', name: 'duet-bridge' }, 'scoped:other') })).toBe(false);
    expect(A.goesAlone('message', { ...ok, asker: null })).toBe(false);
  });

  test('the owner\'s own answer is its own switch: `message` never covers it, and it covers nothing else', () => {
    expect([A.messageKind({ answer: true }), A.messageKind({}), A.messageKind(null)]).toEqual(['answer', 'message', 'message']);
    expect(A.goesAlone('answer', ok), 'message alone').toBe(false);
    expect(A.goesAlone('answer', { ...ok, mc: ALL }), 'all four others').toBe(false);
    const mc = A.withAnswers(ALL, true);
    expect(A.goesAlone('answer', { ...ok, mc })).toBe(true);
    expect(A.goesAlone('answer', { ...ok, mc, scoped: false })).toBe(false);
    expect(A.goesAlone('answer', { ...ok, mc, asker: R.askerOf(null, 'scoped:other') })).toBe(false);
    const only = A.withAnswers({ startCommand: 'x' }, true);
    expect(only).toEqual({ startCommand: 'x', withoutApprove: ['answer'] });
    for (const cls of Object.keys(R.REQUEST_CLASSES)) expect(A.goesAlone(cls, { ...ok, mc: only }), cls).toBe(false);
    expect(A.withAnswers(A.withAnswers(ALL, true), true).withoutApprove, 'never twice').toEqual([...ALL.withoutApprove, 'answer']);
    expect(A.withAnswers(A.withAnswers(ALL, true), false)).toEqual(ALL);
    for (const bad of [null, 'x', [], { withoutApprove: 'message' }]) expect(A.withAnswers(bad, false).withoutApprove).toEqual([]);
  });

  test('only a device the owner signed in on may turn it', () => {
    const yes = [{ mode: 'cookie', label: 'x' }, { mode: 'bearer', label: 'companion' }, { mode: 'bearer', label: 'client:companion' }];
    const no = [null, {}, { mode: 'scoped', label: 'scoped:companion' }, { mode: 'scoped', label: 'companion' }, { mode: 'bearer', label: 'bearer' }, { mode: 'bearer' },
      { mode: 'bearer', label: 'client:wt-mcp' }, { mode: 'bearer', label: 'cluster:beta' }, { mode: 'bearer', label: 'cluster:companion' }, { mode: 'bearer', label: 'my companion' }];
    expect(yes.map(A.ownerDevice)).toEqual(yes.map(() => true));
    expect(no.map(A.ownerDevice)).toEqual(no.map(() => false));
  });

  test('a relayed answer says who carried it, reads as a system turn (to an older worker too), and keeps the full quiet period', () => {
    const p = SP.promptOf({ text: 'yes, go ahead', tag: 'duet-answer' });
    expect(p).toEqual({ prompt: `${DUET_ANSWER_PROMPT_TAG} yes, go ahead`, relayed: true });
    expect(DUET_ANSWER_PROMPT_TAG).toMatch(/owner's answer, relayed by Claude from Duet/);
    expect(DUET_ANSWER_PROMPT_TAG.startsWith(SUPERVISOR_PROMPT_TAG)).toBe(true);
    expect(classifyUserTurn(p.prompt)).toMatchObject({ kind: USER_KINDS.SYSTEM, from: 'Your answer, relayed by Duet', body: 'yes, go ahead' });
    expect(wakeCause(p.prompt)).toBe('message');
    const waiting = { reported: { wait: { on: 'you', what: 'may I?', at: NOW } } };
    expect(SP.promptFor(p, waiting), 'it IS the answer: never the "not their answer" tag').toBe(p.prompt);
    const room = Number(/at most (\d+) bytes/.exec(SP.tooLongToMark('x', true, true))[1]);
    expect(SP.promptOf({ text: 'y'.repeat(room), tag: 'duet-answer' }).prompt).toBeTruthy();
    expect(SP.promptOf({ text: 'y'.repeat(room + 1), tag: 'duet-answer' }).error).toBeTruthy();
  });

  test('the tag says it is not the owner\'s word, is a system turn, and leaves the message its own words', () => {
    expect(DUET_PROMPT_TAG).toContain('not the owner\'s approval');
    const p = SP.promptOf({ text: 'run the tests', tag: 'duet', owner: true });
    expect(p).toEqual({ prompt: `${DUET_PROMPT_TAG} run the tests`, owner: true, notOwner: true, askPrompt: `${DUET_ASK_PROMPT_TAG} run the tests` });
    for (const t of [p.prompt, p.askPrompt]) expect(classifyUserTurn(t)).toMatchObject({ kind: USER_KINDS.SYSTEM, from: 'Claude from Duet', body: 'run the tests' });
    expect(DUET_ASK_PROMPT_TAG).toContain('NOT the owner\'s answer');
    expect(SP.promptOf({ text: 'x', tag: 'supervisor' })).not.toHaveProperty('notOwner');
  });

  test('a session that waits on the owner: it goes under the tag that says it is not their answer, and every other refusal stands', () => {
    const row = { status: 'idle', agent: 'claude', agentReady: true };
    const brief = (on) => ({ reported: { wait: { on, what: 'may I do the cold restart?', at: NOW - 1000 } } });
    const ctx = { now: NOW, startedAt: NOW - 3600e3, cfg: null, owner: true };
    const p = SP.promptOf({ text: 'look at the log', tag: 'duet' });
    expect(SP.promptFor(p, brief('you'))).toBe(`${DUET_ASK_PROMPT_TAG} look at the log`);
    expect(SP.promptFor(p, brief('self'))).toBe(`${DUET_PROMPT_TAG} look at the log`);
    expect(SP.promptFor(SP.promptOf({ text: 'yes' }), brief('you')), 'the owner\'s own word keeps its tag').toBe('[web-terminal supervisor] yes');
    // Too long for that tag: refused there, never typed unmarked.
    const long = SP.promptOf({ text: 'y'.repeat(450), tag: 'duet' });
    expect(long).toMatchObject({ notOwner: true, askPrompt: null });
    expect(SP.promptRefusal(row, { ...ctx, brief: brief('you'), unmarked: true })).toBe('owner-wait');
    expect(SP.promptRefusal(row, { ...ctx, brief: brief('you') })).not.toBe('owner-wait');
    expect(SP.promptRefusal(row, { ...ctx, brief: brief('self'), unmarked: true })).not.toBe('owner-wait');
    for (const [over, why] of [[{ status: 'waiting' }, 'waiting'], [{ blockedPrompt: { id: 'x' } }, 'blocked-prompt'], [{ inMenu: true }, 'menu']]) {
      expect(SP.promptRefusal({ ...row, .../** @type {any} */ (over) }, { ...ctx, brief: brief('you') }), String(why)).toBeTruthy();
    }
    // A decision it holds for the owner while it works on, and a question its last reply put without reporting it, count too.
    const held = { reported: { wait: { on: 'done' }, asks: [{ question: 'delete the old data?' }] } };
    const loose = { reported: {}, possibleAsk: { text: 'Should I delete the old data?', at: NOW - 1000 } };
    for (const b of [held, loose]) {
      expect(SP.promptFor(p, b), JSON.stringify(b)).toBe(`${DUET_ASK_PROMPT_TAG} look at the log`);
      expect(SP.promptRefusal(row, { ...ctx, brief: b, unmarked: true }), JSON.stringify(b)).toBe('owner-wait');
    }
    expect([{ openAsks: 1 }, { openAsks: 0, possibleAsk: true }, { openAsks: 0 }].map((x) => A.waitsOnOwner({ wait: { on: 'done' }, ...x }))).toEqual([true, true, false]);
    expect(M.waitsOut('owner-wait', NOW, NOW), 'waiting cannot make the text shorter').toBe(false);
  });

  test('what the session asked the owner stays open behind such a message, through the turn it starts', () => {
    const ask = { question: 'delete the old data?', at: NOW };
    const e = { ...B.emptyEntry(), reported: { wait: { on: 'you', what: 'x', at: NOW }, asks: [ask] }, possibleAsk: { text: 'Should I delete the old data?', at: NOW } };
    const typed = (prompt) => { const x = B.foldHook(e, 'UserPromptSubmit', { prompt }, NOW + 1); return B.applyPossibleAsk(B.foldHook(x, 'Stop', {}, NOW + 2), 'Done, the log is clean.', NOW + 3); };
    const after = typed(`${DUET_ASK_PROMPT_TAG} look at the log`);
    expect(after.reported).toMatchObject({ wait: { on: 'you' }, asks: [ask] });
    expect(after.reported.asks[0]).not.toHaveProperty('maybeAnswered');
    expect(after.possibleAsk).toMatchObject({ text: 'Should I delete the old data?' });
    expect(B.waitsForOwner(after)).toBe(true);
    // The next turn's reply is judged as any is, and a person's own prompt ends it.
    const next = B.foldHook(after, 'UserPromptSubmit', { prompt: '<task-notification>x' }, NOW + 5);
    expect(B.applyPossibleAsk(B.foldHook(next, 'Stop', {}, NOW + 6), 'All good.', NOW + 7)).not.toHaveProperty('possibleAsk');
    expect(typed('yes, delete it')).not.toHaveProperty('possibleAsk');
  });

  test('a session whose own turn is over takes a message though its helpers still run; one in its turn does not', () => {
    const row = { status: 'working', agent: 'claude', agentReady: true };
    const ctx = { now: NOW, startedAt: NOW - 3600e3, cfg: null, owner: true, brief: {} };
    expect(SP.promptRefusal(row, { ...ctx, turnOver: true })).not.toBe('not-idle');
    expect(SP.promptRefusal(row, ctx)).toBe('not-idle');
    for (const [over, why] of [[{ inMenu: true }, 'menu'], [{ blockedPrompt: { id: 'x' } }, 'blocked-prompt'], [{ waitingFor: 'approval' }, 'waiting'], [{ compacting: true }, 'compacting'], [{ status: 'waiting' }, 'not-idle']]) {
      expect(SP.promptRefusal({ ...row, .../** @type {any} */ (over) }, { ...ctx, turnOver: true }), String(why)).toBe(why);
    }
    expect(M.scanBlock({ status: 'working', turnAt: 5, stoppedAt: 9 })).toBe(null);
    expect(M.scanBlock({ status: 'working', turnAt: 9, stoppedAt: 5 })).toBe('not-idle');
    expect(M.scanBlock({ status: 'working', turnAt: 5, stoppedAt: 9, composerDraft: {} })).toBe('draft');
    expect(M.scanBlock({ status: 'waiting', turnAt: 5, stoppedAt: 9 })).toBe('waiting');
  });

  test('what goes alone and what waits for the owner are counted apart: neither stops the other', () => {
    const many = (n, extra) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, { cls: 'message', at: NOW - 1000, decision: null, ...extra }]));
    const max = R.REQUEST_CLASSES.message;
    const waits = many(max.pending, { stopped: { at: NOW - 1000 } });
    expect(R.rateRefusal(waits, NOW, 'message')).toMatch(/already wait for the owner/);
    expect(R.rateRefusal(waits, NOW, 'message', true)).toBe(null);
    const held = many(max.pending + 5, { sending: { at: NOW, why: 'not-idle' }, sendingBy: A.BY });
    expect([R.rateRefusal(held, NOW, 'message'), R.rateRefusal(held, NOW, 'message', true)]).toEqual([null, null]);
    const sent = many(max.perHourAlone, { decision: 'approve', withoutApprove: true });
    expect(R.rateRefusal(sent, NOW, 'message', true)).toMatch(/in the last hour/);
    expect(R.rateRefusal(sent, NOW, 'message')).toBe(null);
    const starting = Object.fromEntries([1, 2, 3].map((i) => [i, { cls: 'start', at: NOW, decision: null, applying: NOW, applyingBy: A.BY }]));
    expect(R.rateRefusal(starting, NOW, 'start', true)).toMatch(/are being carried out/);
    const closing = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [i, { cls: 'close-request', at: NOW, decision: null, closing: NOW, closingBy: A.BY }]));
    expect(R.rateRefusal(closing, NOW, 'close-request', true)).toBe(null);
    for (const [cls, c] of Object.entries(R.REQUEST_CLASSES)) expect(Number.isInteger(c.perHourAlone), cls).toBe(cls !== 'ado-change');
  });

  test('a start with no Approve: its agent is told that the owner has not read the task; the model asked for is the one that runs', () => {
    const v = { project: { name: 'Widgets' }, subjects: [], hunt: false, brief: 'Count the files', typed: true };
    const plan = (alone) => S.startPlan(v, { command: 'claude', typable: true, alone });
    expect(plan(true).autoCommand || '').toContain('the owner has not read it: ask them before anything that cannot be undone');
    expect(plan(false).autoCommand).not.toContain('has not read it');
    const cmd = (model, startCommand) => S.startCommandFor({ startCommand }, model);
    expect(cmd('fable', 'claude --verbose')).toEqual({ command: 'claude --model fable --verbose' });
    expect(cmd(null, 'claude --verbose')).toEqual({ command: 'claude --verbose' });
    expect(cmd('opus', 'claude --model opus')).toEqual({ command: 'claude --model opus' });
    expect(cmd('opus', 'claude --model sonnet').error).toMatch(/starts every session with model sonnet/);
    expect(cmd('opus', 'echo').error).toMatch(/no claude call/);
    const projects = [{ id: 'w', name: 'W', match: { repos: [], paths: ['/tmp'] } }];
    const parse = (model) => S.parseStart({ project: 'w', server: 'a', brief: 'x', typed: true, model }, { projects, parseRef: () => null });
    expect(parse('fable').value.model).toBe('fable');
    expect(parse(undefined).value).not.toHaveProperty('model');
    for (const bad of ['--print', 'a b', 'x;rm', 5]) expect(parse(bad).error, String(bad)).toMatch(/model must be/);
    const r = R.parseRequest({ project: 'w', server: 'a', task: 'x', model: 'fable' }, { scoped: true });
    expect(r.value.start.model).toBe('fable');
    const card = R.cardOf(r.value.start, { project: 'w', projectName: 'W', server: 'a', command: 'claude --model fable' }, null, 'scoped:duet-bridge', true);
    expect(R.requestView({ cls: 'start', at: NOW, ...card }, null).facts).toContainEqual({ label: 'Model', value: 'fable' });
  });

  test('a close the owner did not press for: a favorite, one they turned down and unsaved work stay theirs; the gate holds the rest', () => {
    const n = { id: 's1', favorite: false, handedOff: null };
    expect(K.ownersCall(n, {})).toBe(null);
    expect(K.ownersCall({ ...n, favorite: true }, {})).toBe('favorite');
    for (const cls of ['close-request', 'close']) expect(K.ownersCall(n, { a: { cls, sessionId: 's1', decision: 'dismiss' } }), cls).toBe('dismissed');
    expect(K.ownersCall(n, { a: { cls: 'close-request', sessionId: 's2', decision: 'dismiss' }, b: { cls: 'message', sessionId: 's1', decision: 'dismiss' }, c: { cls: 'close-request', sessionId: 's1', decision: 'retire' } })).toBe(null);
    const left = (h) => K.ownersCall({ ...n, handedOff: { to: 's9', because: null, after: false, ...h } }, {});
    expect([left({}), left({ because: 'still-busy' }), left({ because: 'unsaved-work' }), left({ because: 'a branch is not pushed' }), left({ after: true })]).toEqual(['unsaved', null, 'unsaved', 'unsaved', 'unsaved']);
    expect(K.ownersCall({ ...n, possibleAsk: true }, {}), 'a question it put and did not report').toBe('open-asks');
    for (const why of ['favorite', 'dismissed', 'unsaved', 'not-allowed-now', 'open-asks', 'old-server']) expect(K.aloneText(why)).toMatch(/^Not closed: /);
    expect(K.aloneText('constructor')).toBe(null);
    const base = { row: { status: 'idle', clients: 1 }, brief: { reported: { wait: { on: 'done' } }, closeout: { state: 'clean', askedAt: 1, at: 5 } }, by: 'human', viewers: 1, favorite: false,
      work: [], hold: false, handoff: null, closeoutAt: 5, typing: false };
    const gate = (over, owner = { waive: [], turnAt: null, alone: true }) => CO.closeRefusal({ ...base, owner, ...over });
    expect(gate({})).toBe(null);
    expect([gate({ favorite: true }), gate({ typing: true }), gate({ draft: true }), gate({ work: [1] }), gate({ children: 1 }), gate({ closeoutAt: undefined })]).toEqual(['favorite', 'typing', 'draft', 'live-work', 'live-child', 'stale']);
    expect(gate({ waitsOnOwner: true }), 'a question asked since the scan').toBe('open-asks');
    const pressed = { waive: [], turnAt: null };
    expect(gate({ waitsOnOwner: true }, pressed)).toBe(null);
    expect([gate({ favorite: true }, pressed), gate({ typing: true }, pressed)], 'the owner\'s own press waives both').toEqual([null, null]);
  });

  test('the journal keeps that no Approve was pressed: under way, decided, and in what the caller and the owner read', () => {
    const card = { id: 'aaaa0001', cls: 'message', sessionId: 's', server: 'beta', name: 'parser', text: 'go on', at: NOW, decision: null, askedBy: 'k', asker: { name: 'scoped:duet-bridge', duet: true } };
    const s = C.foldCases([{ event: 'card', card, at: NOW }, { event: 'sending', cardId: card.id, by: A.BY, why: 'not-idle', at: NOW + 1 }]);
    const k = s.cards[card.id];
    expect(A.isAlone(k)).toBe(true);
    expect(M.statusOf(k, NOW + 2)).toMatchObject({ status: 'pending', approved: true, withoutApprove: true, waitsFor: 'not-idle' });
    expect(C.cardView(k, null).request.said).toMatch(/^No Approve needed, as you set it\./);
    C.foldCases([{ event: 'decided', cardId: card.id, decision: 'approve', by: A.BY, outcome: 'delivered', at: NOW + 3 }], s);
    expect(M.statusOf(k, NOW + 4)).toMatchObject({ status: 'sent', withoutApprove: true });
    expect(C.cardView(k, null).withoutApprove).toBe(true);
    // One the owner approved says nothing of the kind.
    const o = C.foldCases([{ event: 'card', card, at: NOW }, { event: 'sending', cardId: card.id, by: 'companion', why: 'not-idle', at: NOW + 1 }]);
    expect(C.cardView(o.cards[card.id], null).request.said).toMatch(/^Approved\./);
    C.foldCases([{ event: 'decided', cardId: card.id, decision: 'approve', by: 'companion', outcome: 'delivered', at: NOW + 3 }], o);
    expect(M.statusOf(o.cards[card.id], NOW + 4)).not.toHaveProperty('withoutApprove');
    // One that could not be sent ended: its asker reads why, and nothing waits for the owner. One the server died in keeps who let it through.
    const b = C.foldCases([{ event: 'card', card, at: NOW }, { event: 'sending', cardId: card.id, by: A.BY, why: 'busy', at: NOW + 1 }, { event: 'retired', cardId: card.id, reason: 'menu', note: 'Not sent. A menu is open.', at: NOW + 2 }]);
    const back = M.statusOf(b.cards[card.id], NOW + 3);
    expect(back).toMatchObject({ status: 'withdrawn', reason: 'menu', said: 'Not sent. A menu is open.', withoutApprove: true });
    expect(formatSend(back, NOW + 3)).toMatch(/NOT SENT \(menu\)\. It will not be tried again\.\n<<<data why, in the server's words\nNot sent\. A menu is open\./);
    // A start and a close the same way.
    const start = { id: 'aaaa0002', cls: 'start', sessionId: null, server: 'beta', start: { server: 'beta', project: 'w' }, at: NOW, decision: null };
    const run = C.foldCases([{ event: 'card', card: { ...start }, at: NOW }, { event: 'applying', cardId: start.id, by: A.BY, at: NOW + 1 }]);
    expect(C.ownerItems(run, NOW + 2), 'nothing for the owner while it runs').toEqual([]);
    const st = (...ev) => R.statusOf(C.foldCases([{ event: 'card', card: { ...start }, at: NOW }, { event: 'applying', cardId: start.id, by: A.BY, at: NOW + 1 }, ...ev]).cards[start.id], NOW + 3, true);
    expect(st()).toMatchObject({ status: 'pending', withoutApprove: true });
    expect(formatStart(st())).toMatch(/NO APPROVE NEEDED, and STARTING/);
    const up = st({ event: 'decided', cardId: start.id, decision: 'approve', by: A.BY, outcome: 'started', started: { sessionId: 'n1', server: 'beta', name: 'x' }, at: NOW + 2 });
    expect(up).toMatchObject({ status: 'started', withoutApprove: true });
    expect(formatStart(up)).toMatch(/NO APPROVE NEEDED and STARTED/);
    expect(formatStart(st({ event: 'retired', cardId: start.id, reason: 'not started', note: 'Nothing was started: frozen', at: NOW + 2 }))).toMatch(/NOT STARTED\.\n<<<data[^\n]*\nNothing was started: frozen/);
    const close = { ...card, id: 'aaaa0003', cls: 'close-request' };
    const cl = (...ev) => C.foldCases([{ event: 'card', card: { ...close }, at: NOW }, { event: 'closing', cardId: close.id, by: A.BY, at: NOW + 1 }, ...ev]).cards[close.id];
    expect(K.statusOf(cl(), NOW + 2)).toMatchObject({ status: 'pending', closing: true, withoutApprove: true });
    expect(C.cardView(cl(), null).request.said).toMatch(/^No Approve needed, as you set it\./);
    const shut = K.statusOf(cl({ event: 'decided', cardId: close.id, decision: 'approve', by: A.BY, outcome: 'closed', at: NOW + 2 }), NOW + 3);
    expect(formatClose(shut)).toMatch(/NO APPROVE NEEDED and CLOSED/);
    const open = K.statusOf(cl({ event: 'retired', cardId: close.id, reason: 'blocked', note: 'Not closed: it says something is still open: PR 5', at: NOW + 2 }), NOW + 3);
    expect(open.withoutApprove).toBe(true);
    expect(K.doesOf(cl(), { status: 'idle', by: 'human' })).not.toContain('your Approve');
    expect(K.doesOf(close, { status: 'idle', by: 'human' })).toContain('only you close it');
    expect(formatClose(open)).toMatch(/NOT CLOSED \(blocked\)\. Nothing waits for the owner\.\n<<<data[^\n]*\nNot closed: it says/);
    for (const [by, alone] of [[A.BY, true], ['companion', undefined]]) {
      const d = C.foldCases([{ event: 'card', card, at: NOW }, { event: 'applying', cardId: card.id, by, at: NOW + 1 }]);
      expect(C.settleApplying(d)).toEqual([card.id]);
      expect(d.cards[card.id].withoutApprove).toBe(alone);
    }
  });

  test('a restart request names one known server and nothing else: it cannot ask for a cold one', () => {
    const servers = ['alpha', 'beta'];
    expect(H.parseRequest({ server: 'BETA' }, { scoped: true, servers })).toEqual({ value: { server: 'beta', from: null } });
    expect(H.parseRequest({ server: 'gamma' }, { scoped: true, servers }).error).toBe('server must be one of: alpha, beta');
    for (const extra of [{ cold: true }, { force: true }, { command: 'x' }]) expect(H.parseRequest({ server: 'beta', ...extra }, { scoped: true, servers }).error).toMatch(/unknown field/);
    expect(H.parseRequest({ server: 'beta' }, { servers }).error).toMatch(/^from is required/);
  });
});

test.describe.serial('#763 without Approve, end to end', () => {
  test.setTimeout(150000);
  /** @type {any} */ let X;
  /** @type {any} */ let beta;
  let bootedAt = 0;
  const asked = []; // what the stub peer `beta` was asked to do
  let answer = 200;
  const FAR = '77777777-2222-4333-8444-777777777777'; // a finished session of beta's, closed out clean
  const farAt = Date.now() - 60_000;
  /** @type {any} */ let farBody = null;
  test.beforeAll(async () => {
    beta = http.createServer((q, s) => {
      if (q.method === 'GET' && q.url === '/api/sessions') {
        s.writeHead(200, { 'Content-Type': 'application/json' });
        return void s.end(JSON.stringify([{ id: FAR, name: 'far', status: 'idle', agent: 'claude', clients: 0, spawn: { by: 'agent' },
          brief: { wait: { on: 'done', what: 'finished', at: farAt }, closeout: { askedAt: farAt - 1000, state: 'clean', left: '', at: farAt } } }]));
      }
      if (q.method === 'POST' && q.url === `/api/sessions/${FAR}/close`) {
        let raw = '';
        q.on('data', (d) => { raw += d; });
        // As a server from before 1.204.0: it knows `owner: {waive, turnAt}` alone, and refuses any other.
        return void q.on('end', () => { farBody = JSON.parse(raw); const ok = Array.isArray((farBody.owner || {}).waive);
          s.writeHead(ok ? 200 : 400, { 'Content-Type': 'application/json' }); s.end(JSON.stringify(ok ? { closed: true } : { error: 'owner must be' })); });
      }
      if (q.method === 'POST') asked.push({ url: q.url, auth: q.headers.authorization });
      s.writeHead(q.url === '/api/restart' ? answer : 404, { 'Content-Type': 'application/json' }); s.end('{"ok":true}');
    });
    await new Promise((r) => beta.listen(0, '127.0.0.1', () => r(null)));
    bootedAt = Date.now();
    X = await bootRig('c763n', 19300, { config: { mc: { startCommand: 'echo', ...ALL } }, peerUrl: `http://127.0.0.1:${beta.address().port}`,
      env: { WT_FCM_TEST: '1', WT_PUSH_PROVIDER: 'fcm' } });
    expect((await X.c.owner.post('/api/push/devices', { data: { fcmToken: 'spec-device' } })).status()).toBe(200);
    X.from = await X.open('w763-asker', { agent: false });
    await X.inScan(X.from);
  });
  test.afterAll(async () => { if (X) await X.stop(); if (beta) await new Promise((r) => beta.close(() => r(null))); });

  const send = (who, session, text, from) => X.c[who].post('/api/mc/message-request', { data: { session, text, ...(from ? { from } : {}) } });
  const status = async (id) => (await X.c.bridge.get(`/api/mc/message-request/${id}`)).json();
  const screen = async (id) => (await (await X.c.owner.get(`/api/sessions/${id}/scrollback`)).json()).data || '';

  test('the bridge\'s message is typed at once, under its own tag, and stays on record; the same words from another caller wait for Approve', async () => {
    const to = await X.finished('w763-idle');
    const r = await send('bridge', to, 'walk without asking');
    expect(r.status(), await r.text()).toBe(202);
    const j = await r.json();
    expect(j).toMatchObject({ status: 'sent', withoutApprove: true });
    await until(async () => (await screen(to)).includes('walk without asking'), 'the message on the screen');
    expect((await screen(to)).replace(/\s+/g, ' ')).toContain('not the owner\'s approval] walk without asking');
    const k = await X.cardOf(j.id);
    expect(k).toMatchObject({ decision: 'approve', outcome: 'delivered', withoutApprove: true });
    expect(k.why).toBe('Asked by credential "scoped:duet-bridge". You let these go without your Approve.');
    expect((await X.state()).actions.some((a) => a.text === 'Without your Approve: walk without asking' && a.outcome === 'delivered')).toBe(true);

    const other = await send('asker', to, 'words of an agent', X.from);
    expect(await other.json()).toMatchObject({ status: 'pending' });
    await sleep(1500);
    expect(await screen(to)).not.toContain('words of an agent');
    expect((await X.decide('owner', (await other.json()).id, { decision: 'dismiss' })).status()).toBe(200);
  });

  test('a working session: it waits and is typed once, when the turn ends', async () => {
    const to = await X.open('w763-busy');
    await X.turn(to, DONE);
    await X.hook(to, { hook_event_name: 'UserPromptSubmit', session_id: '11111111-2222-4333-8444-555555555555', prompt: 'long work' });
    await until(async () => (await X.node(to))?.status === 'working', 'working in the scan');
    const j = await (await send('bridge', to, 'after your turn')).json();
    expect(j).toMatchObject({ status: 'pending', approved: true, withoutApprove: true, waitsFor: 'not-idle' });
    expect(await screen(to)).not.toContain('after your turn');
    await X.hook(to, { hook_event_name: 'Stop', session_id: '11111111-2222-4333-8444-555555555555' });
    await until(async () => (await status(j.id)).status === 'sent', 'sent by the scan');
    // `sent` is the typing; the terminal shows it a moment later (a slow runner read an empty screen here, twice).
    await until(async () => (await screen(to)).includes('after your turn'), 'the message on the screen');
  });

  test('a lead whose turn ended while a helper still runs: typed at once, not held until the helper is done', async () => {
    const to = await X.open('w763-lead');
    const conv = '11111111-2222-4333-8444-888888888888';
    await X.hook(to, { hook_event_name: 'UserPromptSubmit', session_id: conv, prompt: 'send the workers out' });
    await X.report(to, { items: [{ ref: '#1', title: 'request spec', state: 'doing' }], wait: { on: 'self', what: 'a worker' } });
    await X.hook(to, { hook_event_name: 'Stop', session_id: conv });
    await X.hook(to, { hook_event_name: 'PreToolUse', session_id: conv, tool_name: 'Bash', tool_input: { command: 'ls' }, agent_id: 'sub-1' });
    await until(async () => { const n = await X.node(to); return n?.status === 'working' && n.stoppedAt >= n.turnAt; }, 'working by its helper alone');
    const j = await (await send('bridge', to, 'new priority')).json();
    expect(j).toMatchObject({ status: 'sent', withoutApprove: true });
    await until(async () => (await screen(to)).includes('new priority'), 'on the screen');
  });

  test('the owner\'s switch for relayed answers: off by default, turned only by their app, kept in the config; then an answer goes at once, marked and on record', async () => {
    const at = '/api/mc/relay-answers';
    const cfgOf = () => JSON.parse(fs.readFileSync(path.join(X.dir, 'config.json'), 'utf8'));
    const answerTo = async (to, text) => (await X.c.bridge.post('/api/mc/message-request', { data: { session: to, text, answer: true } })).json();
    await allow(ALL.withoutApprove);
    expect(await (await X.c.owner.get(at)).json()).toEqual({ on: false });
    const before = cfgOf();
    // The bridge, a reader and an agent's own full token (an MCP client's) neither read nor turn it.
    for (const who of ['bridge', 'read', 'asker']) {
      expect((await X.c[who].get(at)).status(), who).toBe(403);
      expect((await X.c[who].post(at, { data: { on: true } })).status(), who).toBe(403);
    }
    // Nor does the general config route carry it.
    expect((await X.c.asker.put('/api/config', { data: { mc: { withoutApprove: ['answer'] } } })).ok()).toBe(true);
    expect(cfgOf().mc).toEqual(before.mc);
    for (const on of ['true', 1, null, undefined]) expect((await X.c.owner.post(at, { data: { on } })).status(), String(on)).toBe(400);
    expect(cfgOf().mc).toEqual(before.mc);

    const to = await X.open('w763-relay');
    await X.turn(to, { on: 'you', what: 'may I merge it?' });
    await until(async () => (await X.node(to))?.wait?.on === 'you', 'the wait in the scan');
    expect(await (await X.c.owner.post(at, { data: { on: true } })).json()).toEqual({ on: true });
    expect(await (await X.c.owner.get(at)).json()).toEqual({ on: true });
    expect(cfgOf()).toEqual({ ...cfgOf(), mc: { ...before.mc, withoutApprove: [...ALL.withoutApprove, 'answer'] }, projects: before.projects, cluster: before.cluster });
    const j = await answerTo(to, 'yes, merge it');
    expect(j).toMatchObject({ status: 'sent', withoutApprove: true });
    await until(async () => (await screen(to)).replace(/\s+/g, ' ').includes('(the owner\'s answer, relayed by Claude from Duet) yes, merge it'), 'typed under its mark');
    const said = async () => (await X.state()).actions.map((a) => a.text);
    expect(await X.cardOf(j.id)).toMatchObject({ cls: 'message', decision: 'approve', withoutApprove: true, answer: true });
    expect(await said()).toContain('Your answer, relayed by Duet without an Approve: yes, merge it');
    expect(await said()).toContain('Duet may now pass on your answers without an Approve');
    // Another caller's answer still waits, and so does an Azure DevOps change and a cold restart cannot be asked for (their own tests).
    const other = await (await X.c.asker.post('/api/mc/message-request', { data: { session: to, text: 'yes', answer: true, from: X.from } })).json();
    expect(other.status).toBe('pending');
    await X.decide('owner', other.id, { decision: 'dismiss' });

    // Turned off while one waits for its session: that one ends unsent, and the next is a card again.
    await X.hook(to, { hook_event_name: 'UserPromptSubmit', session_id: crypto.randomUUID(), prompt: 'work' });
    await until(async () => (await X.node(to))?.status === 'working', 'working in the scan');
    const held = await answerTo(to, 'never relayed');
    expect(held).toMatchObject({ status: 'pending', approved: true, withoutApprove: true });
    expect(await (await X.c.owner.post(at, { data: { on: false } })).json()).toEqual({ on: false });
    expect(cfgOf().mc).toEqual(before.mc);
    await until(async () => (await status(held.id)).status === 'withdrawn', 'ended');
    expect(await status(held.id)).toMatchObject({ reason: 'not-allowed-now' });
    expect(await screen(to)).not.toContain('never relayed');
    const asks = await answerTo(to, 'yes again');
    expect(asks.status).toBe('pending');
    expect(asks).not.toHaveProperty('withoutApprove');
    await X.decide('owner', asks.id, { decision: 'dismiss' });
  });

  test('a session that waits on the owner: typed under the tag that says it is not their answer, and the question stays open', async () => {
    const to = await X.open('w763-waits');
    await X.turn(to, { on: 'you', what: 'may I do the cold restart now?' });
    await until(async () => (await X.node(to))?.wait?.on === 'you', 'the wait in the scan');
    const j = await (await send('bridge', to, 'read the log first')).json();
    expect(j).toMatchObject({ status: 'sent', withoutApprove: true });
    await until(async () => (await screen(to)).includes('read the log first'), 'on the screen');
    expect((await screen(to)).replace(/\s+/g, ' ')).toContain('NOT the owner\'s answer: your question to them stays open] read the log first');
    expect((await X.node(to)).wait).toMatchObject({ on: 'you', what: 'may I do the cold restart now?' });
    // What the owner did answer is theirs to approve, and is typed as their word.
    const said = await (await X.c.bridge.post('/api/mc/message-request', { data: { session: to, text: 'yes, go ahead', answer: true } })).json();
    expect(said.status).toBe('pending');
    expect(said).not.toHaveProperty('withoutApprove');
    await sleep(1500);
    expect(await screen(to)).not.toContain('yes, go ahead');
    expect((await X.decide('owner', said.id, { decision: 'approve' })).status()).toBe(200);
    await until(async () => (await screen(to)).replace(/\s+/g, ' ').includes('[web-terminal supervisor] yes, go ahead'), 'typed after the Approve, as their word');
    expect(await status(said.id)).not.toHaveProperty('withoutApprove');
    // One with no room to say so is refused, with the length it may have: never a card, and never typed unmarked.
    const long = await send('bridge', to, `long ${'y'.repeat(440)}`);
    expect(long.status()).toBe(400);
    const room = Number(/at most (\d+) bytes/.exec((await long.json()).error)[1]);
    expect((await X.cards()).filter((k) => !k.decision && k.sessionId === to)).toEqual([]);
    expect(await screen(to)).not.toContain('yyyyyyyy');
    expect(SP.promptOf({ text: 'y'.repeat(room), tag: 'duet' }).askPrompt).toBeTruthy();
    expect(SP.promptOf({ text: 'y'.repeat(room + 1), tag: 'duet' }).askPrompt).toBeNull();
    expect((await (await send('bridge', to, 'z'.repeat(room))).json())).toMatchObject({ withoutApprove: true });
    // The shorter mark has its own limit: 470 characters are a message, and still have no room beside it.
    const free = await X.open('w763-free');
    await X.turn(free, DONE);
    const tight = await send('bridge', free, 'x'.repeat(470));
    expect(tight.status()).toBe(400);
    expect((await tight.json()).error).toMatch(/with no Approve: at most \d+ bytes of text \(yours: 470;/);
    expect((await X.cards()).filter((k) => !k.decision && k.sessionId === free)).toEqual([]);
  });

  test('one that starts to wait on the owner while the message waits: typed under that tag too; one too long for it ends, and no card is left', async () => {
    const to = await X.open('w763-turns');
    await X.turn(to, DONE);
    const conv = '11111111-2222-4333-8444-666666666666';
    await X.hook(to, { hook_event_name: 'UserPromptSubmit', session_id: conv, prompt: 'work' });
    await until(async () => (await X.node(to))?.status === 'working', 'working in the scan');
    const j = await (await send('bridge', to, 'sounds good')).json();
    const long = await (await send('bridge', to, `long ${'y'.repeat(440)}`)).json();
    for (const x of [j, long]) expect(x).toMatchObject({ approved: true, withoutApprove: true });
    await X.report(to, { items: [{ ref: '#1', title: 'request spec', state: 'doing' }], wait: { on: 'you', what: 'delete the old data?' } });
    await X.hook(to, { hook_event_name: 'Stop', session_id: conv });
    await until(async () => (await status(j.id)).status === 'sent', 'sent by the scan');
    await until(async () => (await screen(to)).replace(/\s+/g, ' ').includes('stays open] sounds good'), 'typed, marked');
    const st = await until(async () => { const s = await status(long.id); return s.status === 'withdrawn' ? s : null; }, 'the long one ended');
    expect(st).toMatchObject({ reason: 'owner-wait' });
    expect(st.said).toMatch(/too long/);
    expect(await screen(to)).not.toContain('yyyyyyyy');
    expect((await X.cards()).filter((k) => !k.decision && k.sessionId === to)).toEqual([]);
  });

  test('a session that is done but holds a decision for the owner: marked the same way, and the decision stays', async () => {
    const to = await X.open('w763-holds');
    await X.turn(to, DONE);
    await X.report(to, { items: [{ ref: '#1', title: 'request spec', state: 'done' }], wait: { on: 'done' }, asks: [{ question: 'Delete the old data?', context: 'It is not used any more.',
      options: [{ label: 'Delete', consequence: 'It is gone.' }, { label: 'Keep', consequence: 'It stays.' }], recommended: 1 }] });
    await until(async () => (await X.node(to))?.openAsks === 1, 'the decision in the scan');
    const j = await (await send('bridge', to, 'count the rows first')).json();
    expect(j).toMatchObject({ status: 'sent', withoutApprove: true });
    await until(async () => (await screen(to)).replace(/\s+/g, ' ').includes('stays open] count the rows first'), 'typed, marked');
    expect((await X.node(to)).openAsks).toBe(1);
  });

  const ask = async (who, cls, data) => { const r = await X.c[who].post(`/api/mc/${cls}-request`, { data }); expect(r.status(), await r.text()).toBe(202); return r.json(); };
  const settled = (cls, id) => until(async () => { const s = await (await X.c.bridge.get(`/api/mc/${cls}-request/${id}`)).json(); return s.status === 'pending' ? null : s; }, `${cls} request ${id} settled`);
  const waiting = async () => (await X.cards()).filter((k) => !k.decision && k.request);

  test('a start: the session runs, told that nobody read its task, and it is on record; a refused one ends; another caller\'s waits', async () => {
    const j = await ask('bridge', 'start', { project: 'widgets', server: 'alpha', task: 'count the files' });
    expect(j).toMatchObject({ status: 'pending', withoutApprove: true, project: 'widgets' });
    const st = await settled('start', j.id);
    expect(st).toMatchObject({ status: 'started', withoutApprove: true, session: { server: 'alpha' } });
    X.made.push(st.session.sessionId);
    await until(async () => (await screen(st.session.sessionId)).replace(/\s+/g, ' ').includes('the owner has not read it: ask them before anything that cannot be undone'), 'the words on its screen');
    expect(await X.cardOf(j.id)).toMatchObject({ decision: 'approve', outcome: 'started', withoutApprove: true });
    expect((await X.state()).actions.some((a) => a.text.startsWith('Without your Approve: Start a session on alpha') && a.outcome === 'started')).toBe(true);
    // A model this start command cannot take is refused before anything is filed.
    const bad = await X.c.bridge.post('/api/mc/start-request', { data: { project: 'widgets', server: 'alpha', task: 'x', model: 'opus' } });
    expect([bad.status(), (await bad.json()).error]).toEqual([400, expect.stringMatching(/no claude call/)]);
    const other = await ask('asker', 'start', { project: 'widgets', server: 'alpha', task: 'echo hello', from: X.from });
    const before = (await X.rows()).length;
    await sleep(2000);
    expect((await X.rows()).length).toBe(before);
    expect((await X.decide('owner', other.id, { decision: 'dismiss' })).status()).toBe(200);
    expect(await waiting()).toEqual([]);
  });

  test('a start on a machine that refuses it: it ends with the reason, and no card is left', async () => {
    const j = await ask('bridge', 'start', { project: 'widgets', server: 'beta', task: 'count the files' }); // the stub peer answers 404
    const st = await settled('start', j.id);
    expect(st).toMatchObject({ status: 'withdrawn', reason: 'not started' });
    expect(st.said).toMatch(/^Nothing was started: /);
    expect(await waiting()).toEqual([]);
  });

  test('a close: a finished session closes, one that says something is open does not and its asker reads what; no card either way', async () => {
    const done = await X.finished('w763-close');
    const j = await ask('bridge', 'close', { session: done });
    expect(j).toMatchObject({ withoutApprove: true });
    expect(await settled('close', j.id)).toMatchObject({ status: 'closed', withoutApprove: true });
    await until(async () => !(await X.row(done)), 'the session gone');
    expect(await X.cardOf(j.id)).toMatchObject({ decision: 'approve', outcome: 'closed', withoutApprove: true });

    const open = await X.open('w763-open');
    await X.turn(open, DONE);
    expect(X.closeout(open, 'blocked', 'PR 5 is not merged').status).toBe(0);
    await until(async () => (await X.node(open))?.closeout?.state === 'blocked', 'blocked in the scan');
    const k = await ask('bridge', 'close', { session: open });
    const st = await settled('close', k.id);
    expect(st).toMatchObject({ status: 'withdrawn', reason: 'blocked' });
    expect(st.said).toContain('PR 5 is not merged');
    expect(await X.row(open)).toBeTruthy();
    expect(await waiting()).toEqual([]);
    expect((await X.state()).actions.some((a) => a.text.startsWith('Without your Approve: Close "w763-open #1"') && a.outcome === 'not closed')).toBe(true);
  });

  test('a close that is the owner\'s call waits for their Approve: a favorite, and one they turned down before', async () => {
    const fav = await X.finished('w763-fav');
    const mark = async (favorite) => expect((await X.c.owner.patch(`/api/sessions/${fav}/favorite`, { data: { favorite } })).status()).toBe(200);
    await mark(true);
    await until(async () => (await X.node(fav))?.favorite === true, 'the favorite in the scan');
    const kept = await X.finished('w763-kept');
    const no = await ask('asker', 'close', { session: kept, from: X.from });
    expect((await X.decide('owner', no.id, { decision: 'dismiss' })).status()).toBe(200);
    for (const id of [fav, kept]) {
      const j = await ask('bridge', 'close', { session: id });
      expect(j.status).toBe('pending');
      expect(j).not.toHaveProperty('withoutApprove');
      await sleep(1000);
      expect(await X.row(id)).toBeTruthy();
      expect((await X.decide('owner', j.id, { decision: 'dismiss' })).status()).toBe(200);
    }
    await mark(false);
  });

  /** What `mc.withoutApprove` allows from now on (the server re-reads its config within five seconds). */
  const allow = async (list) => {
    const f = path.join(X.dir, 'config.json');
    const c = JSON.parse(fs.readFileSync(f, 'utf8'));
    fs.writeFileSync(f, JSON.stringify({ ...c, mc: { ...c.mc, withoutApprove: list } }));
    await sleep(5500);
  };

  test('a close under way is judged again at every try: the owner takes the word back, or marks the session, and it ends', async () => {
    const under = async (name) => { // finished, and asked whether anything is left open: the close waits for its answer
      const id = await X.open(name);
      await X.turn(id, DONE);
      await until(async () => (await X.node(id))?.wait?.on === 'done', 'done in the scan');
      const j = await ask('bridge', 'close', { session: id });
      const s = await until(async () => { const x = await (await X.c.bridge.get(`/api/mc/close-request/${j.id}`)).json(); return (await X.node(id))?.closeout?.askedAt ? x : null; }, 'asked');
      expect(s).toMatchObject({ status: 'pending', closing: true, withoutApprove: true });
      return { id, card: j.id };
    };
    const a = await under('w763-back');
    await allow(['message', 'start']);
    expect(await settled('close', a.card)).toMatchObject({ status: 'withdrawn', reason: 'not-allowed-now', withoutApprove: true });
    await allow(ALL.withoutApprove);
    const b = await under('w763-mark');
    const mark = async (favorite) => expect((await X.c.owner.patch(`/api/sessions/${b.id}/favorite`, { data: { favorite } })).status()).toBe(200);
    await mark(true);
    expect(await settled('close', b.card)).toMatchObject({ status: 'withdrawn', reason: 'favorite' });
    await mark(false);
    for (const x of [a, b]) expect(await X.row(x.id)).toBeTruthy();
    expect(await waiting()).toEqual([]);
  });

  test('a close it had to ask about closes on the clean answer, not a quiet period after its own question; a person typing still holds it', async () => {
    // A quiet period this server has already been up for (its start counts as a keystroke), and longer than the whole close takes.
    const quietMs = 30_000;
    const f = path.join(X.dir, 'config.json');
    const before = JSON.parse(fs.readFileSync(f, 'utf8'));
    fs.writeFileSync(f, JSON.stringify({ ...before, checkIn: { ...before.checkIn, typingQuietMin: quietMs / 60_000 } }));
    await sleep(Math.max(5500, quietMs + 1000 - (Date.now() - bootedAt)));
    const under = async (name) => {
      const id = await X.open(name);
      await X.turn(id, DONE);
      await until(async () => (await X.node(id))?.wait?.on === 'done', 'done in the scan');
      const j = await ask('bridge', 'close', { session: id });
      const at = await until(async () => (await X.node(id))?.closeout?.askedAt, 'asked');
      return { id, card: j.id, at };
    };
    /** The question starts a turn, and the agent answers inside it. */
    const answer = async (id) => {
      const conv = crypto.randomUUID();
      await X.hook(id, { hook_event_name: 'UserPromptSubmit', session_id: conv, prompt: 'close-out' });
      await X.report(id, { wait: DONE });
      const r = X.closeout(id, 'clean');
      expect(r.status, r.stderr + r.stdout).toBe(0);
      await X.hook(id, { hook_event_name: 'Stop', session_id: conv });
    };
    const a = await under('w763-asked');
    await answer(a.id);
    expect(await settled('close', a.card)).toMatchObject({ status: 'closed', withoutApprove: true });
    expect(Date.now() - a.at, 'closed inside the quiet period of its own question').toBeLessThan(quietMs);

    const b = await under('w763-typed');
    const ws = await X.attach(b.id, false);
    ws.send('\r');
    await sleep(300);
    ws.close();
    await answer(b.id);
    await X.cleanAt(b.id);
    await sleep(4000);
    expect(await X.row(b.id), 'someone typed there a moment ago').toBeTruthy();
    expect((await (await X.c.bridge.get(`/api/mc/close-request/${b.card}`)).json())).toMatchObject({ status: 'pending', closing: true });
    fs.writeFileSync(f, JSON.stringify(before));
    await sleep(5500);
    expect(await settled('close', b.card)).toMatchObject({ status: 'closed' });
  });

  test('#966 with no Approve, text in its box from before still keeps a session: only the owner\'s own press closes over it', async () => {
    const id = await X.open('w966-alone');
    await X.turn(id, DONE);
    const ws = await X.attach(id, false);
    ws.send(JSON.stringify({ type: 'input', data: 'abc' }));
    await sleep(1500);
    ws.close();
    await until(async () => { const n = await X.node(id); return n?.composerDraft && n.wait?.on === 'done'; }, 'done, with a draft, in the scan');
    const j = await ask('bridge', 'close', { session: id });
    expect(await settled('close', j.id)).toMatchObject({ status: 'withdrawn', reason: 'draft' });
    expect(await X.row(id)).toBeTruthy();
  });

  test('a message that waits for its session ends when the owner takes the word back', async () => {
    const to = await X.open('w763-taken');
    await X.turn(to, DONE);
    const conv = '11111111-2222-4333-8444-777777777777';
    await X.hook(to, { hook_event_name: 'UserPromptSubmit', session_id: conv, prompt: 'work' });
    await until(async () => (await X.node(to))?.status === 'working', 'working in the scan');
    const j = await (await send('bridge', to, 'never typed')).json();
    expect(j).toMatchObject({ status: 'pending', withoutApprove: true });
    await allow(['close', 'start']);
    await X.hook(to, { hook_event_name: 'Stop', session_id: conv });
    expect(await settled('message', j.id)).toMatchObject({ status: 'withdrawn', reason: 'not-allowed-now' });
    expect(await screen(to)).not.toContain('never typed');
    await allow(ALL.withoutApprove);
  });

  test('a peer too old to know that nobody pressed for a close refuses it, and it ends: never read there as the owner\'s press', async () => {
    await X.inScan(FAR);
    const j = await ask('bridge', 'close', { session: FAR });
    expect(await settled('close', j.id)).toMatchObject({ status: 'withdrawn', reason: 'old-server' });
    expect(farBody).toEqual({ closeoutAt: farAt, owner: { alone: { waive: [], turnAt: null } } });
    // This server's own route takes that shape, and holds it to the stricter rule.
    const own = await X.open('w763-own');
    await X.turn(own, DONE);
    const r = await X.c.owner.post(`/api/sessions/${own}/close`, { data: { closeoutAt: 5, owner: { alone: { waive: [], turnAt: null } } } });
    expect([r.status(), (await r.json()).refused]).toEqual([409, 'not-clean']);
    expect((await X.c.owner.post(`/api/sessions/${own}/close`, { data: { closeoutAt: 5, owner: { alone: true } } })).status()).toBe(400);
  });

  test('none of what went with no Approve, done or ended, was pushed to the owner; what waits for them was', async () => {
    await sleep(1500);
    const pushed = new Set((await (await X.c.owner.get('/api/push/test-sink')).json()).items.filter((m) => m.data.kind !== 'clear') // a `clear` makes no sound: it takes an alert back
      .map((m) => m.data.requestId).filter(Boolean));
    const cards = await X.cards();
    const alone = cards.filter((k) => k.withoutApprove);
    expect(new Set(alone.map((k) => `${k.cls} ${k.decision}`))).toEqual(new Set(['message approve', 'message retire', 'start approve', 'start retire', 'close-request approve', 'close-request retire']));
    expect(alone.filter((k) => pushed.has(k.id)).map((k) => k.text)).toEqual([]);
    expect(cards.filter((k) => k.request && !k.withoutApprove && pushed.has(k.id)).length).toBeGreaterThan(3);
  });

  test('a hot restart of a peer: asked once at once with this server\'s token; a refusal says so and leaves nothing waiting', async () => {
    answer = 403;
    const no = await X.c.bridge.post('/api/mc/restart-request', { data: { server: 'beta' } });
    expect(no.status()).toBe(409);
    expect((await no.json()).error).toBe('beta was not restarted: it answered HTTP 403.');
    expect((await X.cards()).filter((k) => k.cls === 'restart-request' && !k.decision)).toEqual([]);
    answer = 200;
    asked.length = 0;
    const r = await X.c.bridge.post('/api/mc/restart-request', { data: { server: 'beta' } });
    expect(r.status(), await r.text()).toBe(202);
    const j = await r.json();
    expect(j).toMatchObject({ server: 'beta', status: 'asked' });
    expect(asked.filter((a) => a.url === '/api/restart')).toEqual([{ url: '/api/restart', auth: 'Bearer x' }]);
    expect(await X.cardOf(j.id)).toMatchObject({ cls: 'restart-request', decision: 'approve', withoutApprove: true, sessionId: null });
    const again = await X.c.bridge.post('/api/mc/restart-request', { data: { server: 'beta' } });
    expect(again.status(), 'not twice in a row').toBe(409);
    expect((await again.json()).error).toMatch(/^that server was restarted less than three minutes ago/);
    expect(asked.length).toBe(1);
    expect((await X.c.read.post('/api/mc/restart-request', { data: { server: 'beta' } })).status()).toBe(403);
  });

  test('another caller\'s restart request waits; the owner\'s Approve asks the peer once', async () => {
    const n = asked.length;
    const j = await (await X.c.asker.post('/api/mc/restart-request', { data: { server: 'beta', from: X.from } })).json();
    expect(j.status).toBe('pending');
    expect((await X.c.asker.post('/api/mc/restart-request', { data: { server: 'beta', from: X.from } })).status(), 'one at a time').toBe(409);
    expect((await X.cardOf(j.id)).request).toMatchObject({ ask: 'restart', facts: [{ label: 'Machine', value: 'beta' }] });
    expect(asked.length).toBe(n);
    const a = await X.decide('owner', j.id, { decision: 'approve' });
    expect(await a.json()).toMatchObject({ restarted: true });
    expect((await X.decide('owner', j.id, { decision: 'approve' })).status()).toBe(409);
    expect(asked.length).toBe(n + 1);
    expect((await (await X.c.asker.get(`/api/mc/restart-request/${j.id}`)).json()).status).toBe('asked');
  });

  test('this server itself: the decision is on disk before it goes down, so it is never asked twice', async () => {
    const j = await (await X.c.bridge.post('/api/mc/restart-request', { data: { server: 'alpha' } })).json();
    expect(j).toMatchObject({ server: 'alpha', status: 'asked' });
    await until(async () => X.S.log().includes('Restart requested via API (mc-restart-request)'), 'the restart in the log');
    await until(async () => { try { await X.c.owner.get('/api/version', { timeout: 1000 }); return false; } catch { return true; } }, 'the server gone');
    // A message with no Approve that this server died in the middle of: uncertain to its asker, and nothing for the owner's phone.
    const cut = { id: 'aaaa0009', cls: 'message', sessionId: FAR, server: 'beta', name: 'far', text: 'go on', at: Date.now(), decision: null, askedBy: 'k', asker: { name: 'x', duet: true } };
    await X.restart(() => fs.appendFileSync(path.join(X.dir, 'handoffs', 'supervisor-cases.jsonl'),
      [{ event: 'card', card: cut }, { event: 'applying', cardId: cut.id, by: A.BY }].map((e) => `${JSON.stringify({ at: Date.now(), ...e })}\n`).join('')));
    expect((await (await X.c.bridge.get(`/api/mc/restart-request/${j.id}`)).json()).status).toBe('asked');
    expect(await status(cut.id)).toMatchObject({ status: 'uncertain', withoutApprove: true });
    // What Duet relayed as the owner's answer is still there to look back at.
    expect((await X.state()).actions.map((a) => a.text)).toContain('Your answer, relayed by Duet without an Approve: yes, merge it');
    expect((await (await X.c.owner.get('/api/push/test-sink')).json()).items.filter((m) => m.data.sessionId === FAR)).toEqual([]);
    X.made.length = 0;
  });
});
