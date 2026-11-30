// #596 - the state of a machine's usage alert monitor, read from the tail of its reading file, and the
// "Machines" section of the report that shows it next to each machine's last record. Pure: the file system
// is injected, no server and no real file.
const { test, expect } = require('@playwright/test');
const { readMonitor, sameMonitor, monitorDraft, TAIL_BYTES, STALE_MS } = require('../lib/usage-monitor-state');
const { createUsageStore, checkRecord } = require('../lib/usage-store');
const { buildReport, renderText, OLD_COPY_NOTE } = require('../lib/usage-report');

const NOW = Date.parse('2026-11-30T12:00:00Z');
const reading = (agoMin, extra = {}) => JSON.stringify({ at: new Date(NOW - agoMin * 60e3).toISOString(), machine: 'Home', windowMin: 30, windowM: 0, alerts: [], ...extra });

/** An fs stand-in holding ONE file; counts the bytes read, and fails like the real one for a missing file. */
function fakeFs(content, { error } = {}) {
  const buf = content === null ? null : Buffer.from(content, 'utf8');
  const st = { read: 0, opened: 0, closed: 0, whole: 0 };
  const fsx = {
    openSync: () => { if (error) throw Object.assign(new Error(error.code), error); if (!buf) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); st.opened++; return 7; },
    fstatSync: () => ({ size: buf.length }),
    readSync: (_fd, into, off, len, pos) => { const n = Math.min(len, buf.length - pos); buf.copy(into, off, pos, pos + n); st.read += n; return n; },
    closeSync: () => { st.closed++; },
    readFileSync: () => { st.whole++; throw new Error('the whole file must never be read'); },
  };
  return { fsx, st };
}
const read = (content, o) => { const { fsx, st } = fakeFs(content, o); return { got: readMonitor({ claudeDir: 'c', now: NOW, fsx }), st }; };

test.describe('reading the monitor\'s state from the tail of its file', () => {
  test('no file is `none`', () => {
    expect(read(null).got).toEqual({ state: 'none', version: null });
  });
  test('a reading under 2 h old is `running`, with the version the reading carries', () => {
    expect(read(`${reading(60, { v: 1 })}\n${reading(10, { v: 2 })}\n`).got).toEqual({ state: 'running', version: 2 });
  });
  test('a last reading over 2 h old is `stopped`; the boundary is STALE_MS', () => {
    expect(read(`${reading(180, { v: 2 })}\n`).got).toEqual({ state: 'stopped', version: 2 });
    expect(readMonitor({ claudeDir: 'c', now: NOW, fsx: fakeFs(`${JSON.stringify({ at: new Date(NOW - STALE_MS + 1).toISOString(), v: 2 })}\n`).fsx }).state).toBe('running');
    expect(readMonitor({ claudeDir: 'c', now: NOW, fsx: fakeFs(`${JSON.stringify({ at: new Date(NOW - STALE_MS).toISOString(), v: 2 })}\n`).fsx }).state).toBe('stopped');
  });
  test('a copy that writes no `v` has version null - the LAST reading decides, not an earlier one', () => {
    expect(read(`${reading(10)}\n`).got).toEqual({ state: 'running', version: null });
    expect(read(`${reading(50, { v: 2 })}\n${reading(10)}\n`).got.version).toBeNull();
    expect(read(`${reading(10, { v: '2' })}\n`).got.version).toBeNull(); // not a number: no version claimed
  });
  test('an empty file, or one with no whole reading, is `stopped` (it exists, it says nothing)', () => {
    expect(read('').got).toEqual({ state: 'stopped', version: null });
    expect(read('not json\n{"nope":1}\n').got).toEqual({ state: 'stopped', version: null });
  });
  test('a torn last line (a write in progress) is skipped; the reading before it is the last one', () => {
    expect(read(`${reading(20, { v: 2 })}\n{"at":"2026-11-30T11:5`).got).toEqual({ state: 'running', version: 2 });
  });
  test('only the TAIL is read, however long the file is - and a line the tail cut in half is never taken for a reading', () => {
    const filler = `${reading(5000, { v: 1, pad: 'x'.repeat(200) })}\n`;
    const content = filler.repeat(20000) + `${reading(5, { v: 2 })}\n`; // about 5 MB
    const { got, st } = read(content);
    expect(got).toEqual({ state: 'running', version: 2 });
    expect(st.read).toBeLessThanOrEqual(TAIL_BYTES);
    expect(st.whole).toBe(0);
    expect(st.closed).toBe(st.opened);
    // when the 4 KB window cuts a line in half, the half is not taken for a reading
    const cutHalf = `${'{"at":"2026-11-30T11:59:00.000Z","v":9,"pad":"'}${'y'.repeat(TAIL_BYTES)}"}\n`; // one line longer than the tail
    expect(read(cutHalf).got).toEqual({ state: 'stopped', version: null });
  });
  test('an unreadable file THROWS (the caller records nothing) rather than being called `none`', () => {
    expect(() => read(`${reading(5)}\n`, { error: { code: 'EACCES' } })).toThrow();
  });
  test('sameMonitor compares state and version only; null equals a missing version', () => {
    expect(sameMonitor({ state: 'running', version: 2 }, { state: 'running', version: 2 })).toBe(true);
    expect(sameMonitor({ state: 'running', version: null }, { state: 'running' })).toBe(true);
    expect(sameMonitor({ state: 'running', version: 2 }, { state: 'stopped', version: 2 })).toBe(false);
    expect(sameMonitor({ state: 'running', version: 1 }, { state: 'running', version: 2 })).toBe(false);
    expect(sameMonitor(null, { state: 'none', version: null })).toBe(false); // no record yet: write one
  });
  test('the draft is one `monitor` record per origin that the store accepts', () => {
    const d = monitorDraft({ origin: 'Home', snapshot: { state: 'running', version: 2 } });
    expect(d).toEqual({ type: 'monitor', key: 'Home|monitor', version: 2, state: 'running' });
    expect(monitorDraft({ origin: 'Home', snapshot: { state: 'none', version: null } }).version).toBeNull();
    expect(checkRecord({ ...d, origin: 'Home', seq: 1, at: new Date(NOW).toISOString() }, 'Home', 1)).toBeNull();
    expect(checkRecord({ ...d, origin: 'Home', seq: 1, at: new Date(NOW).toISOString(), key: 'Other|monitor' }, 'Home', 1)).toBe('bad key');
  });
  test('the newest monitor record of an origin is its current state in the fold', () => {
    const store = createUsageStore({ dir: require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'wt-mon-')), origin: 'Home', now: () => NOW });
    store.append([monitorDraft({ origin: 'Home', snapshot: { state: 'none', version: null } })]);
    store.append([monitorDraft({ origin: 'Home', snapshot: { state: 'running', version: 2 } })]);
    expect(store.records('monitor')).toHaveLength(1);
    expect(store.get('Home|monitor')).toMatchObject({ state: 'running', version: 2 });
    require('fs').rmSync(store.dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
});

test.describe('the report\'s Machines section', () => {
  const at = (agoMin) => new Date(NOW - agoMin * 60e3).toISOString();
  const mon = (origin, state, version, agoMin) => ({ type: 'monitor', origin, seq: 1, at: at(agoMin), key: `${origin}|monitor`, state, version });
  const inv = (origin, agoMin) => ({ type: 'inventory', origin, seq: 2, at: at(agoMin), key: `${origin}|inventory`, projects: [] });
  const recs = [
    inv('Home', 5), mon('Home', 'running', 2, 20),
    inv('XPS', 800), mon('XPS', 'stopped', 1, 800),       // quiet since the night before, an old monitor copy
    inv('Help', 60), mon('Help', 'none', null, 60),        // no monitor at all
    inv('Office', 3), mon('Office', 'running', null, 3),   // a copy that writes no version
    inv('Old', 4000),                                      // a server that writes no monitor record
  ];
  const rep = buildReport(recs, { now: NOW, days: 7 });
  const row = (name) => rep.machines.rows.find((r) => r.machine === name);

  test('one row per machine: last record time and age, monitor state and version', () => {
    expect(rep.machines.rows.map((r) => r.machine)).toEqual(['Help', 'Home', 'Office', 'Old', 'XPS']);
    expect(row('Home')).toEqual({ machine: 'Home', lastAt: at(5), lastAgeMin: 5, monitor: { state: 'running', version: 2, note: null, asOf: at(20), asOfAgeMin: 20 } });
    expect(row('XPS')).toMatchObject({ lastAt: at(800), lastAgeMin: 800, monitor: { state: 'stopped', version: 1, asOf: at(800), asOfAgeMin: 800 } });
    expect(rep.machines.monitorVersionMax).toBe(2);
  });
  test('a version below the fleet\'s highest, or none, is an old copy; `none` is "no monitor"; an unreported machine has no monitor field', () => {
    expect(row('XPS').monitor.note).toBe(OLD_COPY_NOTE);
    expect(row('Office').monitor.note).toBe(OLD_COPY_NOTE);
    expect(row('Help').monitor).toEqual({ state: 'none', version: null, note: 'no monitor', asOf: at(60), asOfAgeMin: 60 });
    expect(row('Home').monitor.note).toBeNull();
    expect(row('Old').monitor).toBeNull();
    expect(OLD_COPY_NOTE).toBe('old copy - re-register from C:\\dev\\claude-memory');
  });
  test('the last record is the newest of the origin across every record type', () => {
    const r = buildReport([inv('Home', 500), mon('Home', 'running', 2, 400), { type: 'session', origin: 'Home', seq: 3, at: at(30), key: 'Home|s', sid: 's', byDay: {}, units: 0 }], { now: NOW, days: 7 });
    expect(r.machines.rows[0]).toMatchObject({ machine: 'Home', lastAgeMin: 30 });
  });
  test('the machine filter limits the rows, case-insensitively; nothing else about the section changes', () => {
    const only = buildReport(recs, { now: NOW, days: 7, machine: 'xps' });
    expect(only.machines.rows.map((r) => r.machine)).toEqual(['XPS']);
    expect(only.machines.monitorVersionMax).toBe(2); // "old" is judged against the whole fleet, not the filter
  });
  test('when no machine carries a version, every running monitor without one is still an old copy', () => {
    const r = buildReport([inv('A', 1), mon('A', 'running', null, 1)], { now: NOW, days: 7 });
    expect(r.machines.monitorVersionMax).toBeNull();
    expect(r.machines.rows[0].monitor.note).toBe(OLD_COPY_NOTE);
  });
  test('the text report prints the section with ages, state, version and the hints', () => {
    const text = renderText(rep);
    const lines = text.split('\n');
    const i = lines.findIndex((l) => l.startsWith('Machines'));
    expect(i).toBeGreaterThan(0);
    const block = lines.slice(i + 1, i + 6);
    expect(block[0]).toMatch(/^ {2}Help +last record 2026-11-30 11:00Z \(60 min ago\) +monitor none, as of 60 min ago - no monitor$/);
    expect(block[1]).toMatch(/^ {2}Home +last record 2026-11-30 11:55Z \(5 min ago\) +monitor running v2, as of 20 min ago$/);
    expect(block[2]).toMatch(/monitor running v-, as of 3 min ago - old copy - re-register from C:\\dev\\claude-memory$/);
    expect(block[3]).toMatch(/\(2\.8 d ago\) +monitor not reported$/);
    expect(block[4]).toMatch(/\(13\.3 h ago\) +monitor stopped v1, as of 13\.3 h ago - old copy - re-register from C:\\dev\\claude-memory$/);
  });
});
