// #611 - "How I work": the per-machine usage logs rolled up into replicated ledger records, the per-week
// and per-work-item sections of the usage report. No server, no model. The review of 2026-12-07 is the
// definition the weekly figures follow.
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const wk = require('../lib/usage-week');
const { createSessionAccumulator, wanted } = require('../lib/usage-session');
const col = require('../lib/usage-collector');
const { buildReport, renderText } = require('../lib/usage-report');
const { createUsageStore } = require('../lib/usage-store');
const { createUsageService } = require('../lib/usage-service');
const { createAgentSessionMap } = require('../lib/usage-agent-sessions');
const { createInlineWorker } = require('../lib/usage-thread');
const { askReplyPrefix } = require('../lib/session-brief');
const { parseTailnetStatus } = require('../lib/device-ops');

const dirs = [];
const mk = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); dirs.push(d); return d; };
test.afterAll(() => { for (const d of dirs) try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch { /* left for the OS */ } });
const jsonl = (file, rows) => fs.writeFileSync(file, rows.map((r) => `${JSON.stringify(r)}\n`).join(''));

const PHONE = '203.0.113.1';
const TABLET = '203.0.113.2';
const DESK = '203.0.113.3';
const TAILNET = { [PHONE]: { host: 'my-phone', os: 'android' }, [TABLET]: { host: 'my-tablet', os: 'android' }, [DESK]: { host: 'my-desk', os: 'windows' } };

test.describe('weeks', () => {
  test('a week starts Monday 00:00 UTC', () => {
    expect(wk.weekOf('2026-11-30T00:00:00Z')).toBe('2026-11-30');
    expect(wk.weekOf('2026-11-29T23:59:59Z')).toBe('2026-11-23');
    expect(wk.weekOf(Date.parse('2026-12-06T23:00:00Z'))).toBe('2026-11-30');
    expect(wk.weekOfDay('2026-12-07')).toBe('2026-12-07');
    expect(wk.weekOf('nonsense')).toBeNull();
  });
});

test.describe('what a transcript says about the owner', () => {
  const user = (at, text, extra = {}) => ({ type: 'user', timestamp: at, message: { role: 'user', content: text }, ...extra });
  const asst = (at, id, content) => ({ type: 'assistant', timestamp: at, requestId: `r-${id}`, message: { id, model: 'claude-opus-5-5', usage: { output_tokens: 1 }, content } });

  test('card answers, questions asked and check-ins are counted per week, and no text is kept', () => {
    const acc = createSessionAccumulator();
    const prefix = askReplyPrefix({ question: 'secret-611 which way?' });
    acc.main(user('2026-11-25T10:00:00Z', 'secret-611 do the thing'));
    const q = [{ type: 'tool_use', id: 'q1', name: 'AskUserQuestion', input: { questions: [] } }];
    acc.main(asst('2026-11-25T10:01:00Z', 'm1', q));
    acc.main(asst('2026-11-25T10:01:00Z', 'm1', q)); // the same block on a second line counts once
    acc.main(user('2026-11-25T10:05:00Z', `${prefix}the first`));
    acc.main(user('2026-11-26T10:05:00Z', '[web-terminal check-in] anything left?'));
    acc.main(user('2026-12-01T10:05:00Z', `  ${prefix}the second`));
    acc.main(user('2026-12-01T10:06:00Z', `he wrote ${prefix} in the middle`));
    acc.main(user('2026-12-01T10:07:00Z', `${prefix}an injected one`, { isMeta: true }));
    const s = acc.finish();
    expect(s.weekly).toMatchObject({ '2026-11-23': { cards: 1, asked: 1, checkins: 1 }, '2026-11-30': { cards: 1, asked: 0, checkins: 0 } });
    const rec = col.buildSessionRecord({ origin: 'A', sid: 'x', summary: { ...s, project: 'p' }, entry: null });
    expect(rec.weekly).toEqual(s.weekly);
    expect(JSON.stringify(rec)).not.toContain('secret-611');
  });

  test('a session with none of them still counts its prompt in the week it was sent', () => {
    const acc = createSessionAccumulator();
    acc.main(user('2026-11-25T10:00:00Z', 'hello'));
    acc.main(asst('2026-11-25T10:01:00Z', 'm1', []));
    const s = acc.finish();
    expect(s.weekly).toEqual({ '2026-11-23': { cards: 0, asked: 0, checkins: 0, human: 1, auto: 0, corr: 0, peakCtx: 0 } });
    expect(col.buildSessionRecord({ origin: 'A', sid: 'x', summary: { ...s, project: 'p' }, entry: null }).weekly).toEqual(s.weekly);
    expect(wanted(JSON.stringify(asst('2026-11-25T10:01:00Z', 'm1', [])))).toBe(true);
  });
});

/** A set of logs in a temp folder, with the paths the service and the worker are given. */
function logSet(rows = {}) {
  const dir = mk('wt-how-logs-');
  const names = { deviceOps: 'device-ops', deviceViews: 'device-views', sessionCost: 'session-cost', journal: 'journal', workItems: 'work-items', checkIn: 'check-in', handoff: 'handoff', supervisor: 'supervisor', uiEvents: 'ui-events' };
  const files = Object.fromEntries(Object.entries(names).map(([k, n]) => [k, path.join(dir, `${n}.jsonl`)]));
  for (const [k, v] of Object.entries(rows)) jsonl(files[k], v);
  return { dir, files };
}

const W = '2026-11-23';
const ROWS = {
  deviceOps: [{ t: '2026-11-24T08:00:00Z', src: PHONE, server: 'A' }, { t: '2026-11-24T09:00:00Z', src: PHONE }, { t: '2026-11-25T09:00:00Z', src: 'local' }, { t: '2026-12-01T09:00:00Z', src: DESK }],
  deviceViews: [
    { t: '2026-11-24T08:00:00Z', event: 'attach', mode: 'background', src: PHONE },
    { t: '2026-11-24T09:00:00Z', event: 'detach', mode: 'active', src: PHONE, ms: 3600000 },
    { t: '2026-11-24T10:00:00Z', event: 'detach', mode: 'background', src: PHONE, ms: 999 },
    { t: '2026-11-25T09:00:00Z', event: 'detach', mode: 'active', src: DESK, ms: 1800000 },
  ],
  sessionCost: [
    { t: '2026-11-24T08:00:00Z', agentSessionId: 'c1', cost: { total_cost_usd: 1 } },
    { t: '2026-11-24T09:00:00Z', agentSessionId: 'c1', cost: { total_cost_usd: 5 } },
    { t: '2026-11-25T09:00:00Z', agentSessionId: 'c2', cost: { total_cost_usd: 2.4 } },
  ],
  journal: [{ at: Date.parse('2026-11-24T08:00:00Z'), event: 'opened', name: 'secret-611' }, { at: Date.parse('2026-11-24T09:00:00Z'), event: 'closed' }],
  workItems: [
    { at: '2026-11-24T08:00:00Z', key: 'me/app#1', event: 'reported', state: 'in-progress', sessionId: 'wt-1', title: 'secret-611 title', note: 'secret-611 note' },
    { at: '2026-11-25T08:00:00Z', key: 'me/app#1', event: 'reported', state: 'done', sessionId: 'wt-1' },
    { at: '2026-11-25T09:00:00Z', key: 'me/app#2', event: 'reported', state: 'planning', sessionId: 'wt-1' },
  ],
  checkIn: [
    { at: '2026-11-24T08:00:00Z', event: 'sent', name: 'secret-611' }, { at: '2026-11-24T08:10:00Z', event: 'answered' },
    { at: '2026-11-24T09:00:00Z', event: 'precheck', verdict: 'skip', reason: 'secret-611 reason' }, { at: '2026-11-24T10:00:00Z', event: 'precheck', verdict: 'tell' },
  ],
  handoff: [
    { at: '2026-11-24T08:00:00Z', event: 'started', trigger: 'auto' }, { at: '2026-11-24T09:00:00Z', event: 'failed', trigger: 'auto', reason: 'x' },
    { at: '2026-11-24T10:00:00Z', event: 'started', trigger: 'manual' },
    // #630 - a child that asked for its own hand-off is the automation at work, like 'auto'.
    { at: '2026-11-24T11:00:00Z', event: 'started', trigger: 'self' },
  ],
  supervisor: [{ at: Date.parse('2026-11-24T08:00:00Z'), event: 'prompt-delivered' }, { at: Date.parse('2026-11-24T08:01:00Z'), event: 'prompt-refused' }, { at: Date.parse('2026-11-24T08:02:00Z'), event: 'closed-out' }],
};

test.describe('the logs of one machine, per week', () => {
  test('each log becomes counts, and nothing a log says in words leaves it', () => {
    const { files } = logSet(ROWS);
    const r = wk.rollupLogs(wk.readLogs(files));
    expect(r.weeks[W]).toEqual({
      prompts: { [PHONE]: 2, local: 1 }, viewMs: { [PHONE]: 3600000, [DESK]: 1800000 }, costUsd: 7.4, opened: 1, items: 2,
      checkins: { sent: 1, answered: 1, skipped: 1 }, handoffs: { started: 2, failed: 1 }, supervisor: { delivered: 1, refused: 1 },
    });
    expect(r.weeks['2026-11-30'].prompts).toEqual({ [DESK]: 1 });
    expect(r.weeks['2026-11-30'].checkins).toEqual({ sent: 0, answered: 0, skipped: 0 });
    expect(JSON.stringify(r)).not.toContain('secret-611');
    expect(r.items.find((i) => i.item === 'me/app#1')).toEqual({ item: 'me/app#1', first: '2026-11-24T08:00:00.000Z', done: '2026-11-25T08:00:00.000Z', delivered: '2026-11-25T08:00:00.000Z', lastDay: '2026-11-25', sessions: ['wt-1'], state: 'done', stateAt: '2026-11-25T08:00:00.000Z' });
    // `state` is the one word of a log line that is kept, so only a known state name may pass.
    const odd = wk.rollupLogs({ workItems: { state: 'ok', from: null, lines: [{ at: '2026-11-24T08:00:00Z', key: 'me/app#1', event: 'reported', state: 'secret-611', sessionId: 'wt-1' }] } });
    expect(odd.items).toHaveLength(1);
    expect(JSON.stringify(odd)).not.toContain('secret-611');
  });

  test('a recorded week is not replaced by what a rotated, missing or unreadable log has left of it', () => {
    const { files } = logSet({ deviceOps: ROWS.deviceOps });
    jsonl(files.journal, [{ at: Date.parse('2026-12-02T08:00:00Z'), event: 'opened' }]);
    jsonl(`${files.journal}.1`, [{ at: Date.parse('2026-11-26T08:00:00Z'), event: 'opened' }]); // rotated: starts mid-week
    fs.mkdirSync(files.checkIn); // present but unreadable
    const r = wk.rollupLogs(wk.readLogs(files));
    const prev = { prompts: { x: 9 }, opened: 7, checkins: { sent: 3, answered: 2, skipped: 1 }, supervisor: { delivered: 4, refused: 0 } };
    const m = wk.mergeWeek(prev, r.weeks[W], r.meta, W);
    expect(m.prompts).toEqual({ [PHONE]: 2, local: 1 });       // a complete log: recomputed
    expect(m.opened).toBe(7);                                   // rotated past the week's start: kept
    expect(m.checkins).toEqual(prev.checkins);                  // unreadable: kept
    expect(m.supervisor).toEqual(prev.supervisor);              // absent: kept
    expect(wk.mergeWeek(null, r.weeks[W], r.meta, W).opened).toBe(1); // nothing recorded yet: what is left counts
    expect(wk.mergeWeek(prev, r.weeks['2026-11-30'], r.meta, '2026-11-30').opened).toBe(1); // wholly covered
  });

  test('a work item keeps its start and its done through a rotation', () => {
    const prev = { item: 'me/app#1', first: '2026-11-01T00:00:00.000Z', done: '2026-11-05T00:00:00.000Z', lastDay: '2026-11-05', sessions: ['wt-0'] };
    const next = { item: 'me/app#1', first: '2026-11-20T00:00:00.000Z', done: null, lastDay: '2026-11-20', sessions: ['wt-1'] };
    expect(wk.mergeItem(prev, next)).toEqual({ item: 'me/app#1', first: prev.first, done: prev.done, lastDay: '2026-11-20', sessions: ['wt-0', 'wt-1'] });
  });

  test('only a reference is an item key - free text never becomes a record; every session of a busy item is kept', () => {
    const line = (key, sessionId) => ({ at: '2026-11-24T08:00:00Z', key, event: 'reported', state: 'planning', sessionId });
    const lines = [line('#lost-secret-words', 'wt-1'), ...Array.from({ length: 45 }, (_, i) => line('ado:123', `wt-${i}`))];
    const { items } = wk.rollupLogs({ workItems: { state: 'ok', from: null, lines } });
    expect(items.map((i) => i.item)).toEqual(['ado:123']);
    expect(items[0].sessions).toHaveLength(45);
    expect(wk.mergeItem(items[0], { ...items[0], sessions: ['wt-new'] }).sessions).toHaveLength(46);
  });

  test('a source address is a phone, a tablet or a desktop from the tailnet and the config', () => {
    expect(wk.deviceKinds([PHONE, TABLET, DESK, 'local', '203.0.113.99'], TAILNET, { 'my-tablet': 'tablet' })).toEqual({
      [PHONE]: { k: 'phone' }, [TABLET]: { k: 'tablet', set: true }, [DESK]: { k: 'desktop' }, local: { k: 'desktop' },
    });
    expect(parseTailnetStatus({ Self: { DNSName: 'my-desk.tail.example.', OS: 'windows', TailscaleIPs: [DESK] }, Peer: { k: { HostName: 'my-phone', OS: 'android', TailscaleIPs: [PHONE] } } }))
      .toEqual({ [DESK]: { host: 'my-desk', os: 'windows' }, [PHONE]: { host: 'my-phone', os: 'android' } });
  });
});

test.describe('a collection pass writes them', () => {
  function rig({ files, tailnet = TAILNET, state, claudeDir = null, log, tailnetDevices } = {}) {
    const dir = mk('wt-how-svc-');
    if (state) fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state));
    let clock = Date.parse('2026-12-02T12:00:00Z');
    const store = createUsageStore({ dir: path.join(dir, 'ledger'), origin: 'Alpha', now: () => clock });
    const inline = createInlineWorker();
    const scans = [];
    const worker = { call: async (op, req) => { if (op === 'scan') { scans.push(Object.keys(req.known)); return { sessions: [], left: 0, projectCache: {} }; } if (op === 'weeks') return inline.call(op, req); return op === 'bh' ? { items: [] } : { projects: [] }; } };
    const svc = createUsageService({
      store, worker, claudeDir, statePath: path.join(dir, 'state.json'), now: () => clock,
      agentSessions: createAgentSessionMap({ load: () => [], append: () => {} }),
      getConfig: () => null, defaultRoots: () => [], readConfig: () => ({ deviceClasses: { 'my-tablet': 'tablet' } }),
      getPeers: () => [], getJson: async () => ({ status: 404 }),
      logs: files, log, tailnetDevices: tailnetDevices || (async () => tailnet),
    });
    return { svc, store, scans, dir, advance: (ms) => { clock += ms; } };
  }

  test('one record per week and per work item; unchanged ones are not written again; the open week at most every 2 hours', async () => {
    const { files } = logSet(ROWS);
    const r = rig({ files });
    expect(await r.svc.collectOnce()).toMatchObject({ weeks: 2, workItems: 2 });
    const week = r.store.get('Alpha|week|2026-11-23');
    expect(week).toMatchObject({ type: 'week', week: W, opened: 1, devices: { [PHONE]: { k: 'phone' }, [DESK]: { k: 'desktop' }, local: { k: 'desktop' } } });
    expect(r.store.get('Alpha|item|me/app#1')).toMatchObject({ type: 'work-item', item: 'me/app#1', done: '2026-11-25T08:00:00.000Z', sessions: ['wt-1'] });
    expect(await r.svc.collectOnce()).toMatchObject({ weeks: 0, workItems: 0, written: 0 });
    fs.appendFileSync(files.deviceOps, `${JSON.stringify({ t: '2026-12-01T10:00:00Z', src: DESK })}\n`); // the open week (2026-11-30)
    r.advance(30 * 60e3);
    expect(await r.svc.collectOnce()).toMatchObject({ weeks: 0 });
    r.advance(2 * 3600e3);
    expect(await r.svc.collectOnce()).toMatchObject({ weeks: 1 });
    expect(r.store.get('Alpha|week|2026-11-30').prompts).toEqual({ [DESK]: 2 });
    fs.appendFileSync(files.deviceOps, `${JSON.stringify({ t: '2026-11-24T10:00:00Z', src: DESK })}\n`); // a closed week is written at once
    expect(await r.svc.collectOnce()).toMatchObject({ weeks: 1 });
  });

  test('a machine without tailscale says so once, not on every pass', async () => {
    const lines = [];
    const { files } = logSet({ deviceOps: ROWS.deviceOps });
    const r = rig({ files, log: (m) => lines.push(m), tailnetDevices: async () => { throw new Error('no tailscale'); } });
    await r.svc.collectOnce();
    await r.svc.collectOnce();
    expect(lines.filter((l) => l.includes('tailnet'))).toHaveLength(1);
  });

  test('a device the tailnet no longer lists keeps the kind already recorded', async () => {
    const { files } = logSet({ deviceOps: ROWS.deviceOps });
    let tailnet = TAILNET;
    const r = rig({ files, tailnet: new Proxy({}, { get: (_t, k) => tailnet[k] }) });
    await r.svc.collectOnce();
    tailnet = {};
    fs.appendFileSync(files.deviceOps, `${JSON.stringify({ t: '2026-11-24T10:00:00Z', src: PHONE })}\n`);
    await r.svc.collectOnce();
    expect(r.store.get('Alpha|week|2026-11-23').devices[PHONE]).toEqual({ k: 'phone' });
  });

  test('a session recorded before these counts were read is read once more', async () => {
    const r = rig({ files: logSet().files, claudeDir: mk('wt-how-claude-'), state: { v: 1, sessions: { old: { sig: 's', at: 1, hash: 'h', cls: 'pr-review', ev: col.ENTRYPOINT_REV }, preContext: { sig: 's', at: 1, hash: 'h', cls: 'pr-review', ev: col.ENTRYPOINT_REV, hv: col.HOW_REV }, done: { sig: 's', at: 1, hash: 'h', cls: 'pr-review', ev: col.ENTRYPOINT_REV, hv: col.HOW_REV, cv: col.CONTEXT_REV, wv: col.WAKE_REV, xv: col.EFFORT_REV } } } });
    await r.svc.collectOnce();
    expect(r.scans[0]).toEqual(['done']);
  });
});

// --- the report -------------------------------------------------------------------------

const NOW = Date.parse('2026-12-07T12:00:00Z');
let seq = 0;
const rec = (origin, type, key, body) => ({ type, origin, seq: ++seq, at: '2026-12-07T09:00:00.000Z', key, ...body });
const sessionRec = (origin, sid, o) => rec(origin, 'session', `${origin}|${sid}`, {
  sid, start: o.start, end: o.start, project: o.project || 'app', cls: o.cls || 'interactive', wtId: o.wtId || null,
  units: o.units, byDay: { [o.start.slice(0, 10)]: o.units }, models: o.models || { 'opus-5-5': { calls: 1, units: o.units } },
  prompts: o.prompts || { human: 0, auto: 0 }, wakes: o.wakes || { n: 0, units: 0, auto: { n: 0, units: 0 } },
  time: { activeMs: 0, idleMs: 0, waitYouMs: (o.waits || []).reduce((a, b) => a + b, 0) * 60e3, waits: (o.waits || []).length, waitsMin: o.waits || [] },
  compactions: o.compactions || 0, peakCtx: o.peakCtx || 0, quality: { humanCorrections: o.corrections || 0 }, ...(o.weekly ? { weekly: o.weekly } : {}),
});

function fixture() {
  return [
    sessionRec('Alpha', 'a', { start: '2026-11-24T08:00:00Z', units: 6e6, wtId: 'wt-1', prompts: { human: 4, auto: 1 }, waits: [10, 30, 200], peakCtx: 200000, compactions: 2, corrections: 1,
      wakes: { n: 3, units: 2e6, auto: { n: 1, units: 1e6 } }, weekly: { [W]: { cards: 2, asked: 4, checkins: 1 } } }),
    sessionRec('Beta', 'b', { start: '2026-11-25T08:00:00Z', units: 2e6, cls: 'pr-review', project: 'other', prompts: { human: 0, auto: 1 }, models: { 'sonnet-5-5': { calls: 1, units: 2e6 } } }),
    sessionRec('Beta', 'c', { start: '2026-11-26T08:00:00Z', units: 4e6, wtId: 'wt-9', prompts: { human: 1, auto: 0 }, waits: [50], peakCtx: 100000 }),
    rec('Alpha', 'week', `Alpha|week|${W}`, { week: W, prompts: { [PHONE]: 2, [TABLET]: 3, local: 1 }, viewMs: { [PHONE]: 7200000 }, devices: { [PHONE]: { k: 'phone' }, [TABLET]: { k: 'tablet', set: true }, local: { k: 'desktop' } },
      checkins: { sent: 2, answered: 1, skipped: 1 }, handoffs: { started: 3, failed: 1 }, supervisor: { delivered: 4, refused: 2 }, opened: 5, items: 2, costUsd: 10 }),
    rec('Beta', 'week', `Beta|week|${W}`, { week: W, prompts: { [TABLET]: 1, '203.0.113.99': 2, local: 4 }, devices: { [TABLET]: { k: 'phone' }, local: { k: 'desktop' } }, opened: 1, items: 1, costUsd: 5 }),
    rec('Alpha', 'work-item', 'Alpha|item|me/app#1', { item: 'me/app#1', first: '2026-11-24T08:00:00.000Z', done: '2026-11-24T20:00:00.000Z', lastDay: '2026-11-24', sessions: ['wt-1'] }),
    rec('Alpha', 'work-item', 'Alpha|item|me/app#2', { item: 'me/app#2', first: '2026-11-24T09:00:00.000Z', done: null, lastDay: '2026-11-25', sessions: ['wt-1'] }),
    rec('Beta', 'work-item', 'Beta|item|me/app#1', { item: 'me/app#1', first: '2026-11-23T20:00:00.000Z', done: null, lastDay: '2026-11-26', sessions: ['wt-9'] }),
    rec('Beta', 'work-item', 'Beta|item|me/app#3', { item: 'me/app#3', first: '2026-11-25T00:00:00.000Z', done: '2026-11-25T02:00:00.000Z', lastDay: '2026-11-25', sessions: ['wt-nobody'] }),
  ];
}

test.describe('the How I work section', () => {
  test('one row per whole Monday week of the window, with the review\'s definitions, summed over machines', () => {
    const rep = buildReport(fixture(), { now: NOW, days: 14 });
    const how = rep.howIWork;
    expect(how.weeks.map((w) => [w.week, w.partial])).toEqual([['2026-11-23', false], ['2026-11-30', false], ['2026-12-07', true]]);
    expect(how.weeks[0]).toMatchObject({
      unitsM: 12, routineUnitsM: 0, humanPrompts: 5, autoPrompts: 2, sessionsWithHuman: 2, unitsPerHumanPromptM: 2.4,
      waitYouH: 5, waitYouPerSessionH: 2.5, medianWaitMin: 50, wakes: 3, autoWakes: 1, wakeUnitsM: 2, compactions: 2,
      medianPeakCtxK: 200, opusSharePct: 83, corrections: 1, cards: 2, asked: 4, checkinPrompts: 1,
      prompts: { phone: 2, tablet: 4, desktop: 5, other: 2 }, viewH: { phone: 2, tablet: 0, desktop: 0, other: 0 },
      checkins: { sent: 2, answered: 1, skipped: 1 }, handoffs: { started: 3, failed: 1 }, supervisor: { delivered: 4, refused: 2 },
      opened: 6, items: 3, costUsd: 15,
    });
    expect(how.logsFrom).toEqual(['Alpha', 'Beta']);
    expect(how.logsMissing).toEqual([]);
  });

  test('it is about the owner, so a work/private filter does not cut it; --machine does, and an older machine is named', () => {
    const recs = fixture().filter((r) => !(r.type === 'week' && r.origin === 'Beta'));
    const work = buildReport(recs, { now: NOW, days: 14, scope: 'work' });
    expect(work.howIWork.weeks[0].humanPrompts).toBe(5);
    expect(work.howIWork.logsMissing).toEqual(['Beta']);
    // an item no session can class is left out of --work, and said so
    expect(work.howIWork.workItems.unclassed).toBe(1);
    expect(renderText(work)).toContain('1 more could not be classed');
    expect(buildReport(recs, { now: NOW, days: 14, machine: 'alpha' }).howIWork.weeks[0]).toMatchObject({ humanPrompts: 4, opened: 5 });
  });

  test('a work item: its sessions\' units shared between the items they reported, start to done, how often the owner was asked', () => {
    const items = buildReport(fixture(), { now: NOW, days: 14 }).howIWork.workItems;
    expect(items).toMatchObject({ worked: 3, done: 2, noSessions: 1, unclassed: 0, medianStartToDoneH: 24, medianUnitsM: 7 });
    expect(items.list).toEqual([
      { item: 'me/app#1', started: '2026-11-23', startToDoneH: 24, sessions: 2, unitsM: 7, asked: 2, waited: 2.5 },
      { item: 'me/app#2', started: '2026-11-24', startToDoneH: null, sessions: 1, unitsM: 3, asked: 2, waited: 1.5 },
      // no session of it is in the ledger: unknown, never zero
      { item: 'me/app#3', started: '2026-11-25', startToDoneH: 2, sessions: 1, unitsM: null, asked: null, waited: null },
    ]);
  });

  test('the text report prints the section, in ASCII', () => {
    const text = renderText(buildReport(fixture(), { now: NOW, days: 42 }));
    expect(text).toContain('How I work');
    expect(text).toMatch(/2026-10-26/);
    expect(text).toContain('me/app#1');
    expect(/^[\x20-\x7e\n]*$/.test(text)).toBe(true);
  });
});

// --- #608: companion screens, answer surfaces, `you` waits and pushes -------------------

const dev = (kind) => ({ kind, platform: kind === 'desktop' ? 'windows' : 'android', app: '1.121.0' });
const UI_ROWS = [
  { t: '2026-11-24T08:00:00Z', event: 'screen', screen: 'sessions', ms: 60000, device: dev('phone'), src: PHONE },
  { t: '2026-11-24T08:05:00Z', event: 'screen', screen: 'sessions', ms: 30000, device: dev('phone'), src: PHONE },
  { t: '2026-11-24T08:06:00Z', event: 'screen', screen: 'mission-control', ms: 120000, device: dev('desktop'), src: DESK, text: 'secret-608' },
  { t: '2026-11-24T08:07:00Z', event: 'screen', screen: 'sessions', ms: 5000, device: null, src: PHONE },
  { t: '2026-11-24T09:00:00Z', event: 'wait', phase: 'start', id: 's1' },
  { t: '2026-11-24T09:00:00Z', event: 'wait', phase: 'start', id: 's1' }, // a restart wrote it again
  { t: '2026-11-24T09:10:00Z', event: 'answer', id: 's1', route: 'question', screen: 'session', card: null, device: dev('phone'), src: PHONE },
  { t: '2026-11-24T09:10:00Z', event: 'wait', phase: 'answered', id: 's1', ms: 600000, route: 'question', screen: 'session', device: dev('phone'), src: PHONE },
  { t: '2026-11-24T10:00:00Z', event: 'answer', id: 's2', route: 'typed', screen: null, card: null, device: null, src: TABLET },
  { t: '2026-11-24T11:00:00Z', event: 'wait', phase: 'start', id: 's2' },
  { t: '2026-11-24T11:30:00Z', event: 'wait', phase: 'ended', id: 's2', ms: 1800000 },
  { t: '2026-11-24T11:00:00Z', event: 'push', id: 's2', kind: 'waiting', via: ['fcm'] },
  { t: '2026-11-24T11:01:00Z', event: 'push', id: 's2', kind: 'constructor', via: [] },
  { t: '2026-11-24T11:02:00Z', event: 'push-open', kind: 'waiting', via: 'push', device: dev('phone'), src: PHONE },
];
const UI_FIGURES = {
  screens: { 'phone/sessions': { n: 2, ms: 90000 }, 'desktop/mission-control': { n: 1, ms: 120000 }, 'other/sessions': { n: 1, ms: 5000 } },
  answers: { 'question@session|phone': 1, [`typed@-|src:${TABLET}`]: 1 },
  youWaits: { started: 2, answered: 1, ended: 1, min: { 'question@session': [10] } },
  pushes: { sent: { waiting: 1, constructor: 1 }, opened: { waiting: 1 } },
};

test.describe('companion use, per week (#608)', () => {
  test('screens, answers by surface, you waits (each once) and pushes become counts', () => {
    const { files } = logSet({ uiEvents: UI_ROWS });
    const r = wk.rollupLogs(wk.readLogs(files));
    expect(r.weeks[W]).toEqual(UI_FIGURES);
    expect(JSON.stringify(r)).not.toContain('secret-608');
  });

  test('a client that makes up names cannot grow the week record past what the ledger takes', () => {
    const rows = [];
    for (let i = 0; i < 3000; i++) {
      const name = `x${i}`.padEnd(40, 'y');
      rows.push({ t: '2026-11-24T08:00:00Z', event: 'screen', screen: name, ms: 1, device: dev('phone') },
        { t: '2026-11-24T08:00:00Z', event: 'answer', id: 'a', route: 'card', screen: name, src: `203.0.113.${i}` },
        { t: new Date(Date.parse('2026-11-24T08:00:00Z') + i * 1000).toISOString(), event: 'wait', phase: 'answered', id: 'a', ms: 6e8, route: 'card', screen: name },
        { t: '2026-11-24T08:00:00Z', event: 'push-open', kind: name });
    }
    const { files } = logSet({ uiEvents: rows });
    const week = wk.rollupLogs(wk.readLogs(files)).weeks[W];
    expect(Buffer.byteLength(JSON.stringify(week))).toBeLessThan(32 * 1024);
    // nothing is lost from the totals: what has no room of its own is counted as "other"
    expect(Object.values(week.screens).reduce((a, v) => a + v.n, 0)).toBe(3000);
    expect(Object.values(week.answers).reduce((a, v) => a + v, 0)).toBe(3000);
    expect(week.youWaits.answered).toBe(3000);
    expect(Object.values(week.pushes.opened).reduce((a, v) => a + v, 0)).toBe(3000);
    expect(Object.keys(week.pushes.opened)).toContain('(other)'); // not a name a screen or a push can have
  });

  test('the collection pass records the device kind of an answer known only by its address', async () => {
    const { files } = logSet({ uiEvents: UI_ROWS });
    const dir = mk('wt-how-svc-');
    const store = createUsageStore({ dir: path.join(dir, 'ledger'), origin: 'Alpha' });
    const inline = createInlineWorker();
    const svc = createUsageService({
      store, worker: { call: async (op, req) => (op === 'weeks' ? inline.call(op, req) : op === 'scan' ? { sessions: [], left: 0, projectCache: {} } : op === 'bh' ? { items: [] } : { projects: [] }) },
      claudeDir: null, statePath: path.join(dir, 'state.json'), agentSessions: createAgentSessionMap({ load: () => [], append: () => {} }),
      getConfig: () => null, defaultRoots: () => [], readConfig: () => ({ deviceClasses: { 'my-tablet': 'tablet' } }),
      getPeers: () => [], getJson: async () => ({ status: 404 }), logs: files, tailnetDevices: async () => TAILNET,
    });
    await svc.collectOnce();
    expect(store.get(`Alpha|week|${W}`).devices).toEqual({ [TABLET]: { k: 'tablet', set: true } });
  });

  const uiRecords = () => [
    rec('Alpha', 'week', `Alpha|week|${W}`, { week: W, ...UI_FIGURES, devices: { [TABLET]: { k: 'tablet', set: true } } }),
    rec('Beta', 'week', `Beta|week|${W}`, { week: W, screens: { 'phone/sessions': { n: 1, ms: 3600000 } }, answers: { 'question@session|desktop': 2 },
      youWaits: { started: 2, answered: 2, ended: 0, min: { 'question@session': [2, 4] } }, pushes: { sent: { waiting: 3 }, opened: {} }, devices: {} }),
  ];

  test('the report sums every machine before it takes a median', () => {
    const app = buildReport(uiRecords(), { now: NOW, days: 14 }).howIWork.app;
    expect(app.screens).toEqual([
      { screen: 'sessions', visits: 4, hours: { phone: 1, tablet: 0, desktop: 0, other: 0 } },
      { screen: 'mission-control', visits: 1, hours: { phone: 0, tablet: 0, desktop: 0, other: 0 } },
    ]);
    expect(app.answers).toEqual([
      { surface: 'question@session', answers: { phone: 1, tablet: 0, desktop: 2, other: 0 }, waits: 3, medianMin: 4 },
      { surface: 'typed@-', answers: { phone: 0, tablet: 1, desktop: 0, other: 0 }, waits: 0, medianMin: null },
    ]);
    expect(app.weeks).toEqual([{ week: W, partial: false, started: 4, answered: 3, ended: 1, medianMin: 4, sent: 5, opened: 1 }]);
    const text = renderText(buildReport(uiRecords(), { now: NOW, days: 14 }));
    expect(text).toContain('mission-control');
    expect(text).toContain('question@session');
    expect(/^[\x20-\x7e\n]*$/.test(text)).toBe(true);
  });

  test('with nothing recorded about the app, the report says nothing about it', () => {
    const rep = buildReport(fixture(), { now: NOW, days: 14 });
    expect(rep.howIWork.app).toBeNull();
    expect(renderText(rep)).not.toContain('companion screens');
  });
});
