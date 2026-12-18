// @ts-check
// Integration tests for the FCM device registry (G1) + the FCM transport (G2)
// against the spawned test server. The test env runs with WT_PUSH_PROVIDER='both'
// and WT_FCM_TEST='1', so FCM sends are captured in an in-memory sink instead of
// hitting the network (drained via GET /api/push/test-sink).
const { test, expect, request: pwRequest } = require('@playwright/test');
const { BASE, authCtx, noAuthCtx, readHookToken } = require('./test-helpers');

function hookCtx() {
  return pwRequest.newContext({ baseURL: BASE, extraHTTPHeaders: { 'X-WT-Hook-Token': readHookToken() } });
}
// A long, unique token so first-12 truncation is unambiguous and per-test.
function mkToken(tag) {
  return `${tag}-${Date.now()}-${Math.random().toString(36).slice(2)}-${'z'.repeat(160)}`;
}
async function drainSink(ctx) {
  const r = await ctx.get('/api/push/test-sink');
  if (r.status() !== 200) return [];
  return (await r.json()).items || [];
}

test.describe('push device registry (G1)', () => {
  test('all three routes require authentication', async () => {
    const ctx = await noAuthCtx();
    expect((await ctx.get('/api/push/devices')).status()).toBe(401);
    expect((await ctx.post('/api/push/devices', { data: { fcmToken: 'x' } })).status()).toBe(401);
    expect((await ctx.delete('/api/push/devices/x')).status()).toBe(401);
    await ctx.dispose();
  });

  test('rejects empty / oversized fcmToken with 400', async () => {
    const ctx = await authCtx();
    expect((await ctx.post('/api/push/devices', { data: {} })).status()).toBe(400);
    expect((await ctx.post('/api/push/devices', { data: { fcmToken: '   ' } })).status()).toBe(400);
    expect((await ctx.post('/api/push/devices', { data: { fcmToken: 'a'.repeat(4097) } })).status()).toBe(400);
    await ctx.dispose();
  });

  test('upsert: same token twice → one entry with updated deviceName; GET truncates; delete + 404', async () => {
    const ctx = await authCtx();
    const token = mkToken('integ');
    const trunc = token.slice(0, 12) + '…';
    try {
      let r = await ctx.post('/api/push/devices', { data: { fcmToken: token, deviceName: 'Pixel', platform: 'android' } });
      expect(r.status()).toBe(200);
      // Second registration of the SAME token updates the name, not a new row.
      r = await ctx.post('/api/push/devices', { data: { fcmToken: token, deviceName: 'Pixel 8', platform: 'android' } });
      expect(r.status()).toBe(200);

      const list = await (await ctx.get('/api/push/devices')).json();
      const mine = list.filter(d => d.token === trunc);
      expect(mine.length).toBe(1);
      expect(mine[0].deviceName).toBe('Pixel 8');
      expect(mine[0].platform).toBe('android');
      // The full token is NEVER echoed back — only the truncated display form.
      expect(list.some(d => d.token === token)).toBe(false);
      expect(mine[0].token).toBe(trunc);

      // Delete → 200; deleting again → 404 (absent).
      expect((await ctx.delete('/api/push/devices/' + encodeURIComponent(token))).status()).toBe(200);
      expect((await ctx.delete('/api/push/devices/' + encodeURIComponent(token))).status()).toBe(404);
    } finally {
      try { await ctx.delete('/api/push/devices/' + encodeURIComponent(token)); } catch {}
      await ctx.dispose();
    }
  });

  test('platform defaults to android; unknown platform coerced', async () => {
    const ctx = await authCtx();
    const token = mkToken('plat');
    const trunc = token.slice(0, 12) + '…';
    try {
      await ctx.post('/api/push/devices', { data: { fcmToken: token, platform: 'windows' } });
      const list = await (await ctx.get('/api/push/devices')).json();
      const mine = list.find(d => d.token === trunc);
      expect(mine).toBeTruthy();
      expect(mine.platform).toBe('android');
    } finally {
      try { await ctx.delete('/api/push/devices/' + encodeURIComponent(token)); } catch {}
      await ctx.dispose();
    }
  });
});

test.describe('FCM transport (G2) via the test sink', () => {
  test('/api/version advertises push-devices + fcm (sink active)', async () => {
    const ctx = await authCtx();
    const caps = (await (await ctx.get('/api/version')).json()).capabilities;
    expect(caps).toContain('push-devices');
    expect(caps).toContain('fcm'); // WT_FCM_TEST makes fcmConfigured() true
    await ctx.dispose();
  });

  test('a forced approval push fans out ONE content-free FCM message per device', async () => {
    const ctx = await authCtx();
    const token = mkToken('fcm-approval');
    try {
      await ctx.post('/api/push/devices', { data: { fcmToken: token, deviceName: 'S25' } });
      await drainSink(ctx); // clear anything stale first

      const r = await ctx.post('/api/notify-test', { data: { name: 'Probe' } });
      expect(r.status()).toBe(200);

      const items = await drainSink(ctx);
      const mine = items.filter(i => i.token === token && i.data.sessionId === 'notify-test');
      expect(mine.length).toBe(1);
      const m = mine[0];
      // Content-free data payload — exactly these five keys, all strings.
      expect(Object.keys(m.data).sort()).toEqual(['deepLink', 'kind', 'serverName', 'sessionId', 'ts']);
      for (const v of Object.values(m.data)) expect(typeof v).toBe('string');
      expect(m.data.kind).toBe('approval');
      expect(m.data.sessionId).toBe('notify-test');
      expect(m.data.serverName).toBeTruthy();
      expect(m.data.ts).toMatch(/^\d+$/);
      // No leaked content: the session name / reason must NOT be in the payload.
      expect(JSON.stringify(m.data)).not.toContain('Probe');
      expect(JSON.stringify(m.data)).not.toContain('approval ✅');
      // Correct android block for an approval.
      expect(m.android.priority).toBe('high');
      expect(m.android.collapse_key).toBe('session-notify-test');
      expect(m.android.ttl).toBe('300s');
    } finally {
      try { await ctx.delete('/api/push/devices/' + encodeURIComponent(token)); } catch {}
      await ctx.dispose();
    }
  });

  test('#748 a closed session retracts what its phone still shows, whatever kind it is', async () => {
    const ctx = await authCtx();
    const raw = await hookCtx();
    const token = mkToken('fcm-closed');
    const created = (await (await ctx.post('/api/sessions', { data: { name: 'FCM Closed' } })).json()).id;
    let deleted = false;
    try {
      await ctx.post('/api/push/devices', { data: { fcmToken: token, deviceName: 'S25' } });
      await raw.post('/api/hook', {
        headers: { 'X-WT-Session-ID': created },
        data: { hook_event_name: 'Notification', message: 'Claude needs your permission to run a command' },
      });
      await expect.poll(async () =>
        (await (await ctx.get(`/api/sessions/${created}/attention`)).json()).kind
      ).toBe('approval');
      await drainSink(ctx);

      // Closed with the question still open: an unguarded clear, on the session's own key.
      await ctx.delete(`/api/sessions/${created}`);
      deleted = true;
      let clearMsg = null;
      await expect.poll(async () => {
        const items = await drainSink(ctx);
        const hit = items.find(i => i.token === token && i.data.kind === 'clear' && i.data.sessionId === created);
        if (hit) clearMsg = hit;
        return !!hit;
      }, { timeout: 8000 }).toBe(true);
      expect(clearMsg.data.clears).toBeUndefined();
      expect(clearMsg.android.collapse_key).toBe(`session-${created}`);
    } finally {
      try { await ctx.delete('/api/push/devices/' + encodeURIComponent(token)); } catch {}
      if (!deleted) { try { await ctx.delete(`/api/sessions/${created}`); } catch {} }
      await ctx.dispose();
      await raw.dispose();
    }
  });

  test('the G3 clear flow emits a kind:clear FCM message with the session collapse_key', async () => {
    const ctx = await authCtx();
    const raw = await hookCtx();
    const token = mkToken('fcm-clear');
    const created = (await (await ctx.post('/api/sessions', { data: { name: 'FCM Clear' } })).json()).id;
    try {
      await ctx.post('/api/push/devices', { data: { fcmToken: token, deviceName: 'S25' } });
      await drainSink(ctx);

      // Permission prose → synthesized PermissionRequest → status 'waiting' → approval.
      await raw.post('/api/hook', {
        headers: { 'X-WT-Session-ID': created },
        data: { hook_event_name: 'Notification', message: 'Claude needs your permission to run a command' },
      });
      await expect.poll(async () =>
        (await (await ctx.get(`/api/sessions/${created}/attention`)).json()).kind
      ).toBe('approval');

      // Answering → UserPromptSubmit → status 'working' → G3 clear fires.
      await raw.post('/api/hook', {
        headers: { 'X-WT-Session-ID': created },
        data: { hook_event_name: 'UserPromptSubmit', prompt: 'yes go ahead' },
      });
      await expect.poll(async () =>
        (await (await ctx.get(`/api/sessions/${created}/attention`)).json()).cleared
      ).toBe(true);

      // The sink should contain a 'clear' for our token, collapse-keyed to the session.
      let clearMsg = null;
      await expect.poll(async () => {
        const items = await drainSink(ctx);
        const hit = items.find(i => i.token === token && i.data.kind === 'clear' && i.data.sessionId === created);
        if (hit) clearMsg = hit;
        return !!hit;
      }, { timeout: 8000 }).toBe(true);
      // #748: it names the kind it retracts and rides its own collapse key.
      expect(clearMsg.data.clears).toBe('approval');
      expect(clearMsg.android.collapse_key).toBe(`session-${created}-clear`);
      expect(clearMsg.android.ttl).toBe(`${require('../lib/fcm').FCM_TTL_SECONDS.clear}s`);
      expect(clearMsg.android.priority).toBe('high');
    } finally {
      try { await ctx.delete('/api/push/devices/' + encodeURIComponent(token)); } catch {}
      try { await ctx.delete(`/api/sessions/${created}`); } catch {}
      await ctx.dispose();
      await raw.dispose();
    }
  });
});

// #467 - the registry sat beside server.js with no override, so every registration the suite
// (or a server a spec spawns) made landed in PRODUCTION's push-devices.json of the checkout it
// ran in: a real push would then fan out to fake tokens. Serial: the redirect check gates the
// registration below, which would otherwise demonstrate the leak by causing it. Production is
// compared by stat only (it holds real device tokens).
test.describe('#467 the test server registers into its OWN device registry', () => {
  test.describe.configure({ mode: 'serial' });
  const fs = require('fs');
  const path = require('path');
  const { execFileSync } = require('child_process');
  const ROOT = path.join(__dirname, '..');
  const PROD = path.resolve(ROOT, 'push-devices.json');
  const statOf = (f) => { try { const s = fs.statSync(f); return { exists: true, size: s.size, mtimeMs: s.mtimeMs }; } catch { return { exists: false, size: 0, mtimeMs: 0 }; } };

  test('the registry is redirected, away from production, to a gitignored file the server honours', () => {
    const file = process.env.WT_PUSH_DEVICES_FILE;
    expect(file, 'playwright.config.js must set WT_PUSH_DEVICES_FILE').toBeTruthy();
    expect(path.resolve(String(file)).toLowerCase()).not.toBe(PROD.toLowerCase());
    let ignored = true;
    try { execFileSync('git', ['check-ignore', '-q', path.relative(ROOT, path.resolve(String(file)))], { cwd: ROOT, windowsHide: true }); } catch { ignored = false; }
    expect(ignored, 'the test registry must be gitignored').toBe(true);
    const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    expect(/const PUSH_DEVICES_FILE = process\.env\.WT_PUSH_DEVICES_FILE\s*\|\|/.test(src),
      'server.js must resolve PUSH_DEVICES_FILE from WT_PUSH_DEVICES_FILE first').toBe(true);
  });

  test('registering a device writes the test registry and leaves production untouched', async () => {
    const before = statOf(PROD);
    const ctx = await authCtx();
    const token = mkToken('iso467');
    try {
      expect((await ctx.post('/api/push/devices', { data: { fcmToken: token, deviceName: 'isolation' } })).status()).toBe(200);
      // Positive control: it landed where the redirect says, so "production unchanged" means something.
      const list = JSON.parse(fs.readFileSync(path.resolve(String(process.env.WT_PUSH_DEVICES_FILE)), 'utf8'));
      expect(list.some((d) => d.token === token)).toBe(true);
      const after = statOf(PROD);
      expect(after.exists, 'the suite must not CREATE a production push-devices.json').toBe(before.exists);
      // A production server sharing the checkout may PRUNE its own list (shrink); a leaked
      // registration can only grow it.
      if (after.exists && (after.size !== before.size || after.mtimeMs !== before.mtimeMs)) expect(after.size).toBeLessThan(before.size);
    } finally {
      await ctx.delete(`/api/push/devices/${encodeURIComponent(token)}`).catch(() => {});
      await ctx.dispose();
    }
  });
});
