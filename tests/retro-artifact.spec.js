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
