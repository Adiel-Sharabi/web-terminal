// #629 - the weekly retrospective as a visual page (lib/retro-artifact.js, scripts/retro-artifact.js): what the
// page shows without notes, that nothing in the data becomes markup, and that a bad artifact slug starts nothing.
const { test, expect } = require('@playwright/test');
const art = require('../lib/retro-artifact');
const script = require('../scripts/retro-artifact');

const card = (id, value, mean, extra = {}) => ({ id, area: 'cost', label: `Label ${id}`, unit: 'M', better: 'down', source: 'ledger', value, mean, weeks: mean === null ? 0 : 4, trend: null, ...extra });
const saved = (over = {}) => ({
  week: '2026-11-30', to: '2026-12-06', judgement: 'First sentence here. Second sentence follows.',
  card: [card('units', 10, 12, { trend: 'better' }), card('items_done', 5, 6), card('red_test_h', null, null, { source: 'ops', label: 'Hours of failed test runs' })],
  losses: [{ id: 'wake', label: 'Re-reading context', metric: 'wake_units', amount: 3, unit: 'M' }],
  proposals: [{ id: 'wake', change: 'Close idle sessions.', metric: 'wake_units', valueThen: 3 }],
  preview: { staleItems: { total: 2, closedInTracker: 1, oldest: [{ item: '#1', state: 'blocked', days: 9, title: 'One', trackerState: 'open' }, { item: 'ado:2', state: 'in-progress', days: 8 }] } },
  sources: { machines: ['A'], logsMissing: [], opsFrom: [], githubErrors: [] },
  ...over,
});

test.describe('the retrospective page', () => {
  test('model families group every ledger model id', () => {
    expect(['opus-5-5', 'sonnet-5', 'haiku-4-5-20251001', 'fable-5-2', null].map(art.familyOf)).toEqual(['opus', 'sonnet', 'haiku', 'other', 'other']);
  });

  test('without notes it says what the saved week says, once each', () => {
    const m = art.artifactModel({ retro: saved(), series: [], builtAt: Date.parse('2026-12-07T08:00:00Z') });
    expect(m.headline).toBe('First sentence here.');
    expect(m.summary).toBe('Second sentence follows.');
    expect(m.kpis.map((k) => k.id)).toEqual(['units', 'items_done']);
    expect(m.problems).toEqual([{ title: 'Re-reading context', plain: '3 M this week.', fix: 'Close idle sessions.', verdict: null, issue: null }]);
    // an operations figure of a week before its recorder began says so; it is never a zero
    expect(m.notRecorded).toEqual([{ metric: 'Hours of failed test runs', why: 'Its recorder started after this week ended.', when: null }]);
    // stuck items: grouped by the tracker's state where it was read, else by the dashboard's
    expect(m.stuck.groups.map((g) => [g.name, g.items.map((i) => i.ref)])).toEqual([['Tracker says: open', ['#1']], ['Dashboard says: in-progress', ['ado:2']]]);
    expect(m.stuck).toMatchObject({ total: 2, closedInTracker: 1 });
  });

  test('notes replace the defaults', () => {
    const notes = { headline: 'H', summary: 'S', problems: [{ title: 'P', verdict: 'stands' }], review: [{ claim: 'c', verdict: 'partly', why: 'w' }], stuck: { total: 7, closedInTracker: 3, testData: 1, groups: [{ name: 'Owner decision', items: [] }] }, notRecorded: [] };
    const m = art.artifactModel({ retro: saved(), series: [], notes });
    expect(m).toMatchObject({ headline: 'H', summary: 'S', problems: notes.problems, review: notes.review, notRecorded: [] });
    expect(m.stuck).toEqual({ groups: notes.stuck.groups, total: 7, closedInTracker: 3, testData: 1 });
  });

  test('nothing in the data becomes markup: it travels as escaped JSON and is drawn as text', () => {
    const evil = '</script><img src=x onerror=alert(1)>' + String.fromCodePoint(0x2028);
    const m = art.artifactModel({ retro: saved({ judgement: `${evil}. Rest.` }), series: [], notes: { problems: [{ title: evil }] } });
    const html = art.renderArtifact(m);
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(html).not.toContain('<img src=x');
    expect(html.match(/<\/script>/g)).toHaveLength(2); // the data element and the page's own script
    expect(html).not.toContain(String.fromCodePoint(0x2028));
    // and the JSON still reads back whole
    const json = /<script type="application\/json" id="data">([\s\S]*?)<\/script>/.exec(html)[1];
    expect(JSON.parse(json).problems[0].title).toBe(evil);
    // values reach the page through textContent only
    expect(html).not.toMatch(/innerHTML\s*=\s*[^'"]/);
  });

  test('the publishing brief names the slug and the page, and a malformed slug starts no session', async () => {
    const b = script.brief('abc12345-0000', 'C:/x/index.html', 'C:/x/published.json');
    expect(b).toContain('slug abc12345-0000');
    expect(b).toContain('C:/x/index.html');
    expect(b).toContain('C:/x/published.json');
    for (const slug of [undefined, '', 'bad slug"; rm', 'x']) {
      await expect(script.publish({ slug, file: 'f', outDir: 'nowhere' })).rejects.toThrow(/slug/);
    }
    // the page holds titles other people wrote: the brief never sends the session to read it
    expect(b).not.toMatch(/read .*index\.html/i);
    // a private page takes no shared_live: the publisher sent one unasked and was refused (422)
    expect(b).toMatch(/Leave shared_live out when .* read value is owner/);
    expect(b).toMatch(/users, org or public, pass that value as shared_live, and for public .*artifact_title/);
  });

  test('the publishing session gets the two artifact calls, reading, and the marker file only', () => {
    const tools = script.publisherTools(require('path').join('C:', 'dev', 'x', 'published.json')).split(',');
    expect(tools.slice(0, 3)).toEqual(['mcp__claude-artifacts__get_artifact', 'mcp__claude-artifacts__publish_files', 'Read']);
    expect(tools[3]).toMatch(/^Edit\(\/\/C:\/dev\/x\/published\.json\)$/);
    expect(tools).toHaveLength(4);
  });

  test('one publisher at a time: the lock is refused while held, taken over once stale', () => {
    const fs = require('fs');
    const os = require('os');
    const file = require('path').join(fs.mkdtempSync(require('path').join(os.tmpdir(), 'retro-lock-')), 'publish.lock');
    expect(script.takeLock(file, 1000)).toBe(true);
    expect(script.takeLock(file, 1000)).toBe(false);
    const old = new Date(Date.now() - 5 * 60e3);
    fs.utimesSync(file, old, old);
    expect(script.takeLock(file, 1000)).toBe(true);
  });
});

// #675 - "where the week went" is the first section of the owner's page, from the saved week alone.
test.describe('#675 the owner\'s page opens with where the week went', () => {
  const summary = {
    groups: [
      { id: 'driven', label: 'sessions you drive', share: 60, sessions: 4, projects: [{ name: 'alpha', share: 40 }], part: { label: 'ran after a hand-off', share: 25 } },
      { id: 'review', label: 'pull request reviews', share: 40, sessions: 9, projects: [], part: null },
    ],
    noProject: 12, size: { over200: 55, over300: 20 }, produced: { itemsDone: 3, bugsTaken: 2, bugsFixed: 1, perItem: { pct: -10, trend: 'same' } },
    level: { messages: 50, average: 100, pct: 50, weeks: 3 },
    losses: [{ id: 'wake', label: 'Re-reading everything when an idle session was woken', share: 7, hours: null, change: 'Close idle sessions sooner.' }],
  };

  test('the page model carries the saved week\'s sentences, and the page shows them before the charts', () => {
    const m = art.artifactModel({ retro: saved({ summary }), series: [] });
    expect(m.went.lead).toBe('Out of every 100 units: 60 in sessions you drive and 40 in pull request reviews.');
    expect(m.went.losses).toEqual(['Re-reading everything when an idle session was woken: 7 of every 100 units. Change: Close idle sessions sooner.']);
    const html = art.renderArtifact(m);
    expect(html.indexOf('id="went"')).toBeGreaterThan(-1);
    expect(html.indexOf('id="went"')).toBeLessThan(html.indexOf('id="where"'));
    expect(html).toContain('style.display=\'none\'');
  });

  test('#679 a family and its parts reach the owner\'s page as text: a name like markup is escaped, and the parts read in plain words', () => {
    const evil = '</script><img src=x onerror=alert(1)>';
    const s = { ...summary, groups: [{ id: 'driven', label: 'sessions you drive', share: 100, sessions: 2, projects: [{ name: evil, share: 70, parts: [{ name: 'am8_core', share: 40 }, { name: evil, share: 30 }] }, { name: 'tool', share: 20 }], part: null }] };
    const m = art.artifactModel({ retro: saved({ summary: s }), series: [] });
    expect(m.went.groups[0]).toContain('of which am8_core 40 and ' + evil + ' 30)');
    const html = art.renderArtifact(m);
    expect(html).not.toContain('<img src=x');
    expect(html.match(/<\/script>/g)).toHaveLength(2);   // the data element and the page's own script, never the name's
    const json = /<script type="application\/json" id="data">([\s\S]*?)<\/script>/.exec(html)[1];
    expect(JSON.parse(json).went.groups[0]).toContain(evil);
  });

  test('an adjusted key figure is read against what the earlier weeks give at the week\'s level of work, and the section shows only with a summary', async ({ page }) => {
    const rows = [card('units', 5, 10, { trend: 'same', basis: 'rate', expected: 5 }), card('items_done', 5, 6)];
    const m = art.artifactModel({ retro: saved({ card: rows, summary }), series: [] });
    expect(m.kpis.find((k) => k.id === 'units')).toMatchObject({ mean: 10, expected: 5 });
    expect(m.kpis.find((k) => k.id === 'items_done')).toMatchObject({ mean: 6, expected: null });
    await page.setContent(art.renderArtifact(m));
    const delta = (label) => page.locator('.kpi', { hasText: label }).locator('.d').textContent();
    // half the figure of the plain average, but exactly what the week's messages give: 0%, not -50%
    expect(await delta('Label units')).toBe('0% vs 4 earlier weeks at this week\u2019s level of work');
    // an unadjusted figure keeps the plain percentage
    expect(await delta('Label items_done')).toBe('-17% vs 4 earlier weeks');
    expect(await page.locator('#went').isVisible()).toBe(true);
    expect(await page.locator('#wentLead').textContent()).toBe(m.went.lead);
    await page.setContent(art.renderArtifact(art.artifactModel({ retro: saved(), series: [] })));
    expect(await page.locator('#went').isVisible()).toBe(false);
  });

  test('a saved week without a summary has no such section and does not throw', () => {
    let m;
    expect(() => { m = art.artifactModel({ retro: saved(), series: [] }); }).not.toThrow();
    expect(m.went).toBeNull();
    expect(() => art.renderArtifact(m)).not.toThrow();
  });

  test('its words travel as escaped JSON, never as markup', () => {
    const evil = '</script><img src=x onerror=alert(1)>';
    const html = art.renderArtifact(art.artifactModel({ retro: saved({ summary: { ...summary, losses: [{ id: 'wake', label: evil, share: 1, hours: null, change: evil }] } }), series: [] }));
    expect(html).not.toContain('<img src=x');
    expect(html.match(/<\/script>/g)).toHaveLength(2);
  });
});

// #996 - the page belongs to one Claude account: a publisher session under another one is answered "not found",
// which ended as ten silent minutes. The login is compared first, and the page goes where the owning one is.
test.describe('#996 the page is published under the account that owns it', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const pub = require('../lib/retro-publish');
  const OWNER = { email: 'owner@example.com', organization: 'Owner org' };
  const OTHER = { email: 'other@example.com', organization: 'Other org' };
  const SLUG = 'abc12345-0000';

  // a cluster as publishOwned sees it: machine name -> who is signed in; 'local' is this one
  function cluster(logins, { marker = { version: 'v2' }, remote = { version: 'v9' }, lost = null } = {}) {
    const calls = [];
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'retro-pub-'));
    const io = {
      target: (url) => ({ url: url || 'local' }),
      peerUrls: () => Object.keys(logins).filter((k) => k !== 'local'),
      call: async (t, method, route, body) => {
        calls.push(`${t.url} ${method} ${route.split('?')[0]}`);
        if (lost && method === 'POST') throw lost;
        if (route === '/api/claude-account') {
          if (!logins[t.url]) throw new Error('unreachable');
          return { status: 200, json: { active: logins[t.url] } };
        }
        if (method === 'POST' && route === '/api/sessions') {
          if (marker) fs.writeFileSync(path.join(outDir, 'published.json'), JSON.stringify(marker));
          return { status: 201, json: { id: 's1' } };
        }
        if (method === 'POST' && route === '/api/usage/retro/artifact') { calls.push(body); return { status: 202, json: { id: 'r1' } }; }
        if (method === 'GET') return { status: 200, json: remote };
        return { status: 200, json: {} };
      },
    };
    const run = (over = {}) => script.publishOwned({ slug: SLUG, account: OWNER, file: 'f', model: { week: '2026-11-30' }, outDir, pollMs: 5, waitMs: 1000, io, ...over });
    return { calls, outDir, run };
  }
  const sessions = (calls) => calls.filter((c) => typeof c === 'string' && c.endsWith('POST /api/sessions'));

  test('signed in to the owning account: published here', async () => {
    const c = cluster({ local: OWNER, peer: OWNER });
    await expect(c.run()).resolves.toMatchObject({ version: 'v2' });
    expect(sessions(c.calls)).toEqual(['local POST /api/sessions']);
  });

  test('signed in to another: no session here, the page goes to a machine on the owning account', async () => {
    const c = cluster({ local: OTHER, down: null, other: OTHER, owner: OWNER });
    await expect(c.run()).resolves.toEqual({ version: 'v9' });
    expect(sessions(c.calls)).toEqual([]);
    expect(c.calls).toContain('owner POST /api/usage/retro/artifact');
    expect(c.calls).toContainEqual({ slug: SLUG, account: OWNER, model: { week: '2026-11-30' } });
  });

  test('with no machine on it, the plain reason at once and nothing started', async () => {
    const c = cluster({ local: OTHER, other: OTHER, down: null });
    await expect(c.run({ waitMs: 10 * 60e3 })).rejects.toThrow(/another Claude account .* no reachable cluster machine is signed in to it/);
    expect(c.calls.filter((x) => String(x).includes('POST'))).toEqual([]);
  });

  test('a start that got no answer is a try, and the page is not sent to a second machine', async () => {
    const timeout = new Error('The operation was aborted due to timeout');
    const refused = Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    const tries = async (logins, lost) => {
      let n = 0;
      const c = cluster(logins, { lost });
      await c.run({ onStarted: () => { n += 1; } }).catch(() => {});
      return { n, posts: c.calls.filter((x) => String(x).includes('POST')).length };
    };
    expect(await tries({ local: OWNER }, timeout)).toEqual({ n: 1, posts: 1 });
    expect(await tries({ local: OWNER }, refused)).toEqual({ n: 0, posts: 1 });
    expect(await tries({ local: OTHER, a: OWNER, b: OWNER }, timeout)).toEqual({ n: 1, posts: 1 });
  });

  test('an unreadable login here is named as that, not as another account', async () => {
    const c = cluster({ local: null });
    await expect(c.run()).rejects.toThrow(/this machine's login could not be read \(unreachable\)/);
  });

  test('a failure on the other machine names its cause', async () => {
    const c = cluster({ local: OTHER, owner: OWNER }, { remote: { error: 'the publisher session reports: artifact not found' } });
    await expect(c.run()).rejects.toThrow(/publishing on owner failed: .*artifact not found/);
  });

  test('the publisher session records its error and the log names it, not a timeout', async () => {
    const c = cluster({ local: OWNER }, { marker: { error: 'artifact not found\n for this account' } });
    const err = c.run({ waitMs: 10 * 60e3 });
    await expect(err).rejects.toThrow('the publisher session reports: artifact not found  for this account');
    expect(script.brief(SLUG, 'C:/x/index.html', 'C:/x/published.json')).toContain('write {"error":');
  });

  test('the login is matched as the account switcher identifies it: email and organization', () => {
    expect(pub.ownsPage(OWNER, OWNER)).toBe(true);
    expect(pub.ownsPage({ ...OWNER, email: 'Owner@Example.com' }, OWNER)).toBe(true);
    expect(pub.ownsPage({ ...OWNER, organization: 'Team' }, OWNER)).toBe(false);
    expect(pub.ownsPage({ ...OWNER, organization: 'Team' }, { email: OWNER.email })).toBe(true);
    expect(pub.ownsPage(OTHER, OWNER)).toBe(false);
    expect(pub.ownsPage(null, OWNER)).toBe(false);
    expect(pub.pageAccount({ retro: { artifact: { account: OWNER } } })).toEqual(OWNER);
    expect(pub.pageAccount({ retro: { artifact: { slug: SLUG } } })).toBeNull();
    expect(() => pub.pageAccount({ retro: { artifact: { account: OWNER.email } } })).toThrow(/retro\.artifact\.account must be/);
  });

  test('an unpublished week is tried again hourly, a bounded number of sessions; a published one never', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'retro-state-'));
    const week = '2026-11-30';
    const hour = pub.RETRY_MS;
    expect(pub.publishDue(null, week, 0)).toBe(true);
    // no machine on the account: no session was started, so it costs no try
    await expect(pub.recorded(dir, { week }, async () => { throw new Error('no machine'); }, () => 0)).rejects.toThrow('no machine');
    expect(pub.readState(dir)).toMatchObject({ week, tries: 0, error: 'no machine' });
    expect(pub.publishDue(pub.readState(dir), week, hour - 1)).toBe(false);
    expect(pub.publishDue(pub.readState(dir), week, hour)).toBe(true);
    for (let i = 0; i < pub.MAX_TRIES; i++) {
      await pub.recorded(dir, { week }, async (started) => { started(); throw new Error('boom'); }, () => 0).catch(() => {});
    }
    expect(pub.publishDue(pub.readState(dir), week, 100 * hour)).toBe(false);
    expect(pub.publishDue(pub.readState(dir), '2026-12-07', 0)).toBe(true);
    await pub.recorded(dir, { week }, async () => ({ version: 'v3' }), () => 0);
    expect(pub.publishDue(pub.readState(dir), week, 100 * hour)).toBe(false);
  });

  test.describe('the route that takes a page from a cluster machine', () => {
    const { request: pwRequest } = require('@playwright/test');
    const { BASE, authCtx } = require('./test-helpers');
    const home = process.env.WT_CLAUDE_ACCOUNT_HOME;
    const remoteDir = path.join(process.env.WT_RETRO_DIR, 'artifact', 'remote');
    const body = () => ({ slug: SLUG, account: OWNER, model: art.artifactModel({ retro: saved(), series: [] }) });
    const signIn = (who) => {
      fs.rmSync(home, { recursive: true, force: true });
      fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
      fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'a', refreshToken: 'r' } }));
      fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'u', organizationUuid: 'o', emailAddress: who.email, organizationName: who.organization } }));
    };
    let ctx;
    test.beforeAll(async () => { ctx = await authCtx(); });
    test.afterAll(async () => { await ctx.dispose(); });
    test.beforeEach(() => { fs.rmSync(remoteDir, { recursive: true, force: true }); });

    test('needs auth, and refuses on another account without writing anything', async () => {
      const anon = await pwRequest.newContext({ baseURL: BASE });
      const no = await anon.post('/api/usage/retro/artifact', { data: body(), maxRedirects: 0 });
      expect([302, 401]).toContain(no.status());
      await anon.dispose();
      signIn(OTHER);
      const r = await ctx.post('/api/usage/retro/artifact', { data: body() });
      expect(r.status()).toBe(409);
      expect(fs.existsSync(remoteDir)).toBe(false);
      expect((await ctx.post('/api/usage/retro/artifact', { data: { ...body(), slug: 'x"; rm' } })).status()).toBe(400);
    });

    test('a frozen machine takes no page, so the sender counts no try and asks another', async () => {
      signIn(OWNER);
      const freeze = process.env.WT_USAGE_FREEZE_FILE;
      expect(freeze, 'the suite redirects the freeze file').toBeTruthy();
      fs.writeFileSync(freeze, JSON.stringify({ reason: 'test' }));
      try {
        expect((await ctx.post('/api/usage/retro/artifact', { data: body() })).status()).toBe(409);
        expect(fs.existsSync(remoteDir)).toBe(false);
      } finally { fs.rmSync(freeze, { force: true }); }
    });

    test('on the owning account it renders the page itself and reports the publish by id', async () => {
      signIn(OWNER);
      const r = await ctx.post('/api/usage/retro/artifact', { data: body() });
      expect(r.status()).toBe(202);
      const { id } = await r.json();
      expect(fs.readFileSync(path.join(remoteDir, 'index.html'), 'utf8')).toContain('<title>Weekly retrospective</title>');
      expect(await (await ctx.get(`/api/usage/retro/artifact?id=${id}`)).json()).toEqual({ version: null, error: null });
      expect((await ctx.post('/api/usage/retro/artifact', { data: body() })).status()).toBe(409); // one at a time
      expect((await ctx.get('/api/usage/retro/artifact?id=nope')).status()).toBe(404);
      pub.writeState(remoteDir, { ...pub.readState(remoteDir), version: 'v5' });
      expect(await (await ctx.get(`/api/usage/retro/artifact?id=${id}`)).json()).toEqual({ version: 'v5', error: null });
    });
  });
});
