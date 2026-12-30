// #1021 - the management share (lib/usage-management.js), an ESTIMATE: what managing sessions spent themselves,
// as a share of all units. Pure, over made-up ledger records.
const { test, expect } = require('@playwright/test');
const { buildReport } = require('../lib/usage-report');
const { NEVER } = require('../lib/usage-management');
const retro = require('../lib/usage-retro');

const NOW = new Date(2026, 11, 9, 12).getTime();
const DAY = '2026-12-08';
const wt = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
let seq = 0;
const session = (extra = {}) => {
  seq += 1;
  return {
    type: 'session', origin: 'Alpha', at: '2026-12-08T10:00:00Z', key: `Alpha|s${seq}`, sid: `s${seq}`, start: '2026-12-08T08:00:00Z',
    cls: 'interactive', wtId: wt(seq), name: `task ${seq}`, units: 10e6, sub: { n: 0, units: 0 }, byDay: { [DAY]: 10e6 }, ...extra,
  };
};
const management = (records, o = {}) => buildReport(records, { now: NOW, days: 7, ...o }).management;
/** Is the one record [r], beside [others], a manager's? Every record spends 10M. */
const isManager = (r, ...others) => management([r, ...others]).sessions - management(others).sessions === 1;

test.describe('#1021 who is a manager', () => {
  test('an ordinary session is not; the bug hunter\'s orchestrator is', () => {
    expect(isManager(session())).toBe(false);
    expect(isManager(session({ cls: 'bh-orchestrator' }))).toBe(true);
  });

  test('a name that says so', () => {
    for (const name of ['Orchestrator night', 'the orchestrating one', 'team lead', 'Supervisor', 'dispatcher', 'watch PR 3', 'PR watcher', 'watches CI', 'watching', 'release manager']) {
      expect(isManager(session({ name })), name).toBe(true);
    }
    for (const name of ['leading zeros', 'misleading', 'stopwatch', 'watchdog fix', 'managers list']) expect(isManager(session({ name })), name).toBe(false);
  });

  test('the parent of another session, by parentWt or by a spawnedBy that is an id', () => {
    expect(isManager(session({ wtId: wt(900) }), session({ parentWt: wt(900).toUpperCase() }))).toBe(true);
    expect(isManager(session({ wtId: wt(901) }), session({ spawnedBy: wt(901) }))).toBe(true);
    // spawnedBy is mostly a display name: a name is nobody's id
    expect(isManager(session({ wtId: 'task alpha' }), session({ spawnedBy: 'task alpha' }))).toBe(false);
  });

  test('the parent is found whatever machine its child ran on, filtered to one machine or not', () => {
    const records = [session({ wtId: wt(902) }), session({ origin: 'Beta', key: 'Beta|c', parentWt: wt(902) })];
    expect(management(records, { machine: 'Alpha' })).toEqual({ unitsM: 10, sessions: 1, sharePct: 100 });
  });

  test('the hand-off successor of a manager, and its successor', () => {
    const records = [
      session({ wtId: wt(910), name: 'lead' }),
      session({ wtId: wt(912), name: 'third', replaces: [wt(911)] }),
      session({ wtId: wt(911), name: 'second', replaces: [wt(910)] }),
      session({ wtId: wt(913), name: 'other', replaces: [wt(999)] }),
    ];
    expect(management(records)).toMatchObject({ sessions: 3, sharePct: 75 });
    // a parent that left no record of its own still hands the role on
    expect(isManager(session({ replaces: [wt(920)] }), session({ parentWt: wt(920) }))).toBe(true);
  });

  test('never a worker, a review, a check, a script, a cloud or an outside session', () => {
    expect([...NEVER].sort()).toEqual(['bh-worker', 'cloud', 'cloud-copy', 'external', 'headless', 'pipeline-check', 'pr-review']);
    for (const cls of NEVER) {
      const r = session({ cls, name: 'lead', wtId: wt(930) });
      expect(isManager(r, session({ parentWt: wt(930) })), cls).toBe(false);
      expect(management([r, session({ replaces: [wt(930)] })]).sessions, `${cls} successor`).toBe(0);
    }
  });
});

test.describe('#1021 the figure', () => {
  test('its own units: the subagents\' are left out, and only the part inside the window counts', () => {
    const lead = session({ name: 'lead', units: 40e6, sub: { n: 2, units: 10e6 }, byDay: { '2026-11-01': 20e6, [DAY]: 20e6 } });
    // half of its own 30M lies in the window, of 20M + 30M spent in it
    expect(management([lead, session({ units: 30e6, byDay: { [DAY]: 30e6 } })])).toEqual({ unitsM: 15, sessions: 1, sharePct: 30 });
  });

  test('the retrospective says it is an estimate and pools it from its units', async () => {
    const m = retro.METRICS.find((x) => x.id === 'management_share');
    expect(m).toMatchObject({ area: 'cost', unit: '%', better: 'down', kind: 'share', needs: 'links' });
    expect(m.label).toContain('estimate');
    expect(buildReport([session()], { now: NOW }).basis.management).toContain('estimate');
    const x = m.get({ has: true, r: { management: { unitsM: 5 }, totals: { unitsM: 20, sessions: 4 } } });
    expect(x).toEqual({ v: 25, n: 4, num: 500, den: 20 });
  });
});
