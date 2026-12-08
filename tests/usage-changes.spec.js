// #638 - the change log: what a line may hold, how it travels in the week records, the fold, "too early"
// until a whole week has passed, no trend across a definition change, and the command. Pure over the
// modules and the script (its log and ledger redirected to a temporary directory).
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const ops = require('../lib/usage-ops');
const wk = require('../lib/usage-week');
const changeLog = require('../lib/usage-changes');
const retro = require('../lib/usage-retro');
const { artifactModel, renderArtifact } = require('../lib/retro-artifact');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'change-log.js');
const at = (s) => Date.parse(s);
const add = (t, extra = {}) => ops.changeRecord('add', { ref: '#1', repo: 'demo', kind: 'behaviour', title: 'Fewer compactions', figures: [{ id: 'compactions', base: 10 }], baselineWeek: '2026-11-30', ...extra }, at(t));
const live = (t, extra = {}) => ops.changeRecord('live', { ref: '#1', repo: 'demo', ...extra }, at(t));
const revert = (t) => ops.changeRecord('revert', { ref: '#1', repo: 'demo' }, at(t));

// one session a week: enough for the ledger's figures of that week
const session = (week, compactions) => ({
  type: 'session', origin: 'a', sid: `s-${week}`, at: `${week}T10:00:00Z`, key: `a|s-${week}`, start: `${week}T10:00:00Z`,
  units: 1e6, byDay: { [`${week.slice(0, 8)}${String(Number(week.slice(8)) + 1).padStart(2, '0')}`]: 1e6 },
  cls: 'child', project: 'p', compactions, peakCtx: 100e3, models: {}, tok: {}, prompts: { human: 2, auto: 0 },
});
const weekRecord = (week, changes, origin = 'a') => ({ type: 'week', origin, week, at: `${week}T12:00:00Z`, key: `${origin}|week|${week}`, changes });
const build = (week, records, now) => retro.buildRetro(week, { records, now: at(now), gh: null, model: null, previous: null, waiting: null, limit: null });
const SESSIONS = [session('2026-11-30', 10), session('2026-12-07', 7), session('2026-12-14', 4)];

test.describe('a line of the change log', () => {
  test('holds titles and figures, and refuses a path, an address or a credential', () => {
    expect(add('2026-12-08T10:00:00Z')).toMatchObject({ event: 'change', ref: '#1', kind: 'behaviour', figures: [{ id: 'compactions', base: 10 }] });
    const bad = [
      { title: 'see C:/dev/secret' }, { title: 'see C:\\dev' }, { title: 'in /home/someone/notes' }, { title: 'at https://x.test' },
      { title: 'mail someone@example.com' }, { title: `token ghp_${'a1'.repeat(8)}` }, { title: 'two\nlines' }, { title: 'x'.repeat(121) },
      { figures: [{ label: 'in /var/log/x/' }] }, { figures: [{ id: 'compactions', base: 'many' }] }, { kind: 'idea' },
      { ref: '1' }, { ref: `${'o'.repeat(60)}/${'r'.repeat(30)}#1` }, { baselineWeek: '2026-12-01' }, { machines: 'a b' },
    ];
    for (const b of bad) expect(add('2026-12-08T10:00:00Z', b), JSON.stringify(b)).toHaveProperty('error');
    expect(ops.changeRecord('add', { ref: '#1', kind: 'definition', title: 'Cache read / write split by context size' }, Date.now())).not.toHaveProperty('error');
  });

  test('a line read back from a peer is checked again', () => {
    expect(ops.readChange(add('2026-12-08T10:00:00Z'))).toEqual(add('2026-12-08T10:00:00Z'));
    expect(ops.readChange({ ...add('2026-12-08T10:00:00Z'), title: 'C:/x/y' })).toBeNull();
    expect(ops.readChange({ event: 'review', t: '2026-12-08T10:00:00Z' })).toBeNull();
  });
});

test.describe('the way to the retrospective: the week records', () => {
  const logsWith = (lines, state = 'ok') => Object.fromEntries(Object.keys(wk.TIME_FIELD).map((k) => [k,
    k === 'changes' ? { state, lines, from: null, first: null } : { state: 'absent', lines: [], from: null, first: null }]));

  test('a week record carries its events, and a week without one is not changed', () => {
    // another log has a line in the week before, so that week is rolled up with the change log read
    const other = { state: 'ok', lines: [{ at: '2026-12-01T10:00:00Z', event: 'sent' }], from: null, first: null };
    const rolled = wk.rollupLogs({ ...logsWith([add('2026-12-08T10:00:00Z'), live('2026-12-09T10:00:00Z')]), checkIn: other });
    const figures = wk.mergeWeek(null, rolled.weeks['2026-12-07'], rolled.meta, '2026-12-07');
    expect(figures.changes.map((e) => e.event)).toEqual(['change', 'change-live']);
    const quiet = wk.mergeWeek(null, rolled.weeks['2026-11-30'], rolled.meta, '2026-11-30');
    expect(quiet.checkins).toMatchObject({ sent: 1 });
    expect(quiet).not.toHaveProperty('changes');
  });

  test('one event read two ways is one event', () => {
    const had = { changes: [live('2026-12-09T10:00:00Z')] };
    const now = { changes: [live('2026-12-09T10:00:00Z', { pr: 5 })] };
    const rolled = wk.rollupLogs(logsWith(now.changes));
    expect(wk.mergeWeek(had, now, rolled.meta, '2026-12-07').changes).toEqual(now.changes);
  });

  test('a recorded event stays when the log loses it', () => {
    const had = { changes: [add('2026-12-08T10:00:00Z')] };
    const rolled = wk.rollupLogs(logsWith([live('2026-12-09T10:00:00Z')]));
    expect(wk.mergeWeek(had, rolled.weeks['2026-12-07'], rolled.meta, '2026-12-07').changes).toHaveLength(2);
    expect(wk.mergeWeek(had, {}, logsWith([], 'absent'), '2026-12-07').changes).toHaveLength(1);
  });

  test('a new event is a difference the open week is rewritten for', () => {
    expect(wk.sameChanges({ changes: [add('2026-12-08T10:00:00Z')] }, { changes: [add('2026-12-08T10:00:00Z')] })).toBe(true);
    expect(wk.sameChanges({}, { changes: [add('2026-12-08T10:00:00Z')] })).toBe(false);
    expect(wk.sameChanges({}, {})).toBe(true);
  });

  test('events of two machines fold into one change, in time order', () => {
    const records = [weekRecord('2026-12-07', [live('2026-12-09T10:00:00Z', { pr: 5 })], 'b'), weekRecord('2026-12-07', [add('2026-12-08T10:00:00Z')])];
    const [c, ...more] = changeLog.foldChanges(changeLog.eventsOf(records));
    expect(more).toEqual([]);
    expect(c).toMatchObject({ title: 'Fewer compactions', status: 'live', pr: 5, liveAt: '2026-12-09T10:00:00.000Z' });
  });
});

test.describe('what the retrospective says', () => {
  const changes = [add('2026-12-01T10:00:00Z'), live('2026-12-08T10:00:00Z')];
  const records = [...SESSIONS, weekRecord('2026-12-07', changes)];

  test('too early until one whole week after the live time has passed', async () => {
    // the week it went live in is mixed, so it does not count
    const data = await build('2026-12-07', records, '2026-12-14T09:00:00Z');
    expect(data.changes.live[0].figures[0]).toMatchObject({ state: 'too-early', base: 10, weeks: [] });
    expect(retro.renderHtml(data)).toContain('too early');
  });

  test('then each whole week since, with its sample size, against the value before', async () => {
    const data = await build('2026-12-14', records, '2026-12-21T09:00:00Z');
    expect(data.changes.live[0].figures[0].weeks).toEqual([{ week: '2026-12-14', value: 4, n: 1, of: 'sessions', trend: 'better', note: null }]);
    const html = retro.renderHtml(data);
    expect(html).toContain('Changes and their effect');
    expect(html).toContain('(1 sessions)');
  });

  test('a value before that was not written down is read from the baseline week', async () => {
    const records2 = [...SESSIONS, weekRecord('2026-12-07', [add('2026-12-01T10:00:00Z', { figures: [{ id: 'child_compactions' }] }), live('2026-12-02T10:00:00Z')])];
    const data = await build('2026-12-14', records2, '2026-12-21T09:00:00Z');
    expect(data.changes.live[0].figures[0].base).toBe(10);
    expect(data.changes.live[0].figures[0].weeks.map((w) => w.value)).toEqual([7, 4]);
  });

  test('a definition change: no trend across it, in its own section or the scorecard', async () => {
    const definition = [
      add('2026-12-01T10:00:00Z', { ref: '#2', kind: 'definition', title: 'Compactions counted another way', figures: [{ id: 'compactions', base: 10 }] }),
      live('2026-12-09T10:00:00Z', { ref: '#2' }),
    ];
    const data = await build('2026-12-14', [...records, weekRecord('2026-11-30', definition, 'b')], '2026-12-21T09:00:00Z');
    const card = data.card.find((m) => m.id === 'compactions');
    expect(card).toMatchObject({ value: 4, mean: null, trend: null, redefined: '2026-12-09' });
    const behaviour = data.changes.live.find((c) => c.ref === '#1').figures[0];
    expect(behaviour.state).toBe('not-comparable');
    expect(behaviour.weeks[0]).toMatchObject({ trend: null, note: 'definition changed 2026-12-09' });
    expect(data.changes.live.find((c) => c.ref === '#2').figures[0].state).toBe('definition');
    // an untouched figure still compares
    expect(data.card.find((m) => m.id === 'units')).not.toHaveProperty('redefined');
    expect(retro.renderHtml(data)).toContain('not comparable');
    // the model is told why there is no average
    expect(retro.buildPrompt({ week: data.week, card: data.card, losses: [], lastWeek: [] })).toContain('Compactions: 4 | not comparable, its definition changed');
    // and last week's proposal about it is not judged
    const previous = { proposals: [{ id: 'wake', change: 'x', metric: 'compactions', valueThen: 7 }] };
    const judged = await retro.buildRetro('2026-12-07', { records: [...records, weekRecord('2026-11-30', definition, 'b')], now: at('2026-12-14T09:00:00Z'), gh: null, model: null, previous, waiting: null, limit: null });
    expect(judged.lastWeek[0]).toMatchObject({ moved: null, redefined: '2026-12-09' });
  });

  test('with no baseline week named, still no trend across a definition change', async () => {
    const noBase = [add('2026-12-01T10:00:00Z', { baselineWeek: undefined }), live('2026-12-08T10:00:00Z')];
    const definition = [
      add('2026-12-01T10:00:00Z', { ref: '#2', kind: 'definition', title: 'Counted another way' }),
      live('2026-12-09T10:00:00Z', { ref: '#2' }),
    ];
    const data = await build('2026-12-14', [...SESSIONS, weekRecord('2026-12-07', noBase), weekRecord('2026-11-30', definition, 'b')], '2026-12-21T09:00:00Z');
    expect(data.changes.live.find((c) => c.ref === '#1').figures[0].weeks[0]).toMatchObject({ value: 4, trend: null, note: 'definition changed 2026-12-09' });
    // a value written down long before it went live: a change of meaning between the two counts too
    const early = [add('2026-11-03T10:00:00Z', { baselineWeek: undefined }), live('2026-12-08T10:00:00Z')];
    const older = [add('2026-11-03T10:00:00Z', { ref: '#2', kind: 'definition', title: 'Counted another way' }), live('2026-11-11T10:00:00Z', { ref: '#2' })];
    const then = await build('2026-12-14', [...SESSIONS, weekRecord('2026-12-07', early), weekRecord('2026-11-09', older, 'b')], '2026-12-21T09:00:00Z');
    expect(then.changes.live.find((c) => c.ref === '#1').figures[0].weeks[0]).toMatchObject({ trend: null, note: 'definition changed 2026-11-11' });
  });

  test('a definition change switched off and on again breaks at every switch; a corrected time does not add one', () => {
    const daysOf = (events) => changeLog.definitionBreaks(changeLog.foldChanges(events)).get('compactions').map((t) => new Date(t).toISOString().slice(0, 10));
    const def = add('2026-12-01T10:00:00Z', { kind: 'definition' });
    expect(daysOf([def, live('2026-12-02T10:00:00Z'), revert('2026-12-09T10:00:00Z'), live('2026-12-16T10:00:00Z')])).toEqual(['2026-12-02', '2026-12-09', '2026-12-16']);
    expect(daysOf([def, live('2026-12-02T10:00:00Z'), live('2026-12-03T10:00:00Z', { at: '2026-12-01T10:00:00Z' })])).toEqual(['2026-12-01']);
  });

  test('planned changes are named; a live one past its review date is due until it has a verdict', async () => {
    const more = [add('2026-12-01T10:00:00Z', { ref: '#3', title: 'Not yet' })];
    const data = await build('2026-12-28', [...records, weekRecord('2026-11-30', more, 'b')], '2027-01-04T09:00:00Z');
    expect(data.changes.planned).toEqual([{ ref: '#3', title: 'Not yet', kind: 'behaviour' }]);
    expect(data.changes.due).toEqual([{ ref: '#1', title: 'Fewer compactions', reviewOn: '2026-12-29' }]);
    const review = ops.changeRecord('review', { ref: '#1', repo: 'demo', verdict: 'worked', figures: [{ id: 'compactions', base: 4 }] }, at('2027-01-03T09:00:00Z'));
    const after = await build('2026-12-28', [...records, weekRecord('2026-12-28', [review], 'b')], '2027-01-04T09:00:00Z');
    expect(after.changes.due).toEqual([]);
    expect(after.changes.live[0]).toMatchObject({ verdict: 'worked' });
    expect(after.changes.live[0].figures[0].measured).toBe(4);
  });

  test('the owner\'s page draws it, and a title is never markup', async () => {
    const nasty = [add('2026-12-01T10:00:00Z', { title: '<script>x</script>' }), live('2026-12-08T10:00:00Z')];
    const data = await build('2026-12-14', [...SESSIONS, weekRecord('2026-12-07', nasty)], '2026-12-21T09:00:00Z');
    expect(retro.renderHtml(data)).not.toContain('<script>x');
    const model = artifactModel({ retro: data, series: [] });
    expect(model.changes.live[0].title).toBe('<script>x</script>');
    expect(renderArtifact(model)).not.toContain('<script>x');
  });

  test('every figure a change may name is documented', () => {
    const doc = fs.readFileSync(path.join(ROOT, 'docs', 'WEEKLY-RETRO.md'), 'utf8');
    for (const m of retro.WATCHED) expect(doc, m.id).toContain(`\`${m.id}\``);
  });
});

test.describe('the command', () => {
  let dir;
  let env;
  test.beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-changes-'));
    env = { ...process.env, WT_CHANGES_FILE: path.join(dir, 'changes.jsonl'), WT_FLEET_USAGE_DIR: path.join(dir, 'usage') };
  });
  test.afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = (...args) => {
    try { return { code: 0, out: execFileSync(process.execPath, [SCRIPT, ...args], { env, cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) }; } catch (e) { return { code: e.status, out: String(e.stderr) }; }
  };
  const lines = () => fs.readFileSync(env.WT_CHANGES_FILE, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

  test('add, live, revert and review one change; list shows it', () => {
    expect(run('add', '--ref', '#9', '--kind', 'behaviour', '--title', 'A change', '--metric', 'compactions=12', '--figure', 'items re-opened=3', '--baseline-week', '2026-11-30').code).toBe(0);
    expect(run('live', '--ref', '#9', '--at', '2026-12-08T12:00:00Z', '--pr', '7').code).toBe(0);
    expect(run('revert', '--ref', '#9').code).toBe(0);
    expect(run('review', '--ref', '#9', '--verdict', 'cannot-tell', '--figure', 'items re-opened=1').code).toBe(0);
    expect(lines().map((l) => l.event)).toEqual(['change', 'change-live', 'change-reverted', 'change-review']);
    // the later events take the added record's repo, so they fold into it
    expect(new Set(lines().map((l) => l.repo)).size).toBe(1);
    const out = run('list').out;
    expect(out).toContain('#9  reverted');
    expect(out).toContain('items re-opened = 3');
  });

  test('refuses an unknown change, an unknown figure and a bad title, writing nothing', () => {
    expect(run('live', '--ref', '#404').out).toContain('no change recorded');
    expect(run('add', '--ref', '#9', '--kind', 'behaviour', '--title', 'x', '--metric', 'nothing=1').out).toContain('not a figure the report computes');
    expect(run('add', '--ref', '#9', '--kind', 'behaviour', '--title', 'see C:/dev/x').code).toBe(2);
    expect(fs.existsSync(env.WT_CHANGES_FILE)).toBe(false);
    expect(run('live', '--ref', '#404', '--force').code).toBe(0);
  });

  const fromPeer = (...changes) => {
    fs.mkdirSync(env.WT_FLEET_USAGE_DIR, { recursive: true });
    const rec = { type: 'week', origin: 'peer', seq: 1, at: '2026-12-08T10:00:00Z', key: 'peer|week|2026-12-07', week: '2026-12-07', changes };
    fs.writeFileSync(path.join(env.WT_FLEET_USAGE_DIR, 'peer.jsonl'), `${JSON.stringify(rec)}\n`);
  };

  test('knows a change another machine recorded, from the ledger', () => {
    fromPeer(add('2026-12-08T10:00:00Z', { ref: 'ado:55' }));
    expect(run('live', '--ref', 'ado:55').code).toBe(0);
  });

  test('an event takes the recorded change\'s repo exactly, none included', () => {
    fromPeer(add('2026-12-08T10:00:00Z', { ref: '#7', repo: undefined }), add('2026-12-08T10:00:01Z', { ref: 'ado:55', repo: undefined }));
    expect(run('live', '--ref', '#7', '--repo', 'demo').out).toContain('leave --repo out');
    expect(run('live', '--ref', '#7').code).toBe(0);
    expect(run('live', '--ref', 'ado:55', '--repo', 'demo').code).toBe(0);
    expect(lines().map((l) => l.repo)).toEqual([undefined, undefined]);
  });

  test('with no --part, the change recorded without one is meant', () => {
    fromPeer(add('2026-12-08T10:00:00Z', { ref: 'ado:9' }), add('2026-12-08T10:00:01Z', { ref: 'ado:9', part: 'second' }));
    expect(run('live', '--ref', 'ado:9').code).toBe(0);
    expect(run('live', '--ref', 'ado:9', '--part', 'second').code).toBe(0);
    expect(lines().map((l) => l.part)).toEqual([undefined, 'second']);
  });

  test('a bare #N is this checkout\'s; another repo\'s needs --repo', () => {
    const here = ops.repoName(ROOT);
    fromPeer(add('2026-12-08T10:00:00Z', { ref: '#8' }), add('2026-12-08T10:00:01Z', { ref: '#9' }), add('2026-12-08T10:00:02Z', { ref: '#9', repo: here }));
    expect(run('live', '--ref', '#8').out).toContain('--repo');
    expect(run('live', '--ref', '#8', '--force').out).toContain('--repo');
    expect(fs.existsSync(env.WT_CHANGES_FILE)).toBe(false);
    expect(run('live', '--ref', '#8', '--repo', 'demo').code).toBe(0);
    expect(run('live', '--ref', '#9').code).toBe(0);
    expect(lines().map((l) => l.repo)).toEqual(['demo', here]);
  });
});
