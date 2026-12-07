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
