// @ts-check
// #526 - the backstop for a question a session wrote in its reply but did not report
// (lib/unreported-ask.js, lib/session-brief.js applyPossibleAsk, lib/mc-needs.js). Pure.
//
// The sentences below are SYNTHETIC, written in the shapes real replies used (the real ones
// name sessions and projects and stay out of the repo); the numbers on real replies are in the PR.
const { test, expect } = require('@playwright/test');
const U = require('../lib/unreported-ask');
const B = require('../lib/session-brief');
const M = require('../lib/mc-subjects');
const N = require('../lib/mc-needs');
const Q = require('../lib/mc-questions');

const T0 = 1_800_000_000_000;
const MIN = 60 * 1000;
const NOW = T0 + 60 * MIN;
const tldr = (s) => `Did a lot of work, details above.\n\n## TL;DR\n${s}`;

test.describe('#526 the rule: does the END of a reply ask the owner for something?', () => {
  const ASKS = [
    ['a count of questions still waiting', tldr('The fix is merged. Three earlier questions still need your answer: the flag name, the rollout order and the alert owner.')],
    ['a question left for the owner', tldr('I changed no code and left the owner one question about tagging the item.')],
    ['a question in the TL;DR', tldr('The check is in. Should it skip the update or block it when the client has no signature?')],
    ['a question closing a reply with no TL;DR', 'The patch is in your Downloads folder as a ZIP.\n\nAfter installing it, re-download the cards.\n\nCan I commit and push the fix branch so it is not lost again?'],
    ['one decision for the owner', tldr('The one decision for the owner is whether to grant the agent access to the backup folder.')],
    ['held until an answer', tldr('The fix stays local until the owner answers.')],
    ['its question is with someone', tldr('Its question is with the owner, so the item stays open.')],
    ['a please-confirm', tldr('Built. Please confirm the port before I continue.')],
    ['tell me if', tldr('Tell me if you want that or want to keep the account.')],
    ['your call', tldr('Both work; it is your call which ships first.')],
    ['#860 this is your decision', tldr('This is your decision.')],
    ['#860 waiting for an approval', tldr('The PR is waiting for your approval.')],
    ['#860 an ask after an acknowledgment', tldr('Your answer is recorded, and the port still waits for your approval.')],
    ['#860 held until it is received', tldr('The branch stays local until your approval is received.')],
    ['#860 not received', tldr('I have not received your approval.')],
    ['#860 what happens once it is received', tldr('Once I have received your approval I will merge.')],
    ['#860 a decision about what gets logged', tldr('Your decision on what is logged is still open.')],
    ['#860 an imperative', tldr('Apply your approval in the portal.')],
    ["#860 options closed by I'll apply", tldr("Pick A or B. I'll apply your choice.")],
    ["#860 options in two sentences", tldr("Two ways to go: A keeps the port, B moves it. I will apply your choice.")],
    ["#860 reply and it is applied", tldr("Reply A or B and I'll apply your decision.")],
    ["#860 recorded as pending", tldr("Your approval is recorded as pending on the PR.")],
    ["#860 logged as open", tldr("Your decision is logged as an open item on the board.")],
    ["#860 received but unclear", tldr("Your answer was received but is ambiguous.")],
    ["#860 received for an old diff", tldr("Your approval was received for the old diff and has expired.")],
    ["#860 one answer missing", tldr("I've recorded your answers to 1 and 2, 3 is missing.")],
    ["#860 how to confirm", tldr("Your choice is confirmed by pressing Approve on the card.")],
    ["#860 one of three", tldr("I have received your answer to one of the three questions.")],
    ["#860 a gate behind a condition", tldr("I merge once CI passes and your approval is received.")],
    ["#860 an answer not yet applied", tldr("In the meantime I will apply your decision with the new token.")],
    ["#860 then yours to name", tldr("Your decision is recorded, the port is yours to name.")],
    ["#860 then merge is yours", tldr("Your approval is recorded on the card, merge is yours.")],
    ["#860 then waiting on a second", tldr("Your decision is recorded, waiting on the second one.")],
    ["#860 then a second outstanding", tldr("Your approval is confirmed, the second one is outstanding.")],
    ["#860 then B is open", tldr("Your decision on A is recorded and B is open.")],
    ["#860 then now the next", tldr("I've recorded your answer, now Q2.")],
    ["#860 then two left", tldr("Recorded your choice, two left.")],
    ["#860 then A or B next", tldr("Your decision is recorded, A or B for the next one.")],
    ['#860 needed and only noted', tldr('Your approval is needed and is noted on the card.')],
    ['needs a decision', tldr('The branch needs someone to decide whether to push it.')],
    ['decisions waiting on you', tldr('Two decisions are waiting for you in the inbox.')],
  ];
  for (const [name, reply] of ASKS) {
    test(`asks: ${name}`, () => {
      const q = U.findUnreportedAsk(reply);
      expect(q, reply).toBeTruthy();
      // It quotes ONE sentence of the end, never the whole reply.
      expect(q.length).toBeLessThanOrEqual(U.QUOTE_MAX);
      expect(reply).toContain(q.replace(/…$/, ''));
    });
  }

  const QUIET = [
    ['a plain result', tldr('Built and tested; every spec passes.')],
    ['an offer the owner can ignore', tldr('Merged. Want me to also run the full suite?')],
    ['an offer in other words', tldr('Merged. I can also add a test if you like me to.')],
    ['nothing needs the owner', tldr('Deployed. Nothing needs your input right now.')],
    ['no open questions', tldr('Done. No open questions remain.')],
    ['a question in the body the TL;DR does not repeat', 'Why did it fail? Because the cache was cold.\n\nI fixed that.\n\n## TL;DR\nIt failed on a cold cache and is fixed.'],
    ['a question inside a code fence', tldr('Run it.\n```\nwhy is this null?\n```\nAll green.')],
    ['a question quoted from inline code', tldr('The log said `did you mean x?` and it was ignored.')],
    ['a question for a third party, not the owner', tldr('The spec marks that rule as a question for management.')],
    ['a gate waiting on a tool', tldr('The review is running and the push waits until it approves.')],
    // #860: the owner's answer said back is not a question.
    ['an answer confirmed as recorded', tldr('No work item will be opened, and your decision is recorded.')],
    ['answers recorded, in the plural', tldr('All four of your decisions are recorded.')],
    ['an approval with words between', tldr('The batch carries on, and your approval to enable the logins is confirmed.')],
    ['a bare noted', tldr('Noted your choice.')],
    ['an answer the session noted', tldr("I've recorded both your answers on the item.")],
    ['applied already, in bold', '## TL;DR\n**Your decision has already been applied.**'],
    ['both your answers', tldr('Both your answers are recorded.')],
    ['a curly apostrophe', tldr('I’ve recorded your answer.')],
    ['an empty reply', ''],
  ];
  for (const [name, reply] of QUIET) {
    test(`quiet: ${name}`, () => {
      expect(U.findUnreportedAsk(reply), reply).toBeNull();
    });
  }

  test('only the END is read: the TL;DR, else the last paragraph', () => {
    expect(U.tailOf('body\n\n## TL;DR\nthe summary')).toBe('the summary');
    expect(U.tailOf('first paragraph\n\nlast paragraph')).toBe('last paragraph');
    expect(U.tailOf('a\r\n\r\nb\r\n')).toBe('b');
    expect(U.tailOf('')).toBe('');
    // The last summary heading wins when a reply quotes an earlier one.
    expect(U.tailOf('## TL;DR\nold\n\n## TL;DR\nnew')).toBe('new');
  });

  test('a long quoted sentence is cut at a word, never mid-word', () => {
    const q = U.findUnreportedAsk(tldr(`Which of these ${'wonderful '.repeat(60)}options do you want?`));
    expect(q.length).toBeLessThanOrEqual(U.QUOTE_MAX);
    expect(q.endsWith('…')).toBe(true);
    expect(q).toMatch(/ wonderful…$/);
  });
});

test.describe('#526 is the sentence already on the board?', () => {
  const asks = [{ question: 'Which database should the migration use?', context: 'sqlite is simpler, postgres scales', options: [{ label: 'sqlite' }, { label: 'postgres' }] }];
  test('covered by an ask about the same thing, by a `you` wait, and not by an unrelated one', () => {
    expect(U.coveredBy('Which database should the migration use?', asks, null)).toBe(true);
    expect(U.coveredBy('Should I pick sqlite or postgres for the migration database?', asks, null)).toBe(true);
    expect(U.coveredBy('Can I rename the release flag?', asks, null)).toBe(false);
    expect(U.coveredBy('Can I rename the release flag?', [], null)).toBe(false);
    const wait = { on: 'you', what: 'say go to rename the release flag' };
    expect(U.coveredBy('Can I rename the release flag?', [], wait)).toBe(true);
    // A wait on something else says nothing about this sentence.
    expect(U.coveredBy('Can I rename the release flag?', [], { on: 'external', what: 'rename the release flag' })).toBe(false);
    expect(U.coveredBy('', asks, null)).toBe(false);
  });

  // The same question in another tense or number is the same question: the sentence a reply
  // ends on rarely repeats the ask's words letter for letter ("remove" / "removed", "releases").
  test('an inflected form of the ask\'s words still covers it; a different topic does not', () => {
    const a = [{ question: 'Remove the old endpoint, or keep it for a release?', context: 'clients may still call it', options: [{ label: 'remove' }, { label: 'keep' }] }];
    expect(U.coveredBy('Should the old endpoint be removed or kept for a release?', a, null)).toBe(true);
    expect(U.coveredBy('Should the old endpoints be removed in the next releases?', a, null)).toBe(true);
    expect(U.coveredBy('Should the retry limit be raised to five attempts?', a, null)).toBe(false);
  });
});

test.describe('#526 the brief carries a possible unreported question until it is on the board or answered', () => {
  const reported = (body = {}) => B.applyReport(B.emptyEntry(), { items: [{ ref: 'ado:7', title: 'Seven', state: 'in-progress' }], headline: 'h', wait: null, ...body }, T0);
  const asked = 'Can I rename the release flag?';

  test('a reply that asks sets it; a later reply that asks nothing clears it; reporting off hides it', () => {
    let e = reported();
    e = B.applyPossibleAsk(e, tldr(asked), T0 + MIN);
    expect(B.buildBrief(e, { reporting: true }).possibleAsk).toEqual({ text: asked, at: T0 + MIN });
    expect(B.buildBrief(e, { reporting: false }).possibleAsk).toBeNull();
    expect(B.buildBrief(B.emptyEntry(), { reporting: true }).possibleAsk).toBeNull();
    // The same question asked again keeps the time it was first seen: it is one card.
    const again = B.applyPossibleAsk(e, tldr(asked), T0 + 5 * MIN);
    expect(B.buildBrief(again, { reporting: true }).possibleAsk.at).toBe(T0 + MIN);
    // Another reply, with nothing asked.
    e = B.applyPossibleAsk(e, tldr('All done.'), T0 + 6 * MIN);
    expect(B.buildBrief(e, { reporting: true }).possibleAsk).toBeNull();
    expect(e.possibleAsk).toBeUndefined();
  });

  test('an ask or a `you` wait that covers it takes its place - at once, and for good', () => {
    let e = B.applyPossibleAsk(reported(), tldr(asked), T0 + MIN);
    expect(B.buildBrief(e, { reporting: true }).possibleAsk).not.toBeNull();
    // Reported as an ask afterwards: the card for the ask is the one that shows.
    e = B.applyReport(e, B.validateReport({ asks: [{ question: 'Rename the release flag?', context: 'the old name is confusing', options: [{ label: 'rename' }, { label: 'keep' }] }] }, e).report, T0 + 2 * MIN);
    expect(B.buildBrief(e, { reporting: true }).possibleAsk).toBeNull();
    // Reported as a `you` wait.
    const w = B.applyReport(B.applyPossibleAsk(reported(), tldr(asked), T0 + MIN),
      B.validateReport({ wait: { on: 'you', what: 'rename the release flag?' } }, reported()).report, T0 + 2 * MIN);
    expect(B.buildBrief(w, { reporting: true }).possibleAsk).toBeNull();
    // A wait on something else, or a report that says nothing about it, leaves it.
    const x = B.applyReport(B.applyPossibleAsk(reported(), tldr(asked), T0 + MIN),
      B.validateReport({ wait: { on: 'external', what: 'CI' } }, reported()).report, T0 + 2 * MIN);
    expect(B.buildBrief(x, { reporting: true }).possibleAsk).not.toBeNull();
  });

  test('the owner typing into the session ends it; a turn nobody typed does not', () => {
    let e = B.applyPossibleAsk(reported(), tldr(asked), T0 + MIN);
    e = B.foldHook(e, 'UserPromptSubmit', { prompt: '<task-notification><task-id>x</task-id></task-notification>' }, T0 + 2 * MIN);
    expect(B.buildBrief(e, { reporting: true }).possibleAsk).not.toBeNull();
    e = B.foldHook(e, 'UserPromptSubmit', { prompt: 'yes, rename it' }, T0 + 3 * MIN);
    expect(B.buildBrief(e, { reporting: true }).possibleAsk).toBeNull();
  });

  test.describe('#667 a turn that reported its questions is not guessed at', () => {
    const options = [{ label: 'keep', consequence: 'it stays' }, { label: 'delete', consequence: 'it goes' }];
    const ask = (question) => ({ question, context: 'found while finishing the work', options });
    const items = [{ ref: 'ado:7', title: 'Seven', state: 'in-progress' }];
    const full = (more) => ({ items, headline: 'h', ...more });
    // One turn as it happens: it begins, the session may report, and at its Stop the reply is read.
    function turn(from, start, report, reply, prompt = '<task-notification><task-id>x</task-id></task-notification>') {
      let e = B.foldHook(from || B.emptyEntry(), 'UserPromptSubmit', { prompt }, start);
      for (const r of [].concat(report || [])) {
        const v = B.validateReport(r, e);
        expect(v.error, v.error).toBeFalsy();
        e = B.applyReport(e, v.report, start + 1000);
      }
      e = B.foldHook(e, 'Stop', {}, start + 2000);
      return B.applyPossibleAsk(e, tldr(reply), start + 3000);
    }
    const card = (e) => B.buildBrief(e, { reporting: true }).possibleAsk;
    const POINTS = 'The run is finished, and two questions are waiting for your answer whenever you are ready.';

    test('the reply points at the asks it just reported', () => {
      const e = turn(null, T0, full({ wait: { on: 'done', what: '' }, asks: [ask('What to do with the old archives?'), ask('Which build goes to the testers?')] }), POINTS);
      expect(e.possibleAsk.text).toBe(POINTS);
      expect(card(e)).toBeNull();
    });

    test('the reply asks its `you` decision again in other words', () => {
      for (const [what, question, reply] of [
        ['approve issue + PR drafts and rollout', 'Approve the drafts and the rollout?', 'Do you approve posting the write-up above and opening the pull request?'],
        ['refuse or allow the cardholder', 'Refuse a local cardholder at a reader another site shared?', 'Tell me whether a person from one building is turned away at the door of another.'],
      ]) {
        const e = turn(null, T0, full({ wait: { on: 'you', what, decision: { question, context: 'it changes what ships', options } } }), reply);
        expect(e.possibleAsk.text).toBe(reply);
        expect(card(e), reply).toBeNull();
      }
    });

    // A report of the asks alone moves no other time on the report (lib/session-brief.js applyReport).
    test('a report of the asks alone counts, and the same sentence read again stays covered', () => {
      let e = turn(null, T0, full({ wait: null }), 'All done.');
      e = turn(e, T0 + MIN, { asks: [ask('What to do with the old archives?')] }, POINTS);
      expect(card(e)).toBeNull();
      e = turn(e, T0 + 2 * MIN, null, POINTS);
      expect(card(e)).toBeNull();
    });

    test('a report made after the reply was read counts too', () => {
      let e = turn(null, T0, full({ wait: null }), asked);
      expect(card(e)).not.toBeNull();
      e = B.applyReport(e, B.validateReport({ wait: { on: 'you', what: 'say which build to ship' } }, e).report, T0 + MIN);
      expect(card(e)).toBeNull();
    });

    test('still guessed: the turn reported no question of its own', () => {
      // Nothing to answer on the board (the case #526 was made for).
      for (const wait of [{ on: 'done', what: '' }, { on: 'external', what: 'CI' }]) {
        expect(card(turn(null, T0, full({ wait }), 'Three earlier questions still need your answer.')), wait.on).not.toBeNull();
      }
      // Asks from an earlier turn, and a later turn asks something else: whether it reported nothing, or
      // only what it waits on and its items (the standing asks are kept by such a report, not said again).
      const open = turn(null, T0, full({ asks: [ask('What to do with the old archives?')] }), 'All done.');
      for (const report of [null, { wait: { on: 'done', what: '' } }, full({ wait: { on: 'external', what: 'CI' } })]) {
        expect(card(turn(open, T0 + MIN, report, asked)), JSON.stringify(report)).not.toBeNull();
      }
      let e;
      // The check-in's pre-check writes its own note, with no turn (server.js): an older report does not hide it.
      e = turn(null, T0, full({ asks: [ask('What to do with the old archives?')] }), 'All done.');
      e = { ...e, possibleAsk: { text: 'Pre-check: it asks whether to merge', at: T0 + MIN } };
      expect(card(e)).not.toBeNull();
    });
  });

  test('a reply read for a session that is not reporting, or that has no report at all, sets nothing', () => {
    expect(B.applyPossibleAsk(B.emptyEntry(), tldr(asked), T0)).toEqual(B.emptyEntry());
  });
});

test.describe('#526 a possible unreported question as an Answer-now card', () => {
  function row(server, { id = 'u-0000-4000-8000-000000000001', name = 'lead', status = 'idle', reason = { kind: 'done', text: '' }, wait = null, asks = [], possibleAsk = null } = {}) {
    return {
      id, name, status, reason, waitingFor: null, cwd: 'C:\\dev\\widgets', server, serverUrl: null, lastActivity: NOW - 10 * MIN,
      brief: { items: [{ ref: 'ado:7', key: 'ado:7', title: '', state: 'in-progress', note: '', stage: null, source: 'agent', url: null }],
        headline: null, reportAt: NOW - 30 * MIN, wait, asks, possibleAsk, turnAt: NOW - 40 * MIN },
      spawn: { parentId: null, replaces: [], createdAt: NOW - 120 * MIN },
    };
  }
  function nowOf(rows, opts = {}) {
    const nodes = M.sessionNodes({ rows, closed: [], now: NOW });
    const view = M.buildView({ nodes, metaByKey: {}, projects: [], now: NOW, platform: 'win32' });
    return N.buildNow({ nodes, view, todos: opts.todos || [], later: opts.later || {}, now: NOW });
  }
  const quote = 'Three earlier questions still need your answer.';
  const ask = { id: B.askDigest('open one'), question: 'open one', context: 'c', options: [{ label: 'A' }, { label: 'B' }], at: NOW - 5 * MIN, maybeAnswered: false };

  test('it quotes the sentence, points at the session, holds nothing up, and ranks after every real ask', () => {
    const s = row('alpha', { possibleAsk: { text: quote, at: NOW - 15 * MIN }, asks: [ask] });
    const w = row('beta', { id: 'w-0000-4000-8000-000000000002', name: 'blocked', reason: { kind: 'you', text: 'go' }, wait: { on: 'you', what: 'go', at: NOW - MIN } });
    const v = nowOf([s, w]);
    expect(v.answerNow.map((c) => c.kind)).toEqual(['wait', 'ask', 'possible-ask']);
    const c = v.answerNow[2];
    expect(c).toMatchObject({ kind: 'possible-ask', what: quote, blocking: false, sessionName: 'lead', server: 'alpha', sessionId: s.id, replyPrefix: null, decision: null, askedAt: NOW - 15 * MIN });
    expect(c.id).toBe(`alpha|${s.id}|possible:${NOW - 15 * MIN}`);
    expect(c.why.text).toContain('may ask');
    expect(c.why.blocks).toBe(0);
  });

  test('a to-do on it sends the session nothing; the card is the same one on the next read', () => {
    const s = row('alpha', { possibleAsk: { text: quote, at: NOW - 15 * MIN } });
    const [c] = nowOf([s]).answerNow;
    expect(nowOf([row('alpha', { id: s.id, possibleAsk: { text: quote, at: NOW - 15 * MIN } })]).answerNow[0].id).toBe(c.id);
    const t = N.newTodo(c, { id: 't1', text: null, now: NOW });
    expect(t.park).toMatchObject({ state: 'none', why: 'not-blocking' });
    expect(nowOf([s], { todos: [t] }).answerNow).toEqual([]);
  });

  test('a peer that sends none, a closed session and a malformed one give no card', () => {
    const old = row('alpha');
    delete old.brief.possibleAsk;
    expect(nowOf([old]).answerNow).toEqual([]);
    expect(nowOf([row('alpha', { possibleAsk: { text: '', at: NOW } })]).answerNow).toEqual([]);
    expect(nowOf([row('alpha', { possibleAsk: 'str' })]).answerNow).toEqual([]);
  });

  test('its context is its words, answered by a reply', () => {
    const c = Q.askOf({ kind: 'possible-ask', what: quote }, null);
    expect(c).toMatchObject({ kind: 'possible-ask', canSuggest: true, options: [] });
    expect(c.questions[0].text).toBe(quote);
  });
});
