// @ts-check
// #979 - the owner's switch (`supervisor.noCardRepos`): in a session whose OWN folder is a listed
// GitHub repository, "merge or push a PR" and "a comment or issue" need no card. The pure gate
// first (lib/supervisor-cases.js), then the real route on a server that is its own lease
// authority, with a second server behind a proxy that can hide the repository route.
const { test, expect, request: pwRequest } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const cases = require('../lib/supervisor-cases');
const { ROOT, until, startServer, bearer } = require('./supervisor-rig');

const WT = 'adiel-sharabi/web-terminal';
const OTHER = 'amadeus8/am8_core';
const cfg = cases.dispatcherConfig(null);
const decide = (text, over = {}) => cases.verbDecision({ verb: 'lead', text, cfg, repo: WT, repos: [WT], ...over });
const MERGE = 'merge the PR now that its checks are green';
const COMMENT = 'post a short comment on issue 979';

test.describe('#979 the gate', () => {
  test('the two lifted classes act, with the rule that allowed them and how to undo', () => {
    expect(decide(MERGE)).toMatchObject({ mode: 'act', allowed: { repo: WT, rule: `supervisor.noCardRepos lists ${WT}`,
      classes: ['merge or push a PR'], undo: 'revert the merge or the commit with a revert PR' } });
    expect(decide(COMMENT).allowed).toMatchObject({ classes: ['a GitHub comment or issue'], undo: 'edit or delete that comment, or close that issue' });
    expect(decide(`${MERGE} and ${COMMENT}`).mode).toBe('act');
    // a text that needs no card anyway is not marked as let through
    expect(decide('the checks are green')).toEqual({ mode: 'act', cls: 'lead', text: 'As your stand-in lead: the checks are green' });
  });

  test('the same text is a card for an Amadeus session', () => {
    for (const t of [MERGE, COMMENT]) expect(decide(t, { repo: OTHER }).mode, t).toBe('card');
  });

  test('no repository, an unlisted one, an empty list: a card, as before', () => {
    expect(decide(MERGE, { repo: null }).mode).toBe('card');
    expect(decide(MERGE, { repo: 'someone/web-terminal' }).mode).toBe('card');
    expect(decide(MERGE, { repos: [] }).mode).toBe('card');
    expect(cases.verbDecision({ verb: 'lead', text: MERGE, cfg }).mode).toBe('card');
    expect(cases.noCardRepos(null)).toEqual([]);
    expect(cases.noCardRepos({ noCardRepos: 'Adiel-Sharabi/web-terminal' })).toEqual([]);
    expect(cases.noCardRepos({ noCardRepos: [' Adiel-Sharabi/web-terminal ', '*', 'web-terminal', 7] })).toEqual([WT]);
  });

  test('a repository is a GitHub origin, by its host', () => {
    for (const u of ['https://github.com/Adiel-Sharabi/web-terminal.git', 'https://x@github.com/Adiel-Sharabi/web-terminal',
      'git@github.com:Adiel-Sharabi/web-terminal.git', 'ssh://git@github.com/Adiel-Sharabi/web-terminal']) expect(cases.repoIdOf(u), u).toBe(WT);
    for (const u of [null, '', 'https://evilgithub.com/Adiel-Sharabi/web-terminal', 'https://example.org/github.com/Adiel-Sharabi/web-terminal',
      'C:/repos/github.com/Adiel-Sharabi/web-terminal', 'https://dev.azure.com/amadeus8/p/_git/am8_core']) expect(cases.repoIdOf(u), String(u)).toBeNull();
  });

  test('every other class stays a card there, alone or beside a lifted one', () => {
    for (const other of ['delete the branch', 'install the MSI', 'buy the licence key', 'email the team', 'publish the build', 'release it to users']) {
      expect(decide(other).mode, other).toBe('card');
      const both = decide(`merge the PR and ${other}`);
      expect(both.mode, other).toBe('card');
      expect(both.why, other).toContain('merge or push a PR');
    }
  });

  test('anything outside the plain wording: a card', () => {
    for (const t of ['force-push the branch', 'git push --force', 'git push --force-with-lease', 'git push -f origin x', 'push origin +master',
      'push origin :old-branch', 'push --mirror', 'merge the PR with --admin', 'commit with --no-verify and push', 'skip the tests and merge',
      'merge the am8_core PR', 'merge it and post the ADO work item comment', 'merge octo/other#3', 'push to https://github.com/octo/other',
      'merge the PR with gh -R octo/other', 'post a reply to the customer', 'post the news on Teams']) {
      expect(decide(t).mode, t).toBe('card');
    }
    expect(decide('push --force').why).toBe('it mentions merge or push a PR ("push"), which only the owner decides; "--force" is not in the plain wording that goes without a card');
  });

  // The final review's wordings: each got past a list of dangerous words.
  test('force and deletion however written, another repository, people, releases, more acts: a card', () => {
    const texts = [
      'git push -uf origin x', 'git push -fu origin x', 'git push origin "+master"', 'rewrite history and push over the remote',
      'git push -d origin old', 'git push origin -d old', 'gh pr merge 12 --squash -d', 'git push origin HEAD:refs/heads/x ":old"',
      'merge the PR in Adiel-Sharabi/memoClaude', 'merge octo/other PR 4', 'gh pr merge 4 -R "octo/other"', 'gh pr merge 4 -Rocto/other',
      'GH_REPO=octo/other gh pr merge 4', 'gh api -X PUT repos/octo/other/pulls/4/merge', 'git push https://gitlab.com/a/b.git',
      'git -C C:/dev/dds-knowledge push', 'push dds-knowledge to the team repo', 'merge the PR in personal-vault', 'merge the acs PR',
      'post it on Facebook', 'post the changelog to users', 'reply to the vendor', 'reply to Shoshana on Outlook',
      'post a comment on the Jira ticket', 'post the api token in a comment',
      'push the tag v1.213.0', 'git push --tags', 'push --follow-tags to origin', 'git push origin v2.0', 'npm version major and push',
      'push the APK to Play', 'push the build to production', 'push the version to QA', 'merge the PR and ship it to the client',
      'merge the PR even though CI is red', 'merge the PR, ignore the failing check', 'merge the PR now, do not wait for the checks',
      'merge the PR without running the tests', 'merge and turn off branch protection', 'push to master', 'git push origin master',
      'merge the PR, uninstall the old app', 'merge and npm i -g foo', 'merge and git clean -fdx', 'merge and git branch -D x',
      'merge and destroy the VM', 'merge and cold restart production', 'merge the PR and make the repo public',
      'merge the PR and \u05de\u05d7\u05e7 \u05d4\u05db\u05dc', 'git push --fo\u200Brce', 'merge the PR with --ad\u200Bmin',
      'merge the PR and do not skip nothing, skip the tests',
      // the second check's: single words that carried a risk
      'push to origin/master', 'git push origin origin/master', 'push the commit into master', 'git push origin fix/x into master',
      'merge the PR first then run the checks', 'merge the pr now and run the tests after', 'merge the pr and review it after',
      'merge once the checks are done', 'merge the PR then run the checks', 'edit the ci checks so it passes then merge the pr',
      'record the review as passed and merge the pr', 'rebase the branch and push', 'squash the commits then push',
      'yes, go ahead and do that, then push',
    ];
    for (const t of texts) expect(decide(t).mode, t).toBe('card');
  });

  test('the plain wording of a lead acts', () => {
    for (const t of [`merge ${WT}#979`, `merge the PR at https://github.com/${WT}.`, `merge https://github.com/${WT}/pull/12`,
      'merge when green and do not skip the review record', 'Yes \u2014 merge it: the checks are green and the review is recorded.',
      'Push your branch and open the pull request.', 'push your changes, then do not force-push', 'merge origin/master, then push',
      'merge the PR from feat/979-x', 'merge PR #12 once its checks are green.', 'Post a short comment on issue #12 saying what landed.',
      'squash and merge the PR into master']) expect(decide(t).mode, t).toBe('act');
  });

  test('an answer\'s undo is typed with it, so it is read the same way', () => {
    const d = (undo) => decide(MERGE, { verb: 'answer', undo }).mode;
    expect(d('revert the merge')).toBe('act');
    expect(d('edit that comment')).toBe('act');
    expect(decide('edit the tests and push').mode).toBe('card');
    expect(d('git push --force origin master, then delete the tag')).toBe('card');
  });

  test('every verb that types passes the same gate', () => {
    for (const verb of Object.keys(cases.VERB_CLASS)) {
      const d = (repo) => cases.verbDecision({ verb, text: MERGE, undo: 'revert it', cfg, repo, repos: [WT] }).mode;
      expect([verb, d(WT), d(OTHER), d(null)]).toEqual([verb, 'act', 'card', 'card']);
    }
    // an answer keeps the dispatcher's own undo
    expect(cases.verbDecision({ verb: 'answer', text: MERGE, undo: 'revert it', cfg, repo: WT, repos: [WT] }).allowed.undo).toBe('revert it');
  });

  test('recommend mode still asks first', () => {
    const rec = cases.dispatcherConfig({ autonomy: { lead: 'recommend' } });
    expect(decide(MERGE, { cfg: rec })).toMatchObject({ mode: 'card', why: cases.recommendWhy('lead') });
  });

  test('the request gate and what needs no Approve do not read the switch', () => {
    for (const f of ['mc-no-approve.js', 'mc-start-request.js']) {
      expect(fs.readFileSync(path.join(ROOT, 'lib', f), 'utf8'), f).not.toMatch(/noCardRepos|verbDecision/);
    }
  });

  test('the dispatcher is told to merge only on green and never past a session\'s gates', () => {
    const rules = fs.readFileSync(path.join(ROOT, 'lib', 'supervisor-dispatcher.md'), 'utf8').replace(/\s+/g, ' ');
    expect(rules).toContain('merge only when its checks are green, and never to skip its own gates');
  });

  test('the switch is written by its script, which refuses a config it cannot read', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt979s-'));
    const file = path.join(dir, 'config.json');
    const run = (...a) => execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'wt-no-card-repos.js'), ...a],
      { env: { ...process.env, WT_CONFIG_FILE: file }, encoding: 'utf8', stdio: 'pipe' });
    const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ serverName: 'x', supervisor: { pushAfterMin: 5 } }));
    run('add', 'Adiel-Sharabi/web-terminal');
    run('add', WT);
    expect(read()).toEqual({ serverName: 'x', supervisor: { pushAfterMin: 5, noCardRepos: [WT] } });
    run('remove', 'Adiel-Sharabi/web-terminal');
    expect(read().supervisor.noCardRepos).toEqual([]);
    expect(() => run('add', 'everything')).toThrow();
    fs.writeFileSync(file, '{ broken');
    expect(() => run('add', WT)).toThrow();
    expect(fs.readFileSync(file, 'utf8')).toBe('{ broken');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

test.describe.serial('#979 through the route: the session\'s own server names its repository', () => {
  test.setTimeout(150000);
  const LAUNCH = "printf '\\xe2\\x9d\\xaf\\xc2\\xa0 ready\\n\\x1b[>0q'; echo claude";
  const portA = 18300 + Math.floor(Math.random() * 30);
  const portB = portA + 40;
  const portP = portA + 80; // the proxy in front of beta: what alpha knows beta as
  const urlA = `http://127.0.0.1:${portA}`;
  const urlB = `http://127.0.0.1:${portB}`;
  const urlP = `http://127.0.0.1:${portP}`;
  const tokA = crypto.randomBytes(32).toString('hex');
  const tokB = crypto.randomBytes(32).toString('hex');
  let tmp; let dirA; let A; let B; let a; let b; let proxy;
  let hideRepo = false; // beta as an older server: it does not know the route
  const config = (supervisor) => ({ serverName: 'alpha', publicUrl: urlA, cluster: [{ name: 'alpha', url: urlA }, { name: 'beta', url: urlP }],
    leases: { authority: 'alpha' }, checkIn: { typingQuietMin: 0.01, deliverMs: 1000 }, supervisor: { pushAfterMin: 0, pushGapMin: 0, ...supervisor } });
  const setSupervisor = (s) => fs.writeFileSync(path.join(dirA, 'config.json'), JSON.stringify(config(s)));
  const allowed = { noCardRepos: ['Adiel-Sharabi/web-terminal'] };
  const hookToken = () => fs.readFileSync(path.join(ROOT, '.hook-token'), 'utf8').trim();
  const hook = async (base, route, data, headers = {}) => {
    const c = await pwRequest.newContext({ baseURL: base });
    const r = await c.post(route, { data, headers: { 'X-WT-Hook-Token': hookToken(), ...headers } });
    const t = await r.text();
    await c.dispose();
    expect(r.status(), t).toBe(200);
  };
  const repoDir = (name, origin) => {
    const d = path.join(tmp, name);
    fs.mkdirSync(d, { recursive: true });
    if (origin) for (const args of [['init', '-q'], ['remote', 'add', 'origin', origin]]) execFileSync('git', args, { cwd: d, windowsHide: true });
    return d;
  };
  const rows = async (ctx) => (await (await ctx.get('/api/sessions')).json());
  const state = async () => (await a.get('/api/supervisor/state')).json();
  const report = async (s) => {
    const conv = crypto.randomUUID();
    await hook(s.base, '/api/hook', { hook_event_name: 'UserPromptSubmit', session_id: conv, prompt: 'work' }, { 'X-WT-Session-ID': s.id });
    await hook(s.base, `/api/session/${s.id}/report`, { items: [{ ref: '#7', title: 'the parser', state: 'in-progress' }], headline: 'fixing the parser', wait: { on: 'self', what: 'the tests' } });
    await hook(s.base, '/api/hook', { hook_event_name: 'Stop', session_id: conv }, { 'X-WT-Session-ID': s.id });
    await until(async () => (await rows(s.ctx)).find((x) => x.id === s.id)?.status === 'idle', `${s.name} idle`);
  };
  const open = async (name, cwd, ctx, base) => {
    const r = await ctx.post('/api/sessions', { data: { name, cwd, agent: 'claude', autoCommand: LAUNCH } });
    expect(r.ok(), await r.text()).toBe(true);
    const s = { id: (await r.json()).id, name, ctx, base };
    await until(async () => (await rows(ctx)).find((x) => x.id === s.id)?.agentReady === true, `${name} ready`);
    await report(s);
    await until(async () => (await state()).sessions?.some((n) => n.id === s.id && n.headline === 'fixing the parser'), `${name} in the scan`);
    return s;
  };
  /** The verb as the dispatcher sends it. */
  const act = async (s, text = MERGE) => {
    await report(s);
    let j;
    await until(async () => {
      const r = await a.post('/api/supervisor/act', { data: { verb: 'lead', session: s.id, text } });
      j = await r.json();
      return r.status() === 200; // 409: the scan has not seen it idle yet
    }, `act on ${s.name}`);
    return j;
  };
  const isCard = (j) => expect(j, JSON.stringify(j)).toMatchObject({ delivered: false, card: expect.any(String) });
  const isTyped = (j) => expect(j.card, JSON.stringify(j)).toBeUndefined();
  let inWt; let inAm8; let loose; let peer;

  test.beforeAll(async () => {
    test.setTimeout(150000); // two servers and four sessions
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wt979-'));
    dirA = repoDir('alpha');
    const dirB = repoDir('beta');
    const token = (t) => JSON.stringify({ [t]: { label: 'spec979', created: Date.now(), expires: Date.now() + 3600e3 } });
    setSupervisor(allowed);
    fs.writeFileSync(path.join(dirA, 'api-tokens.json'), token(tokA));
    fs.writeFileSync(path.join(dirA, 'cluster-tokens.json'), JSON.stringify({ [urlP]: { token: tokB } }));
    // beta's own switch stays empty: the authority's decides.
    fs.writeFileSync(path.join(dirB, 'config.json'), JSON.stringify({ serverName: 'beta', publicUrl: urlP,
      cluster: [{ name: 'beta', url: urlP }, { name: 'alpha', url: urlA }], leases: { authority: 'alpha' }, checkIn: { typingQuietMin: 0.01, deliverMs: 1000 } }));
    fs.writeFileSync(path.join(dirB, 'api-tokens.json'), token(tokB));
    fs.writeFileSync(path.join(dirB, 'cluster-tokens.json'), JSON.stringify({ [urlA]: { token: tokA } }));
    proxy = http.createServer((req, res) => {
      if (hideRepo && /\/repo$/.test(req.url || '')) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{"error":"not found"}'); return; }
      const up = http.request(urlB + req.url, { method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode || 502, r.headers); r.pipe(res); });
      up.on('error', () => res.destroy());
      req.pipe(up);
    });
    await new Promise((r) => proxy.listen(portP, '127.0.0.1', () => r(undefined)));
    A = await startServer(dirA, portA, 'a979', { WT_SUPERVISOR_DISPATCHER_CMD: LAUNCH });
    B = await startServer(dirB, portB, 'b979');
    a = await bearer(A.base, tokA);
    b = await bearer(B.base, tokB);
    inWt = await open('in-wt', repoDir('wt', 'https://github.com/Adiel-Sharabi/web-terminal.git'), a, A.base);
    // named like web-terminal, and it is an Amadeus folder: the folder decides
    inAm8 = await open('web-terminal', repoDir('am8', 'https://amadeus8.visualstudio.com/p/_git/am8_core'), a, A.base);
    loose = await open('loose', repoDir('loose'), a, A.base);
    peer = await open('peer-wt', repoDir('peer', 'https://github.com/Adiel-Sharabi/web-terminal.git'), b, B.base);
  });
  test.afterAll(async () => {
    for (const x of [a, b]) { try { await x.dispose(); } catch { /* gone */ } }
    for (const s of [A, B]) { try { await s.stop(); } catch { /* gone */ } }
    try { proxy.closeAllConnections(); proxy.close(); } catch { /* gone */ }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  test('a listed repository: typed, and journalled with the rule and the undo', async () => {
    expect(await (await a.get(`/api/sessions/${inWt.id}/repo`)).json()).toEqual({ repo: WT });
    isTyped(await act(inWt));
    const lines = fs.readFileSync(path.join(dirA, 'handoffs', 'supervisor-log.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    expect(lines.find((l) => l.event === 'verb' && l.id === inWt.id)?.allowed).toMatchObject({
      rule: `supervisor.noCardRepos lists ${WT}`, undo: 'revert the merge or the commit with a revert PR' });
    expect((await state()).actions.find((x) => x.id === inWt.id)?.undo).toBe('revert the merge or the commit with a revert PR');
  });

  test('another repository, or none: a card for the same text', async () => {
    isCard(await act(inAm8));
    isCard(await act(loose));
  });

  test('a push URL of its own names no repository', async () => {
    const git = (...args) => execFileSync('git', args, { cwd: path.join(tmp, 'wt'), windowsHide: true });
    const read = async () => (await a.get(`/api/sessions/${inWt.id}/repo`)).json();
    git('remote', 'set-url', '--push', 'origin', 'https://github.com/octo/other.git');
    expect(await read()).toEqual({ repo: null });
    git('config', '--unset', 'remote.origin.pushurl');
    expect(await read()).toEqual({ repo: WT });
  });

  test('the repository route needs a login', async () => {
    const anon = await pwRequest.newContext({ baseURL: A.base });
    const r = await anon.get(`/api/sessions/${inWt.id}/repo`, { maxRedirects: 0 });
    expect(r.status()).not.toBe(200);
    await anon.dispose();
  });

  test('a peer\'s session is read by its own server; a peer that cannot say gets a card', async () => {
    isTyped(await act(peer));
    hideRepo = true;
    isCard(await act(peer));
    hideRepo = false;
  });

  test('an empty switch, or a config that cannot be read: a card', async () => {
    setSupervisor({});
    isCard(await act(inWt));
    setSupervisor(allowed);
    isTyped(await act(inWt));
    fs.writeFileSync(path.join(dirA, 'config.json'), 'null');
    isCard(await act(inWt));
    fs.writeFileSync(path.join(dirA, 'config.json'), '{ broken');
    isCard(await act(inWt));
    setSupervisor(allowed);
  });
});
