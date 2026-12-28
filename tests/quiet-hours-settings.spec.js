// @ts-check
// #699: the quiet-hours settings the app edits (view + merge), and the per-session
// ignore-quiet-hours flag. Pure helpers first; the REST routes below them.
const { test, expect } = require('@playwright/test');
const { authCtx } = require('./test-helpers');
const q = require('../lib/quiet-hours');

test.describe('quiet-hours settings (pure)', () => {
  test('quietView gives the four editable fields, defaults filled', () => {
    expect(q.quietView(undefined)).toEqual({ enabled: true, nights: '22:00-08:00', holyDays: true });
    expect(q.quietView(false)).toEqual({ enabled: false, nights: '22:00-08:00', holyDays: true });
    expect(q.quietView({ nights: null, holyDays: false })).toEqual({ enabled: true, nights: null, holyDays: false });
    expect(q.quietView({ nights: '23:30-06:15' }).nights).toBe('23:30-06:15');
  });

  test('mergeQuiet keeps every field the app does not edit', () => {
    const r = q.mergeQuiet({ latitude: 32, timeZone: 'Asia/Jerusalem', enabled: true }, { enabled: false, nights: '21:00-07:00', holyDays: false });
    expect(r.ok).toBe(true);
    expect(r.value).toEqual({ latitude: 32, timeZone: 'Asia/Jerusalem', enabled: false, nights: '21:00-07:00', holyDays: false });
  });

  test('mergeQuiet turns a stored `false` into an object and a partial patch changes only its keys', () => {
    const r = q.mergeQuiet(false, { holyDays: false });
    expect(r.ok).toBe(true);
    expect(r.value.enabled).toBe(false);
    expect(r.value.holyDays).toBe(false);
  });

  test('mergeQuiet refuses bad input, one field at a time (never guesses)', () => {
    for (const bad of [{ enabled: 'yes' }, { holyDays: 1 }, { nights: '25:00-07:00' }, { nights: '22:00-22:00' }, { nights: 'night' }, { nights: 5 }, null, 'x', []]) {
      expect(q.mergeQuiet({}, bad).ok, JSON.stringify(bad)).toBe(false);
    }
    expect(q.mergeQuiet({}, { nights: null }).ok).toBe(true);
    expect(q.mergeQuiet({}, {}).ok).toBe(false); // nothing to change is a mistake, not a success
  });
});

test.describe('heldByQuiet (#699)', () => {
  const np = require('../lib/notify-push');
  test('held only when quiet, holdable, not forced, and the session does not ignore quiet hours', () => {
    expect(np.heldByQuiet('approval', { quiet: true })).toBe(true);
    expect(np.heldByQuiet('idle', { quiet: true })).toBe(true);
    expect(np.heldByQuiet('approval', { quiet: false })).toBe(false);
    expect(np.heldByQuiet('approval', { quiet: true, ignore: true })).toBe(false); // the new gate, alone
    expect(np.heldByQuiet('approval', { quiet: true, force: true })).toBe(false);
    expect(np.heldByQuiet('clear', { quiet: true })).toBe(false);
    expect(np.heldByQuiet('approval')).toBe(false);
  });
});

test.describe('quiet-hours REST + ignore flag', () => {
  test('GET/PUT /api/quiet-hours round-trips and rejects a bad body', async () => {
    const ctx = await authCtx();
    const before = await (await ctx.get('/api/quiet-hours')).json();
    expect(typeof before.enabled).toBe('boolean');
    expect(before).toHaveProperty('quiet');
    try {
      let r = await ctx.put('/api/quiet-hours', { data: { enabled: true, nights: '23:00-06:30', holyDays: false } });
      expect(r.status()).toBe(200);
      const after = await (await ctx.get('/api/quiet-hours')).json();
      expect(after).toMatchObject({ enabled: true, nights: '23:00-06:30', holyDays: false });
      r = await ctx.put('/api/quiet-hours', { data: { nights: '99:00-06:30' } });
      expect(r.status()).toBe(400);
      expect((await (await ctx.get('/api/quiet-hours')).json()).nights).toBe('23:00-06:30'); // untouched
    } finally {
      await ctx.put('/api/quiet-hours', { data: { enabled: before.enabled, nights: before.nights, holyDays: before.holyDays } });
      await ctx.dispose();
    }
  });

  // #958 - quiet hours have no exceptions unless config says so; with it on, tests/quiet-notices.spec.js drives the flag.
  test('per-session ignoreQuietHours: default false, turning it on is refused in words, bad value 400', async () => {
    const ctx = await authCtx();
    const created = (await (await ctx.post('/api/sessions', { data: { name: 'Ignore Quiet' } })).json()).id;
    try {
      expect((await (await ctx.get(`/api/sessions/${created}/ignore-quiet-hours`)).json()).ignore).toBe(false);
      let r = await ctx.patch(`/api/sessions/${created}/ignore-quiet-hours`, { data: { ignore: true } });
      expect(r.status()).toBe(409);
      expect((await r.json()).error).toContain('no exceptions');
      const list = await (await ctx.get('/api/sessions')).json();
      expect(list.find((s) => s.id === created).ignoreQuietHours).toBe(false);
      expect((await ctx.patch(`/api/sessions/${created}/ignore-quiet-hours`, { data: { ignore: false } })).status()).toBe(200);
      r = await ctx.patch(`/api/sessions/${created}/ignore-quiet-hours`, { data: { ignore: 'yes' } });
      expect(r.status()).toBe(400);
    } finally {
      try { await ctx.delete(`/api/sessions/${created}`); } catch {}
      await ctx.dispose();
    }
  });
});
