// @ts-check
// #848 - ntfy is a relay outside the private network. With ntfy.includeContent off NOTHING that was written by a person
// or an agent may reach it: no session name, message, task, question, work item or command. lib/notify-push.js owns the
// words; this proves the builder, the one reading of the flag, and - on a real authority - every push a request or a
// wait causes, the reminder included (the path a fix to the four filing calls alone would have missed).
const { test, expect } = require('@playwright/test');
const np = require('../lib/notify-push');
const { REQUEST_CLASSES } = require('../lib/mc-start-request');
const { alertDecision } = require('../lib/claude-relogin-cluster');
const { bootRig } = require('./mc-request-rig');
const { until, sleep } = require('./supervisor-rig');

const KINDS = ['approval', 'apierror', 'autoresume', 'owner-wait', 'idle', 'clear', 'something-new'];
const CANARY = 'CANARYq7';

test.describe('#848 the words', () => {
  test('only an absent or true includeContent sends content', () => {
    for (const cfg of [undefined, null, {}, { includeContent: true }]) expect(np.includesContent(cfg), JSON.stringify(cfg)).toBe(true);
    for (const v of [false, 'false', 0, null, '', 'no']) expect(np.includesContent({ includeContent: v }), JSON.stringify(v)).toBe(false);
  });

  test('content-free reads no text a caller passed, for every kind and one nobody added yet', () => {
    for (const kind of KINDS) {
      const m = np.buildNtfyMessage(kind, { contentFree: true, serverName: 'Home', sessionName: CANARY, reason: CANARY, detail: CANARY, click: 'https://h/app/x' });
      expect(JSON.stringify(m), kind).not.toContain(CANARY);
      expect(m.title, kind).toBe('Home');
      expect(m.message.length, kind).toBeGreaterThan(0);
      expect(m.click, kind).toBe('https://h/app/x');
      const full = np.buildNtfyMessage(kind, { serverName: 'Home', sessionName: 'S' });
      expect(m.priority, `${kind}: urgency is unchanged`).toBe(full.priority);
      expect(m.tags, kind).toEqual(full.tags);
    }
    expect(np.buildNtfyMessage('something-new', { contentFree: true, reason: CANARY }).message).toBe('Something waits for you in web-terminal');
    expect(np.buildNtfyMessage('owner-wait', { contentFree: true }).title).toBe('web-terminal');
  });

  test('it stays useful: the request\'s class and a count, both from fixed lists', () => {
    const say = (o) => np.buildNtfyMessage('owner-wait', { contentFree: true, serverName: 'Home', ...o }).message;
    expect(say({ ask: 'start' })).toBe('A start request waits for your Approve');
    expect(say({ ask: 'message' })).toBe('A message request waits for your Approve');
    expect(say({ ask: 'close' })).toBe('A close request waits for your Approve');
    expect(say({ ask: 'devops' })).toBe('An Azure DevOps request waits for your Approve');
    expect(say({ count: 3 })).toBe('3 things wait on you');
    expect(say({ ask: CANARY })).toBe('A session waits on you');
    expect(say({ ask: 'constructor' })).toBe('A session waits on you');
    expect(say({ count: CANARY })).toBe('A session waits on you');
  });

  test('with content on, the message is what it was', () => {
    expect(np.buildNtfyMessage('approval', { sessionName: 'S', serverName: 'Home', reason: 'r', detail: 'd', contentFree: false }))
      .toEqual({ title: 'Home: S', click: undefined, message: 'r\n\nd', priority: 5, tags: ['warning'] });
  });

  test('the daily relogin notice names no machine or account when content is off', () => {
    const machines = [{ name: `${CANARY}-box`, reachable: true, relogins: [], logins: [{ label: `${CANARY}@example.test`, email: `${CANARY}@example.test`, refreshExpiresAt: 1000, daysLeft: 0 }] }];
    const off = alertDecision({ machines, now: 2000, includeContent: false });
    expect(off.send).toBe(true);
    expect(JSON.stringify(off.message)).not.toContain(CANARY);
    expect(alertDecision({ machines, now: 2000 }).message.message).toContain(CANARY);
  });
});

// #784: a restart request was added to the classes and to neither list of words, so its alert named no request at all.
test('#784 every request class has its own words, on ntfy and in the companion', () => {
  const dart = require('fs').readFileSync(require('path').join(__dirname, '..', 'ai-terminal', 'lib', 'services', 'notification_service.dart'), 'utf8');
  const body = dart.slice(dart.indexOf('static String? requestBody('), dart.indexOf('_ => null', dart.indexOf('static String? requestBody(')));
  const said = Object.values(REQUEST_CLASSES).map((c) => {
    expect(body, `requestBody in the companion: ${c.ask}`).toContain(`'${c.ask}' => '`);
    return np.plainWords('owner-wait', { ask: c.ask });
  });
  expect(said).not.toContain(np.plainWords('owner-wait'));
  expect(new Set(said).size).toBe(said.length);
});

// A kind the server sends with no words of its own would read as the vague default when content is off.
test('#848 every push kind the server sends has its own content-free words', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'server.js'), 'utf8');
  const kinds = [...new Set([...src.matchAll(/deliverPush\('([a-z-]+)'/g)].map((m) => m[1]))];
  expect(kinds).toContain('access-key');
  const vague = np.plainWords('a-kind-nobody-added');
  for (const kind of kinds) {
    const msg = np.buildNtfyMessage(kind, { serverName: 'rig', contentFree: true });
    expect(msg.message, kind).not.toBe(vague);
    expect(msg.tags, kind).not.toContain('white_check_mark');
  }
});

test.describe.serial('#848 a real authority with includeContent off', () => {
  /** @type {any} */
  let X;
  let from;
  let to;
  /** Every ntfy message captured so far. */
  const seen = [];
  const drain = async () => {
    seen.push(...(await (await X.c.owner.get('/api/push/ntfy-test-sink')).json()).items);
    return seen;
  };
  const clean = () => {
    for (const m of seen) expect(JSON.stringify(m)).not.toContain(CANARY);
  };

  test.beforeAll(async () => {
    test.setTimeout(180_000);
    // pushAfterMin 0: the owner ladder says each thing again on its next scan - the path that carried the card's own text.
    const supervisor = { pushAfterMin: 0, pushGapMin: 0, closeout: { askAfterMin: 1440, closeAfterMin: 10000, closingMin: 1440 } };
    X = await bootRig('n848', 18500, { config: { supervisor, ntfy: { server: 'http://127.0.0.1:9', topic: 't', includeContent: false } }, env: { WT_NTFY_TEST: '1', WT_PUSH_PROVIDER: 'ntfy' } });
    from = await X.open(`${CANARY}-asker`);
    to = await X.open(`${CANARY}-target`);
    await until(async () => (await X.node(from)) && (await X.node(to)), 'both sessions scanned');
  });
  test.afterAll(async () => { if (X) await X.stop(); });

  /** File a request, wait for its alert, then dismiss it. Returns the alerts it caused. */
  const alertFor = async (route, data, words) => {
    await drain();
    seen.length = 0;
    const r = await X.c.asker.post(route, { data });
    expect(r.status(), await r.text()).toBe(202);
    const { id } = await r.json();
    await until(async () => (await drain()).some((m) => m.kind === 'owner-wait'), `the alert for ${route}`);
    await sleep(2500); // the owner ladder's own pass over the same card
    await drain();
    const got = seen.slice();
    clean(); // the leak first: nothing anyone wrote, in any push this request caused
    expect(got.map((m) => m.message)).toContain(words);
    expect((await X.decide('owner', id, { decision: 'dismiss' })).status()).toBe(200);
    return got;
  };

  test('a message request: the alert says what waits and nothing of what is in it', async () => {
    test.setTimeout(90_000);
    const got = await alertFor('/api/mc/message-request', { session: to, text: `${CANARY} run the tests again`, from }, 'A message request waits for your Approve');
    const alerts = got.filter((x) => x.message === 'A message request waits for your Approve');
    expect(alerts.length, 'the filing alert and the ladder\'s reminder').toBeGreaterThanOrEqual(2);
    for (const m of alerts) expect(m.title).toBe('alpha');
  });

  test('a start request and a close request are as quiet', async () => {
    test.setTimeout(120_000);
    await alertFor('/api/mc/start-request', { project: 'widgets', server: 'alpha', task: `${CANARY} fix the widget`, from }, 'A start request waits for your Approve');
    const done = await X.finished(`${CANARY}-done`);
    await X.inScan(done, from);
    await alertFor('/api/mc/close-request', { session: done, from }, 'A close request waits for your Approve');
  });

  test('a session that waits on the owner: neither its question nor its name is said', async () => {
    test.setTimeout(120_000);
    await drain();
    seen.length = 0;
    await X.turn(to, { on: 'you', what: `${CANARY} pick the colour`, decision: { question: `${CANARY} which?`, context: CANARY, options: [{ label: CANARY, consequence: CANARY }, { label: 'b', consequence: 'b' }], recommended: 0 } });
    await until(async () => (await drain()).some((m) => m.kind === 'owner-wait' && m.id === to), 'the wait is pushed');
    await sleep(1500);
    await drain();
    clean();
  });
});
